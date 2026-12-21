import { beforeEach, describe, expect, it } from 'vitest'
import { at } from '../helpers.ts'
import { sqlstateOf, useTransactionalClient } from './db.ts'

// Migration 0024: the two functions the frontend's campaign detail page reads. One campaign with
// its numbers per measurement source (analytics.get_campaign), and every day on record per source
// (analytics.campaign_daily). Both run as their owner, like the campaign list, and get_campaign is
// the one function the deal's amount leaves through. Since 0031 get_campaign also says when the page
// tracker counted something; what a custom campaign looks like is in custom-campaign-functions.test.ts.
//
// Every test runs in a transaction that is rolled back. It first removes the campaigns that are
// there, so the fixture below is the whole world and the comparison with the list is exact. Every
// call is made as `authenticated`, the role a signed-in browser has.
//
// The fixture is built so that each rule can be broken:
//
//   D1  zeus   on both platforms. Zeus: 3 rows over 2 days, 2 languages, 2 tags; a day that exists
//              only in cta_clicks, one only in device_daily, one only as an internal event; an
//              internal CTA far larger than the real one; devices with a tablet and an unknown.
//              NEXD: far larger numbers, so adding them in would show, and a device row that
//              measures impressions only. Rows of a third source it has no link to.
//              100 CHF at 12.5 CHF a thousand = 8000 planned.
//   D2  nexd   no link at all: its primary source is listed all the same. One day of measured
//              zeros. An amount in another currency than the price.
//   D3  nexd   archived. NEXD does not measure in_view here and has no click row; its devices
//              are a desktop and an unknown. Linked to Zeus, which has no row. No amount.
//   D4  zeus   no row anywhere; its NEXD link is disabled. An amount of 0, as the CRM says.

const DENIED = '42501' // insufficient_privilege

const PUBLIC_FUNCTIONS = ['analytics.get_campaign(uuid)', 'analytics.campaign_daily(uuid)']
const PRIVATE_FUNCTIONS = ['analytics.campaign_source_days(uuid)']

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-0000000024${String(n).padStart(2, '0')}`

const AGENCY = uuid(1)
const BRAND = uuid(2)

const D1 = uuid(11)
const D2 = uuid(12)
const D3 = uuid(13)
const D4 = uuid(14)
const EVERY_CAMPAIGN = [D1, D2, D3, D4]
/** An id that is well formed and names no campaign. */
const NOBODY = uuid(99)

const NEXD_CREDENTIAL = '00000000-0000-4000-8000-000000000011'
const ZEUS_CREDENTIAL = '00000000-0000-4000-8000-000000000012'

/** A row of analytics.list_campaigns, as 0031 leaves it: 39 keys. */
const LIST_ROW_KEYS = [
  'id',
  'company_id',
  'company_name',
  'client_id',
  'client_name',
  'client_type',
  'name',
  'status',
  'primary_source',
  'sources',
  'languages',
  'starts_on',
  'ends_on',
  'price',
  'currency',
  'manager_name',
  'industry',
  'industry_source',
  'created_at',
  'updated_at',
  'country',
  'owner_name',
  'impressions',
  'viewable_impressions',
  'engagements',
  'clicks',
  'engagement_rate',
  'ctr',
  'viewability',
  'desktop_impressions',
  'mobile_impressions',
  'desktop_share',
  'mobile_share',
  'planned_impressions',
  'delivered_impressions',
  'delivery',
  'is_custom',
  'visits',
  'conversions',
]
const AMOUNT_KEYS = ['amount', 'amount_currency']
const CAMPAIGN_KEYS = [...LIST_ROW_KEYS, ...AMOUNT_KEYS].sort()

const SOURCE_NUMBER_KEYS = [
  'impressions',
  'viewable_impressions',
  'engagements',
  'clicks',
  'engagement_rate',
  'ctr',
  'viewability',
] as const
const SOURCE_KEYS = [
  'source',
  'is_primary',
  'first_day',
  'last_day',
  ...SOURCE_NUMBER_KEYS,
  'devices',
].sort()
const DEVICE_KEYS = [
  'device',
  'impressions',
  'viewable_impressions',
  'clicks',
  'share',
  'viewability',
  'ctr',
].sort()

const DELIVERY_COUNT_KEYS = [
  'impressions',
  'viewable_impressions',
  'engagements',
  'clicks',
] as const
const DEVICE_COUNT_KEYS = [
  'mobile_impressions',
  'desktop_impressions',
  'mobile_viewable_impressions',
  'desktop_viewable_impressions',
  'mobile_clicks',
  'desktop_clicks',
] as const
const DAY_COUNT_KEYS = [...DELIVERY_COUNT_KEYS, ...DEVICE_COUNT_KEYS] as const
const DAY_KEYS = ['day', ...DAY_COUNT_KEYS].sort()

type Count = number | null
type DayCountKey = (typeof DAY_COUNT_KEYS)[number]

interface Device {
  device: string
  impressions: Count
  viewable_impressions: Count
  clicks: Count
  share: Count
  viewability: Count
  ctr: Count
}
type SourceEntry = Record<(typeof SOURCE_NUMBER_KEYS)[number], Count> & {
  source: string
  is_primary: boolean
  first_day: string | null
  last_day: string | null
  devices: Device[]
}
interface Detail {
  campaign: Record<string, unknown>
  sources: SourceEntry[]
  /** The page tracker's first and last day (0031); null while it has counted nothing. */
  tracking: { first_day: string; last_day: string } | null
}
type Day = Record<DayCountKey, Count> & { day: string }
interface Daily {
  sources: { source: string; days: Day[] }[]
}

/** A source without a row: every number and both days null, no devices. */
const nothingFrom = (source: string, isPrimary: boolean): SourceEntry => ({
  source,
  is_primary: isPrimary,
  first_day: null,
  last_day: null,
  impressions: null,
  viewable_impressions: null,
  engagements: null,
  clicks: null,
  engagement_rate: null,
  ctr: null,
  viewability: null,
  devices: [],
})
const NO_DEVICE_COUNTS = Object.fromEntries(DEVICE_COUNT_KEYS.map((key) => [key, null]))
const NO_DELIVERY_COUNTS = Object.fromEntries(DELIVERY_COUNT_KEYS.map((key) => [key, null]))

/** What the days of a source add up to: null when no day has the count, as a sum over no row is. */
const sumOf = (days: Day[], key: DayCountKey): Count => {
  const counts = days.map((day) => day[key]).filter((count) => count !== null)
  return counts.length === 0 ? null : counts.reduce((sum, count) => sum + count, 0)
}

describe('the campaign detail functions (0024)', () => {
  const { sql } = useTransactionalClient()

  const asReader = () => sql('SET LOCAL ROLE authenticated')
  const asAnon = () => sql('SET LOCAL ROLE anon')
  const asService = () => sql('RESET ROLE')
  /** Runs statements as the service, then goes back to being a reader. */
  const asServiceDo = async (run: () => Promise<unknown>): Promise<void> => {
    await asService()
    await run()
    await asReader()
  }

  // Both are called the way the frontend calls them: by the argument's name.
  const detailOrNull = async (id: string | null): Promise<Detail | null> =>
    at(
      await sql<{ doc: Detail | null }>(
        'SELECT analytics.get_campaign(p_campaign_id => $1) AS doc',
        [id],
      ),
    ).doc
  const dailyOrNull = async (id: string | null): Promise<Daily | null> =>
    at(
      await sql<{ doc: Daily | null }>(
        'SELECT analytics.campaign_daily(p_campaign_id => $1) AS doc',
        [id],
      ),
    ).doc
  const detail = async (id: string): Promise<Detail> => {
    const doc = await detailOrNull(id)
    if (!doc) throw new Error(`no campaign ${id}`)
    return doc
  }
  const daily = async (id: string): Promise<Daily> => {
    const doc = await dailyOrNull(id)
    if (!doc) throw new Error(`no campaign ${id}`)
    return doc
  }
  const sourceOf = async (id: string, source: string): Promise<SourceEntry> => {
    const entry = (await detail(id)).sources.find((s) => s.source === source)
    if (!entry) throw new Error(`campaign ${id} has no source ${source}`)
    return entry
  }
  const daysOf = async (id: string, source: string): Promise<Day[]> => {
    const entry = (await daily(id)).sources.find((s) => s.source === source)
    if (!entry) throw new Error(`campaign ${id} has no source ${source}`)
    return entry.days
  }
  /** A value of get_campaign as the JSON text the function wrote, to see its decimals. */
  const rawOf = async (id: string, path: string): Promise<string | null> =>
    at(
      await sql<{ value: string | null }>(
        'SELECT analytics.get_campaign($1) #>> $2::text[] AS value',
        [id, `{${path}}`],
      ),
    ).value
  /** The campaign's row of the list, as the list page gets it. */
  const listed = async (id: string): Promise<Record<string, unknown>> => {
    const [row] = await sql<{ listed: Record<string, unknown> }>(
      `SELECT r AS listed
         FROM jsonb_array_elements(analytics.list_campaigns(p_limit => 100)->'rows') AS r
        WHERE r->>'id' = $1`,
      [id],
    )
    if (!row) throw new Error(`campaign ${id} is not in the list`)
    return row.listed
  }

  beforeEach(async () => {
    await sql('DELETE FROM app.campaign')
    await sql(
      `INSERT INTO app.company (id, name) VALUES ($1, 'cdf Agency One'), ($2, 'cdf Brand Co')`,
      [AGENCY, BRAND],
    )
    await sql(
      `INSERT INTO app.campaign
         (id, company_id, client_company_id, client_type, name, status, primary_source, languages,
          starts_on, ends_on, price, currency, amount, amount_currency,
          manager_external_id, manager_name, industry, industry_source, country, owner_name,
          created_at, updated_at)
       VALUES
         ($1, $5, $6,   'indirect', 'cdf Main',     'active',   'zeus', '{de,fr}',
          '2026-03-01', '2026-03-31', 12.5, 'CHF', 100,  'CHF',
          'cdf-manager-1', 'Mia Keller', 'Retail', 'map', 'Switzerland', 'Olga Owner',
          '2026-01-01T10:00:00Z', '2026-01-11T10:00:00Z'),
         ($2, $5, NULL, NULL,       'cdf Unlinked', 'active',   'nexd', '{de}',
          '2026-09-01', NULL,         20,   'CHF', 1000, 'EUR',
          NULL, NULL, NULL, NULL, NULL, NULL,
          '2026-01-02T10:00:00Z', '2026-01-12T10:00:00Z'),
         ($3, $6, $6,   'direct',   'cdf Archived', 'archived', 'nexd', '{}',
          NULL,         '2026-04-30', NULL, NULL,  NULL, NULL,
          NULL, NULL, 'Automotive', 'manual', 'Germany', NULL,
          '2026-01-03T10:00:00Z', '2026-01-13T10:00:00Z'),
         ($4, $5, NULL, NULL,       'cdf Silent',   'draft',    'zeus', '{de}',
          NULL,         NULL,         10,   'CHF', 0,    'CHF',
          NULL, NULL, NULL, NULL, NULL, 'anna Berg',
          '2026-01-04T10:00:00Z', '2026-01-14T10:00:00Z')`,
      [D1, D2, D3, D4, AGENCY, BRAND],
    )
    // D1 has two links to Zeus (one per language) and one to NEXD; D2 has none; D4's NEXD link is
    // switched off. D2 is not in this statement, so here $2 is D3 and $3 is D4.
    await sql(
      `INSERT INTO external.campaign_link (campaign_id, source_id, credential_id, language, enabled)
       VALUES
         ($1, 'zeus', $5, 'de', true), ($1, 'zeus', $5, 'fr', true), ($1, 'nexd', $4, 'de', true),
         ($2, 'nexd', $4, 'de', true), ($2, 'zeus', $5, 'de', true),
         ($3, 'zeus', $5, 'de', true), ($3, 'nexd', $4, 'de', false)`,
      [D1, D3, D4, NEXD_CREDENTIAL, ZEUS_CREDENTIAL],
    )
    await sql(
      `INSERT INTO analytics.advanced_analytics
         (campaign_id, source, language, campaign_tag, events_date,
          impressions, in_view, game_started, data_source)
       VALUES
         ($1, 'zeus',  'de', 'b', '2026-03-02',   700,   600,     4, 'sync'),
         ($1, 'zeus',  'de', 'a', '2026-03-01',  1000,  1000,    50, 'sync'),
         ($1, 'zeus',  'fr', 'a', '2026-03-01',   500,   450,    10, 'sync'),
         ($1, 'nexd',  'de', '',  '2026-03-01', 99999, 99998, 99997, 'sync'),
         ($1, 'brame', '',   '',  '2026-03-01', 55555, 55555, 55555, 'live'),
         ($2, 'nexd',  'de', '',  '2026-09-01',     0,     0,     0, 'sync'),
         ($3, 'nexd',  'de', 'x', '2026-04-01',  5000,  NULL,   250, 'sync')`,
      [D1, D2, D3],
    )
    await sql(
      `INSERT INTO analytics.cta (campaign_id, cta_id, name, is_internal_event) VALUES
         ($1, 'go', 'Go', false), ($1, 'swipe', 'Swipe', true),
         ($2, 'clickthrough', 'Click', false)`,
      [D1, D2],
    )
    await sql(
      `INSERT INTO analytics.cta_clicks
         (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
       VALUES
         ($1, 'zeus', 'de', 'a', 'go',           '2026-03-01',   30, 'sync'),
         ($1, 'zeus', 'de', 'b', 'go',           '2026-03-02',    3, 'sync'),
         ($1, 'zeus', 'de', 'a', 'swipe',        '2026-03-01',  500, 'sync'),
         ($1, 'zeus', 'de', 'a', 'go',           '2026-03-03',    7, 'sync'),
         ($1, 'zeus', 'de', 'a', 'swipe',        '2026-03-05',    9, 'sync'),
         ($1, 'nexd', 'de', '',  'go',           '2026-03-01', 7777, 'sync'),
         ($2, 'nexd', 'de', '',  'clickthrough', '2026-09-01',    0, 'sync')`,
      [D1, D2],
    )
    await sql(
      `INSERT INTO analytics.device_daily
         (campaign_id, source, language, campaign_tag, device_type, events_date,
          impressions, in_view, clicks)
       VALUES
         ($1, 'zeus', 'de', '',  'desktop', '2026-03-01',  100,   80,    2),
         ($1, 'zeus', 'de', '',  'mobile',  '2026-03-01',  120,  100,    3),
         ($1, 'zeus', 'de', '',  'tablet',  '2026-03-01',   60,   50,    1),
         ($1, 'zeus', 'de', '',  'unknown', '2026-03-01',   20,   10,    0),
         ($1, 'zeus', 'fr', 'a', 'mobile',  '2026-03-01',   30,   20,    1),
         ($1, 'zeus', 'de', 'a', 'desktop', '2026-03-04',   40,   30,    1),
         ($1, 'zeus', 'de', 'a', 'mobile',  '2026-03-04',   50,   45,    2),
         ($1, 'nexd', 'de', '',  'desktop', '2026-03-01', 9999, NULL, NULL),
         -- $2 is D3 here: D2 has no device row.
         ($2, 'nexd', 'de', 'x', 'desktop', '2026-04-01',  300, NULL, NULL),
         ($2, 'nexd', 'de', 'x', 'unknown', '2026-04-01',  100, NULL, NULL)`,
      [D1, D3],
    )
    await asReader()
  })

  /** D1's Zeus numbers: its primary source. */
  const D1_ZEUS: SourceEntry = {
    source: 'zeus',
    is_primary: true,
    first_day: '2026-03-01',
    last_day: '2026-03-02',
    impressions: 2200,
    viewable_impressions: 2050,
    engagements: 64,
    clicks: 40,
    engagement_rate: 0.0291,
    ctr: 0.0182,
    viewability: 0.9318,
    devices: [
      {
        device: 'mobile',
        impressions: 260,
        viewable_impressions: 215,
        clicks: 7,
        share: 0.619,
        viewability: 0.8269,
        ctr: 0.0269,
      },
      {
        device: 'desktop',
        impressions: 140,
        viewable_impressions: 110,
        clicks: 3,
        share: 0.3333,
        viewability: 0.7857,
        ctr: 0.0214,
      },
    ],
  }
  /** D1's NEXD numbers: the other platform, which measures a device's impressions only. */
  const D1_NEXD: SourceEntry = {
    source: 'nexd',
    is_primary: false,
    first_day: '2026-03-01',
    last_day: '2026-03-01',
    impressions: 99999,
    viewable_impressions: 99998,
    engagements: 99997,
    clicks: 7777,
    engagement_rate: 1,
    ctr: 0.0778,
    viewability: 1,
    devices: [
      {
        device: 'mobile',
        impressions: null,
        viewable_impressions: null,
        clicks: null,
        share: null,
        viewability: null,
        ctr: null,
      },
      {
        device: 'desktop',
        impressions: 9999,
        viewable_impressions: null,
        clicks: null,
        share: 1,
        viewability: null,
        ctr: null,
      },
    ],
  }

  describe('access', () => {
    it('lets a logged-in reader call both', async () => {
      expect((await detail(D1)).campaign.id).toBe(D1)
      expect((await daily(D1)).sources).toHaveLength(2)
    })

    it('refuses the browser key before a login', async () => {
      await asAnon()
      expect(await sqlstateOf(() => detailOrNull(D1))).toBe(DENIED)
      expect(await sqlstateOf(() => dailyOrNull(D1))).toBe(DENIED)
      // Not found is refused like found: an id cannot be probed without a login.
      expect(await sqlstateOf(() => detailOrNull(NOBODY))).toBe(DENIED)
    })

    it.each(PUBLIC_FUNCTIONS)(
      'grants EXECUTE on %s to authenticated only, not to PUBLIC',
      async (signature) => {
        const [row] = await sql<{ reader: boolean; anon: boolean; everyone: boolean }>(
          `SELECT has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS reader,
                  has_function_privilege('anon', $1::regprocedure, 'EXECUTE') AS anon,
                  has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS everyone`,
          [signature],
        )
        expect(row).toEqual({ reader: true, anon: false, everyone: false })
      },
    )

    it.each(PUBLIC_FUNCTIONS)(
      'runs %s as its owner with an empty search path, reading no clock',
      async (signature) => {
        const [row] = await sql<{
          definer: boolean
          config: string[] | null
          volatility: string
          body: string
        }>(
          `SELECT prosecdef AS definer, proconfig AS config, provolatile AS volatility,
                  prosrc AS body
             FROM pg_proc WHERE oid = $1::regprocedure`,
          [signature],
        )
        expect(row).toMatchObject({ definer: true, config: ['search_path=""'], volatility: 's' })
        expect(row?.body).not.toMatch(/now\s*\(|current_date|current_timestamp|clock_timestamp/i)
      },
    )

    it.each(PUBLIC_FUNCTIONS)(
      'takes one argument on %s, a uuid named p_campaign_id, and answers jsonb',
      async (signature) => {
        const [row] = await sql<{ names: string[]; arguments: number; returns: string }>(
          `SELECT proargnames AS names, pronargs::int AS arguments,
                  prorettype::regtype::text AS returns
             FROM pg_proc WHERE oid = $1::regprocedure`,
          [signature],
        )
        expect(row).toEqual({ names: ['p_campaign_id'], arguments: 1, returns: 'jsonb' })
      },
    )

    it.each(PRIVATE_FUNCTIONS)(
      'keeps the helper %s from every reader, and from running as its owner',
      async (signature) => {
        const [row] = await sql<{
          reader: boolean
          anon: boolean
          everyone: boolean
          definer: boolean
          config: string[] | null
          body: string
        }>(
          `SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE') AS reader,
                  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
                  has_function_privilege('public', p.oid, 'EXECUTE') AS everyone,
                  p.prosecdef AS definer, p.proconfig AS config, p.prosrc AS body
             FROM pg_proc p WHERE p.oid = $1::regprocedure`,
          [signature],
        )
        expect(row).toMatchObject({
          reader: false,
          anon: false,
          everyone: false,
          definer: false,
          config: ['search_path=""'],
        })
        expect(row?.body).not.toMatch(/now\s*\(|current_date|current_timestamp|clock_timestamp/i)
      },
    )

    // campaign_creatives, campaign_creative_daily and their helper campaign_creative_days are
    // 0027's, and listed in campaign-creative-functions.test.ts; campaign_form_options is 0030's, in
    // custom-campaign-functions.test.ts. Any other campaign_ function must be in a list above.
    it('lists every function this migration added to the schema: none is left open by accident', async () => {
      await asService()
      const rows = await sql<{ signature: string }>(
        `SELECT p.oid::regprocedure::text AS signature
           FROM pg_proc p
          WHERE p.pronamespace = 'analytics'::regnamespace
            AND (p.proname = 'get_campaign' OR p.proname LIKE 'campaign\\_%')
            AND p.proname NOT LIKE 'campaign\\_creative%'
            AND p.proname <> 'campaign_form_options'`,
      )
      expect(rows.map((row) => row.signature).sort()).toEqual(
        [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].sort(),
      )
    })

    it('refuses a reader who calls the helper directly', async () => {
      expect(
        await sqlstateOf(() => sql('SELECT * FROM analytics.campaign_source_days($1)', [D1])),
      ).toBe(DENIED)
    })

    it('still gives a reader nothing of app.company, the amount or the other closed columns themselves', async () => {
      expect(await sqlstateOf(() => sql('SELECT name FROM app.company'))).toBe(DENIED)
      for (const column of ['amount', 'amount_currency', 'country', 'owner_name', 'client_type']) {
        expect(await sqlstateOf(() => sql(`SELECT ${column} FROM app.campaign`)), column).toBe(
          DENIED,
        )
      }
    })

    it('returns of app.campaign only columns a reader may select anyway, but for the approved seven', async () => {
      const rows = await sql<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'app' AND table_name = 'campaign'
            AND has_column_privilege('authenticated', 'app.campaign', column_name, 'SELECT')`,
      )
      const readable = new Set(rows.map((row) => row.column_name))
      // The record: what comes from app.campaign as stored. The names, the platforms and the
      // numbers come from other tables; client_id is the column client_company_id (0021).
      const record = [
        'id',
        'company_id',
        'name',
        'status',
        'primary_source',
        'languages',
        'starts_on',
        'ends_on',
        'price',
        'currency',
        'manager_name',
        'industry',
        'industry_source',
        'created_at',
        'updated_at',
      ]
      for (const key of record) expect(readable.has(key), key).toBe(true)
      // 0018 lets the country and the owner out, 0021 the client, 0024 the amount, 0031 that a
      // person made the campaign: approved, and their grants stay closed.
      const approved = [
        'country',
        'owner_name',
        'client_company_id',
        'client_type',
        'is_custom',
        ...AMOUNT_KEYS,
      ]
      for (const key of approved) expect(readable.has(key), key).toBe(false)
    })
  })

  describe('not found', () => {
    it('answers NULL for an id that names no campaign: not an error, not an empty object', async () => {
      expect(await detailOrNull(NOBODY)).toBeNull()
      expect(await dailyOrNull(NOBODY)).toBeNull()
    })

    it('answers NULL for NULL', async () => {
      expect(await detailOrNull(null)).toBeNull()
      expect(await dailyOrNull(null)).toBeNull()
      const [row] = await sql<{ one: boolean; other: boolean }>(
        `SELECT analytics.get_campaign(NULL) IS NULL AS one,
                analytics.campaign_daily(NULL) IS NULL AS other`,
      )
      expect(row).toEqual({ one: true, other: true })
    })

    it('answers NULL as SQL NULL, not as the JSON null', async () => {
      const [row] = await sql<{ one: boolean; other: boolean }>(
        `SELECT analytics.get_campaign($1) IS NULL AS one,
                analytics.campaign_daily($1) IS NULL AS other`,
        [NOBODY],
      )
      expect(row).toEqual({ one: true, other: true })
    })

    it('refuses an id that is no uuid, as the type does', async () => {
      expect(await sqlstateOf(() => detailOrNull('not-an-id'))).toBe('22P02')
      expect(await sqlstateOf(() => dailyOrNull('not-an-id'))).toBe('22P02')
    })

    it('returns an archived campaign like any other', async () => {
      const doc = await detail(D3)
      expect(doc.campaign).toMatchObject({ id: D3, status: 'archived', name: 'cdf Archived' })
      expect(doc.sources.map((s) => s.source)).toEqual(['nexd', 'zeus'])
      expect(await daysOf(D3, 'nexd')).toHaveLength(1)
    })
  })

  describe('analytics.get_campaign', () => {
    describe('shape', () => {
      it.each(EVERY_CAMPAIGN)('has exactly the listed keys at every level for %s', async (id) => {
        const doc = await detail(id)
        expect(Object.keys(doc).sort()).toEqual(['campaign', 'sources', 'tracking'])
        expect(Object.keys(doc.campaign).sort()).toEqual(CAMPAIGN_KEYS)
        expect(doc.sources.length).toBeGreaterThan(0)
        for (const source of doc.sources) {
          expect(Object.keys(source).sort()).toEqual(SOURCE_KEYS)
          expect([0, 2]).toContain(source.devices.length)
          for (const device of source.devices)
            expect(Object.keys(device).sort()).toEqual(DEVICE_KEYS)
        }
      })

      it('has 41 campaign keys: the list’s 39 and the two of the amount', async () => {
        const fromList = Object.keys(await listed(D1))
        const fromDetail = Object.keys((await detail(D1)).campaign)
        expect(fromList).toHaveLength(39)
        expect(fromDetail).toHaveLength(41)
        expect(fromDetail.filter((key) => !fromList.includes(key)).sort()).toEqual(AMOUNT_KEYS)
        expect(fromList.filter((key) => !fromDetail.includes(key))).toEqual([])
      })
    })

    describe('campaign: the list’s row', () => {
      const compared = async (id: string) =>
        at(
          await sql<{
            detail: Record<string, unknown>
            listed: Record<string, unknown>
            same: boolean
            same_text: boolean
          }>(
            `SELECT d.doc AS detail, l.r AS listed, d.doc = l.r AS same,
                    d.doc::text = l.r::text AS same_text
               FROM (SELECT (analytics.get_campaign($1)->'campaign') - 'amount' - 'amount_currency'
                              AS doc) d,
                    (SELECT r
                       FROM jsonb_array_elements(
                              analytics.list_campaigns(p_limit => 100, p_from => NULL, p_to => NULL)
                              ->'rows') AS r
                      WHERE r->>'id' = $2) l`,
            [id, id],
          ),
        )

      it.each(EVERY_CAMPAIGN)(
        'equals the row of %s in list_campaigns key by key, without the two amount keys',
        async (id) => {
          const row = await compared(id)
          expect(Object.keys(row.listed).sort()).toEqual([...LIST_ROW_KEYS].sort())
          expect(row.detail).toEqual(row.listed)
          for (const key of LIST_ROW_KEYS) expect(row.detail[key], key).toEqual(row.listed[key])
          // The same JSON, to the decimals a number is written with.
          expect(row).toMatchObject({ same: true, same_text: true })
        },
      )

      it('still equals it when the primary source changes', async () => {
        await asServiceDo(() =>
          sql(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [D1]),
        )
        const row = await compared(D1)
        expect(row.detail).toEqual(row.listed)
        expect(row).toMatchObject({ same: true, same_text: true })
        expect(row.detail).toMatchObject({ primary_source: 'nexd', impressions: 99999 })
      })

      it('still equals it for a campaign that got a number in every position', async () => {
        // D4 has nothing; give it rows that round half way and a device split with an unknown.
        await asServiceDo(async () => {
          await sql(
            `INSERT INTO analytics.advanced_analytics
               (campaign_id, source, language, campaign_tag, events_date, impressions, in_view, game_started, data_source)
             VALUES ($1, 'zeus', 'de', '', '2026-05-01', 32, 3, 1, 'sync')`,
            [D4],
          )
          await sql(
            `INSERT INTO analytics.device_daily
               (campaign_id, source, language, campaign_tag, device_type, events_date, impressions)
             VALUES ($1, 'zeus', 'de', '', 'tablet', '2026-05-01', 1),
                    ($1, 'zeus', 'de', '', 'unknown', '2026-05-01', 31)`,
            [D4],
          )
          await sql(`UPDATE app.campaign SET amount = 1.28 WHERE id = $1`, [D4])
          await sql(
            `INSERT INTO analytics.utm_daily (campaign_id, events_date, utm_source, visits, conversions)
             VALUES ($1, '2026-05-01', 'a', 40, 2), ($1, '2026-05-03', 'b', 2, 0)`,
            [D4],
          )
        })
        const row = await compared(D4)
        expect(row.detail).toEqual(row.listed)
        expect(row).toMatchObject({ same: true, same_text: true })
        // 1.28 CHF at 10 CHF a thousand = 128 planned; 32 of 128.
        expect(row.detail).toMatchObject({
          viewability: 0.0938,
          mobile_impressions: 1,
          mobile_share: 0.0313,
          desktop_impressions: null,
          planned_impressions: 128,
          delivery: 0.25,
          visits: 42,
          conversions: 2,
        })
      })

      it('carries the record, the names and the numbers of the primary source', async () => {
        expect((await detail(D1)).campaign).toEqual({
          id: D1,
          company_id: AGENCY,
          company_name: 'cdf Agency One',
          client_id: BRAND,
          client_name: 'cdf Brand Co',
          client_type: 'indirect',
          name: 'cdf Main',
          status: 'active',
          primary_source: 'zeus',
          sources: ['nexd', 'zeus'],
          languages: ['de', 'fr'],
          starts_on: '2026-03-01',
          ends_on: '2026-03-31',
          price: 12.5,
          currency: 'CHF',
          manager_name: 'Mia Keller',
          industry: 'Retail',
          industry_source: 'map',
          created_at: '2026-01-01T10:00:00+00:00',
          updated_at: '2026-01-11T10:00:00+00:00',
          country: 'Switzerland',
          owner_name: 'Olga Owner',
          impressions: 2200,
          viewable_impressions: 2050,
          engagements: 64,
          clicks: 40,
          engagement_rate: 0.0291,
          ctr: 0.0182,
          viewability: 0.9318,
          desktop_impressions: 140,
          mobile_impressions: 260,
          desktop_share: 0.3333,
          mobile_share: 0.619,
          planned_impressions: 8000,
          delivered_impressions: 2200,
          delivery: 0.275,
          is_custom: false,
          visits: null,
          conversions: null,
          amount: 100,
          amount_currency: 'CHF',
        })
      })

      it('keeps what is not known null, and a campaign without a link without platforms', async () => {
        expect((await detail(D2)).campaign).toMatchObject({
          client_id: null,
          client_name: null,
          client_type: null,
          sources: [],
          ends_on: null,
          manager_name: null,
          industry: null,
          country: null,
          owner_name: null,
        })
      })
    })

    describe('the amount', () => {
      it('is handed out as stored, with its currency', async () => {
        await asServiceDo(() =>
          sql(`UPDATE app.campaign SET amount = 98765.43 WHERE id = $1`, [D1]),
        )
        expect((await detail(D1)).campaign).toMatchObject({
          amount: 98765.43,
          amount_currency: 'CHF',
          // 98765.43 CHF at 12.5 CHF a thousand.
          planned_impressions: 7901234,
        })
        // A JSON number, with the cents the column keeps.
        const [row] = await sql<{ kind: string; text: string }>(
          `SELECT jsonb_typeof(analytics.get_campaign($1) #> '{campaign,amount}') AS kind,
                  analytics.get_campaign($1) #>> '{campaign,amount}' AS text`,
          [D1],
        )
        expect(row).toEqual({ kind: 'number', text: '98765.43' })
      })

      it('is null with its currency when it is not known: never 0', async () => {
        const { campaign } = await detail(D3)
        expect(campaign.amount).toBeNull()
        expect(campaign.amount_currency).toBeNull()
      })

      it('is 0 when the CRM says 0: never null', async () => {
        expect((await detail(D4)).campaign).toMatchObject({
          amount: 0,
          amount_currency: 'CHF',
          planned_impressions: 0,
          delivery: null,
        })
      })

      it('is unchanged when its currency is not the price’s: only the planned impressions are null', async () => {
        expect((await detail(D2)).campaign).toMatchObject({
          amount: 1000,
          amount_currency: 'EUR',
          price: 20,
          currency: 'CHF',
          planned_impressions: null,
          delivery: null,
        })
      })

      it.each(EVERY_CAMPAIGN)('comes with a currency or not at all for %s', async (id) => {
        const { campaign } = await detail(id)
        expect(campaign.amount === null).toBe(campaign.amount_currency === null)
      })

      it('leaves through get_campaign only: not the daily answer, not the list', async () => {
        await asServiceDo(() =>
          sql(`UPDATE app.campaign SET amount = 98765.43, amount_currency = 'XAU' WHERE id = $1`, [
            D1,
          ]),
        )
        expect(JSON.stringify(await detail(D1))).toContain('98765.43')
        for (const answer of [await daily(D1), await listed(D1)]) {
          const text = JSON.stringify(answer)
          for (const closed of ['98765.43', 'XAU', '"amount"', 'amount_currency']) {
            expect(text, closed).not.toContain(closed)
          }
        }
      })

      it('brings no other column of app.campaign with it, closed or readable', async () => {
        // deal_type, creative_types and external_modified_at are closed to a reader. The other
        // five are columns a reader may select (0010): the functions do not return them either.
        await asServiceDo(() =>
          sql(
            `UPDATE app.campaign
                SET deal_type = 'Closed Deal Type', creative_types = '{Closed Creative}',
                    manager_external_id = 'cdf-closed-manager',
                    external_modified_at = '2026-02-09T00:00:00Z',
                    external_system = 'salesforce', external_id = '006CLOSEDREF000024',
                    legacy_campaign_id = 'cdf-closed-legacy', timezone = 'Asia/Closedland'
              WHERE id = $1`,
            [D1],
          ),
        )
        const text = JSON.stringify([await detail(D1), await daily(D1)])
        for (const unreturned of [
          'Closed Deal Type',
          'Closed Creative',
          'cdf-closed-manager',
          '2026-02-09',
          '006CLOSEDREF000024',
          'cdf-closed-legacy',
          'Asia/Closedland',
          'deal_type',
          'creative_types',
          'manager_external_id',
          'external_modified_at',
        ]) {
          expect(text, unreturned).not.toContain(unreturned)
        }
      })
    })

    describe('sources', () => {
      it('lists the primary source first, then the others by id, each once', async () => {
        // D1 has two links to Zeus; D3's primary is the alphabetically first.
        expect((await detail(D1)).sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['zeus', true],
          ['nexd', false],
        ])
        expect((await detail(D3)).sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['nexd', true],
          ['zeus', false],
        ])
      })

      it('lists the primary source without a link, and a link that is switched off', async () => {
        expect((await detail(D2)).sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['nexd', true],
        ])
        expect((await detail(D4)).sources).toEqual([
          nothingFrom('zeus', true),
          nothingFrom('nexd', false),
        ])
      })

      it('does not list a source the campaign has rows of and no link to', async () => {
        // D1 has rows of `brame`: neither linked nor the headline.
        expect((await detail(D1)).sources.map((s) => s.source)).not.toContain('brame')
        expect((await daily(D1)).sources.map((s) => s.source)).not.toContain('brame')
      })

      it('adds up one source over days, languages and tags, and never the other platform', async () => {
        const doc = await detail(D1)
        expect(doc.sources).toEqual([D1_ZEUS, D1_NEXD])
      })

      it('gives a linked source without rows every number and both days null, and no devices', async () => {
        expect(await sourceOf(D3, 'zeus')).toEqual(nothingFrom('zeus', false))
      })

      it('follows the primary source when it changes', async () => {
        await asServiceDo(() =>
          sql(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [D1]),
        )
        const doc = await detail(D1)
        // The numbers of each source are what they were: only the order and the flag moved.
        expect(doc.sources).toEqual([
          { ...D1_NEXD, is_primary: true },
          { ...D1_ZEUS, is_primary: false },
        ])
        expect(doc.campaign).toMatchObject({
          primary_source: 'nexd',
          impressions: 99999,
          clicks: 7777,
          desktop_impressions: 9999,
          mobile_impressions: null,
        })
        expect((await daily(D1)).sources.map((s) => s.source)).toEqual(['nexd', 'zeus'])
      })

      it('lists a primary source that is neither platform, alone when nothing is linked', async () => {
        await asServiceDo(async () => {
          await sql(`UPDATE app.campaign SET primary_source = 'brame' WHERE id = $1`, [D1])
          await sql(`UPDATE app.campaign SET primary_source = 'zeus' WHERE id = $1`, [D2])
        })
        expect((await detail(D1)).sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['brame', true],
          ['nexd', false],
          ['zeus', false],
        ])
        expect((await sourceOf(D1, 'brame')).impressions).toBe(55555)
        // D2's rows are NEXD's, which it is no longer about: nothing of them is carried over.
        expect((await detail(D2)).sources).toEqual([nothingFrom('zeus', true)])
      })

      it.each(EVERY_CAMPAIGN)(
        'gives the primary source’s entry of %s the numbers of `campaign`',
        async (id) => {
          const { campaign, sources } = await detail(id)
          const primary = at(sources)
          expect(primary.is_primary).toBe(true)
          expect(sources.filter((s) => s.is_primary)).toHaveLength(1)
          expect(primary.source).toBe(campaign.primary_source)
          for (const key of SOURCE_NUMBER_KEYS) expect(primary[key], key).toBe(campaign[key])
          expect(primary.impressions).toBe(campaign.delivered_impressions)
          const [mobile, desktop] = primary.devices
          expect(mobile?.impressions ?? null).toBe(campaign.mobile_impressions)
          expect(mobile?.share ?? null).toBe(campaign.mobile_share)
          expect(desktop?.impressions ?? null).toBe(campaign.desktop_impressions)
          expect(desktop?.share ?? null).toBe(campaign.desktop_share)
        },
      )
    })

    describe('first and last day', () => {
      it('are the first and last day with a row in advanced_analytics: not a day of clicks or devices alone', async () => {
        // Zeus has a click on 03-03, devices on 03-04 and an internal event on 03-05.
        expect(await sourceOf(D1, 'zeus')).toMatchObject({
          first_day: '2026-03-01',
          last_day: '2026-03-02',
        })
      })

      it('are the same day for one day of rows, zeros included', async () => {
        expect(await sourceOf(D2, 'nexd')).toMatchObject({
          first_day: '2026-09-01',
          last_day: '2026-09-01',
        })
      })

      it('are each source’s own', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.advanced_analytics
               (campaign_id, source, language, campaign_tag, events_date, impressions, data_source)
             VALUES ($1, 'nexd', 'de', '', '2026-02-20', 1, 'sync'),
                    ($1, 'nexd', 'de', '', '2026-03-09', 1, 'sync')`,
            [D1],
          ),
        )
        expect(await sourceOf(D1, 'nexd')).toMatchObject({
          first_day: '2026-02-20',
          last_day: '2026-03-09',
        })
        expect(await sourceOf(D1, 'zeus')).toMatchObject({
          first_day: '2026-03-01',
          last_day: '2026-03-02',
        })
      })

      it('are null for a source that has devices or clicks and no delivery row', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.device_daily
               (campaign_id, source, language, campaign_tag, device_type, events_date, impressions)
             VALUES ($1, 'zeus', 'de', '', 'mobile', '2026-05-01', 5)`,
            [D4],
          ),
        )
        const zeus = await sourceOf(D4, 'zeus')
        expect(zeus).toMatchObject({ first_day: null, last_day: null, impressions: null })
        expect(zeus.devices).toHaveLength(2)
      })
    })

    describe('null and zero', () => {
      it('keeps a metric the source does not measure null, beside the ones it does', async () => {
        expect(await sourceOf(D3, 'nexd')).toMatchObject({
          impressions: 5000,
          viewable_impressions: null,
          engagements: 250,
          clicks: null,
          engagement_rate: 0.05,
          ctr: null,
          viewability: null,
        })
      })

      it('keeps measured zeros 0, with no rate over them: never 0 and never an error', async () => {
        expect(await sourceOf(D2, 'nexd')).toEqual({
          source: 'nexd',
          is_primary: true,
          first_day: '2026-09-01',
          last_day: '2026-09-01',
          impressions: 0,
          viewable_impressions: 0,
          engagements: 0,
          clicks: 0,
          engagement_rate: null,
          ctr: null,
          viewability: null,
          devices: [],
        })
      })

      it('gives no rate when the impressions are not measured, beside what is', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.advanced_analytics
               (campaign_id, source, language, campaign_tag, events_date, impressions, in_view, game_started, data_source)
             VALUES ($1, 'zeus', 'de', '', '2026-05-01', NULL, NULL, 5, 'sync')`,
            [D4],
          ),
        )
        expect(await sourceOf(D4, 'zeus')).toMatchObject({
          first_day: '2026-05-01',
          impressions: null,
          engagements: 5,
          engagement_rate: null,
        })
      })

      it('never clamps a rate above 1', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.advanced_analytics
               (campaign_id, source, language, campaign_tag, events_date, impressions, in_view, game_started, data_source)
             VALUES ($1, 'zeus', 'de', '', '2026-05-01', 100, 125, 300, 'sync')`,
            [D4],
          ),
        )
        expect(await sourceOf(D4, 'zeus')).toMatchObject({ viewability: 1.25, engagement_rate: 3 })
      })

      it('divides the sums, not the rows: 64 of 2200 is not the mean of 5%, 2% and 0.6%', async () => {
        expect((await sourceOf(D1, 'zeus')).engagement_rate).toBe(0.0291)
      })

      it('rounds once to 4 decimals, half away from zero', async () => {
        await asServiceDo(async () => {
          await sql(
            `INSERT INTO analytics.advanced_analytics
               (campaign_id, source, language, campaign_tag, events_date, impressions, in_view, game_started, data_source)
             VALUES ($1, 'zeus', 'de', '', '2026-05-01', 32, 3, 1, 'sync')`,
            [D4],
          )
          await sql(
            `INSERT INTO analytics.cta (campaign_id, cta_id, name) VALUES ($1, 'go', 'Go')`,
            [D4],
          )
          await sql(
            `INSERT INTO analytics.cta_clicks
               (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
             VALUES ($1, 'zeus', 'de', '', 'go', '2026-05-01', 1, 'sync')`,
            [D4],
          )
          await sql(
            `INSERT INTO analytics.device_daily
               (campaign_id, source, language, campaign_tag, device_type, events_date,
                impressions, in_view, clicks)
             VALUES ($1, 'zeus', 'de', '', 'mobile',  '2026-05-01',  32,  3,  1),
                    ($1, 'zeus', 'de', '', 'desktop', '2026-05-01', 992, 93, 31)`,
            [D4],
          )
        })
        // 1/32 = 0.03125 and 3/32 = 0.09375: exactly half way, so up.
        expect(await rawOf(D4, 'sources,0,engagement_rate')).toBe('0.0313')
        expect(await rawOf(D4, 'sources,0,ctr')).toBe('0.0313')
        expect(await rawOf(D4, 'sources,0,viewability')).toBe('0.0938')
        // Devices: 32 and 992 of 1024, 3 of 32 and 93 of 992 in view, 1 of 32 and 31 of 992 clicked.
        expect(await rawOf(D4, 'sources,0,devices,0,share')).toBe('0.0313')
        expect(await rawOf(D4, 'sources,0,devices,0,viewability')).toBe('0.0938')
        expect(await rawOf(D4, 'sources,0,devices,0,ctr')).toBe('0.0313')
        expect(await rawOf(D4, 'sources,0,devices,1,share')).toBe('0.9688')
        expect(await rawOf(D4, 'sources,0,devices,1,viewability')).toBe('0.0938')
        expect(await rawOf(D4, 'sources,0,devices,1,ctr')).toBe('0.0313')
        // 2050/2200 = 0.931818…, 64/2200 = 0.0290909…, 40/2200 = 0.0181818…
        expect(await rawOf(D1, 'sources,0,viewability')).toBe('0.9318')
        expect(await rawOf(D1, 'sources,0,engagement_rate')).toBe('0.0291')
        expect(await rawOf(D1, 'sources,0,ctr')).toBe('0.0182')
      })
    })

    describe('clicks', () => {
      it('never count an internal CTA event', async () => {
        // Zeus's swipe (internal) has 509 over two days; only the 40 of `go` count.
        expect((await sourceOf(D1, 'zeus')).clicks).toBe(40)
      })

      it('are null when only internal events were clicked', async () => {
        await asServiceDo(() =>
          sql(`DELETE FROM analytics.cta_clicks WHERE campaign_id = $1 AND cta_id = 'go'`, [D1]),
        )
        expect(await sourceOf(D1, 'zeus')).toMatchObject({ clicks: null, ctr: null })
        expect(await sourceOf(D1, 'nexd')).toMatchObject({ clicks: null, ctr: null })
      })

      it('count an event again once it is no longer internal', async () => {
        await asServiceDo(() =>
          sql(
            `UPDATE analytics.cta SET is_internal_event = false
              WHERE campaign_id = $1 AND cta_id = 'swipe'`,
            [D1],
          ),
        )
        expect((await sourceOf(D1, 'zeus')).clicks).toBe(549)
      })
    })

    describe('devices', () => {
      it('are mobile then desktop: a tablet counts as mobile, and unknown only in the whole a share divides', async () => {
        const { devices } = await sourceOf(D1, 'zeus')
        expect(devices.map((d) => d.device)).toEqual(['mobile', 'desktop'])
        expect(devices).toEqual(D1_ZEUS.devices)
        // 260 and 140 of 420: the 20 nobody could place are in the whole, so the two leave a rest.
        const shares = devices.map((d) => d.share ?? 0)
        expect(at(shares, 0) + at(shares, 1)).toBeLessThan(1)
      })

      it('divide viewability and ctr by the device’s own impressions', async () => {
        const [mobile, desktop] = (await sourceOf(D1, 'zeus')).devices
        // 215 of 260 and 7 of 260; 110 of 140 and 3 of 140.
        expect(mobile).toMatchObject({ viewability: 0.8269, ctr: 0.0269 })
        expect(desktop).toMatchObject({ viewability: 0.7857, ctr: 0.0214 })
      })

      it('are [] without a device row of that source, whatever the other source has', async () => {
        expect((await sourceOf(D2, 'nexd')).devices).toEqual([])
        expect((await sourceOf(D3, 'zeus')).devices).toEqual([])
        await asServiceDo(() =>
          sql(`DELETE FROM analytics.device_daily WHERE campaign_id = $1 AND source = 'zeus'`, [
            D1,
          ]),
        )
        expect((await sourceOf(D1, 'zeus')).devices).toEqual([])
        expect((await sourceOf(D1, 'nexd')).devices).toHaveLength(2)
      })

      it('keep a count the platform does not measure per device null, and the rate built on it', async () => {
        expect((await sourceOf(D1, 'nexd')).devices).toEqual(D1_NEXD.devices)
      })

      it('leave a device the source sent no row for null, not 0, and still give both objects', async () => {
        // D3's NEXD has a desktop of 300 and an unknown of 100.
        expect((await sourceOf(D3, 'nexd')).devices).toEqual([
          {
            device: 'mobile',
            impressions: null,
            viewable_impressions: null,
            clicks: null,
            share: null,
            viewability: null,
            ctr: null,
          },
          {
            device: 'desktop',
            impressions: 300,
            viewable_impressions: null,
            clicks: null,
            share: 0.75,
            viewability: null,
            ctr: null,
          },
        ])
      })

      it('keep a measured 0 as 0, with no share and no rate of nothing', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.device_daily
               (campaign_id, source, language, campaign_tag, device_type, events_date,
                impressions, in_view, clicks)
             VALUES ($1, 'zeus', 'de', '', 'mobile',  '2026-05-01', 0, 0, 0),
                    ($1, 'zeus', 'de', '', 'desktop', '2026-05-01', 0, 0, 0)`,
            [D4],
          ),
        )
        const zero = { impressions: 0, viewable_impressions: 0, clicks: 0 }
        const none = { share: null, viewability: null, ctr: null }
        expect((await sourceOf(D4, 'zeus')).devices).toEqual([
          { device: 'mobile', ...zero, ...none },
          { device: 'desktop', ...zero, ...none },
        ])
      })

      it('give both objects, empty, when every device row is an unknown', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.device_daily
               (campaign_id, source, language, campaign_tag, device_type, events_date, impressions)
             VALUES ($1, 'zeus', 'de', '', 'unknown', '2026-05-01', 40)`,
            [D4],
          ),
        )
        const { devices } = await sourceOf(D4, 'zeus')
        expect(devices.map((d) => [d.device, d.impressions, d.share])).toEqual([
          ['mobile', null, null],
          ['desktop', null, null],
        ])
      })
    })
  })

  describe('analytics.campaign_daily', () => {
    describe('shape', () => {
      it.each(EVERY_CAMPAIGN)('has exactly the listed keys at every level for %s', async (id) => {
        const doc = await daily(id)
        expect(Object.keys(doc)).toEqual(['sources'])
        expect(doc.sources.length).toBeGreaterThan(0)
        for (const source of doc.sources) {
          expect(Object.keys(source).sort()).toEqual(['days', 'source'])
          expect(Array.isArray(source.days)).toBe(true)
          for (const day of source.days) expect(Object.keys(day).sort()).toEqual(DAY_KEYS)
        }
      })

      it('has no rate anywhere: counts only', async () => {
        expect(DAY_KEYS).toHaveLength(11)
        for (const id of EVERY_CAMPAIGN) {
          const text = JSON.stringify(await daily(id))
          for (const rate of ['rate', 'ctr', 'share', '"viewability"', 'delivery']) {
            expect(text, `${id} ${rate}`).not.toContain(rate)
          }
        }
      })

      it('writes a day as a date, without a time', async () => {
        for (const day of await daysOf(D1, 'zeus')) expect(day.day).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      })
    })

    describe('sources', () => {
      it.each(EVERY_CAMPAIGN)('are those of get_campaign for %s, in its order', async (id) => {
        expect((await daily(id)).sources.map((s) => s.source)).toEqual(
          (await detail(id)).sources.map((s) => s.source),
        )
      })

      it('give a source without a day an empty list, never null', async () => {
        expect(await daily(D4)).toEqual({
          sources: [
            { source: 'zeus', days: [] },
            { source: 'nexd', days: [] },
          ],
        })
        expect(await daysOf(D3, 'zeus')).toEqual([])
      })
    })

    describe('days', () => {
      it('are one object per day, whatever languages and creatives it is split into, ascending', async () => {
        // 03-01 is three delivery rows, three click rows and five device rows.
        expect(await daysOf(D1, 'zeus')).toEqual([
          {
            day: '2026-03-01',
            impressions: 1500,
            viewable_impressions: 1450,
            engagements: 60,
            clicks: 30,
            mobile_impressions: 210,
            desktop_impressions: 100,
            mobile_viewable_impressions: 170,
            desktop_viewable_impressions: 80,
            mobile_clicks: 5,
            desktop_clicks: 2,
          },
          {
            day: '2026-03-02',
            impressions: 700,
            viewable_impressions: 600,
            engagements: 4,
            clicks: 3,
            ...NO_DEVICE_COUNTS,
          },
          // Only in cta_clicks.
          { day: '2026-03-03', ...NO_DELIVERY_COUNTS, clicks: 7, ...NO_DEVICE_COUNTS },
          // Only in device_daily.
          {
            day: '2026-03-04',
            ...NO_DELIVERY_COUNTS,
            mobile_impressions: 50,
            desktop_impressions: 40,
            mobile_viewable_impressions: 45,
            desktop_viewable_impressions: 30,
            mobile_clicks: 2,
            desktop_clicks: 1,
          },
          // Only an internal event: a day on record, with no click.
          { day: '2026-03-05', ...NO_DELIVERY_COUNTS, ...NO_DEVICE_COUNTS },
        ])
      })

      it('are each source’s own: the other platform’s day is its own object, never added in', async () => {
        expect(await daysOf(D1, 'nexd')).toEqual([
          {
            day: '2026-03-01',
            impressions: 99999,
            viewable_impressions: 99998,
            engagements: 99997,
            clicks: 7777,
            ...NO_DEVICE_COUNTS,
            desktop_impressions: 9999,
          },
        ])
      })

      it('have no filler: a day without a row is absent', async () => {
        await asServiceDo(() =>
          sql(
            `INSERT INTO analytics.advanced_analytics
               (campaign_id, source, language, campaign_tag, events_date, impressions, data_source)
             VALUES ($1, 'zeus', 'de', '', '2026-03-20', 11, 'sync'),
                    ($1, 'zeus', 'de', '', '2026-02-10', 12, 'sync')`,
            [D1],
          ),
        )
        expect((await daysOf(D1, 'zeus')).map((day) => day.day)).toEqual([
          '2026-02-10',
          '2026-03-01',
          '2026-03-02',
          '2026-03-03',
          '2026-03-04',
          '2026-03-05',
          '2026-03-20',
        ])
      })

      it('keep a count with no row behind it null, and a measured 0 as 0', async () => {
        // D2: a day of zeros, no device row. D3: in_view not measured, no click row.
        expect(await daysOf(D2, 'nexd')).toEqual([
          {
            day: '2026-09-01',
            impressions: 0,
            viewable_impressions: 0,
            engagements: 0,
            clicks: 0,
            ...NO_DEVICE_COUNTS,
          },
        ])
        expect(await daysOf(D3, 'nexd')).toEqual([
          {
            day: '2026-04-01',
            impressions: 5000,
            viewable_impressions: null,
            engagements: 250,
            clicks: null,
            ...NO_DEVICE_COUNTS,
            desktop_impressions: 300,
          },
        ])
      })

      it('never count an internal CTA event', async () => {
        // 03-01 has 500 of the internal swipe beside the 30 of `go`.
        expect(at(await daysOf(D1, 'zeus')).clicks).toBe(30)
      })
    })

    describe('totals', () => {
      const addsUp = async (id: string): Promise<number> => {
        const { sources } = await detail(id)
        let compared = 0
        for (const source of sources) {
          const days = await daysOf(id, source.source)
          for (const key of DELIVERY_COUNT_KEYS) {
            expect(sumOf(days, key), `${source.source} ${key}`).toBe(source[key])
            compared += 1
          }
          const [mobile, desktop] = source.devices
          const devices: [DayCountKey, Count][] = [
            ['mobile_impressions', mobile?.impressions ?? null],
            ['desktop_impressions', desktop?.impressions ?? null],
            ['mobile_viewable_impressions', mobile?.viewable_impressions ?? null],
            ['desktop_viewable_impressions', desktop?.viewable_impressions ?? null],
            ['mobile_clicks', mobile?.clicks ?? null],
            ['desktop_clicks', desktop?.clicks ?? null],
          ]
          for (const [key, total] of devices) {
            expect(sumOf(days, key), `${source.source} ${key}`).toBe(total)
            compared += 1
          }
          // The days a source's first and last day span are the days with delivery.
          const delivered = days.filter((day) => day.impressions !== null)
          expect(delivered.at(0)?.day ?? null, `${source.source} first day`).toBe(source.first_day)
          expect(delivered.at(-1)?.day ?? null, `${source.source} last day`).toBe(source.last_day)
        }
        return compared
      }

      it.each(EVERY_CAMPAIGN)(
        'of each source of %s in get_campaign are what its days add up to',
        async (id) => {
          expect(await addsUp(id)).toBeGreaterThanOrEqual(10)
        },
      )

      it('still add up after the primary source changed', async () => {
        await asServiceDo(() =>
          sql(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [D1]),
        )
        expect(await addsUp(D1)).toBe(20)
      })
    })
  })
})
