import type { FastifyInstance } from 'fastify'
import { Client } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app.ts'
import type { Config } from '../../src/core/config.ts'
import { createDb, type Db } from '../../src/core/db.ts'
import type { HttpClient } from '../../src/core/http/HttpClient.ts'
import { createLogger } from '../../src/core/log.ts'
import { mailerFor } from '../../src/core/mail/mailer.ts'
import { createMemoryProvider } from '../../src/core/mail/providers/memory/provider.ts'
import { CustomCampaignError } from '../../src/modules/campaigns/errors.ts'
import { zeusPresetSchema, zeusSetup } from '../../src/modules/campaigns/presets.ts'
import { addPlatformIds, ensureCreativesForTypes } from '../../src/modules/campaigns/service.ts'
import { enqueueDueReports } from '../../src/modules/email-reports/scheduler.ts'
import type { IngestSummary } from '../../src/modules/salesforce/ingest.ts'
import { createDefaultRegistry } from '../../src/modules/sync/connectors/index.ts'
import { enqueueDueWebhooks } from '../../src/modules/webhooks/scheduler.ts'
import { at } from '../helpers.ts'
import { SEED, signInAs, sqlstateOf } from './db.ts'

// A campaign made by hand (migration 0030) beside the running service: it takes no platform ids and
// is never provisioned, Salesforce goes its own way, its pages are counted until it is archived,
// and above all no webhook and no email report changes because it exists.
//
// Opportunity ids start with '006ITCUSTOM', account ids with '001ITCUSTOM', every name with
// 'IT Custom'; no other test file writes them. What the database functions check is in
// custom-campaign-functions.test.ts.

const ADMIN = 'a-long-enough-operator-token-0123456789'
const INBOUND = 'it-custom-inbound-token-long-enough-0123456789'
const USER = '00000000-0000-4000-9000-000000003011'
const BROWSER =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'

const config: Config = {
  databaseUrl: process.env.DATABASE_URL ?? '',
  databaseSsl: 'disable',
  databaseSslCa: undefined,
  adminToken: ADMIN,
  inboundCampaignsToken: INBOUND,
  port: 0,
  logLevel: 'silent',
  trustProxyHops: 0,
  syncSchedulerEnabled: false,
  webhookSchedulerEnabled: false,
  emailReportSchedulerEnabled: false,
}

const AGENCY = '001ITCUSTOMAGENCY1'
const DAIRY = '001ITCUSTOMDAIRY01'

const opp = (n: number) => `006ITCUSTOM${String(n).padStart(7, '0')}`
/** A deal billed to the agency, for the dairy. */
const record = (n: number, over: Record<string, unknown> = {}) => ({
  attributes: { type: 'Opportunity', url: `/services/data/v66.0/sobjects/Opportunity/${opp(n)}` },
  Id: opp(n),
  AccountId: AGENCY,
  Account_Name__c: 'IT Custom Agency GmbH',
  Name: `IT Custom Deal ${n}`,
  CurrencyIsoCode: 'CHF',
  N_N_Price__c: 20,
  Campaign_Start_Date__c: '2026-09-01',
  Campaign_End_Date__c: '2026-09-30',
  Client_Type__c: 'Indirect',
  Related_Account__c: DAIRY,
  Related_Account_Name__c: 'IT Custom Dairy AG',
  ...over,
})

/** What an admin route answered. */
interface Answer<T> {
  status: number
  body: T
}

const neverCalled: HttpClient = {
  request: () => Promise.reject(new Error('no network in this test')),
}

describe('a campaign made by hand, beside the service', () => {
  let db: Db
  let app: FastifyInstance
  const log = createLogger('silent')
  const registry = createDefaultRegistry()
  const NOW = new Date('2026-09-14T03:00:00Z') // 05:00 Europe/Zurich
  const mailer = mailerFor(createMemoryProvider(), { from: 'Klea <reports@example.com>' })

  const cleanup = async () => {
    const companies = `(SELECT id FROM app.company WHERE external_id LIKE '001ITCUSTOM%')`
    await db.query(`DELETE FROM app.webhook WHERE company_id IN ${companies}`)
    await db.query(`DELETE FROM app.email_report WHERE company_id IN ${companies}`)
    await db.query(
      `DELETE FROM app.campaign WHERE name LIKE 'IT Custom%' OR external_id LIKE '006ITCUSTOM%'`,
    )
    await db.query(`DELETE FROM app.company WHERE external_id LIKE '001ITCUSTOM%'`)
  }

  beforeAll(async () => {
    db = createDb(config.databaseUrl, { max: 4, ssl: 'disable' })
    // app.close() closes the pool it was given, so the app gets its own.
    const appDb = createDb(config.databaseUrl, { max: 6, ssl: 'disable' })
    const campaigns = { db: appDb, registry, log }
    app = buildApp({
      config,
      db: appDb,
      logger: log,
      campaigns,
      provisioning: {
        db: appDb,
        registry,
        http: neverCalled,
        httpNoRetry: neverCalled,
        log,
        campaigns,
      },
      webhooks: {
        db: appDb,
        http: neverCalled,
        log,
        lookup: () => Promise.resolve([{ address: '93.184.216.34' }]),
        exportBaseUrl: 'https://analytics.example.com',
      },
      emailReports: { db: appDb, mailer, log, now: () => NOW },
      tracking: { db: appDb, log, combinationCap: 2_000 },
    })
    await cleanup()
  })
  afterEach(cleanup)
  afterAll(async () => {
    await cleanup()
    await app.close()
    await db.close()
  })

  const pushed = async (payload: unknown): Promise<IngestSummary> => {
    const res = await app.inject({
      method: 'POST',
      url: '/inbound/salesforce/opportunities',
      headers: { authorization: `Bearer ${INBOUND}`, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    })
    expect(res.statusCode).toBe(200)
    return res.json<IngestSummary>()
  }
  const admin = async <T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    payload?: Record<string, unknown>,
  ): Promise<Answer<T>> => {
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${ADMIN}` },
      ...(payload === undefined ? {} : { payload }),
    })
    return { status: res.statusCode, body: res.json<T>() }
  }

  /** A call a test needs to have worked before it starts. */
  const adminOk = async <T>(...args: Parameters<typeof admin>): Promise<T> => {
    const { status, body } = await admin<T>(...args)
    if (status >= 300) throw new Error(`${args[0]} ${args[1]}: ${status} ${JSON.stringify(body)}`)
    return body
  }

  const companyId = async (ref: string): Promise<string> =>
    at(await db.query<{ id: string }>('SELECT id FROM app.company WHERE external_id = $1', [ref]))
      .id
  const companyName = async (ref: string): Promise<string> =>
    at(
      await db.query<{ name: string }>('SELECT name FROM app.company WHERE external_id = $1', [
        ref,
      ]),
    ).name

  /** A session as PostgREST opens one for a signed-in browser. */
  const signIn = async (q: Pick<Client, 'query'>) => {
    await q.query('BEGIN')
    await signInAs((text, params) => q.query(text, params), USER)
  }
  const asUser = async <T>(run: (q: Client) => Promise<T>): Promise<T> => {
    const client = new Client({ connectionString: config.databaseUrl })
    await client.connect()
    try {
      await signIn(client)
      const result = await run(client)
      await client.query('COMMIT')
      return result
    } finally {
      await client.end()
    }
  }
  const CREATE = `SELECT analytics.create_custom_campaign(
      p_name => $1, p_client_id => $2, p_starts_on => $3, p_account_id => $4) ->> 'id' AS id`
  /** Commits one, as the frontend's form does. */
  const create = (name: string, clientId: string, accountId: string | null = null) =>
    asUser(
      async (q) =>
        at((await q.query<{ id: string }>(CREATE, [name, clientId, '2026-09-01', accountId])).rows)
          .id,
    )
  const archive = (id: string, archived: boolean) =>
    asUser((q) =>
      q.query('SELECT analytics.archive_custom_campaign(p_campaign_id => $1, p_archived => $2)', [
        id,
        archived,
      ]),
    )

  describe('two people at once', () => {
    it('never get the same name: the second waits for the first, then is refused', async () => {
      const [first, second] = [0, 1].map(() => new Client({ connectionString: config.databaseUrl }))
      if (!first || !second) throw new Error('two clients')
      await Promise.all([first.connect(), second.connect()])
      try {
        await signIn(first)
        await signIn(second)
        await first.query(CREATE, ['IT Custom Race', SEED.companyId, '2026-12-01', null])
        let settled = false
        const late = sqlstateOf(() =>
          second.query(CREATE, ['it custom  RACE', SEED.companyId, '2026-12-01', null]),
        ).finally(() => {
          settled = true
        })
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(settled).toBe(false)
        await first.query('COMMIT')
        expect(await late).toBe('23505')
      } finally {
        await Promise.all([first.end(), second.end()])
      }
      const rows = await db.query(
        `SELECT 1 FROM app.campaign WHERE lower(name) LIKE 'it custom%race'`,
      )
      expect(rows).toHaveLength(1)
    })

    it('are saved one after the other: the second is judged by what the first one saved', async () => {
      const id = await create('IT Custom Edited twice', SEED.companyId)
      const other = at(
        await db.query<{ id: string }>(
          `INSERT INTO app.company (name, external_system, external_id)
           VALUES ('IT Custom Other', 'salesforce', '001ITCUSTOM0000OTH') RETURNING id`,
        ),
      ).id
      const [first, second] = [0, 1].map(() => new Client({ connectionString: config.databaseUrl }))
      if (!first || !second) throw new Error('two clients')
      await Promise.all([first.connect(), second.connect()])
      try {
        // The first change gives it another client, with the industry a classifier chose for that one.
        await first.query('BEGIN')
        await first.query(
          `UPDATE app.campaign
              SET client_company_id = $2, industry = 'Retail', industry_source = 'llm'
            WHERE id = $1`,
          [id, other],
        )
        await signIn(second)
        let settled = false
        const late = second
          .query(
            `SELECT analytics.update_custom_campaign(p_campaign_id => $1, p_name => $2,
                      p_client_id => $3, p_starts_on => $4)`,
            [id, 'IT Custom Edited twice', SEED.companyId, '2026-12-01'],
          )
          .finally(() => {
            settled = true
          })
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(settled).toBe(false)
        await first.query('COMMIT')
        await late
        await second.query('COMMIT')
      } finally {
        await Promise.all([first.end(), second.end()])
      }
      // Back at the client it had, which the other client's industry says nothing about.
      expect(
        await db.query(
          'SELECT client_company_id, industry, industry_source FROM app.campaign WHERE id = $1',
          [id],
        ),
      ).toEqual([{ client_company_id: SEED.companyId, industry: null, industry_source: null }])
    })
  })

  describe('platforms', () => {
    it('takes no NEXD or Zeus id, no creative and no provisioning, and stays as it is', async () => {
      const id = await create('IT Custom Landing page', SEED.companyId)
      const before = (await admin<Record<string, unknown>>('GET', `/campaigns/${id}`)).body
      const refused = [
        await admin('PUT', `/campaigns/${id}/platforms/zeus`, {
          campaignId: 'it-custom-1',
          idType: 'internal_id',
        }),
        await admin('PUT', `/campaigns/${id}/platforms/nexd`, { campaignId: 'it-custom-2' }),
        await admin('DELETE', `/campaigns/${id}/platforms/zeus`),
        await admin('POST', `/campaigns/${id}/creatives`, { name: 'Swipe Card' }),
        await admin('POST', `/campaigns/${id}/provision`),
      ]
      for (const answer of refused) {
        expect(answer).toMatchObject({ status: 409, body: { error: 'custom_campaign' } })
      }
      expect((await admin('GET', `/campaigns/${id}`)).body).toEqual(before)
      expect(before).toMatchObject({
        primarySource: 'brame',
        links: [],
        creatives: [],
        externalIds: [],
      })
    })

    it('refuses the ids a job of ours would add, not only a person’s', async () => {
      const id = await create('IT Custom Landing page', SEED.companyId)
      const deps = { db, registry, log }
      const ids = zeusSetup(
        zeusPresetSchema.parse({ campaignId: 'it-custom-1', idType: 'internal_id' }),
      )
      await expect(addPlatformIds(deps, id, ids)).rejects.toThrow(CustomCampaignError)
      await expect(ensureCreativesForTypes(deps, id)).rejects.toThrow(CustomCampaignError)
    })

    it('says so in the admin API, where every other campaign says it is not', async () => {
      await pushed(record(1))
      const dairy = await companyId(DAIRY)
      const id = await create('IT Custom Landing page', dairy)
      const { body } = await admin<{ id: string; isCustom: boolean }[]>(
        'GET',
        `/campaigns?clientId=${dairy}`,
      )
      expect(body).toHaveLength(2)
      for (const campaign of body) expect(campaign.isCustom).toBe(campaign.id === id)
      expect((await admin('GET', `/campaigns/${id}`)).body).toMatchObject({ isCustom: true })
    })

    it('bills nobody: its company counts it as a client only (GET /companies)', async () => {
      await pushed(record(1))
      const counts = async (ref: string) => {
        const { body } = await admin<
          { externalRef: { id: string } | null; campaigns: number; clientCampaigns: number }[]
        >('GET', '/companies')
        const company = body.find((c) => c.externalRef?.id === ref)
        return [company?.campaigns, company?.clientCampaigns]
      }
      expect([await counts(AGENCY), await counts(DAIRY)]).toEqual([
        [1, 0],
        [0, 1],
      ])
      await create('IT Custom Landing page', await companyId(DAIRY))
      await create('IT Custom Other page', await companyId(DAIRY), await companyId(AGENCY))
      expect([await counts(AGENCY), await counts(DAIRY)]).toEqual([
        [1, 0],
        [0, 3],
      ])
    })

    it('takes an industry from a person, like any campaign', async () => {
      const id = await create('IT Custom Landing page', SEED.companyId)
      await db.query(
        `UPDATE app.campaign SET industry = 'Retail', industry_source = 'manual' WHERE id = $1`,
        [id],
      )
      expect((await admin('GET', `/campaigns/${id}`)).body).toMatchObject({ industry: 'Retail' })
    })
  })

  describe('Salesforce', () => {
    it('sends a campaign of the same name: a second campaign, and ours stays as it was', async () => {
      await pushed(record(1))
      const dairy = await companyId(DAIRY)
      const id = await create('IT Custom Deal 2', dairy)
      const before = await db.query('SELECT * FROM app.campaign WHERE id = $1', [id])
      expect(await pushed(record(2))).toMatchObject({ created: 1, rejected: [], warnings: [] })
      expect(await db.query('SELECT * FROM app.campaign WHERE id = $1', [id])).toEqual(before)
      const same = await db.query<{ is_custom: boolean }>(
        `SELECT is_custom FROM app.campaign WHERE name = 'IT Custom Deal 2' ORDER BY is_custom`,
      )
      expect(same).toEqual([{ is_custom: false }, { is_custom: true }])
    })

    it('still renames a client that only campaigns made by hand name as their account', async () => {
      await pushed(record(1))
      // The client is its own account: the dairy is now "billed", by a campaign nobody bills.
      await create('IT Custom Landing page', await companyId(DAIRY))
      await pushed(record(1, { Related_Account_Name__c: 'IT Custom Dairy International AG' }))
      expect(await companyName(DAIRY)).toBe('IT Custom Dairy International AG')
    })

    it('still never renames a client a real deal is billed to', async () => {
      await pushed([
        record(1),
        record(2, { AccountId: DAIRY, Account_Name__c: 'IT Custom Dairy AG' }),
      ])
      await create('IT Custom Landing page', await companyId(DAIRY))
      await pushed(record(1, { Related_Account_Name__c: 'IT Custom Dairy International AG' }))
      expect(await companyName(DAIRY)).toBe('IT Custom Dairy AG')
    })
  })

  describe('the page tracker', () => {
    const post = (id: string, event = 'visit') =>
      app.inject({
        method: 'POST',
        url: '/pages/event',
        headers: { 'content-type': 'text/plain;charset=UTF-8', 'user-agent': BROWSER },
        payload: JSON.stringify({ campaign_id: id, event, utm_source: 'Newsletter', klea_1: 'a' }),
      })
    const counted = (id: string) =>
      db.query<{ visits: string; conversions: string }>(
        'SELECT visits, conversions FROM analytics.utm_daily WHERE campaign_id = $1',
        [id],
      )

    it('counts its pages outside its dates too, stops when it is archived, and goes on when restored', async () => {
      const id = await create('IT Custom Landing page', SEED.companyId)
      expect((await post(id)).statusCode).toBe(204)
      expect((await post(id, 'conversion')).statusCode).toBe(204)
      await archive(id, true)
      expect((await post(id)).statusCode).toBe(404)
      expect(await counted(id)).toEqual([{ visits: '1', conversions: '1' }])
      await archive(id, false)
      expect((await post(id)).statusCode).toBe(204)
      expect(await counted(id)).toEqual([{ visits: '2', conversions: '1' }])
    })
  })

  // The features clients already rely on. Every report below covers "every campaign of the
  // company", the scope a campaign made by hand for that company falls into.
  describe('webhooks and email reports', () => {
    const PERIOD = { period_start: '2026-09-13', period_end: '2026-09-13' }
    const FIELDS = {
      columns: ['Impressions', 'Clicks', 'Cost'],
      rows: ['campaign', 'creative'].map((level) => ({
        source: 'zeus',
        level,
        values: {
          Impressions: { formula: 'impressions', decimals: 0 },
          Clicks: { formula: 'clicks', decimals: 0 },
          Cost: { formula: 'impressions / 1000 * price', decimals: 2 },
        },
      })),
    }

    interface Saved {
      warnings: string[]
      webhook?: { id: string }
      report?: { id: string }
    }

    /** One synced Zeus campaign, two webhooks and an email report over the whole company. */
    const setUpReports = async () => {
      await pushed(record(1))
      const company = await companyId(AGENCY)
      const { id: campaign } = at(
        await db.query<{ id: string }>('SELECT id FROM app.campaign WHERE external_id = $1', [
          opp(1),
        ]),
      )
      await adminOk('PUT', `/campaigns/${campaign}/platforms/zeus`, {
        campaignId: 'it-custom-900',
        idType: 'internal_id',
        creatives: [{ id: 'it-custom-901', label: 'Tiles' }],
      })
      const { id: link, tag } = at(
        await db.query<{ id: string; tag: string }>(
          `SELECT l.id, c.tag FROM external.campaign_link l
             JOIN app.creative c ON c.campaign_id = l.campaign_id
            WHERE l.campaign_id = $1 AND l.source_id = 'zeus'`,
          [campaign],
        ),
      )
      await db.query(
        `INSERT INTO analytics.advanced_analytics
           (campaign_id, source, language, campaign_tag, events_date, impressions, data_source)
         VALUES ($1, 'zeus', '', $2, '2026-09-13', 12345, 'sync')`,
        [campaign, tag],
      )
      await db.query(
        `INSERT INTO analytics.cta_clicks
           (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
         VALUES ($1, 'zeus', '', $2, 'clickthrough', '2026-09-13', 67, 'sync')`,
        [campaign, tag],
      )
      await db.query(
        `INSERT INTO external.sync_state (link_id, data_complete_through, last_synced_at)
         VALUES ($1, '2026-09-13', '2026-09-14T00:30:00Z')`,
        [link],
      )
      const webhook = (format: string) =>
        adminOk<Saved>('POST', '/webhooks', {
          companyId: company,
          name: `IT Custom ${format}`,
          url: 'https://client.example.com/hook',
          frequency: 'daily',
          format,
          fields: FIELDS,
          ...(format === 'csv'
            ? { auth: { header: 'x-funnel-fileimport-token', token: 'it-custom-token' } }
            : {}),
        })
      const webhooks = [await webhook('json'), await webhook('csv')]
      const email = await adminOk<Saved>('POST', '/email-reports', {
        companyId: company,
        name: 'IT Custom daily',
        recipients: ['anna.berger@example.com'],
        frequency: 'daily',
        settings: { format: 'csv', fields: FIELDS },
      })
      await db.query('UPDATE app.webhook SET next_run_at = $2 WHERE company_id = $1', [
        company,
        NOW,
      ])
      await db.query('UPDATE app.email_report SET next_run_at = $2 WHERE company_id = $1', [
        company,
        NOW,
      ])
      return { company, webhooks, email }
    }

    /** Every document and every warning the reports give now. */
    const read = async ({ webhooks, email }: Awaited<ReturnType<typeof setUpReports>>) => {
      const answers: { status: number; body: Record<string, unknown> }[] = []
      for (const { webhook } of webhooks) {
        const url = `/webhooks/${webhook?.id ?? ''}`
        answers.push(await admin('POST', `${url}/preview`, PERIOD))
        answers.push(await admin('PATCH', url, { fields: FIELDS }))
      }
      const url = `/email-reports/${email.report?.id ?? ''}`
      answers.push(await admin('POST', `${url}/preview`, PERIOD))
      answers.push(await admin('PATCH', url, { settings: { format: 'csv', fields: FIELDS } }))
      for (const answer of answers) expect(answer.status).toBe(200)
      // When a document was built is the one thing two readings may differ in.
      const builtAt = /(generated_at\\":\\")[^\\]+/g
      const text = JSON.stringify(answers)
      expect(text.match(builtAt)).toHaveLength(1)
      return text.replace(builtAt, '$1')
    }

    const addCustom = async (company: string): Promise<string> => {
      const id = await create('IT Custom Landing page', await companyId(DAIRY), company)
      await db.query(
        `INSERT INTO analytics.utm_daily (campaign_id, events_date, utm_source, visits, conversions)
         VALUES ($1, '2026-09-13', 'Newsletter', 500, 5)`,
        [id],
      )
      return id
    }

    it('send the same documents with the same warnings, byte for byte', async () => {
      const reports = await setUpReports()
      const before = await read(reports)
      expect(before).toContain('12345') // the report has the campaign's numbers…
      expect(before).toContain('246.9') // …and its cost: 12345 / 1000 × 20
      await addCustom(reports.company)
      expect(await read(reports)).toBe(before)
    })

    it('are enqueued on time: there is no sync to wait for', async () => {
      const reports = await setUpReports()
      await addCustom(reports.company)
      const ours = { enqueued: 2, waiting: 0, empty: 0 }
      expect(
        await enqueueDueWebhooks({ db, http: neverCalled, log, now: () => NOW }),
      ).toMatchObject(ours)
      expect(await enqueueDueReports({ db, mailer, log, now: () => NOW })).toMatchObject({
        ...ours,
        enqueued: 1,
      })
      const sent = await db.query<{ payload: string }>(
        `SELECT d.payload FROM app.webhook_delivery d JOIN app.webhook w ON w.id = d.webhook_id
          WHERE w.company_id = $1`,
        [reports.company],
      )
      expect(sent).toHaveLength(2)
      for (const { payload } of sent) {
        expect(payload).toContain('IT Custom Deal 1')
        expect(payload).not.toContain('IT Custom Landing page')
      }
    })

    // It can never have rows there, and its account can change: a list that named it would then hold
    // a campaign of another company, and be refused the next time it is saved.
    it('cannot name it, when they are made or changed, not even beside a deal', async () => {
      const reports = await setUpReports()
      const id = await addCustom(reports.company)
      const deal = at(
        await db.query<{ id: string }>('SELECT id FROM app.campaign WHERE external_id = $1', [
          opp(1),
        ]),
      ).id
      const hook = {
        name: 'IT Custom named',
        url: 'https://client.example.com/hook',
        fields: FIELDS,
      }
      const mail = {
        name: 'IT Custom named',
        recipients: ['anna.berger@example.com'],
        settings: { format: 'csv', fields: FIELDS },
      }
      const made = { companyId: reports.company, frequency: 'daily' }
      const webhook = `/webhooks/${reports.webhooks[0]?.webhook?.id ?? ''}`
      const report = `/email-reports/${reports.email.report?.id ?? ''}`
      for (const [method, url, body] of [
        ['POST', '/webhooks', { ...made, ...hook }],
        ['PATCH', webhook, {}],
        ['POST', '/email-reports', { ...made, ...mail }],
        ['PATCH', report, {}],
      ] as const) {
        const refused = await admin<{ message: string }>(method, url, {
          ...body,
          campaignIds: [deal, id],
        })
        expect(refused.status).toBe(422)
        expect(refused.body.message).toContain('made by hand')
        expect(refused.body.message).toContain(id)
        expect(refused.body.message).not.toContain(deal)
      }
      expect((await admin('PATCH', webhook, { campaignIds: [deal] })).status).toBe(200)
      expect((await admin('PATCH', report, { campaignIds: [deal] })).status).toBe(200)
    })
  })
})
