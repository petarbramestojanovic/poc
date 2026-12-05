import type { FastifyInstance } from 'fastify'
import { pino } from 'pino'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app.ts'
import type { Config } from '../../src/core/config.ts'
import { createDb, type Db } from '../../src/core/db.ts'
import { createLogger } from '../../src/core/log.ts'
import { CLIENT_UNRESOLVED } from '../../src/modules/campaigns/service.ts'
import { ingestOpportunities, type IngestSummary } from '../../src/modules/salesforce/ingest.ts'
import { NO_CLIENT_ACCOUNT_IDS } from '../../src/modules/salesforce/opportunity.ts'
import { createDefaultRegistry } from '../../src/modules/sync/connectors/index.ts'
import { at } from '../helpers.ts'

// The client a campaign is for (migration 0020), through POST /inbound/salesforce/opportunities
// into the real schema: who it is on an agency deal and on a direct one, what happens while
// Salesforce sends no name for it, and that it follows Salesforce while the billed company never
// moves. Opportunity ids start with '006ITCLIENT' and account ids with '001ITCLIENT'; no other test
// file writes either.

const ADMIN = 'a-long-enough-operator-token-0123456789'
const INBOUND = 'it-client-inbound-token-long-enough-0123456789'
const URL = '/inbound/salesforce/opportunities'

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

const AGENCY = '001ITCLIENTAGENCY1'
const AGENCY_2 = '001ITCLIENTAGENCY2'
const DAIRY = '001ITCLIENTDAIRY01'
const BREWERY = '001ITCLIENTBREWERY'
const ROASTERY = '001ITCLIENTROASTER'
const [PLACEHOLDER = ''] = [...NO_CLIENT_ACCOUNT_IDS]

/** An 18-character opportunity id: '006ITCLIENT0000001'. */
const opp = (n: number) => `006ITCLIENT${String(n).padStart(7, '0')}`

/** A deal billed to the agency. Nothing about the client unless `over` says it. */
const record = (n: number, over: Record<string, unknown> = {}) => ({
  attributes: { type: 'Opportunity', url: `/services/data/v66.0/sobjects/Opportunity/${opp(n)}` },
  Id: opp(n),
  AccountId: AGENCY,
  Account_Name__c: 'IT Client Agency GmbH',
  Name: `AT2612 IT Client Campaign ${n}`,
  CurrencyIsoCode: 'EUR',
  N_N_Price__c: 12.5,
  Campaign_Start_Date__c: '2026-12-01',
  Campaign_End_Date__c: '2026-12-31',
  ...over,
})

/** Through the agency, for the dairy. */
const indirect = (n: number, over: Record<string, unknown> = {}) =>
  record(n, {
    Client_Type__c: 'Indirect',
    Related_Account__c: DAIRY,
    Related_Account__Name__c: 'IT Client Dairy AG',
    ...over,
  })

/** Billed to the roastery itself, with the account Salesforce puts on direct deals. */
const direct = (n: number, over: Record<string, unknown> = {}) =>
  record(n, {
    AccountId: ROASTERY,
    Account_Name__c: 'IT Client Roastery GmbH',
    Client_Type__c: 'Direct',
    Related_Account__c: PLACEHOLDER,
    ...over,
  })

interface Stored {
  company_ref: string
  company: string
  client_ref: string | null
  client: string | null
  client_type: string | null
  updated_at: Date
}

describe('the client of a campaign', () => {
  let db: Db
  let app: FastifyInstance
  const log = createLogger('silent')

  const cleanup = async () => {
    await db.query(`DELETE FROM app.campaign WHERE external_id LIKE '006ITCLIENT%'`)
    await db.query(`DELETE FROM app.company WHERE external_id LIKE '001ITCLIENT%'`)
  }

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL ?? '', { max: 4, ssl: 'disable' })
    // app.close() closes the pool it was given, so the app gets its own.
    const appDb = createDb(process.env.DATABASE_URL ?? '', { max: 6, ssl: 'disable' })
    app = buildApp({
      config,
      db: appDb,
      logger: log,
      campaigns: { db: appDb, registry: createDefaultRegistry(), log },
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
      url: URL,
      headers: { authorization: `Bearer ${INBOUND}`, 'content-type': 'application/json' },
      payload: JSON.stringify(payload),
    })
    expect(res.statusCode).toBe(200)
    return res.json<IngestSummary>()
  }

  /** By column name: insert_campaign.sql and update_campaign.sql are positional. */
  const stored = async (n: number): Promise<Stored> => {
    const rows = await db.query<Stored>(
      `SELECT co.external_id AS company_ref, co.name AS company, cl.external_id AS client_ref,
              cl.name AS client, c.client_type, c.updated_at
         FROM app.campaign c
         JOIN app.company co ON co.id = c.company_id
         LEFT JOIN app.company cl ON cl.id = c.client_company_id
        WHERE c.external_system = 'salesforce' AND c.external_id = $1`,
      [opp(n)],
    )
    return at(rows)
  }

  const companies = async (): Promise<Record<string, string>> => {
    const rows = await db.query<{ external_id: string; name: string }>(
      `SELECT external_id, name FROM app.company WHERE external_id LIKE '001ITCLIENT%'`,
    )
    return Object.fromEntries(rows.map((row) => [row.external_id, row.name]))
  }

  const placeholderCompanies = async (): Promise<number> =>
    at(
      await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.company WHERE external_id = $1`,
        [PLACEHOLDER],
      ),
    ).n

  const adminGet = async <T>(url: string): Promise<T> => {
    const res = await app.inject({
      method: 'GET',
      url,
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(res.statusCode).toBe(200)
    return res.json<T>()
  }

  const campaignIdOf = async (n: number): Promise<string> =>
    at(
      await db.query<{ id: string }>(`SELECT id FROM app.campaign WHERE external_id = $1`, [
        opp(n),
      ]),
    ).id

  describe('on a deal through an agency', () => {
    it('is the related account: a company of its own, beside the one that is billed', async () => {
      const summary = await pushed(indirect(1))

      expect(summary).toMatchObject({ created: 1, rejected: [], warnings: [] })
      expect(await stored(1)).toMatchObject({
        company_ref: AGENCY,
        company: 'IT Client Agency GmbH',
        client_ref: DAIRY,
        client: 'IT Client Dairy AG',
        client_type: 'indirect',
      })
      expect(await companies()).toEqual({
        [AGENCY]: 'IT Client Agency GmbH',
        [DAIRY]: 'IT Client Dairy AG',
      })
    })

    it('is one company for every agency it comes through', async () => {
      await pushed([
        indirect(2),
        indirect(3, { AccountId: AGENCY_2, Account_Name__c: 'IT Client Second Agency GmbH' }),
      ])

      const [a, b] = [await stored(2), await stored(3)]
      expect([a.company_ref, b.company_ref]).toEqual([AGENCY, AGENCY_2])
      expect([a.client_ref, b.client_ref]).toEqual([DAIRY, DAIRY])
      expect(Object.keys(await companies()).sort()).toEqual([AGENCY, AGENCY_2, DAIRY].sort())
    })

    it('renames the client when Salesforce renames the account, on every campaign it has', async () => {
      await pushed([indirect(4), indirect(5)])

      const next = await pushed(
        indirect(4, { Related_Account__Name__c: 'IT Client Dairy Group AG' }),
      )

      expect(next).toMatchObject({ rejected: [], warnings: [] })
      expect((await stored(4)).client).toBe('IT Client Dairy Group AG')
      expect((await stored(5)).client).toBe('IT Client Dairy Group AG')
      expect(Object.keys(await companies())).toHaveLength(2)
    })

    it('leaves the client as it is when the deal carries the stand-in account, and says so', async () => {
      await pushed(indirect(6))

      const next = await pushed(indirect(6, { Related_Account__c: PLACEHOLDER }))

      expect(next.warnings).toEqual([
        {
          record: 0,
          opportunityId: opp(6),
          message: expect.stringContaining('indirect deal without a related account') as string,
        },
      ])
      expect(await stored(6)).toMatchObject({ client_ref: DAIRY, client_type: 'indirect' })
    })

    it('has no client when Salesforce never named one: an agency is never the client', async () => {
      const summary = await pushed(
        record(7, { Client_Type__c: 'Indirect', Related_Account__c: null }),
      )

      expect(summary).toMatchObject({ created: 1, rejected: [] })
      expect(summary.warnings).toHaveLength(1)
      expect(await stored(7)).toMatchObject({
        client_ref: null,
        client: null,
        client_type: 'indirect',
      })
    })
  })

  describe('on a direct deal', () => {
    it('is the billed account, and the stand-in account never becomes a company', async () => {
      const before = await placeholderCompanies()

      const summary = await pushed(direct(10))

      expect(summary).toMatchObject({ created: 1, rejected: [], warnings: [] })
      expect(await stored(10)).toMatchObject({
        company_ref: ROASTERY,
        client_ref: ROASTERY,
        client: 'IT Client Roastery GmbH',
        client_type: 'direct',
      })
      expect(await companies()).toEqual({ [ROASTERY]: 'IT Client Roastery GmbH' })
      expect(await placeholderCompanies()).toBe(before)
    })

    it('is the billed account when the deal has no related account at all', async () => {
      await pushed(direct(11, { Related_Account__c: null }))
      expect(await stored(11)).toMatchObject({ client_ref: ROASTERY, client_type: 'direct' })
    })

    it('is a real related account when the deal has one: a subsidiary billed for its parent', async () => {
      await pushed(
        direct(12, {
          Related_Account__c: BREWERY,
          Related_Account__Name__c: 'IT Client Brewery Holding AG',
        }),
      )

      expect(await stored(12)).toMatchObject({
        company_ref: ROASTERY,
        client_ref: BREWERY,
        client: 'IT Client Brewery Holding AG',
        client_type: 'direct',
      })
    })

    it('keeps the account name when a related account that is the account says another', async () => {
      await pushed(
        direct(13, {
          Related_Account__c: ROASTERY,
          Related_Account__Name__c: 'IT Client Roastery as the other field spells it',
        }),
      )

      expect(await stored(13)).toMatchObject({
        client_ref: ROASTERY,
        company: 'IT Client Roastery GmbH',
        client: 'IT Client Roastery GmbH',
      })
    })
  })

  describe('one company in both places', () => {
    it('is billed on one campaign and the client of another, as one row', async () => {
      await pushed([
        direct(20),
        indirect(21, {
          Related_Account__c: ROASTERY,
          Related_Account__Name__c: 'IT Client Roastery GmbH',
        }),
      ])

      const [own, through] = [await stored(20), await stored(21)]
      expect(own).toMatchObject({ company_ref: ROASTERY, client_ref: ROASTERY })
      expect(through).toMatchObject({ company_ref: AGENCY, client_ref: ROASTERY })
      expect(Object.keys(await companies()).sort()).toEqual([AGENCY, ROASTERY].sort())

      const list =
        await adminGet<
          { externalRef: { id: string } | null; campaigns: number; clientCampaigns: number }[]
        >('/companies')
      const counts = (ref: string) => {
        const company = list.find((c) => c.externalRef?.id === ref)
        return [company?.campaigns, company?.clientCampaigns]
      }
      expect(counts(ROASTERY)).toEqual([1, 2])
      expect(counts(AGENCY)).toEqual([1, 0])
    })

    // A billed company has one writer of its name: the record of its own account. Named by the
    // deals it is the client of as well, two spellings would rename it with every push.
    it('keeps the name its own record gives a billed company, whatever another deal calls it', async () => {
      await pushed(direct(22))
      const through = indirect(23, {
        Related_Account__c: ROASTERY,
        Related_Account__Name__c: 'IT Client Roastery',
      })

      expect(await pushed(through)).toMatchObject({ created: 1, rejected: [], warnings: [] })
      expect((await companies())[ROASTERY]).toBe('IT Client Roastery GmbH')
      expect(await stored(23)).toMatchObject({
        client_ref: ROASTERY,
        client: 'IT Client Roastery GmbH',
      })

      // Neither record renames it when both come again, in either order.
      expect(await pushed([direct(22), through])).toMatchObject({ unchanged: 2 })
      expect(await pushed([through, direct(22)])).toMatchObject({ unchanged: 2 })
      expect((await companies())[ROASTERY]).toBe('IT Client Roastery GmbH')
    })

    it('takes the name of its own record from the first push that bills it, and keeps it', async () => {
      // Known as a client only, under the name the agency's deal gives it.
      await pushed(indirect(24))
      expect((await companies())[DAIRY]).toBe('IT Client Dairy AG')

      await pushed(record(25, { AccountId: DAIRY, Account_Name__c: 'IT Client Dairy Holding AG' }))
      expect((await companies())[DAIRY]).toBe('IT Client Dairy Holding AG')

      expect(await pushed(indirect(24))).toMatchObject({ unchanged: 1, warnings: [] })
      expect((await companies())[DAIRY]).toBe('IT Client Dairy Holding AG')
      expect((await stored(24)).client).toBe('IT Client Dairy Holding AG')
    })

    // The setup locks its two companies in the order of their keys. Locked in the order the record
    // names them, these two would wait for each other.
    it('sets up two deals naming the same two companies the other way round, at the same time', async () => {
      const there = (n: number) =>
        record(n, {
          AccountId: AGENCY,
          Account_Name__c: 'IT Client Agency GmbH',
          Client_Type__c: 'Indirect',
          Related_Account__c: AGENCY_2,
          Related_Account__Name__c: 'IT Client Second Agency GmbH',
        })
      const back = (n: number) =>
        record(n, {
          AccountId: AGENCY_2,
          Account_Name__c: 'IT Client Second Agency GmbH',
          Client_Type__c: 'Indirect',
          Related_Account__c: AGENCY,
          Related_Account__Name__c: 'IT Client Agency GmbH',
        })

      const summaries = await Promise.all(
        Array.from({ length: 8 }, (_, i) => pushed(i % 2 === 0 ? there(30 + i) : back(30 + i))),
      )

      for (const summary of summaries) expect(summary).toMatchObject({ created: 1, rejected: [] })
      expect(await stored(30)).toMatchObject({ company_ref: AGENCY, client_ref: AGENCY_2 })
      expect(await stored(31)).toMatchObject({ company_ref: AGENCY_2, client_ref: AGENCY })
      expect(Object.keys(await companies()).sort()).toEqual([AGENCY, AGENCY_2].sort())
    })
  })

  // Salesforce sends Related_Account__c before it sends the account's name. Nothing may break in
  // between, and nothing may be invented.
  describe('while Salesforce sends no name for the related account', () => {
    const unnamed = (n: number, over: Record<string, unknown> = {}) =>
      indirect(n, { Related_Account__Name__c: undefined, ...over })

    it('sets the campaign up without a client, creates no company, and says so', async () => {
      const summary = await pushed(unnamed(40))

      expect(summary).toMatchObject({ created: 1, rejected: [] })
      expect(summary.warnings).toEqual([
        { record: 0, opportunityId: opp(40), message: CLIENT_UNRESOLVED },
      ])
      expect(await stored(40)).toMatchObject({
        company_ref: AGENCY,
        client_ref: null,
        client_type: 'indirect',
      })
      expect(await companies()).toEqual({ [AGENCY]: 'IT Client Agency GmbH' })
    })

    it('gets its client from the first push that brings the name', async () => {
      await pushed(unnamed(41))

      const next = await pushed(indirect(41))

      expect(next).toMatchObject({ created: 0, updated: 1, warnings: [] })
      expect(await stored(41)).toMatchObject({ client_ref: DAIRY, client: 'IT Client Dairy AG' })
    })

    it('takes a related account it already knows as a company, and leaves its name alone', async () => {
      // The roastery is known because a campaign is billed to it.
      await pushed(direct(42))

      const summary = await pushed(unnamed(43, { Related_Account__c: ROASTERY }))

      expect(summary).toMatchObject({ created: 1, warnings: [] })
      expect(await stored(43)).toMatchObject({
        client_ref: ROASTERY,
        client: 'IT Client Roastery GmbH',
      })
    })

    it('keeps the client a campaign has when a later push names another one it cannot resolve', async () => {
      await pushed(indirect(44))

      const next = await pushed(unnamed(44, { Related_Account__c: BREWERY }))

      expect(next).toMatchObject({ created: 0, updated: 0, unchanged: 1 })
      expect(next.warnings).toEqual([
        { record: 0, opportunityId: opp(44), message: CLIENT_UNRESOLVED },
      ])
      expect(await stored(44)).toMatchObject({ client_ref: DAIRY })
      expect(await companies()).not.toHaveProperty(BREWERY)
    })

    it('makes a direct deal its own client all the same: that needs no name', async () => {
      const summary = await pushed(direct(45))
      expect(summary.warnings).toEqual([])
      expect(await stored(45)).toMatchObject({ client_ref: ROASTERY })
    })
  })

  describe('when Salesforce changes its mind', () => {
    it('follows Salesforce to another client, and the billed company stays', async () => {
      await pushed(indirect(50))
      const before = await stored(50)

      const next = await pushed(
        indirect(50, {
          Related_Account__c: BREWERY,
          Related_Account__Name__c: 'IT Client Brewery AG',
        }),
      )

      expect(next).toMatchObject({ created: 0, updated: 1, rejected: [] })
      const after = await stored(50)
      expect(after).toMatchObject({
        company_ref: AGENCY,
        client_ref: BREWERY,
        client_type: 'indirect',
      })
      expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime())
      // The dairy is still a company: it is only no longer this campaign's client.
      expect(await companies()).toHaveProperty(DAIRY)
    })

    it('follows a deal that turns direct', async () => {
      await pushed(
        direct(51, {
          Client_Type__c: 'Indirect',
          Related_Account__c: BREWERY,
          Related_Account__Name__c: 'IT Client Brewery AG',
        }),
      )
      expect(await stored(51)).toMatchObject({ client_ref: BREWERY, client_type: 'indirect' })

      await pushed(direct(51))

      expect(await stored(51)).toMatchObject({
        company_ref: ROASTERY,
        client_ref: ROASTERY,
        client_type: 'direct',
      })
    })

    it('still refuses to move the campaign to another billed company', async () => {
      await pushed(indirect(52))

      const next = await pushed(
        indirect(52, { AccountId: AGENCY_2, Account_Name__c: 'IT Client Second Agency GmbH' }),
      )

      expect(next.rejected).toEqual([
        expect.objectContaining({ record: 0, error: 'company_mismatch' }),
      ])
      expect(await stored(52)).toMatchObject({ company_ref: AGENCY, client_ref: DAIRY })
    })
  })

  describe('a push that says nothing about the client', () => {
    it('leaves the client and the type of a campaign alone, and writes nothing', async () => {
      await pushed(indirect(60))
      const before = await stored(60)

      const next = await pushed(record(60))

      expect(next).toMatchObject({ created: 0, updated: 0, unchanged: 1, warnings: [] })
      expect(await stored(60)).toEqual(before)
    })

    it('cannot clear them with empty fields either', async () => {
      await pushed(indirect(61))

      await pushed(
        record(61, {
          Client_Type__c: null,
          Related_Account__c: null,
          Related_Account__Name__c: null,
        }),
      )

      expect(await stored(61)).toMatchObject({ client_ref: DAIRY, client_type: 'indirect' })
    })

    it('sets up a campaign with neither, as before the fields existed', async () => {
      const summary = await pushed(record(62))
      expect(summary).toMatchObject({ created: 1, warnings: [] })
      expect(await stored(62)).toMatchObject({ client_ref: null, client_type: null })
    })

    it('writes nothing when the same record comes again', async () => {
      await pushed([indirect(63), direct(64)])
      const before = [await stored(63), await stored(64)]

      const again = await pushed([indirect(63), direct(64)])

      expect(again).toMatchObject({ created: 0, updated: 0, unchanged: 2, warnings: [] })
      expect([await stored(63), await stored(64)]).toEqual(before)
    })
  })

  describe('for an admin', () => {
    interface Campaign {
      id: string
      companyName: string
      clientCompanyId: string | null
      clientName: string | null
      clientType: string | null
    }

    it('shows on the campaign, and narrows the list', async () => {
      await pushed([indirect(70), direct(71), record(72)])
      const [through, own, none] = [
        await campaignIdOf(70),
        await campaignIdOf(71),
        await campaignIdOf(72),
      ]

      const detail = await adminGet<Campaign>(`/campaigns/${through}`)
      expect(detail).toMatchObject({
        companyName: 'IT Client Agency GmbH',
        clientName: 'IT Client Dairy AG',
        clientType: 'indirect',
      })
      expect(await adminGet<Campaign>(`/campaigns/${own}`)).toMatchObject({
        clientName: 'IT Client Roastery GmbH',
        clientType: 'direct',
      })
      expect(await adminGet<Campaign>(`/campaigns/${none}`)).toMatchObject({
        clientCompanyId: null,
        clientName: null,
        clientType: null,
      })

      const ofClient = await adminGet<Campaign[]>(`/campaigns?clientId=${detail.clientCompanyId}`)
      expect(ofClient.map((campaign) => campaign.id)).toEqual([through])
      expect(at(ofClient).clientName).toBe('IT Client Dairy AG')
    })
  })

  it('never logs who the client is', async () => {
    const lines: string[] = []
    const capturing = pino({ level: 'debug' }, { write: (line) => lines.push(line) })

    await ingestOpportunities({ db, registry: createDefaultRegistry(), log: capturing }, [
      indirect(80),
      direct(81),
      indirect(82, { Related_Account__c: BREWERY, Related_Account__Name__c: undefined }),
    ])

    const logged = lines.join('\n')
    expect(logged).toContain('salesforce opportunities ingested')
    for (const value of ['Dairy', 'Roastery', 'Agency', DAIRY, BREWERY, ROASTERY, PLACEHOLDER]) {
      expect(logged).not.toContain(value)
    }
  })

  describe('in the table', () => {
    it('refuses a type that is neither direct nor indirect', async () => {
      await pushed(indirect(90))
      await expect(
        db.query(`UPDATE app.campaign SET client_type = 'reseller' WHERE external_id = $1`, [
          opp(90),
        ]),
      ).rejects.toMatchObject({ code: '23514' })
    })

    it('refuses a client that is not a company', async () => {
      await pushed(indirect(91))
      await expect(
        db.query(
          `UPDATE app.campaign SET client_company_id = '00000000-0000-4000-8000-0000000000ff'
            WHERE external_id = $1`,
          [opp(91)],
        ),
      ).rejects.toMatchObject({ code: '23503' })
    })

    it("finds a client's campaigns through an index", async () => {
      const rows = await db.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
          WHERE schemaname = 'app' AND tablename = 'campaign'
            AND indexname = 'campaign_client_company_id_idx'`,
      )
      expect(at(rows).indexdef).toContain('(client_company_id)')
    })
  })
})
