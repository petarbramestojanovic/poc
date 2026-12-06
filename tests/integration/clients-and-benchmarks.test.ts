import { beforeEach, describe, expect, it } from 'vitest'
import { at } from '../helpers.ts'
import { sqlstateOf, useTransactionalClient } from './db.ts'

// Migration 0022: the clients list and the benchmarks the frontend reads. Five functions run as
// their owner, because they name companies and a reader has no grant on app.company; the helpers
// that hold the math are nobody's to call.
//
// Every test runs in a transaction that is rolled back. It first removes the campaigns that are
// there, so the fixture below is the whole world and every count is exact. Dates are days from
// today (UTC, as the functions read it), since the window and the trend are measured from today.
//
// The fixture is built so that each rule can be broken: every campaign has rows of the other
// platform, far larger, so adding them in would show; one campaign has too few days and a rate that
// would move every mean; one has no client, no industry and no country; one is archived with huge
// numbers; one has no start date; one ran two years ago.

const DENIED = '42501' // insufficient_privilege
const INVALID = '22023' // invalid_parameter_value

const PUBLIC_FUNCTIONS = [
  'analytics.benchmark_pool(date,date)',
  'analytics.benchmark_rankings(text,date,date)',
  'analytics.benchmark_group(text,text,date,date)',
  'analytics.benchmark_context(uuid,date,date)',
  'analytics.list_clients(text,text[],text[],uuid[],boolean,date,date,text,boolean,integer,integer)',
]
const PRIVATE_FUNCTIONS = [
  'analytics.benchmark_percentile(numeric[],numeric)',
  'analytics.benchmark_stats(numeric[])',
  'analytics.benchmark_trend(numeric,numeric)',
  'analytics.benchmark_campaigns(date,date)',
  'analytics.benchmark_summaries(text[],date,date,boolean)',
  'analytics.benchmark_nothing()',
  'analytics.client_industries()',
]

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-0000000022${String(n).padStart(2, '0')}`

const AGENCY_A = uuid(1)
const AGENCY_B = uuid(2)
/** Client through both agencies, and billed itself on a direct deal. */
const BRAND_X = uuid(3)
/** Only ever a client. */
const BRAND_Y = uuid(4)
/** Client of one campaign without a start date. */
const BRAND_Z = uuid(5)
/** A company without any campaign. */
const IDLE = uuid(6)

const K1 = uuid(11)
const K2 = uuid(12)
const K3 = uuid(13)
const K4 = uuid(14)
const K5 = uuid(15)
const K6 = uuid(16)
const K7 = uuid(17)
const K8 = uuid(18)
const K9 = uuid(19)

const NAMES: Record<string, string> = {
  [AGENCY_A]: 'cb agency Alpha',
  [AGENCY_B]: 'CB Agency beta',
  [BRAND_X]: 'cb Brand X',
  [BRAND_Y]: 'CB brand Y',
  [BRAND_Z]: 'cb brand Z',
  [IDLE]: 'cb Idle',
}

const SUMMARY_KEYS = [
  'campaigns',
  'eligible',
  'engagements',
  'impressions',
  'key',
  'low_sample',
  'name',
  'sources',
  'stats',
  'trends',
]
const CAMPAIGN_KEYS = [
  'active_days',
  'clicks',
  'client_id',
  'client_name',
  'client_type',
  'company_id',
  'company_name',
  'country',
  'ctr',
  'delivery',
  'eligible',
  'ends_on',
  'engagement_rate',
  'engagements',
  'id',
  'impressions',
  'industry',
  'name',
  'primary_source',
  'starts_on',
  'viewability',
]
const CLIENT_KEYS = [
  'accounts',
  'campaigns',
  'countries',
  'ctr',
  'direct_campaigns',
  'engagement_rate',
  'id',
  'impressions',
  'industries',
  'industry',
  'live_campaigns',
  'name',
  'sources',
  'viewability',
]

interface Stats {
  avg: number
  p50: number
  p75: number
  p90: number
  n: number
}
interface Trend {
  trend: string
  change: number
}
type Metric = 'ctr' | 'viewability' | 'engagement_rate'
interface Summary {
  key: string
  name: string | null
  campaigns: number
  eligible: number
  impressions: number
  engagements: number | null
  low_sample: boolean
  sources: string[]
  stats: Record<Metric, Stats | null>
  trends: Record<Metric, Trend | null>
}
type Row = Record<string, unknown> & { id: string }
interface Page {
  total: number
  rows: Row[]
}
interface Rankings {
  dimension: string
  overall: Summary
  ungrouped: number
  groups: Summary[]
}
interface Group {
  dimension: string
  key: string
  group: Summary | null
  overall: Summary
  campaigns: Row[]
}
interface Context {
  client: { id: string; name: string; industry: string | null } | null
  client_stats: Summary | null
  industry_stats: Summary | null
  network_stats: Summary
}
type ClientArgs = Partial<{
  p_search: string | null
  p_industries: string[] | null
  p_countries: string[] | null
  p_account_ids: string[] | null
  p_live_only: boolean | null
  p_from: string | null
  p_to: string | null
  p_sort: string | null
  p_sort_desc: boolean | null
  p_limit: number | null
  p_offset: number | null
}>

describe('the clients list and the benchmarks (0022)', () => {
  const { sql } = useTransactionalClient()

  const asReader = () => sql('SET LOCAL ROLE authenticated')
  const asAnon = () => sql('SET LOCAL ROLE anon')
  const asService = () => sql('RESET ROLE')

  let today: string
  /** The day `offset` days from today, as the database counts it. */
  const day = (offset: number): string => {
    const date = new Date(`${today}T00:00:00Z`)
    date.setUTCDate(date.getUTCDate() + offset)
    return date.toISOString().slice(0, 10)
  }

  /** Calls a function with the arguments named, as the frontend's rpc does. */
  const call = async <T>(fn: string, args: Record<string, unknown> = {}): Promise<T> => {
    const named = Object.keys(args).map((name, index) => `${name} => $${index + 1}`)
    const rows = await sql<{ answer: T }>(
      `SELECT analytics.${fn}(${named.join(', ')}) AS answer`,
      Object.values(args),
    )
    return at(rows).answer
  }
  const pool = (args: Record<string, unknown> = {}) => call<Page>('benchmark_pool', args)
  const rankings = (dimension: string | null, args: Record<string, unknown> = {}) =>
    call<Rankings>('benchmark_rankings', { p_dimension: dimension, ...args })
  const group = (dimension: string, key: string | null, args: Record<string, unknown> = {}) =>
    call<Group>('benchmark_group', { p_dimension: dimension, p_key: key, ...args })
  const context = (clientId: string, args: Record<string, unknown> = {}) =>
    call<Context>('benchmark_context', { p_client_id: clientId, ...args })
  const clients = (args: ClientArgs = {}) => call<Page>('list_clients', args)
  const clientIds = async (args: ClientArgs = {}) => (await clients(args)).rows.map((row) => row.id)

  interface Campaign {
    id: string
    billed: string
    client?: string | null
    type?: 'direct' | 'indirect' | null
    industry?: string | null
    country?: string | null
    source?: 'zeus' | 'nexd'
    status?: 'draft' | 'active' | 'archived'
    /** Days from today; null = no start date. */
    starts: number | null
    ends?: number | null
    /** [day offset, impressions, in_view, game_started] of the primary source. */
    days?: [number, number, number | null, number | null][]
    /** Clicks on the campaign's one real CTA, on its first day. */
    clicks?: number
  }

  /** A campaign with its days. The other platform gets rows too, much larger, never to be added. */
  const addCampaign = async (c: Campaign): Promise<void> => {
    const source = c.source ?? 'zeus'
    const other = source === 'zeus' ? 'nexd' : 'zeus'
    await sql(
      `INSERT INTO app.campaign
         (id, company_id, client_company_id, client_type, name, status, primary_source, industry,
          industry_source, country, starts_on, ends_on)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12::date)`,
      [
        c.id,
        c.billed,
        c.client ?? null,
        c.type ?? null,
        `cb campaign ${c.id.slice(-2)}`,
        c.status ?? 'active',
        source,
        c.industry ?? null,
        c.industry == null ? null : 'map',
        c.country ?? null,
        c.starts === null ? null : day(c.starts),
        c.ends == null ? null : day(c.ends),
      ],
    )
    for (const [offset, impressions, inView, started] of c.days ?? []) {
      await sql(
        `INSERT INTO analytics.advanced_analytics
           (campaign_id, source, language, campaign_tag, events_date, impressions, in_view,
            game_started, data_source)
         VALUES ($1, $2, 'de', '', $4, $5, $6, $7, 'sync'),
                ($1, $3, 'de', '', $4, 99999, 99999, 99999, 'sync')`,
        [c.id, source, other, day(offset), impressions, inView, started],
      )
    }
    const [first] = c.days ?? []
    if (c.clicks !== undefined && first) {
      await sql(
        `INSERT INTO analytics.cta (campaign_id, cta_id, name, is_internal_event) VALUES
           ($1, 'clickthrough', 'Click', false), ($1, 'swipe', 'Swipe', true)`,
        [c.id],
      )
      await sql(
        `INSERT INTO analytics.cta_clicks
           (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
         VALUES ($1, $2, 'de', '', 'clickthrough', $4, $5, 'sync'),
                ($1, $2, 'de', '', 'swipe',        $4, 5000, 'sync'),
                ($1, $3, 'de', '', 'clickthrough', $4, 7777, 'sync')`,
        [c.id, source, other, day(first[0]), c.clicks],
      )
    }
  }

  // What each campaign is, and the rate it ends up with over all its days:
  //
  //   K1  A → X  indirect  Retail      Austria  zeus  started 30 days ago, live   4 days
  //       4000 impressions, ctr 0.0100, viewability 0.7000, engagement not measured
  //   K2  B → X  indirect  Retail      Germany  zeus  started 120 days ago        3 days
  //       3000 impressions, ctr 0.0200, viewability 0.5000, engagement 0.0500
  //   K3  X → X  direct    Retail      Austria  nexd  started 200 days ago        5 days
  //       5000 impressions, ctr 0.0400, viewability 0.9000, engagement 0.1000
  //   K4  A → Y  indirect  Automotive  Austria  zeus  started 20 days ago, live   2 days + a day of 0
  //       2000 impressions, ctr 0.5000: too few days, left out of every mean
  //   K5  A → nobody, no type, no industry, no country  zeus  started 100 days ago  3 days
  //       300 impressions, ctr 0.0800, viewability not measured
  //   K6  A → Y  archived, Automotive, 99999 impressions: counts nowhere
  //   K7  A → Y  Retail, started 5 days ago, live, no day yet
  //   K8  A → Y  Switzerland, ran two years ago, 900 impressions, ctr 0.0100
  //   K9  B → Z  no start date, 700 impressions, viewability 0.5000, no click row
  beforeEach(async () => {
    await sql('DELETE FROM app.campaign')
    today = at(
      await sql<{ today: string }>(`SELECT (now() AT TIME ZONE 'UTC')::date AS today`),
    ).today
    for (const [id, name] of Object.entries(NAMES)) {
      await sql(`INSERT INTO app.company (id, name) VALUES ($1, $2)`, [id, name])
    }
    await addCampaign({
      id: K1,
      billed: AGENCY_A,
      client: BRAND_X,
      type: 'indirect',
      industry: 'Retail',
      country: 'Austria',
      starts: -30,
      ends: 10,
      days: [
        [-29, 600, 420, null],
        [-28, 1000, 700, null],
        [-27, 1000, 700, null],
        [-26, 1000, 700, null],
      ],
      clicks: 40,
    })
    // The first day is split by language: still one day.
    await sql(
      `INSERT INTO analytics.advanced_analytics
         (campaign_id, source, language, campaign_tag, events_date, impressions, in_view, data_source)
       VALUES ($1, 'zeus', 'fr', 'x', $2, 400, 280, 'sync')`,
      [K1, day(-29)],
    )
    // 100 EUR at 10 EUR a thousand = 10000 planned; an owner and a deal type that must not leave.
    await sql(
      `UPDATE app.campaign
          SET price = 10, currency = 'EUR', amount = 100, amount_currency = 'EUR',
              owner_name = 'Olga Owner', deal_type = 'Closed Deal Type',
              external_system = 'salesforce', external_id = '006CLOSEDREF000022'
        WHERE id = $1`,
      [K1],
    )
    await addCampaign({
      id: K2,
      billed: AGENCY_B,
      client: BRAND_X,
      type: 'indirect',
      industry: 'Retail',
      country: 'Germany',
      starts: -120,
      ends: -60,
      days: [
        [-110, 1000, 500, 50],
        [-109, 1000, 500, 50],
        [-108, 1000, 500, 50],
      ],
      clicks: 60,
    })
    await addCampaign({
      id: K3,
      billed: BRAND_X,
      client: BRAND_X,
      type: 'direct',
      industry: 'Retail',
      country: 'Austria',
      source: 'nexd',
      starts: -200,
      ends: -150,
      days: [
        [-190, 1000, 900, 100],
        [-189, 1000, 900, 100],
        [-188, 1000, 900, 100],
        [-187, 1000, 900, 100],
        [-186, 1000, 900, 100],
      ],
      clicks: 200,
    })
    await addCampaign({
      id: K4,
      billed: AGENCY_A,
      client: BRAND_Y,
      type: 'indirect',
      industry: 'Automotive',
      country: 'Austria',
      starts: -20,
      ends: 30,
      days: [
        [-19, 1000, 500, null],
        [-18, 1000, 500, null],
        [-17, 0, 0, null],
      ],
      clicks: 1000,
    })
    await addCampaign({
      id: K5,
      billed: AGENCY_A,
      starts: -100,
      ends: -80,
      days: [
        [-90, 100, null, null],
        [-89, 100, null, null],
        [-88, 100, null, null],
      ],
      clicks: 24,
    })
    await addCampaign({
      id: K6,
      billed: AGENCY_A,
      client: BRAND_Y,
      type: 'indirect',
      industry: 'Automotive',
      country: 'Austria',
      status: 'archived',
      starts: -40,
      ends: 40,
      days: [
        [-15, 99999, 99999, 99999],
        [-14, 99999, 99999, 99999],
        [-13, 99999, 99999, 99999],
      ],
      clicks: 9999,
    })
    await addCampaign({
      id: K7,
      billed: AGENCY_A,
      client: BRAND_Y,
      type: 'indirect',
      industry: 'Retail',
      starts: -5,
    })
    await addCampaign({
      id: K8,
      billed: AGENCY_A,
      client: BRAND_Y,
      type: 'indirect',
      country: 'Switzerland',
      starts: -800,
      ends: -700,
      days: [
        [-790, 300, null, null],
        [-789, 300, null, null],
        [-788, 300, null, null],
      ],
      clicks: 9,
    })
    await addCampaign({
      id: K9,
      billed: AGENCY_B,
      client: BRAND_Z,
      type: 'indirect',
      starts: null,
      days: [[-40, 700, 350, null]],
    })
    await asReader()
  })

  const NO_STATS = { ctr: null, viewability: null, engagement_rate: null }

  /** The whole default window: K1–K5. K4 counts, and is in no mean. */
  const OVERALL: Summary = {
    key: 'all',
    name: null,
    campaigns: 5,
    eligible: 4,
    impressions: 14300,
    engagements: 650,
    low_sample: true,
    sources: ['nexd', 'zeus'],
    stats: {
      // 0.01, 0.02, 0.04, 0.08
      ctr: { avg: 0.0375, p50: 0.03, p75: 0.05, p90: 0.068, n: 4 },
      // 0.5, 0.7, 0.9: K5's source does not measure it
      viewability: { avg: 0.7, p50: 0.7, p75: 0.8, p90: 0.86, n: 3 },
      // 0.05, 0.1
      engagement_rate: { avg: 0.075, p50: 0.075, p75: 0.0875, p90: 0.095, n: 2 },
    },
    trends: {
      // K1 (0.01) against K2 and K5 (0.02, 0.08)
      ctr: { trend: 'declining', change: -0.8 },
      // K1 (0.7) against K2 (0.5)
      viewability: { trend: 'improving', change: 0.4 },
      // No recent campaign measures it.
      engagement_rate: null,
    },
  }

  const RETAIL: Summary = {
    key: 'Retail',
    name: 'Retail',
    campaigns: 3,
    eligible: 3,
    impressions: 12000,
    engagements: 650,
    low_sample: true,
    sources: ['nexd', 'zeus'],
    stats: {
      ctr: { avg: 0.0233, p50: 0.02, p75: 0.03, p90: 0.036, n: 3 },
      viewability: { avg: 0.7, p50: 0.7, p75: 0.8, p90: 0.86, n: 3 },
      engagement_rate: { avg: 0.075, p50: 0.075, p75: 0.0875, p90: 0.095, n: 2 },
    },
    trends: {
      ctr: { trend: 'declining', change: -0.5 },
      viewability: { trend: 'improving', change: 0.4 },
      engagement_rate: null,
    },
  }

  /** K4 alone: it counts, and nothing can be said about it. */
  const tooFewDays = (key: string, name: string | null): Summary => ({
    key,
    name,
    campaigns: 1,
    eligible: 0,
    impressions: 2000,
    engagements: null,
    low_sample: true,
    sources: ['zeus'],
    stats: NO_STATS,
    trends: NO_STATS,
  })

  describe('access', () => {
    it('lets a logged-in reader call the five', async () => {
      expect((await pool()).total).toBe(5)
      expect((await rankings('industry')).groups).toHaveLength(2)
      expect((await group('industry', 'Retail')).campaigns).toHaveLength(3)
      expect((await context(BRAND_X)).client?.name).toBe('cb Brand X')
      expect((await clients()).total).toBe(3)
    })

    it('refuses the browser key before a login', async () => {
      await asAnon()
      expect(await sqlstateOf(() => pool())).toBe(DENIED)
      expect(await sqlstateOf(() => rankings('industry'))).toBe(DENIED)
      expect(await sqlstateOf(() => group('industry', 'Retail'))).toBe(DENIED)
      expect(await sqlstateOf(() => context(BRAND_X))).toBe(DENIED)
      expect(await sqlstateOf(() => clients())).toBe(DENIED)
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
      'runs %s as its owner with an empty search path',
      async (signature) => {
        const [row] = await sql<{ definer: boolean; config: string[] | null }>(
          `SELECT prosecdef AS definer, proconfig AS config
             FROM pg_proc WHERE oid = $1::regprocedure`,
          [signature],
        )
        expect(row).toEqual({ definer: true, config: ['search_path=""'] })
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
        }>(
          `SELECT has_function_privilege('authenticated', p.oid, 'EXECUTE') AS reader,
                  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
                  has_function_privilege('public', p.oid, 'EXECUTE') AS everyone,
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
      },
    )

    // benchmark_mechanics and its helper benchmark_creatives are 0025's, and listed in
    // benchmark-mechanics.test.ts. Any other benchmark_ function must be in a list above.
    it('lists every function this migration added to the schema: none is left ungranted by accident', async () => {
      await asService()
      const rows = await sql<{ signature: string }>(
        `SELECT p.oid::regprocedure::text AS signature
           FROM pg_proc p
          WHERE p.pronamespace = 'analytics'::regnamespace
            AND (p.proname LIKE 'benchmark\\_%' OR p.proname IN ('list_clients', 'client_industries'))
            AND p.proname NOT IN ('benchmark_mechanics', 'benchmark_creatives')`,
      )
      expect(rows.map((row) => row.signature).sort()).toEqual(
        [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].sort(),
      )
    })

    it('refuses a reader who calls a helper directly', async () => {
      expect(
        await sqlstateOf(() => sql('SELECT * FROM analytics.benchmark_campaigns(NULL, NULL)')),
      ).toBe(DENIED)
      expect(
        await sqlstateOf(() =>
          sql(`SELECT * FROM analytics.benchmark_summaries(ARRAY['client'], NULL, NULL, true)`),
        ),
      ).toBe(DENIED)
      expect(await sqlstateOf(() => sql('SELECT * FROM analytics.client_industries()'))).toBe(
        DENIED,
      )
    })

    it('still gives a reader nothing of app.company or the client columns themselves', async () => {
      expect(await sqlstateOf(() => sql('SELECT name FROM app.company'))).toBe(DENIED)
      expect(await sqlstateOf(() => sql('SELECT client_company_id FROM app.campaign'))).toBe(DENIED)
      expect(await sqlstateOf(() => sql('SELECT country FROM app.campaign'))).toBe(DENIED)
    })

    it('never hands out what the deal keeps closed', async () => {
      const answers = [
        await pool(),
        await rankings('client'),
        await group('client', BRAND_X),
        await context(BRAND_X),
        await clients(),
      ]
      const text = JSON.stringify(answers)
      for (const closed of ['Olga Owner', 'Closed Deal Type', '006CLOSEDREF000022', '"amount"']) {
        expect(text, closed).not.toContain(closed)
      }
    })
  })

  describe('the math, in the helpers', () => {
    const value = async <T>(expression: string): Promise<T> => {
      await asService()
      return at(await sql<{ v: T }>(`SELECT ${expression} AS v`)).v
    }

    it('takes a percentile by linear interpolation between its neighbours', async () => {
      const of = (p: number) =>
        value<string>(`analytics.benchmark_percentile(ARRAY[0.01, 0.02, 0.04, 0.08], ${p})::text`)
      expect(await of(0)).toBe('0.01')
      expect(Number(await of(0.5))).toBe(0.03)
      expect(Number(await of(0.75))).toBe(0.05)
      expect(Number(await of(0.9))).toBe(0.068)
      expect(Number(await of(1))).toBe(0.08)
    })

    it('gives the one value of a list of one, and nothing for an empty list', async () => {
      expect(Number(await value(`analytics.benchmark_percentile(ARRAY[0.07], 0.9)::text`))).toBe(
        0.07,
      )
      expect(await value(`analytics.benchmark_percentile('{}'::numeric[], 0.5)`)).toBeNull()
    })

    it('summarises the values that are there: a null is not a 0', async () => {
      expect(await value(`analytics.benchmark_stats(ARRAY[0.08, NULL, 0.01, 0.04, 0.02])`)).toEqual(
        {
          avg: 0.0375,
          p50: 0.03,
          p75: 0.05,
          p90: 0.068,
          n: 4,
        },
      )
    })

    it.each([
      ['an empty list', `'{}'::numeric[]`],
      ['only nulls', 'ARRAY[NULL, NULL]::numeric[]'],
      ['no list', 'NULL::numeric[]'],
    ])('has no statistics for %s', async (_name, list) => {
      expect(await value(`analytics.benchmark_stats(${list})`)).toBeNull()
    })

    it('rounds a statistic once to 4 decimals, half away from zero', async () => {
      // The mean of 0.0001 and 0.0002 is 0.00015.
      const stats = await value<string>(`analytics.benchmark_stats(ARRAY[0.0001, 0.0002])::text`)
      expect(stats).toContain('"avg": 0.0002')
      expect(stats).toContain('"p50": 0.0002')
    })

    it.each<[string, string, Trend | null]>([
      ['more than 2% up', '0.01021, 0.01', { trend: 'improving', change: 0.021 }],
      ['exactly 2% up', '0.0102, 0.01', { trend: 'stable', change: 0.02 }],
      ['exactly 2% down', '0.0098, 0.01', { trend: 'stable', change: -0.02 }],
      ['more than 2% down', '0.00979, 0.01', { trend: 'declining', change: -0.021 }],
      ['no recent mean', 'NULL, 0.01', null],
      ['no prior mean', '0.01, NULL', null],
      ['a prior mean of 0', '0.01, 0', null],
    ])('reads a trend from two means: %s', async (_name, means, expected) => {
      expect(await value(`analytics.benchmark_trend(${means})`)).toEqual(expected)
    })
  })

  describe('analytics.benchmark_pool', () => {
    it('lists every campaign of the window, most impressions first', async () => {
      const page = await pool()
      expect(page.total).toBe(5)
      expect(page.rows.map((row) => row.id)).toEqual([K3, K1, K2, K4, K5])
    })

    it('has exactly the listed keys', async () => {
      for (const row of (await pool()).rows) expect(Object.keys(row).sort()).toEqual(CAMPAIGN_KEYS)
    })

    it('carries a campaign with both its companies and its numbers over every day it has', async () => {
      const row = (await pool()).rows.find((r) => r.id === K1)
      expect(row).toEqual({
        id: K1,
        name: 'cb campaign 11',
        company_id: AGENCY_A,
        company_name: 'cb agency Alpha',
        client_id: BRAND_X,
        client_name: 'cb Brand X',
        client_type: 'indirect',
        industry: 'Retail',
        country: 'Austria',
        primary_source: 'zeus',
        starts_on: day(-30),
        ends_on: day(10),
        // The first day is two rows (two languages): one day.
        active_days: 4,
        eligible: true,
        impressions: 4000,
        engagements: null,
        clicks: 40,
        ctr: 0.01,
        viewability: 0.7,
        engagement_rate: null,
        // 4000 of 10000 planned.
        delivery: 0.4,
      })
    })

    it('keeps what is not known null: no client, no industry, no country, no measured view', async () => {
      const row = (await pool()).rows.find((r) => r.id === K5)
      expect(row).toMatchObject({
        client_id: null,
        client_name: null,
        client_type: null,
        industry: null,
        country: null,
        viewability: null,
        engagement_rate: null,
        engagements: null,
        delivery: null,
        ctr: 0.08,
      })
    })

    it('counts a day without impressions as no active day: K4 is in, and not eligible', async () => {
      const row = (await pool()).rows.find((r) => r.id === K4)
      expect(row).toMatchObject({ active_days: 2, eligible: false, impressions: 2000, ctr: 0.5 })
    })

    it('never adds the other platform in, nor an internal CTA event', async () => {
      const page = await pool()
      const impressions = page.rows.reduce((sum, row) => sum + (row.impressions as number), 0)
      expect(impressions).toBe(14300)
      expect(page.rows.find((r) => r.id === K3)).toMatchObject({
        primary_source: 'nexd',
        clicks: 200,
      })
    })

    it('follows the primary source when it changes', async () => {
      await asService()
      await sql(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [K2])
      await asReader()
      const row = (await pool()).rows.find((r) => r.id === K2)
      // The other platform's rows: 3 days of 99999.
      expect(row).toMatchObject({ impressions: 299997, primary_source: 'nexd', clicks: 7777 })
    })

    it('leaves out an archived campaign, one without a start date and one without impressions', async () => {
      const ids = (await pool({ p_from: day(-2000), p_to: day(100) })).rows.map((row) => row.id)
      expect(ids.sort()).toEqual([K1, K2, K3, K4, K5, K8].sort())
    })

    describe('the window', () => {
      const idsIn = async (args: Record<string, unknown>) =>
        (await pool(args)).rows.map((row) => row.id).sort()

      it('is the last 12 months by default: a flight that ended before is out', async () => {
        expect(await idsIn({})).toEqual([K1, K2, K3, K4, K5].sort())
        expect(await idsIn({ p_from: null, p_to: null })).toEqual([K1, K2, K3, K4, K5].sort())
      })

      it('takes a flight that touches the days given, both ends included', async () => {
        // K2 ran from 120 to 60 days ago.
        expect(await idsIn({ p_from: day(-60), p_to: day(-60) })).toEqual([K2])
        expect(await idsIn({ p_from: day(-120), p_to: day(-120) })).toEqual([K2])
        expect(await idsIn({ p_from: day(-59), p_to: day(-41) })).toEqual([])
        expect(await idsIn({ p_from: day(-121), p_to: day(-121) })).toEqual([])
      })

      it('reaches further back than a year when asked', async () => {
        expect(await idsIn({ p_from: day(-900), p_to: day(-650) })).toEqual([K8])
      })

      it('is open on the side that is null', async () => {
        expect(await idsIn({ p_to: day(-130) })).toEqual([K3, K8].sort())
        expect(await idsIn({ p_from: day(-25) })).toEqual([K1, K4].sort())
      })

      it('chooses campaigns, never days: a campaign keeps the numbers of all its days', async () => {
        const [row] = (await pool({ p_from: day(-60), p_to: day(-60) })).rows
        expect(row).toMatchObject({ id: K2, impressions: 3000, active_days: 3, ctr: 0.02 })
      })
    })
  })

  describe('analytics.benchmark_rankings', () => {
    it('summarises the whole window, with a campaign of too few days counted and not averaged', async () => {
      expect((await rankings('industry')).overall).toEqual(OVERALL)
    })

    it('has exactly the listed keys, in the whole and in every group', async () => {
      const answer = await rankings('industry')
      expect(Object.keys(answer).sort()).toEqual(['dimension', 'groups', 'overall', 'ungrouped'])
      for (const summary of [answer.overall, ...answer.groups]) {
        expect(Object.keys(summary).sort()).toEqual(SUMMARY_KEYS)
      }
    })

    it('groups by industry, most impressions first, and counts what is in no group', async () => {
      const answer = await rankings('industry')
      expect(answer.dimension).toBe('industry')
      expect(answer.groups).toEqual([RETAIL, tooFewDays('Automotive', 'Automotive')])
      // K5 has no industry.
      expect(answer.ungrouped).toBe(1)
    })

    it('groups by client: one group for a client, through whichever company it is billed', async () => {
      const answer = await rankings('client')
      expect(answer.groups).toEqual([
        { ...RETAIL, key: BRAND_X, name: 'cb Brand X' },
        tooFewDays(BRAND_Y, 'CB brand Y'),
      ])
      expect(answer.ungrouped).toBe(1)
    })

    it('groups by market, as the country is spelled', async () => {
      const { groups, ungrouped } = await rankings('market')
      expect(groups.map((g) => [g.key, g.name, g.campaigns, g.eligible, g.impressions])).toEqual([
        ['Austria', 'Austria', 3, 2, 11000],
        ['Germany', 'Germany', 1, 1, 3000],
      ])
      // Austria's means are K1 and K3; K4 is there and not averaged.
      expect(at(groups).stats.ctr).toEqual({
        avg: 0.025,
        p50: 0.025,
        p75: 0.0325,
        p90: 0.037,
        n: 2,
      })
      expect(ungrouped).toBe(1)
    })

    it('groups by account: the billed company, and every direct deal together', async () => {
      const { groups, ungrouped } = await rankings('account')
      expect(groups.map((g) => [g.key, g.name, g.campaigns, g.impressions])).toEqual([
        // K1, K4 and K5: a deal whose type nobody stated is its billed company's.
        [AGENCY_A, 'cb agency Alpha', 3, 6300],
        ['direct', null, 1, 5000],
        [AGENCY_B, 'CB Agency beta', 1, 3000],
      ])
      expect(ungrouped).toBe(0)
    })

    it('says low_sample until a group has five eligible campaigns', async () => {
      await asService()
      for (const n of [31, 32]) {
        await addCampaign({
          id: uuid(n),
          billed: AGENCY_A,
          client: BRAND_X,
          type: 'indirect',
          industry: 'Retail',
          country: 'Austria',
          starts: -50,
          days: [
            [-49, 100, 50, null],
            [-48, 100, 50, null],
            [-47, 100, 50, null],
          ],
          clicks: 3,
        })
      }
      await asReader()
      const [retail] = (await rankings('industry')).groups
      expect(retail).toMatchObject({ key: 'Retail', campaigns: 5, eligible: 5, low_sample: false })
      expect((await rankings('industry')).overall).toMatchObject({ eligible: 6, low_sample: false })
    })

    it('follows the window', async () => {
      const answer = await rankings('client', { p_from: day(-900), p_to: day(-650) })
      expect(answer.overall).toMatchObject({ campaigns: 1, eligible: 1, impressions: 900 })
      expect(answer.groups.map((g) => g.key)).toEqual([BRAND_Y])
      expect(at(answer.groups).stats.ctr).toEqual({
        avg: 0.01,
        p50: 0.01,
        p75: 0.01,
        p90: 0.01,
        n: 1,
      })
    })

    it('answers a window without a campaign with a summary of nothing, never null', async () => {
      const answer = await rankings('industry', { p_from: day(-5000), p_to: day(-4000) })
      expect(answer).toEqual({
        dimension: 'industry',
        overall: {
          key: 'all',
          name: null,
          campaigns: 0,
          eligible: 0,
          impressions: 0,
          engagements: null,
          low_sample: true,
          sources: [],
          stats: NO_STATS,
          trends: NO_STATS,
        },
        ungrouped: 0,
        groups: [],
      })
    })

    it.each([
      ['an unknown name', 'mechanic'],
      ['the private one', 'all'],
      ['another case', 'Industry'],
      ['SQL', 'industry; DROP TABLE app.campaign'],
      ['a column', 'company_id'],
      ['nothing', ''],
      ['null', null],
    ])('refuses %s as a dimension', async (_name, dimension) => {
      expect(await sqlstateOf(() => rankings(dimension))).toBe(INVALID)
      expect((await pool()).total).toBe(5)
    })
  })

  describe('analytics.benchmark_group', () => {
    it('is one group beside the whole, with its campaigns, most impressions first', async () => {
      const answer = await group('client', BRAND_X)
      expect(Object.keys(answer).sort()).toEqual([
        'campaigns',
        'dimension',
        'group',
        'key',
        'overall',
      ])
      expect(answer.dimension).toBe('client')
      expect(answer.key).toBe(BRAND_X)
      expect(answer.group).toEqual({ ...RETAIL, key: BRAND_X, name: 'cb Brand X' })
      expect(answer.overall).toEqual(OVERALL)
      expect(answer.campaigns.map((row) => row.id)).toEqual([K3, K1, K2])
      for (const row of answer.campaigns) expect(Object.keys(row).sort()).toEqual(CAMPAIGN_KEYS)
    })

    it('is the same group the ranking shows, for every dimension', async () => {
      for (const dimension of ['industry', 'client', 'market', 'account']) {
        for (const ranked of (await rankings(dimension)).groups) {
          const one = await group(dimension, ranked.key)
          expect(one.group, `${dimension} ${ranked.key}`).toEqual(ranked)
          expect(one.campaigns).toHaveLength(ranked.campaigns)
        }
      }
    })

    it('has the direct deals under the key direct', async () => {
      const answer = await group('account', 'direct')
      expect(answer.group).toMatchObject({ key: 'direct', name: null, campaigns: 1 })
      expect(answer.campaigns.map((row) => row.id)).toEqual([K3])
    })

    it.each([
      ['a key nobody has', 'client', 'not-a-key'],
      ['a client without a campaign in the window', 'client', IDLE],
      ['a key of another dimension', 'industry', 'Austria'],
      ['a pattern', 'industry', '%'],
      ['SQL', 'industry', "Retail' OR '1'='1"],
      ['no key', 'industry', null],
    ])('answers %s with no group and no campaign', async (_name, dimension, key) => {
      const answer = await group(dimension, key)
      expect(answer.group).toBeNull()
      expect(answer.campaigns).toEqual([])
      expect(answer.overall).toEqual(OVERALL)
    })

    it('refuses an unknown dimension', async () => {
      expect(await sqlstateOf(() => group('mechanic', 'x'))).toBe(INVALID)
      expect(await sqlstateOf(() => group('all', 'all'))).toBe(INVALID)
    })

    it('follows the window', async () => {
      const answer = await group('client', BRAND_Y, { p_from: day(-900), p_to: day(-650) })
      expect(answer.campaigns.map((row) => row.id)).toEqual([K8])
      expect(answer.group).toMatchObject({ campaigns: 1, eligible: 1 })
    })
  })

  describe('analytics.benchmark_context', () => {
    it('sets a client beside its industry and beside everything', async () => {
      const answer = await context(BRAND_X)
      expect(Object.keys(answer).sort()).toEqual([
        'client',
        'client_stats',
        'industry_stats',
        'network_stats',
      ])
      expect(answer.client).toEqual({ id: BRAND_X, name: 'cb Brand X', industry: 'Retail' })
      expect(answer.client_stats).toEqual({ ...RETAIL, key: BRAND_X, name: 'cb Brand X' })
      expect(answer.industry_stats).toEqual(RETAIL)
      expect(answer.network_stats).toEqual(OVERALL)
    })

    it('takes the industry most of the client’s campaigns have; on a tie, the newest flight’s', async () => {
      // BRAND_Y: K4 Automotive (20 days ago), K7 Retail (5 days ago), K8 none. The archived K6
      // is Automotive and must not break the tie.
      const answer = await context(BRAND_Y)
      expect(answer.client).toEqual({ id: BRAND_Y, name: 'CB brand Y', industry: 'Retail' })
      // Its own campaigns in the window: K4. Its industry's: the three Retail ones.
      expect(answer.client_stats).toEqual(tooFewDays(BRAND_Y, 'CB brand Y'))
      expect(answer.industry_stats).toEqual(RETAIL)
    })

    it('prefers the industry of more campaigns to the newest one', async () => {
      await asService()
      await sql(
        `UPDATE app.campaign SET industry = 'Automotive', industry_source = 'map' WHERE id = $1`,
        [K8],
      )
      await asReader()
      expect((await context(BRAND_Y)).client?.industry).toBe('Automotive')
    })

    it('knows a client whose campaigns are all outside the window, with no numbers for it', async () => {
      const answer = await context(BRAND_Z)
      expect(answer.client).toEqual({ id: BRAND_Z, name: 'cb brand Z', industry: null })
      expect(answer.client_stats).toBeNull()
      expect(answer.industry_stats).toBeNull()
      expect(answer.network_stats).toEqual(OVERALL)
    })

    it.each([
      ['a company that is nobody’s client', AGENCY_A],
      ['a company without a campaign', IDLE],
      ['an id that is no company', uuid(99)],
    ])('says nothing about %s, and still gives the whole', async (_name, id) => {
      const answer = await context(id)
      expect(answer.client).toBeNull()
      expect(answer.client_stats).toBeNull()
      expect(answer.industry_stats).toBeNull()
      expect(answer.network_stats).toEqual(OVERALL)
    })

    it('follows the window', async () => {
      const answer = await context(BRAND_Y, { p_from: day(-900), p_to: day(-650) })
      expect(answer.client_stats).toMatchObject({ campaigns: 1, impressions: 900 })
      expect(answer.network_stats).toMatchObject({ campaigns: 1, impressions: 900 })
    })
  })

  describe('analytics.list_clients', () => {
    const X = {
      id: BRAND_X,
      name: 'cb Brand X',
      industry: 'Retail',
      industries: ['Retail'],
      countries: ['Austria', 'Germany'],
      accounts: [
        { id: AGENCY_A, name: 'cb agency Alpha' },
        { id: AGENCY_B, name: 'CB Agency beta' },
        { id: BRAND_X, name: 'cb Brand X' },
      ],
      campaigns: 3,
      live_campaigns: 1,
      direct_campaigns: 1,
      impressions: 12000,
      // The plain mean of its campaigns' rates: (0.01 + 0.02 + 0.04) / 3, not 300 / 12000.
      ctr: 0.0233,
      viewability: 0.7,
      engagement_rate: 0.075,
      sources: ['nexd', 'zeus'],
    }
    const Y = {
      id: BRAND_Y,
      name: 'CB brand Y',
      industry: 'Retail',
      industries: ['Automotive', 'Retail'],
      countries: ['Austria', 'Switzerland'],
      accounts: [{ id: AGENCY_A, name: 'cb agency Alpha' }],
      // K4, K7 and K8; never the archived K6.
      campaigns: 3,
      live_campaigns: 2,
      direct_campaigns: 0,
      impressions: 2900,
      // K4 (0.5) and K8 (0.01): no floor of days here.
      ctr: 0.255,
      viewability: 0.5,
      engagement_rate: null,
      sources: ['zeus'],
    }
    const Z = {
      id: BRAND_Z,
      name: 'cb brand Z',
      industry: null,
      industries: [],
      countries: [],
      accounts: [{ id: AGENCY_B, name: 'CB Agency beta' }],
      campaigns: 1,
      // No start date: not live.
      live_campaigns: 0,
      direct_campaigns: 0,
      impressions: 700,
      ctr: null,
      viewability: 0.5,
      engagement_rate: null,
      sources: ['zeus'],
    }

    it('lists the companies that are somebody’s client, by name, with what their campaigns add up to', async () => {
      const page = await clients()
      expect(page).toEqual({ total: 3, rows: [X, Y, Z] })
    })

    it('has exactly the listed keys', async () => {
      for (const row of (await clients()).rows) expect(Object.keys(row).sort()).toEqual(CLIENT_KEYS)
    })

    it('never lists a company that is only billed, nor one whose campaigns are all archived', async () => {
      await asService()
      await sql(`UPDATE app.campaign SET status = 'archived' WHERE client_company_id = $1`, [
        BRAND_Z,
      ])
      await asReader()
      expect(await clientIds()).toEqual([BRAND_X, BRAND_Y])
    })

    describe('the days covered', () => {
      it('bound the numbers: impressions and each campaign’s rates over those days', async () => {
        const page = await clients({ p_from: day(-31), p_to: day(0) })
        const [x, y, z] = page.rows
        // K1 alone delivered for X in the last month.
        expect(x).toMatchObject({
          impressions: 4000,
          ctr: 0.01,
          viewability: 0.7,
          engagement_rate: null,
        })
        expect(y).toMatchObject({ impressions: 2000, ctr: 0.5, viewability: 0.5 })
        expect(z).toMatchObject({ impressions: null, ctr: null, viewability: null })
      })

      it('never change which clients match, how many, or what they are', async () => {
        const all = await clients()
        const month = await clients({ p_from: day(-31), p_to: day(0) })
        expect(month.total).toBe(all.total)
        expect(month.rows.map((row) => [row.id, row.campaigns, row.live_campaigns])).toEqual(
          all.rows.map((row) => [row.id, row.campaigns, row.live_campaigns]),
        )
      })

      it('take a campaign’s rate over the days covered, not over its whole flight', async () => {
        await asService()
        // A second click row for K1, outside the last three weeks.
        await sql(
          `INSERT INTO analytics.cta_clicks
             (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
           VALUES ($1, 'zeus', 'de', '', 'clickthrough', $2, 60, 'sync')`,
          [K1, day(-26)],
        )
        await asReader()
        // Day -29: 40 clicks of 1000. Day -26: 60 of 1000.
        const first = at((await clients({ p_from: day(-29), p_to: day(-29), p_search: 'x' })).rows)
        const last = at((await clients({ p_from: day(-26), p_to: day(-26), p_search: 'x' })).rows)
        expect([first.impressions, first.ctr]).toEqual([1000, 0.04])
        expect([last.impressions, last.ctr]).toEqual([1000, 0.06])
      })
    })

    describe('filters', () => {
      it('by industry: a client with a campaign in any of them', async () => {
        expect(await clientIds({ p_industries: ['Automotive'] })).toEqual([BRAND_Y])
        expect(await clientIds({ p_industries: ['Retail'] })).toEqual([BRAND_X, BRAND_Y])
        expect(await clientIds({ p_industries: ['Automotive', 'Tech-Telco'] })).toEqual([BRAND_Y])
        expect(await clientIds({ p_industries: ['retail'] })).toEqual([])
      })

      it('by country', async () => {
        expect(await clientIds({ p_countries: ['Germany'] })).toEqual([BRAND_X])
        expect(await clientIds({ p_countries: ['Austria'] })).toEqual([BRAND_X, BRAND_Y])
        expect(await clientIds({ p_countries: ['Switzerland', 'Germany'] })).toEqual([
          BRAND_X,
          BRAND_Y,
        ])
      })

      it('by the company a campaign is billed to', async () => {
        expect(await clientIds({ p_account_ids: [AGENCY_B] })).toEqual([BRAND_X, BRAND_Z])
        expect(await clientIds({ p_account_ids: [AGENCY_A] })).toEqual([BRAND_X, BRAND_Y])
        expect(await clientIds({ p_account_ids: [BRAND_X] })).toEqual([BRAND_X])
        expect(await clientIds({ p_account_ids: [IDLE] })).toEqual([])
      })

      it('to the clients with a live campaign', async () => {
        expect(await clientIds({ p_live_only: true })).toEqual([BRAND_X, BRAND_Y])
        expect(await clientIds({ p_live_only: false })).toEqual([BRAND_X, BRAND_Y, BRAND_Z])
        expect(await clientIds({ p_live_only: null })).toEqual([BRAND_X, BRAND_Y, BRAND_Z])
      })

      it('counts a campaign as live only while it is active and today is inside its flight', async () => {
        await asService()
        // K1 is X's one live campaign.
        await sql(`UPDATE app.campaign SET status = 'draft' WHERE id = $1`, [K1])
        await asReader()
        expect(await clientIds({ p_live_only: true })).toEqual([BRAND_Y])
        await asService()
        await sql(`UPDATE app.campaign SET status = 'active', ends_on = $2 WHERE id = $1`, [
          K1,
          day(-2),
        ])
        await asReader()
        expect(await clientIds({ p_live_only: true })).toEqual([BRAND_Y])
      })

      it('combine by AND, and count what matches', async () => {
        expect(await clientIds({ p_industries: ['Retail'], p_countries: ['Germany'] })).toEqual([
          BRAND_X,
        ])
        expect(await clientIds({ p_account_ids: [AGENCY_B], p_live_only: true })).toEqual([BRAND_X])
        expect((await clients({ p_industries: ['Retail'], p_limit: 1 })).total).toBe(2)
      })

      it('take an empty list for "none of them": only null means no restriction', async () => {
        expect(await clients({ p_industries: [] })).toEqual({ total: 0, rows: [] })
        expect((await clients({ p_industries: null })).total).toBe(3)
      })

      it.each<[string, ClientArgs]>([
        ['an industry', { p_industries: ["Retail' OR '1'='1"] }],
        ['a country pattern', { p_countries: ['%'] }],
      ])('take %s as data, never as SQL or a pattern', async (_name, args) => {
        expect(await clients(args)).toEqual({ total: 0, rows: [] })
      })
    })

    describe('search', () => {
      it.each<[string, string[]]>([
        // Not 'brand y': Germany has a y, and every word may sit in another field.
        ['BRAND x', [BRAND_X]],
        ['retail', [BRAND_X, BRAND_Y]],
        ['germany', [BRAND_X]],
        ['brand germany', [BRAND_X]],
        ['brand', [BRAND_X, BRAND_Y, BRAND_Z]],
        ['agency', []],
        ['brand zzz', []],
      ])(
        'finds %j in a name, an industry or a country, every word somewhere',
        async (search, ids) => {
          expect(await clientIds({ p_search: search })).toEqual(ids)
        },
      )

      it.each([[''], ['   '], [' \t\n ']])('restricts nothing with %j', async (search) => {
        expect((await clients({ p_search: search })).total).toBe(3)
      })

      it('takes % and _ as the characters they are', async () => {
        expect(await clientIds({ p_search: '%' })).toEqual([])
        expect(await clientIds({ p_search: 'cb_brand' })).toEqual([])
      })
    })

    describe('sort', () => {
      it.each<[string, string[], string[]]>([
        ['name', [BRAND_X, BRAND_Y, BRAND_Z], [BRAND_Z, BRAND_Y, BRAND_X]],
        ['impressions', [BRAND_Z, BRAND_Y, BRAND_X], [BRAND_X, BRAND_Y, BRAND_Z]],
        ['live_campaigns', [BRAND_Z, BRAND_X, BRAND_Y], [BRAND_Y, BRAND_X, BRAND_Z]],
        // X and Y both have 3: the name breaks the tie, in both directions.
        ['campaigns', [BRAND_Z, BRAND_X, BRAND_Y], [BRAND_X, BRAND_Y, BRAND_Z]],
        // Nulls last in both directions: Z has no ctr, no engagement rate, no industry.
        ['ctr', [BRAND_X, BRAND_Y, BRAND_Z], [BRAND_Y, BRAND_X, BRAND_Z]],
        ['engagement_rate', [BRAND_X, BRAND_Y, BRAND_Z], [BRAND_X, BRAND_Y, BRAND_Z]],
        ['industry', [BRAND_X, BRAND_Y, BRAND_Z], [BRAND_X, BRAND_Y, BRAND_Z]],
        ['viewability', [BRAND_Y, BRAND_Z, BRAND_X], [BRAND_X, BRAND_Y, BRAND_Z]],
      ])('by %s, up and down', async (column, up, down) => {
        expect(await clientIds({ p_sort: column })).toEqual(up)
        expect(await clientIds({ p_sort: column, p_sort_desc: true })).toEqual(down)
      })

      it.each(['amount', 'NAME', '', 'name; DROP TABLE app.company', 'id'])(
        'falls back to the name for the unknown column %j, whatever the direction',
        async (column) => {
          expect(await clientIds({ p_sort: column })).toEqual([BRAND_X, BRAND_Y, BRAND_Z])
          expect(await clientIds({ p_sort: column, p_sort_desc: true })).toEqual([
            BRAND_X,
            BRAND_Y,
            BRAND_Z,
          ])
        },
      )

      it('sorts by a number over the days covered', async () => {
        // In the last month Y's campaigns have the higher mean ctr and fewer impressions.
        const args = { p_from: day(-31), p_to: day(0), p_sort_desc: true }
        expect(await clientIds({ ...args, p_sort: 'impressions' })).toEqual([
          BRAND_X,
          BRAND_Y,
          BRAND_Z,
        ])
        expect(await clientIds({ ...args, p_sort: 'ctr' })).toEqual([BRAND_Y, BRAND_X, BRAND_Z])
      })
    })

    describe('paging', () => {
      // Sorted by a summed number every client's campaigns are summed and the page is cut last;
      // otherwise the page is cut first and only its clients' campaigns are read. A client must
      // carry the same numbers whichever way its page was cut.
      it.each(['name', 'industry', 'campaigns', 'live_campaigns', 'bogus'])(
        'gives a client the same row on a page cut before the sums (by %s) as on one cut after',
        async (column) => {
          const summed = await clients({ p_sort: 'impressions', p_limit: 100 })
          const byId = new Map(summed.rows.map((row) => [row.id, row]))
          expect(summed.rows).toEqual(expect.arrayContaining([X, Y, Z]))

          for (const offset of [0, 1, 2]) {
            for (const desc of [false, true]) {
              const page = await clients({
                p_sort: column,
                p_sort_desc: desc,
                p_limit: 1,
                p_offset: offset,
              })
              expect(page.total).toBe(3)
              expect(page.rows).toHaveLength(1)
              expect(page.rows[0]).toEqual(byId.get(page.rows[0]?.id ?? ''))
            }
          }
        },
      )

      it('cuts a page sorted by a summed number in that order, over the days covered', async () => {
        const args = { p_from: day(-31), p_to: day(0), p_sort: 'ctr', p_sort_desc: true }
        const all = await clients({ ...args, p_limit: 100 })
        const pages = [
          await clients({ ...args, p_limit: 1 }),
          await clients({ ...args, p_limit: 1, p_offset: 1 }),
          await clients({ ...args, p_limit: 1, p_offset: 2 }),
        ]
        expect(pages.flatMap((page) => page.rows)).toEqual(all.rows)
        expect(all.rows.map((row) => row.id)).toEqual([BRAND_Y, BRAND_X, BRAND_Z])
      })

      it('cuts pages in the order of the sort, with the full total on each', async () => {
        const first = await clients({ p_limit: 2 })
        const second = await clients({ p_limit: 2, p_offset: 2 })
        expect([first.total, second.total]).toEqual([3, 3])
        expect([...first.rows, ...second.rows].map((row) => row.id)).toEqual([
          BRAND_X,
          BRAND_Y,
          BRAND_Z,
        ])
      })

      it('gives an empty page past the end, clamps the size to 1–100, and takes a negative offset for the first page', async () => {
        expect(await clients({ p_offset: 50 })).toEqual({ total: 3, rows: [] })
        expect((await clients({ p_limit: 0 })).rows).toHaveLength(1)
        expect((await clients({ p_limit: -3 })).rows).toHaveLength(1)
        expect((await clients({ p_limit: 100000 })).rows).toHaveLength(3)
        expect(await clientIds({ p_offset: -4, p_limit: 1 })).toEqual([BRAND_X])
      })

      it('takes an explicit null for every default', async () => {
        expect(
          await clients({
            p_search: null,
            p_industries: null,
            p_countries: null,
            p_account_ids: null,
            p_live_only: null,
            p_from: null,
            p_to: null,
            p_sort: null,
            p_sort_desc: null,
            p_limit: null,
            p_offset: null,
          }),
        ).toEqual(await clients())
      })
    })

    it('answers with nothing, never null, when there is no client', async () => {
      await asService()
      await sql('UPDATE app.campaign SET client_company_id = NULL')
      await asReader()
      expect(await clients()).toEqual({ total: 0, rows: [] })
    })
  })
})
