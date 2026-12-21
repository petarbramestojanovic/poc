import { beforeEach, describe, expect, it } from 'vitest'
import { at } from '../helpers.ts'
import { signInAs, sqlstateOf, useTransactionalClient } from './db.ts'

// Migration 0030: the campaigns a person makes by hand, for tracking pages. Four functions a
// logged-in user calls from the frontend: what the form offers, create, update, and archive or
// restore. And 0031: what such a campaign looks like in the functions that read campaigns.
//
// Every test runs in a transaction that is rolled back. It first removes the campaigns that are
// there, so the fixture below is the whole world. Every call is made as a signed-in browser makes
// it: the role `authenticated`, and the user's id in the request's token.
//
// What needs two sessions, or the service beside the database, is in custom-campaigns.test.ts.

const DENIED = '42501' // insufficient_privilege
const INVALID = '22023' // invalid_parameter_value
const TAKEN = '23505' // unique_violation
const CHECK_VIOLATION = '23514'

const FORM_OPTIONS = 'analytics.campaign_form_options()'
const CREATE = 'analytics.create_custom_campaign(text,uuid,date,uuid,date,text)'
const UPDATE = 'analytics.update_custom_campaign(uuid,text,uuid,date,uuid,date,text)'
const ARCHIVE = 'analytics.archive_custom_campaign(uuid,boolean)'
const PUBLIC_FUNCTIONS = [FORM_OPTIONS, CREATE, UPDATE, ARCHIVE]
const PRIVATE_FUNCTIONS = [
  'analytics.signed_in_user()',
  'analytics.tidy_campaign_name(text)',
  'analytics.lock_custom_campaign(uuid)',
  'analytics.check_custom_campaign(uuid,text,uuid,date,uuid,date,text)',
]

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-0000000030${String(n).padStart(2, '0')}`

const AGENCY = uuid(1)
const BRAND = uuid(2)
/** A second company of the same name as BRAND: Salesforce has such pairs. */
const NAMESAKE = uuid(3)
/** A company no campaign names yet: the form offers it all the same. */
const IDLE = uuid(4)
const NOBODY = uuid(99)

/** A campaign from Salesforce, billed to AGENCY for BRAND. */
const SALESFORCE = uuid(11)
const OLD = uuid(12)

const ANNA = '00000000-0000-4000-9000-000000003001'
const BEN = '00000000-0000-4000-9000-000000003002'

interface Form {
  p_name?: string | null
  p_client_id?: string | null
  p_account_id?: string | null
  p_starts_on?: string | null
  p_ends_on?: string | null
  p_country?: string | null
}
interface Stored {
  id: string
  name: string
  company_id: string
  client_company_id: string
  client_type: string
  starts_on: string
  ends_on: string | null
  country: string | null
  status: string
  primary_source: string
  timezone: string
  languages: string[]
  is_custom: boolean
  created_by: string | null
  updated_by: string | null
  external_system: string | null
  industry: string | null
  industry_source: string | null
}
interface ListRow {
  id: string
  is_custom: boolean
  visits: number | null
  conversions: number | null
  [key: string]: unknown
}

const FORM = { p_name: 'ccf Advent', p_client_id: BRAND, p_starts_on: '2026-12-01' }

describe('campaigns made by hand (0030, 0031)', () => {
  const { sql } = useTransactionalClient()

  const asService = () => sql('RESET ROLE')
  const asUser = (id: string | null = ANNA) => signInAs(sql, id)
  const asServiceDo = async <T>(run: () => Promise<T>): Promise<T> => {
    await asService()
    const result = await run()
    await sql('SET LOCAL ROLE authenticated')
    return result
  }

  /** Calls a function with the arguments named, as the frontend's rpc does. */
  const call = async <T>(fn: string, args: object = {}): Promise<T> => {
    const named = Object.keys(args).map((name, index) => `${name} => $${index + 1}`)
    const rows = await sql<{ answer: T }>(
      `SELECT analytics.${fn}(${named.join(', ')}) AS answer`,
      Object.values(args),
    )
    return at(rows).answer
  }
  const create = async (form: Form = FORM) =>
    (await call<{ id: string }>('create_custom_campaign', form)).id
  const update = (id: string | null, form: Form) =>
    call<{ id: string }>('update_custom_campaign', { p_campaign_id: id, ...form })
  const archive = (id: string | null, archived?: boolean | null) =>
    call<{ id: string }>('archive_custom_campaign', {
      p_campaign_id: id,
      ...(archived === undefined ? {} : { p_archived: archived }),
    })
  const list = (args: object = {}) =>
    call<{ total: number; rows: ListRow[] }>('list_campaigns', args)
  const listIds = async (args: object = {}) => (await list(args)).rows.map((row) => row.id)

  const stored = (id: string): Promise<Stored> =>
    asServiceDo(async () =>
      at(
        await sql<Stored & Record<string, unknown>>('SELECT * FROM app.campaign WHERE id = $1', [
          id,
        ]),
      ),
    )
  const campaigns = (): Promise<number> =>
    asServiceDo(
      async () => at(await sql<{ n: number }>('SELECT count(*)::int AS n FROM app.campaign')).n,
    )

  /** The refusal as the frontend sees it: the SQLSTATE and the message, which is a fixed word. */
  const refusal = async (run: () => Promise<unknown>): Promise<[string?, string?]> => {
    try {
      await run()
    } catch (error) {
      const { code, message } = error as { code: string; message: string }
      return [code, message]
    }
    return []
  }

  beforeEach(async () => {
    await sql('DELETE FROM app.campaign')
    await sql(
      `INSERT INTO app.company (id, name) VALUES
         ($1, 'ccf Agency'), ($2, 'CCF brand'), ($3, 'CCF brand'), ($4, 'ccf Idle')`,
      [AGENCY, BRAND, NAMESAKE, IDLE],
    )
    await sql(
      `INSERT INTO app.campaign
         (id, company_id, client_company_id, client_type, name, primary_source, status, starts_on,
          ends_on, country, industry, industry_source, external_system, external_id)
       VALUES
         ($1, $3, $4, 'indirect', 'ccf From Salesforce', 'zeus', 'active', '2026-11-01', NULL,
          'Switzerland', 'Retail', 'map', 'salesforce', 'ccf006000000000001'),
         ($2, $4, $4, 'direct', 'ccf Old one', 'nexd', 'archived', '2026-01-01', '2026-02-01',
          'Austria', NULL, NULL, 'salesforce', 'ccf006000000000002')`,
      [SALESFORCE, OLD, AGENCY, BRAND],
    )
    await asUser()
  })

  describe('access', () => {
    it('lets any logged-in user call all four', async () => {
      const id = await create()
      await asUser(BEN)
      await update(id, { ...FORM, p_name: 'ccf Advent by Ben' })
      await archive(id, true)
      expect(await stored(id)).toMatchObject({ status: 'archived', updated_by: BEN })
    })

    it('refuses the browser key before a login', async () => {
      await asService()
      await sql('SET LOCAL ROLE anon')
      for (const run of [
        () => call('campaign_form_options'),
        () => create(),
        () => update(SALESFORCE, FORM),
        () => archive(SALESFORCE, true),
      ]) {
        expect(await sqlstateOf(run)).toBe(DENIED)
      }
    })

    it('refuses to write without a user id: every change has somebody behind it', async () => {
      const id = await create()
      const before = await stored(id)
      await asUser(null)
      for (const run of [
        () => create({ ...FORM, p_name: 'ccf Nobody' }),
        () => update(id, { ...FORM, p_name: 'ccf Nobody' }),
        () => archive(id, true),
      ]) {
        expect(await refusal(run)).toEqual([DENIED, 'not_signed_in'])
      }
      expect(await stored(id)).toEqual(before)
      expect(await campaigns()).toBe(3)
    })

    it.each(PUBLIC_FUNCTIONS)(
      'grants EXECUTE on %s to authenticated only, and runs it as its owner with an empty search path',
      async (signature) => {
        const [row] = await sql(
          `SELECT has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS reader,
                  has_function_privilege('anon', $1::regprocedure, 'EXECUTE') AS anon,
                  has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS everyone,
                  p.prosecdef AS definer, p.proconfig AS config
             FROM pg_proc p WHERE p.oid = $1::regprocedure`,
          [signature],
        )
        expect(row).toEqual({
          reader: true,
          anon: false,
          everyone: false,
          definer: true,
          config: ['search_path=""'],
        })
      },
    )

    it.each(PRIVATE_FUNCTIONS)('grants EXECUTE on the helper %s to nobody', async (signature) => {
      const [row] = await sql(
        `SELECT has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS reader,
                has_function_privilege('anon', $1::regprocedure, 'EXECUTE') AS anon,
                has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS everyone,
                p.prosecdef AS definer, p.proconfig AS config
           FROM pg_proc p WHERE p.oid = $1::regprocedure`,
        [signature],
      )
      expect(row).toEqual({
        reader: false,
        anon: false,
        everyone: false,
        definer: false,
        config: ['search_path=""'],
      })
    })

    it('lists every function this migration added: none is left open by accident', async () => {
      const rows = await sql<{ signature: string }>(
        `SELECT replace(p.oid::regprocedure::text, ', ', ',') AS signature
           FROM pg_proc p
          WHERE p.pronamespace = 'analytics'::regnamespace
            AND (p.proname LIKE '%custom_campaign%' OR p.proname LIKE 'campaign_form%'
                 OR p.proname LIKE 'tidy_%' OR p.proname LIKE 'signed_in%')`,
      )
      expect(rows.map((row) => row.signature).sort()).toEqual(
        [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].sort(),
      )
    })

    it('still lets a user write nothing of app.campaign but through them', async () => {
      const id = await create()
      expect(
        await sqlstateOf(() => sql(`UPDATE app.campaign SET name = 'x' WHERE id = $1`, [id])),
      ).toBe(DENIED)
      expect(await sqlstateOf(() => sql('DELETE FROM app.campaign WHERE id = $1', [id]))).toBe(
        DENIED,
      )
    })
  })

  describe('analytics.campaign_form_options', () => {
    it('offers every company, also one without a campaign, with the campaigns that name it', async () => {
      const options = await call<{
        companies: { id: string; name: string; campaigns: number }[]
        countries: string[]
      }>('campaign_form_options')
      const ours = options.companies.filter((company) => /^ccf /i.test(company.name))
      expect(ours).toEqual([
        { id: AGENCY, name: 'ccf Agency', campaigns: 1 },
        // Billed on one and the client of both: two campaigns, not three.
        { id: BRAND, name: 'CCF brand', campaigns: 2 },
        { id: NAMESAKE, name: 'CCF brand', campaigns: 0 },
        { id: IDLE, name: 'ccf Idle', campaigns: 0 },
      ])
      expect(options.companies.length).toBeGreaterThan(ours.length) // the seed's are there too
      expect(options.countries).toEqual(['Austria', 'Switzerland'])
      expect(Object.keys(options).sort()).toEqual(['companies', 'countries'])
    })
  })

  describe('analytics.create_custom_campaign', () => {
    it('makes an active campaign of our own source, with the client as its account', async () => {
      const id = await create()
      expect(await stored(id)).toMatchObject({
        name: 'ccf Advent',
        company_id: BRAND,
        client_company_id: BRAND,
        client_type: 'direct',
        starts_on: '2026-12-01',
        ends_on: null,
        country: null,
        status: 'active',
        primary_source: 'brame',
        timezone: 'Europe/Zurich',
        languages: [],
        is_custom: true,
        created_by: ANNA,
        updated_by: ANNA,
        external_system: null,
        industry: null,
        industry_source: null,
      })
    })

    it('takes another account, an end and a country', async () => {
      const id = await create({
        ...FORM,
        p_account_id: AGENCY,
        p_ends_on: '2026-12-24',
        p_country: 'Switzerland',
      })
      expect(await stored(id)).toMatchObject({
        company_id: AGENCY,
        client_company_id: BRAND,
        client_type: 'indirect',
        ends_on: '2026-12-24',
        country: 'Switzerland',
      })
    })

    it('is direct when the account named is the client, and may last one day', async () => {
      const id = await create({ ...FORM, p_account_id: BRAND, p_ends_on: FORM.p_starts_on })
      expect(await stored(id)).toMatchObject({ client_type: 'direct', ends_on: '2026-12-01' })
    })

    it('takes an empty country for none', async () => {
      expect(await stored(await create({ ...FORM, p_country: '  ' }))).toMatchObject({
        country: null,
      })
    })

    it('tidies the name: one line, single spaces, none at the ends', async () => {
      const id = await create({ ...FORM, p_name: '  ccf\tAdvent \n  Zürich 🎄 ' })
      expect((await stored(id)).name).toBe('ccf Advent Zürich 🎄')
    })

    it('drops the characters nobody sees, and spells an accent one way', async () => {
      const id = await create({ ...FORM, p_name: '\uFEFFccf Ka\u0308se\u200B \u00ADmarkt\u2060' })
      expect((await stored(id)).name).toBe('ccf K\u00E4se markt')
    })

    it('takes the first and the last day a campaign may have', async () => {
      const id = await create({ ...FORM, p_starts_on: '2000-01-01', p_ends_on: '2100-12-31' })
      expect(await stored(id)).toMatchObject({ starts_on: '2000-01-01', ends_on: '2100-12-31' })
    })

    it('keeps quotes, SQL and HTML as the text they are', async () => {
      const name = `ccf O'Reilly'); DROP TABLE app.campaign; -- <b>`
      expect((await stored(await create({ ...FORM, p_name: name }))).name).toBe(name)
    })

    it('takes a name of 200 characters, counted as characters', async () => {
      const name = '🎄'.repeat(200)
      expect((await stored(await create({ ...FORM, p_name: name }))).name).toBe(name)
    })

    it.each<[string, Form, string]>([
      ['no name', { p_name: null }, 'name_required'],
      ['a blank name', { p_name: ' \n\t ' }, 'name_required'],
      ['a name nobody could see', { p_name: '\u200B\uFEFF \u00AD' }, 'name_required'],
      ['a name over 200 characters', { p_name: 'x'.repeat(201) }, 'name_too_long'],
      ['no client', { p_client_id: null }, 'client_required'],
      ['a client that is no company', { p_client_id: NOBODY }, 'client_unknown'],
      ['an account that is no company', { p_account_id: NOBODY }, 'account_unknown'],
      ['no start', { p_starts_on: null }, 'start_required'],
      ['an end before the start', { p_ends_on: '2026-11-30' }, 'end_before_start'],
      // Postgres takes these for dates; the service and the frontend cannot read them back, and one
      // such campaign would fail the whole list for everybody.
      ['a start in the year 26', { p_starts_on: '0026-12-01' }, 'start_out_of_range'],
      ['a start before 2000', { p_starts_on: '1999-12-31' }, 'start_out_of_range'],
      ['a start before Christ', { p_starts_on: '0001-01-01 BC' }, 'start_out_of_range'],
      ['a start of five digits', { p_starts_on: '20261-12-01' }, 'start_out_of_range'],
      ['a start that is no day', { p_starts_on: 'infinity' }, 'start_out_of_range'],
      ['an end of five digits', { p_ends_on: '20261-12-31' }, 'end_out_of_range'],
      ['an end after 2100', { p_ends_on: '2101-01-01' }, 'end_out_of_range'],
      ['an end in the year 26', { p_ends_on: '0026-12-31' }, 'end_out_of_range'],
      ['an end that is no day', { p_ends_on: 'infinity' }, 'end_out_of_range'],
      ['a country no campaign has', { p_country: 'Atlantis' }, 'country_unknown'],
      ['a country spelled another way', { p_country: 'switzerland' }, 'country_unknown'],
    ])('refuses %s and writes nothing', async (_what, change, word) => {
      expect(await refusal(() => create({ ...FORM, ...change }))).toEqual([INVALID, word])
      expect(await campaigns()).toBe(2)
    })

    it.each([
      ['as it is', 'ccf From Salesforce'],
      ['in another case', 'CCF FROM SALESFORCE'],
      ['with other spaces', '  ccf  From\nSalesforce '],
      ['with a character nobody sees', 'ccf From\u200B Salesforce\uFEFF'],
      ['of an archived campaign', 'ccf old one'],
    ])('refuses a name another campaign has, %s', async (_how, name) => {
      expect(await refusal(() => create({ ...FORM, p_name: name }))).toEqual([TAKEN, 'name_taken'])
      expect(await campaigns()).toBe(2)
    })

    it('takes % and _ in a name as the characters they are', async () => {
      await create({ ...FORM, p_name: 'ccf ____ ___' })
      await create({ ...FORM, p_name: 'ccf %' })
      expect(await campaigns()).toBe(4)
    })
  })

  describe('analytics.update_custom_campaign', () => {
    it('saves the whole form: what is left out is cleared, and the account follows the client', async () => {
      const id = await create({
        ...FORM,
        p_account_id: AGENCY,
        p_ends_on: '2026-12-24',
        p_country: 'Austria',
      })
      await asUser(BEN)
      expect(
        await update(id, { p_name: 'ccf New name', p_client_id: IDLE, p_starts_on: '2027-01-01' }),
      ).toEqual({ id })
      expect(await stored(id)).toMatchObject({
        name: 'ccf New name',
        company_id: IDLE,
        client_company_id: IDLE,
        client_type: 'direct',
        starts_on: '2027-01-01',
        ends_on: null,
        country: null,
        status: 'active',
        is_custom: true,
        created_by: ANNA,
        updated_by: BEN,
      })
    })

    it('keeps its own name, also in another case, but takes no other campaign’s', async () => {
      const id = await create()
      await update(id, FORM)
      await update(id, { ...FORM, p_name: 'CCF ADVENT' })
      expect((await stored(id)).name).toBe('CCF ADVENT')
      expect(await refusal(() => update(id, { ...FORM, p_name: 'ccf from salesforce' }))).toEqual([
        TAKEN,
        'name_taken',
      ])
    })

    it('can still be saved when Salesforce has sent a campaign of the same name since', async () => {
      const id = await create()
      await asServiceDo(() =>
        sql('UPDATE app.campaign SET name = $2 WHERE id = $1', [SALESFORCE, 'ccf ADVENT']),
      )
      await update(id, { ...FORM, p_ends_on: '2026-12-31' })
      expect(await stored(id)).toMatchObject({ name: 'ccf Advent', ends_on: '2026-12-31' })
      expect(await refusal(() => update(id, { ...FORM, p_name: 'CCF Advent' }))).toEqual([])
    })

    it('keeps a country only this campaign still has', async () => {
      const id = await create({ ...FORM, p_country: 'Austria' })
      await asServiceDo(() => sql('UPDATE app.campaign SET country = NULL WHERE id = $1', [OLD]))
      await update(id, { ...FORM, p_country: 'Austria' })
      expect((await stored(id)).country).toBe('Austria')
    })

    it('empties an industry a classifier chose for another client, never a person’s', async () => {
      const id = await create()
      const classify = (source: string) =>
        asServiceDo(() =>
          sql(`UPDATE app.campaign SET industry = 'Retail', industry_source = $2 WHERE id = $1`, [
            id,
            source,
          ]),
        )
      await classify('llm')
      await update(id, { ...FORM, p_name: 'ccf Advent 2' })
      expect(await stored(id)).toMatchObject({ industry: 'Retail', industry_source: 'llm' })
      await update(id, { ...FORM, p_client_id: IDLE })
      expect(await stored(id)).toMatchObject({ industry: null, industry_source: null })
      await classify('manual')
      await update(id, FORM)
      expect(await stored(id)).toMatchObject({ industry: 'Retail', industry_source: 'manual' })
    })

    it('refuses the form create refuses, and changes nothing', async () => {
      const id = await create()
      const before = await stored(id)
      for (const [change, word] of [
        [{ p_name: '' }, 'name_required'],
        [{ p_client_id: NOBODY }, 'client_unknown'],
        [{ p_starts_on: null }, 'start_required'],
        [{ p_starts_on: '20261-12-01' }, 'start_out_of_range'],
        [{ p_ends_on: '20261-12-31' }, 'end_out_of_range'],
        [{ p_ends_on: '2026-11-30' }, 'end_before_start'],
        [{ p_country: 'Atlantis' }, 'country_unknown'],
      ] as [Form, string][]) {
        expect(await refusal(() => update(id, { ...FORM, ...change }))).toEqual([INVALID, word])
      }
      expect(await stored(id)).toEqual(before)
    })

    it.each([
      ['a campaign from Salesforce', SALESFORCE, 'campaign_not_custom'],
      ['an id that names no campaign', NOBODY, 'campaign_not_found'],
      ['no id', null, 'campaign_not_found'],
    ])('refuses %s', async (_what, id, word) => {
      expect(await refusal(() => update(id, FORM))).toEqual([INVALID, word])
      expect(await refusal(() => archive(id, true))).toEqual([INVALID, word])
      expect(await stored(SALESFORCE)).toMatchObject({
        name: 'ccf From Salesforce',
        status: 'active',
        updated_by: null,
      })
    })
  })

  describe('analytics.archive_custom_campaign', () => {
    it('archives, and restores as active', async () => {
      const id = await create()
      expect(await archive(id)).toEqual({ id })
      expect((await stored(id)).status).toBe('archived')
      await asUser(BEN)
      expect(await archive(id, false)).toEqual({ id })
      expect(await stored(id)).toMatchObject({ status: 'active', updated_by: BEN })
    })

    it('refuses NULL for what to do: never a guess', async () => {
      const id = await create()
      expect(await refusal(() => archive(id, null))).toEqual([INVALID, 'archived_required'])
      expect((await stored(id)).status).toBe('active')
    })

    it('leaves an archived campaign to be edited, still archived', async () => {
      const id = await create()
      await archive(id, true)
      await update(id, { ...FORM, p_name: 'ccf Advent, corrected' })
      expect(await stored(id)).toMatchObject({
        name: 'ccf Advent, corrected',
        status: 'archived',
      })
    })
  })

  describe('the shape of a custom campaign (CHECK campaign_custom_shape)', () => {
    it.each([
      ['a CRM reference', `external_system = 'salesforce', external_id = 'ccf006000000000009'`],
      ['no client', 'client_company_id = NULL'],
      ['no client type', 'client_type = NULL'],
      ['no start', 'starts_on = NULL'],
      ['another headline source', `primary_source = 'zeus'`],
      ['an end before its start', `ends_on = '2026-11-30'`],
    ])('never has %s, whoever writes it', async (_what, change) => {
      const id = await create()
      await asService()
      expect(
        await sqlstateOf(() => sql(`UPDATE app.campaign SET ${change} WHERE id = $1`, [id])),
      ).toBe(CHECK_VIOLATION)
    })

    it('asks nothing of any other campaign: they are not custom unless said', async () => {
      await asService()
      const [row] = await sql<{ is_custom: boolean }>(
        `INSERT INTO app.campaign (company_id, name, primary_source) VALUES ($1, 'ccf Bare', 'nexd')
         RETURNING is_custom`,
        [AGENCY],
      )
      expect(row).toEqual({ is_custom: false })
    })
  })

  describe('in the campaign list', () => {
    let custom: string

    /** Visits as the tracker counts them. */
    const track = (id: string, day: string, visits: number, conversions = 0, over: object = {}) => {
      const extra = Object.entries(over)
      return asServiceDo(() =>
        sql(
          `INSERT INTO analytics.utm_daily
             (campaign_id, events_date, visits, conversions${extra.map(([key]) => `, ${key}`).join('')})
           VALUES ($1, $2, $3, $4${extra.map((_, i) => `, $${i + 5}`).join('')})`,
          [id, day, visits, conversions, ...extra.map(([, value]) => value as unknown)],
        ),
      )
    }

    beforeEach(async () => {
      custom = await create()
      await track(custom, '2026-12-01', 10, 1)
      await track(custom, '2026-12-01', 5, 2, { utm_source: 'Newsletter', language: 'de' })
      await track(custom, '2026-12-03', 100, 0, { overflow: true })
      await track(SALESFORCE, '2026-12-02', 7)
    })

    it('is a row like any other, flagged, with its visits and no delivery', async () => {
      const row = at((await list({ p_search: 'ccf advent' })).rows)
      expect(row).toMatchObject({
        id: custom,
        is_custom: true,
        primary_source: 'brame',
        sources: [],
        company_id: BRAND,
        client_id: BRAND,
        client_type: 'direct',
        impressions: null,
        planned_impressions: null,
        delivery: null,
        visits: 115,
        conversions: 3,
      })
    })

    it('gives every campaign its visits: null without a tracked day, 0 only when measured', async () => {
      const rows = new Map((await list()).rows.map((row) => [row.id, row]))
      expect(rows.get(SALESFORCE)).toMatchObject({ is_custom: false, visits: 7, conversions: 0 })
      expect(rows.get(OLD)).toMatchObject({ is_custom: false, visits: null, conversions: null })
    })

    it('is chosen or left out by p_custom, and in by default', async () => {
      expect((await listIds()).sort()).toEqual([SALESFORCE, OLD, custom].sort())
      expect((await listIds({ p_custom: null })).sort()).toEqual([SALESFORCE, OLD, custom].sort())
      expect(await listIds({ p_custom: true })).toEqual([custom])
      expect((await listIds({ p_custom: false })).sort()).toEqual([SALESFORCE, OLD].sort())
      expect((await list({ p_custom: false, p_status: 'active' })).total).toBe(1)
    })

    it('counts the visits of the days asked for, both included', async () => {
      const visits = async (from: string | null, to: string | null) =>
        at((await list({ p_search: 'advent', p_from: from, p_to: to })).rows).visits
      expect(await visits('2026-12-01', '2026-12-01')).toBe(15)
      expect(await visits('2026-12-02', null)).toBe(100)
      expect(await visits(null, '2026-12-03')).toBe(115)
      expect(await visits('2026-12-02', '2026-12-02')).toBeNull()
    })

    it.each(['visits', 'conversions'])(
      'sorts by %s, campaigns without any last both ways',
      async (p_sort) => {
        expect(await listIds({ p_sort })).toEqual([SALESFORCE, custom, OLD])
        expect(await listIds({ p_sort, p_sort_desc: true })).toEqual([custom, SALESFORCE, OLD])
        const second = await list({ p_sort, p_sort_desc: true, p_limit: 1, p_offset: 1 })
        expect(second.total).toBe(3)
        expect(second.rows.map((row) => row.id)).toEqual([SALESFORCE])
      },
    )

    it('offers its companies as filters, so that it can be found by them', async () => {
      await create({ ...FORM, p_name: 'ccf For Idle', p_client_id: IDLE })
      const options = await call<{ companies: { id: string }[]; clients: { id: string }[] }>(
        'list_campaign_filter_options',
      )
      expect(options.companies.map((company) => company.id)).toContain(IDLE)
      expect(options.clients.map((client) => client.id)).toContain(IDLE)
    })

    describe('and on its own page', () => {
      const detail = (id: string) =>
        call<{
          campaign: ListRow
          sources: { source: string; impressions: number | null }[]
          tracking: { first_day: string; last_day: string } | null
        }>('get_campaign', { p_campaign_id: id })

      it('answers the list’s row, its one source without a number, and the days tracked', async () => {
        const answer = await detail(custom)
        expect(answer.campaign).toMatchObject({ is_custom: true, visits: 115, conversions: 3 })
        expect(answer.sources.map((s) => [s.source, s.impressions])).toEqual([['brame', null]])
        expect(answer.tracking).toEqual({ first_day: '2026-12-01', last_day: '2026-12-03' })
      })

      it('says when a Salesforce campaign is tracked, and null when it is not', async () => {
        expect((await detail(SALESFORCE)).tracking).toEqual({
          first_day: '2026-12-02',
          last_day: '2026-12-02',
        })
        expect((await detail(OLD)).tracking).toBeNull()
      })
    })

    it('never says who made or changed it: that is recorded, not handed out', async () => {
      const text = JSON.stringify([
        await list(),
        await call('get_campaign', { p_campaign_id: custom }),
      ])
      expect(text).not.toContain(ANNA)
      for (const key of ['created_by', 'updated_by']) expect(text).not.toContain(key)
    })
  })

  describe('in the clients and the benchmarks', () => {
    const clientIds = async () =>
      (await call<{ rows: { id: string }[] }>('list_clients', { p_limit: 100 })).rows.map(
        (r) => r.id,
      )
    const client = async (id: string) =>
      (await call<{ rows: Record<string, unknown>[] }>('list_clients', { p_limit: 100 })).rows.find(
        (row) => row.id === id,
      )
    const context = (id: string) =>
      call<{ client: { industry: string | null } | null }>('benchmark_context', {
        p_client_id: id,
      })

    it('changes nothing about a client: not its campaigns, accounts, countries or sources', async () => {
      const before = await client(BRAND)
      expect(before).toMatchObject({ campaigns: 1, live_campaigns: 1 })
      await create({
        ...FORM,
        p_account_id: IDLE,
        p_country: 'Austria',
        p_starts_on: '2026-01-01',
      })
      for (const name of ['ccf Advent 2', 'ccf Advent 3']) await create({ ...FORM, p_name: name })
      // Even with an industry, and more of them than there are measured campaigns: the client's is
      // the one its measured campaigns have.
      await asServiceDo(() =>
        sql(`UPDATE app.campaign SET industry = 'Automotive', industry_source = 'manual'
              WHERE is_custom`),
      )
      expect(await client(BRAND)).toEqual(before)
      expect((await context(BRAND)).client).toMatchObject({ industry: 'Retail' })
    })

    it('makes nobody a client: a company that only has custom campaigns is not one there', async () => {
      const before = await clientIds()
      await create({ ...FORM, p_client_id: IDLE })
      expect(await clientIds()).toEqual(before)
      expect((await context(IDLE)).client).toBeNull()
    })

    it('is in no benchmark and no portfolio day', async () => {
      const read = async () => [
        await call('benchmark_pool'),
        await call('benchmark_rankings', { p_dimension: 'client' }),
        await call('benchmark_context', { p_client_id: BRAND }),
        await call('benchmark_mechanics'),
        await call('portfolio_daily'),
      ]
      const before = await read()
      await create({ ...FORM, p_starts_on: '2026-11-01' })
      expect(await read()).toEqual(before)
    })
  })
})
