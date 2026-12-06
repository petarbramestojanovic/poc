import { beforeEach, describe, expect, it } from 'vitest'
import { at } from '../helpers.ts'
import { sqlstateOf, useTransactionalClient } from './db.ts'

// Migration 0025: the benchmark by game mechanic. The unit is the creative, the mechanic is
// app.creative.type, and a creative's numbers are the rows of its campaign that carry its tag.
// One function runs as its owner, because it calls the benchmark helpers of 0022 that nobody is
// granted; its own helper is nobody's to call either.
//
// Every test runs in a transaction that is rolled back. It first removes the campaigns that are
// there, so the fixture below is the whole world and every count is exact. Dates are days from
// today (UTC, as the function reads it), since the window and the demand are measured from today.
//
// The fixture is built so that each rule can be broken. Every creative's day also has a row of the
// other platform under the same tag and a row of the campaign's own (tag ''), both far larger, so
// adding either in would show; two campaigns on different platforms have a creative with the same
// tag text; one creative has two days (one split by language into two rows) and a rate that would
// move the mean; one has no type; one campaign is archived, one has no start date, one ran two
// years ago.

const DENIED = '42501' // insufficient_privilege

const PUBLIC_FUNCTIONS = ['analytics.benchmark_mechanics(date,date)']
const PRIVATE_FUNCTIONS = ['analytics.benchmark_creatives(date,date)']

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-0000000025${String(n).padStart(2, '0')}`

const COMPANY = uuid(1)

const M1 = uuid(11)
const M2 = uuid(12)
const M3 = uuid(13)
const M4 = uuid(14)
const M5 = uuid(15)
const M6 = uuid(16)
const M7 = uuid(17)
const M8 = uuid(18)

const A = uuid(21)
const B = uuid(22)
const C = uuid(23)
const D = uuid(24)
const E = uuid(25)
const F = uuid(26)
const G = uuid(27)
const H = uuid(28)

/** The same text on two campaigns: two creatives, never one. */
const SHARED_TAG = 'bm-shared-tag'

const MECHANIC_KEYS = [
  'campaigns',
  'creatives',
  'eligible',
  'impressions',
  'mechanic',
  'started_prior',
  'started_recent',
  'stats',
]

interface Stats {
  avg: number
  p50: number
  p75: number
  p90: number
  n: number
}
type Metric = 'ctr' | 'viewability' | 'engagement_rate'
interface Mechanic {
  mechanic: string
  creatives: number
  eligible: number
  campaigns: number
  impressions: number
  started_recent: number
  started_prior: number
  stats: Record<Metric, Stats | null>
}
interface Answer {
  creatives: number
  untyped: number
  mechanics: Mechanic[]
}

/** [day offset, impressions, in_view, game_started, language (default de)] */
type Day = [number, number, number | null, number | null, string?]

interface Creative {
  id: string
  /** Default: the creative's own id, as for every creative created since 0012. */
  tag?: string
  type: string | null
  /** The primary source's rows. */
  days?: Day[]
  /** Clicks on the campaign's one real CTA, under the creative's tag, on its first day. */
  clicks?: number
}

interface Campaign {
  id: string
  source?: 'zeus' | 'nexd'
  status?: 'draft' | 'active' | 'archived'
  /** Days from today; null = no start date. */
  starts: number | null
  ends?: number | null
  creatives: Creative[]
}

describe('the benchmark by mechanic (0025)', () => {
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

  /** Calls the function with the arguments named, as the frontend's rpc does. */
  const mechanics = async (args: Record<string, unknown> = {}): Promise<Answer> => {
    const named = Object.keys(args).map((name, index) => `${name} => $${index + 1}`)
    const rows = await sql<{ answer: Answer }>(
      `SELECT analytics.benchmark_mechanics(${named.join(', ')}) AS answer`,
      Object.values(args),
    )
    return at(rows).answer
  }
  const mechanic = async (name: string, args: Record<string, unknown> = {}): Promise<Mechanic> => {
    const found = (await mechanics(args)).mechanics.find((m) => m.mechanic === name)
    if (!found) throw new Error(`no mechanic ${name}`)
    return found
  }
  const names = async (args: Record<string, unknown> = {}): Promise<string[]> =>
    (await mechanics(args)).mechanics.map((m) => m.mechanic)

  /** Runs a change as the service, then goes back to reading as a logged-in user. */
  const change = async (text: string, params: unknown[] = []): Promise<void> => {
    await asService()
    await sql(text, params)
    await asReader()
  }

  /**
   * A creative with its days on the campaign's primary source. Each day also gets a row of the
   * other platform under the same tag and a row of the campaign's own (tag ''), both far larger:
   * neither may ever be added.
   */
  const addCreative = async (
    campaignId: string,
    source: 'zeus' | 'nexd',
    c: Creative,
  ): Promise<void> => {
    const other = source === 'zeus' ? 'nexd' : 'zeus'
    const tag = c.tag ?? c.id
    await sql(
      `INSERT INTO app.creative (id, campaign_id, tag, type, name) VALUES ($1, $2, $3, $4, $5)`,
      [c.id, campaignId, tag, c.type, `bm secret creative ${c.id.slice(-2)}`],
    )
    for (const [offset, impressions, inView, started, language = 'de'] of c.days ?? []) {
      await sql(
        `INSERT INTO analytics.advanced_analytics
           (campaign_id, source, language, campaign_tag, events_date, impressions, in_view,
            game_started, data_source)
         VALUES ($1, $2, $5, $4, $6, $7, $8, $9, 'sync'),
                ($1, $3, $5, $4, $6, 99999, 99999, 99999, 'sync'),
                ($1, $2, $5, '', $6, 99999, 99999, 99999, 'sync')
         ON CONFLICT DO NOTHING`,
        [campaignId, source, other, tag, language, day(offset), impressions, inView, started],
      )
    }
    const [first] = c.days ?? []
    if (c.clicks !== undefined && first) {
      await sql(
        `INSERT INTO analytics.cta_clicks
           (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
         VALUES ($1, $2, 'de', $4, 'clickthrough', $5, $6, 'sync'),
                ($1, $2, 'de', $4, 'swipe',        $5, 5000, 'sync'),
                ($1, $3, 'de', $4, 'clickthrough', $5, 7777, 'sync'),
                ($1, $2, 'de', '', 'clickthrough', $5, 6666, 'sync')
         ON CONFLICT DO NOTHING`,
        [campaignId, source, other, tag, day(first[0]), c.clicks],
      )
    }
  }

  const addCampaign = async (c: Campaign): Promise<void> => {
    const source = c.source ?? 'zeus'
    await sql(
      `INSERT INTO app.campaign (id, company_id, name, status, primary_source, starts_on, ends_on)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7::date)`,
      [
        c.id,
        COMPANY,
        `bm secret campaign ${c.id.slice(-2)}`,
        c.status ?? 'active',
        source,
        c.starts === null ? null : day(c.starts),
        c.ends == null ? null : day(c.ends),
      ],
    )
    await sql(
      `INSERT INTO analytics.cta (campaign_id, cta_id, name, is_internal_event) VALUES
         ($1, 'clickthrough', 'Click', false), ($1, 'swipe', 'Swipe', true)`,
      [c.id],
    )
    for (const creative of c.creatives) await addCreative(c.id, source, creative)
  }

  // What each creative is, and the rate it ends up with over all its days:
  //
  //   M1  zeus  started 30 days ago, live          two creatives of different mechanics
  //     A  Swipe Card  tag shared  4 days (the first split de + fr)
  //        4000 impressions, ctr 0.0100, viewability 0.7000, engagement not measured
  //     B  Quiz                    3 days
  //        3000 impressions, ctr 0.0200, viewability 0.5000, engagement 0.0500
  //   M2  nexd  started 120 days ago, ended 60 ago  two creatives of the same mechanic
  //     C  Swipe Card  tag shared  5 days
  //        5000 impressions, ctr 0.0400, viewability 0.9000, engagement 0.1000
  //     D  Swipe Card              3 days
  //        300 impressions, ctr 0.0800, viewability and engagement not measured
  //   M3  zeus  started 20 days ago, live
  //     E  Swipe Card              2 days (the first split de + fr: 3 rows) + a day of 0
  //        2000 impressions, ctr 0.5000: too few days, left out of every mean
  //     F  no type                 3 days, 600 impressions
  //   M4  archived, Swipe Card, 99999 impressions a day: counts nowhere
  //   M5  no start date, Quiz, 700 impressions: counts nowhere
  //   M6  ran two years ago, Quiz, 900 impressions, ctr 0.0100
  //   M7  zeus  started 250 days ago, ended 200 ago
  //     G  Quiz                    3 days
  //        900 impressions, ctr 0.0300, viewability 0.6000, engagement 0.1000
  //   M8  zeus  started 150 days ago, ended 140 ago
  //     H  Memory                  3 days
  //        300 impressions, ctr 0.0200, viewability and engagement not measured
  beforeEach(async () => {
    await sql('DELETE FROM app.campaign')
    today = at(
      await sql<{ today: string }>(`SELECT (now() AT TIME ZONE 'UTC')::date AS today`),
    ).today
    await sql(`INSERT INTO app.company (id, name) VALUES ($1, 'bm secret company')`, [COMPANY])

    await addCampaign({
      id: M1,
      starts: -30,
      ends: 10,
      creatives: [
        {
          id: A,
          tag: SHARED_TAG,
          type: 'Swipe Card',
          days: [
            [-29, 600, 420, null],
            [-29, 400, 280, null, 'fr'],
            [-28, 1000, 700, null],
            [-27, 1000, 700, null],
            [-26, 1000, 700, null],
          ],
          clicks: 40,
        },
        {
          id: B,
          type: 'Quiz',
          days: [
            [-29, 1000, 500, 50],
            [-28, 1000, 500, 50],
            [-27, 1000, 500, 50],
          ],
          clicks: 60,
        },
      ],
    })
    // Rows under a tag that names no creative of the campaign: they count nowhere.
    await sql(
      `INSERT INTO analytics.advanced_analytics
         (campaign_id, source, language, campaign_tag, events_date, impressions, in_view,
          game_started, data_source)
       VALUES ($1, 'zeus', 'de', 'bm-nobody', $2, 88888, 88888, 88888, 'sync')`,
      [M1, day(-29)],
    )
    await sql(
      `INSERT INTO analytics.cta_clicks
         (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
       VALUES ($1, 'zeus', 'de', 'bm-nobody', 'clickthrough', $2, 8888, 'sync')`,
      [M1, day(-29)],
    )
    // What the CRM says the deal sold: closed, and never the mechanic.
    await sql(`UPDATE app.campaign SET creative_types = ARRAY['Closed Mechanic'] WHERE id = $1`, [
      M1,
    ])

    await addCampaign({
      id: M2,
      source: 'nexd',
      starts: -120,
      ends: -60,
      creatives: [
        {
          id: C,
          tag: SHARED_TAG,
          type: 'Swipe Card',
          days: [
            [-110, 1000, 900, 100],
            [-109, 1000, 900, 100],
            [-108, 1000, 900, 100],
            [-107, 1000, 900, 100],
            [-106, 1000, 900, 100],
          ],
          clicks: 200,
        },
        {
          id: D,
          type: 'Swipe Card',
          days: [
            [-110, 100, null, null],
            [-109, 100, null, null],
            [-108, 100, null, null],
          ],
          clicks: 24,
        },
      ],
    })
    await addCampaign({
      id: M3,
      starts: -20,
      ends: 30,
      creatives: [
        {
          id: E,
          type: 'Swipe Card',
          days: [
            [-19, 600, 300, null],
            [-19, 400, 200, null, 'fr'],
            [-18, 1000, 500, null],
            [-17, 0, 0, null],
          ],
          clicks: 1000,
        },
        {
          id: F,
          type: null,
          days: [
            [-19, 200, 100, null],
            [-18, 200, 100, null],
            [-17, 200, 100, null],
          ],
        },
      ],
    })
    await addCampaign({
      id: M4,
      status: 'archived',
      starts: -40,
      ends: 40,
      creatives: [
        {
          id: uuid(31),
          type: 'Swipe Card',
          days: [
            [-15, 99999, 99999, 99999],
            [-14, 99999, 99999, 99999],
            [-13, 99999, 99999, 99999],
          ],
          clicks: 9999,
        },
      ],
    })
    await addCampaign({
      id: M5,
      starts: null,
      creatives: [{ id: uuid(32), type: 'Quiz', days: [[-40, 700, 350, null]] }],
    })
    await addCampaign({
      id: M6,
      starts: -800,
      ends: -700,
      creatives: [
        {
          id: uuid(33),
          type: 'Quiz',
          days: [
            [-790, 300, null, null],
            [-789, 300, null, null],
            [-788, 300, null, null],
          ],
          clicks: 9,
        },
      ],
    })
    await addCampaign({
      id: M7,
      starts: -250,
      ends: -200,
      creatives: [
        {
          id: G,
          type: 'Quiz',
          days: [
            [-240, 300, 180, 30],
            [-239, 300, 180, 30],
            [-238, 300, 180, 30],
          ],
          clicks: 27,
        },
      ],
    })
    await addCampaign({
      id: M8,
      starts: -150,
      ends: -140,
      creatives: [
        {
          id: H,
          type: 'Memory',
          days: [
            [-149, 100, null, null],
            [-148, 100, null, null],
            [-147, 100, null, null],
          ],
          clicks: 6,
        },
      ],
    })
    await asReader()
  })

  /** A, C, D and E. E counts, and is in no mean. */
  const SWIPE_CARD: Mechanic = {
    mechanic: 'Swipe Card',
    creatives: 4,
    eligible: 3,
    campaigns: 3,
    impressions: 11300,
    started_recent: 2,
    started_prior: 2,
    stats: {
      // 0.01, 0.04, 0.08
      ctr: { avg: 0.0433, p50: 0.04, p75: 0.06, p90: 0.072, n: 3 },
      // 0.7, 0.9: D's source does not measure it
      viewability: { avg: 0.8, p50: 0.8, p75: 0.85, p90: 0.88, n: 2 },
      // 0.1: only C's does
      engagement_rate: { avg: 0.1, p50: 0.1, p75: 0.1, p90: 0.1, n: 1 },
    },
  }
  /** B and G. */
  const QUIZ: Mechanic = {
    mechanic: 'Quiz',
    creatives: 2,
    eligible: 2,
    campaigns: 2,
    impressions: 3900,
    started_recent: 1,
    started_prior: 0,
    stats: {
      ctr: { avg: 0.025, p50: 0.025, p75: 0.0275, p90: 0.029, n: 2 },
      viewability: { avg: 0.55, p50: 0.55, p75: 0.575, p90: 0.59, n: 2 },
      engagement_rate: { avg: 0.075, p50: 0.075, p75: 0.0875, p90: 0.095, n: 2 },
    },
  }
  /** H alone. */
  const MEMORY: Mechanic = {
    mechanic: 'Memory',
    creatives: 1,
    eligible: 1,
    campaigns: 1,
    impressions: 300,
    started_recent: 0,
    started_prior: 1,
    stats: {
      ctr: { avg: 0.02, p50: 0.02, p75: 0.02, p90: 0.02, n: 1 },
      viewability: null,
      engagement_rate: null,
    },
  }

  describe('access', () => {
    it('lets a logged-in reader call it', async () => {
      expect((await mechanics()).creatives).toBe(7)
    })

    it('refuses the browser key before a login', async () => {
      await asAnon()
      expect(await sqlstateOf(() => mechanics())).toBe(DENIED)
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

    // The benchmark functions of 0022 are listed in clients-and-benchmarks.test.ts, which leaves
    // these two out by name: a third one added here must be added to a list above.
    it('lists every function this migration added to the schema: none is left open by accident', async () => {
      await asService()
      const rows = await sql<{ signature: string }>(
        `SELECT p.oid::regprocedure::text AS signature
           FROM pg_proc p
          WHERE p.pronamespace = 'analytics'::regnamespace
            AND (p.proname LIKE 'benchmark\\_mechanic%' OR p.proname LIKE 'benchmark\\_creative%')`,
      )
      expect(rows.map((row) => row.signature).sort()).toEqual(
        [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].sort(),
      )
    })

    it('refuses a reader who calls a helper directly: its own, and the two of 0022 it reuses', async () => {
      expect(
        await sqlstateOf(() => sql('SELECT * FROM analytics.benchmark_creatives(NULL, NULL)')),
      ).toBe(DENIED)
      expect(await sqlstateOf(() => sql('SELECT analytics.benchmark_stats(ARRAY[0.1, 0.2])'))).toBe(
        DENIED,
      )
      expect(
        await sqlstateOf(() => sql('SELECT analytics.benchmark_percentile(ARRAY[0.1, 0.2], 0.5)')),
      ).toBe(DENIED)
    })

    it('hands out a mechanic a reader may already select, and leaves the deal’s creative types closed', async () => {
      const types = await sql<{ type: string | null }>(
        'SELECT DISTINCT type FROM app.creative WHERE type IS NOT NULL ORDER BY type',
      )
      expect(types.map((row) => row.type)).toEqual(['Memory', 'Quiz', 'Swipe Card'])
      expect(await sqlstateOf(() => sql('SELECT creative_types FROM app.campaign'))).toBe(DENIED)
    })

    it('names no company, no campaign and no creative, and never the deal’s creative types', async () => {
      const text = JSON.stringify([
        await mechanics(),
        await mechanics({ p_from: day(-2000), p_to: day(0) }),
      ])
      for (const closed of ['bm secret', 'Closed Mechanic', SHARED_TAG, COMPANY, M1, M2, A, C]) {
        expect(text, closed).not.toContain(closed)
      }
    })
  })

  describe('the answer', () => {
    it('is every mechanic of the window, most creatives first, beside the counts of the whole', async () => {
      expect(await mechanics()).toEqual({
        creatives: 7,
        untyped: 1,
        mechanics: [SWIPE_CARD, QUIZ, MEMORY],
      })
    })

    it('has exactly the listed keys', async () => {
      const answer = await mechanics()
      expect(Object.keys(answer).sort()).toEqual(['creatives', 'mechanics', 'untyped'])
      for (const row of answer.mechanics) {
        expect(Object.keys(row).sort()).toEqual(MECHANIC_KEYS)
        expect(Object.keys(row.stats).sort()).toEqual(['ctr', 'engagement_rate', 'viewability'])
      }
    })

    it('takes an explicit null for both days as the default window', async () => {
      expect(await mechanics({ p_from: null, p_to: null })).toEqual(await mechanics())
    })

    it('breaks a tie in creatives by the mechanic’s name, without regard to case', async () => {
      await asService()
      await addCreative(M8, 'zeus', { id: uuid(41), type: 'apple pie', days: [[-149, 50, 25, 5]] })
      await addCreative(M8, 'zeus', { id: uuid(42), type: 'Zebra', days: [[-149, 50, 25, 5]] })
      await asReader()
      expect(await names()).toEqual(['Swipe Card', 'Quiz', 'apple pie', 'Memory', 'Zebra'])
    })

    it('puts the mechanic with more creatives first, whatever its impressions', async () => {
      await asService()
      await addCreative(M8, 'zeus', { id: uuid(41), type: 'Memory', days: [[-149, 1, 1, 0]] })
      await addCreative(M8, 'zeus', { id: uuid(42), type: 'Memory', days: [[-148, 1, 1, 0]] })
      await asReader()
      expect(await names()).toEqual(['Swipe Card', 'Memory', 'Quiz'])
    })

    it('compares a mechanic as it is spelled: another spelling is another mechanic', async () => {
      await change(`UPDATE app.creative SET type = 'swipe card' WHERE id = $1`, [D])
      expect(await names()).toEqual(['Swipe Card', 'Quiz', 'Memory', 'swipe card'])
      expect((await mechanic('Swipe Card')).creatives).toBe(3)
    })
  })

  describe('a creative’s numbers', () => {
    it('are the rows that carry its tag in its own campaign: the same tag text elsewhere is another creative', async () => {
      // A (M1) and C (M2) share the tag text. Without C, A keeps its own numbers.
      await change('DELETE FROM app.creative WHERE id = $1', [C])
      const swipe = await mechanic('Swipe Card')
      expect(swipe.creatives).toBe(3)
      expect(swipe.impressions).toBe(4000 + 300 + 2000)
      // 0.01 (A) and 0.08 (D)
      expect(swipe.stats.ctr).toEqual({ avg: 0.045, p50: 0.045, p75: 0.0625, p90: 0.073, n: 2 })
      expect(swipe.stats.viewability).toEqual({ avg: 0.7, p50: 0.7, p75: 0.7, p90: 0.7, n: 1 })
    })

    it('never add the other platform, the campaign’s own rows, a tag that names no creative or an internal CTA event', async () => {
      const answer = await mechanics()
      expect(answer.mechanics.map((m) => m.impressions)).toEqual([11300, 3900, 300])
      expect((await mechanic('Quiz')).stats.ctr).toEqual(QUIZ.stats.ctr)
    })

    it('come from the campaign’s primary source, and follow it when it changes', async () => {
      await change(`UPDATE app.campaign SET primary_source = 'zeus' WHERE id = $1`, [M2])
      const swipe = await mechanic('Swipe Card')
      // C has 5 days and D 3 on the other platform, 99999 each, all of them in view.
      expect(swipe.impressions).toBe(4000 + 2000 + 5 * 99999 + 3 * 99999)
      expect(swipe.stats.viewability).toEqual({ avg: 0.9, p50: 1, p75: 1, p90: 1, n: 3 })
    })

    it('sum a creative across languages, and a day split by language is one day', async () => {
      // E has three rows with impressions on two days: it stays out of every mean.
      const swipe = await mechanic('Swipe Card')
      expect(swipe.eligible).toBe(3)
      expect(swipe.impressions).toBe(11300)
      // A's first day is 600 + 400 impressions and 420 + 280 in view: 0.7 over all its days.
      await change('DELETE FROM app.creative WHERE id = ANY ($1::uuid[])', [[C, D]])
      expect((await mechanic('Swipe Card')).stats.viewability?.avg).toBe(0.7)
    })

    it('keep a rate null when the source does not measure it: n is per metric', async () => {
      const swipe = await mechanic('Swipe Card')
      expect(swipe.eligible).toBe(3)
      expect(swipe.stats.ctr?.n).toBe(3)
      expect(swipe.stats.viewability?.n).toBe(2)
      expect(swipe.stats.engagement_rate?.n).toBe(1)
    })

    it('have no ctr without a click row, and a ctr of 0 with one of 0', async () => {
      // F has no click row; typed, it is one more creative with nothing to say about clicks.
      await change(`UPDATE app.creative SET type = 'Memory' WHERE id = $1`, [F])
      const memory = await mechanic('Memory')
      expect(memory.eligible).toBe(2)
      expect(memory.stats.ctr?.n).toBe(1)
      // 100 in view of 200 a day
      expect(memory.stats.viewability).toEqual({ avg: 0.5, p50: 0.5, p75: 0.5, p90: 0.5, n: 1 })

      await change(
        `INSERT INTO analytics.cta_clicks
           (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
         VALUES ($1, 'zeus', 'de', $2, 'clickthrough', $3, 0, 'sync')`,
        [M3, F, day(-19)],
      )
      // 0 (F) and 0.02 (H)
      expect((await mechanic('Memory')).stats.ctr).toEqual({
        avg: 0.01,
        p50: 0.01,
        p75: 0.015,
        p90: 0.018,
        n: 2,
      })
    })

    it('never clamp a rate the platform reports above 1', async () => {
      await change(
        `UPDATE analytics.advanced_analytics SET in_view = impressions * 2
          WHERE campaign_id = $1 AND campaign_tag = $2 AND source = 'zeus'`,
        [M8, H],
      )
      expect((await mechanic('Memory')).stats.viewability?.avg).toBe(2)
    })
  })

  describe('who is in', () => {
    it('counts a creative with fewer than 3 days of impressions, and leaves it out of every mean', async () => {
      const swipe = await mechanic('Swipe Card')
      expect(swipe).toMatchObject({ creatives: 4, eligible: 3, campaigns: 3, impressions: 11300 })
      // E's 0.5 would move it to 0.1575.
      expect(swipe.stats.ctr?.avg).toBe(0.0433)
    })

    it('takes it into the means from its third day with impressions', async () => {
      await change(
        `INSERT INTO analytics.advanced_analytics
           (campaign_id, source, language, campaign_tag, events_date, impressions, in_view, data_source)
         VALUES ($1, 'zeus', 'de', $2, $3, 1000, 500, 'sync')`,
        [M3, E, day(-16)],
      )
      const swipe = await mechanic('Swipe Card')
      expect(swipe).toMatchObject({ creatives: 4, eligible: 4, impressions: 12300 })
      // 0.01, 0.04, 0.08 and 1000 / 3000
      expect(swipe.stats.ctr).toMatchObject({ avg: 0.1158, n: 4 })
    })

    it('does not hide a mean of few creatives: the frontend decides from n', async () => {
      expect((await mechanic('Memory')).stats.ctr).toEqual(MEMORY.stats.ctr)
    })

    it('counts the campaigns of a mechanic once each, however many of its creatives they run', async () => {
      // C and D are both M2's.
      expect(await mechanic('Swipe Card')).toMatchObject({ creatives: 4, campaigns: 3 })
    })

    it('puts a creative without a type in no mechanic, and counts it in untyped', async () => {
      const answer = await mechanics()
      expect(answer).toMatchObject({ creatives: 7, untyped: 1 })
      expect(answer.mechanics.reduce((sum, m) => sum + m.creatives, 0)).toBe(7)

      await change(`UPDATE app.creative SET type = 'Quiz' WHERE id = $1`, [F])
      expect(await mechanics()).toMatchObject({ creatives: 8, untyped: 0 })
      expect((await mechanic('Quiz')).creatives).toBe(3)
    })

    it('leaves out an archived campaign’s creatives and those of one without a start date', async () => {
      // M4's 99999 a day and M5's 700 are nowhere.
      expect((await mechanic('Swipe Card')).impressions).toBe(11300)
      expect((await mechanic('Quiz')).impressions).toBe(3900)

      await change(`UPDATE app.campaign SET status = 'active' WHERE id = $1`, [M4])
      expect((await mechanic('Swipe Card')).creatives).toBe(5)
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [M5, day(-45)])
      expect((await mechanic('Quiz')).creatives).toBe(3)
    })

    it('leaves out a creative without impressions: no row, or only days of 0', async () => {
      await asService()
      await addCreative(M1, 'zeus', { id: uuid(41), type: 'Quiz' })
      await addCreative(M1, 'zeus', { id: uuid(42), type: 'Quiz', days: [[-29, 0, 0, 0]] })
      await addCreative(M1, 'zeus', { id: uuid(43), type: null, days: [[-29, 0, 0, 0]] })
      await asReader()
      expect(await mechanics()).toEqual({
        creatives: 7,
        untyped: 1,
        mechanics: [SWIPE_CARD, QUIZ, MEMORY],
      })
    })
  })

  describe('the window', () => {
    it('is the last 12 months by default: a flight that ended before is out', async () => {
      // M6 ran two years ago.
      expect((await mechanic('Quiz')).creatives).toBe(2)
    })

    it('reaches further back than a year when asked', async () => {
      const quiz = await mechanic('Quiz', { p_from: day(-2000), p_to: day(0) })
      expect(quiz).toMatchObject({ creatives: 3, eligible: 3, campaigns: 3, impressions: 4800 })
      // 0.01 (M6), 0.02, 0.03
      expect(quiz.stats.ctr).toEqual({ avg: 0.02, p50: 0.02, p75: 0.025, p90: 0.028, n: 3 })
    })

    it('takes a flight that touches the days given, both ends included', async () => {
      // M2 ran from 120 to 60 days ago.
      const swipe = (from: number, to: number) =>
        mechanics({ p_from: day(from), p_to: day(to) }).then(
          (answer) => answer.mechanics.find((m) => m.mechanic === 'Swipe Card')?.creatives ?? 0,
        )
      expect(await swipe(-60, -55)).toBe(2)
      expect(await swipe(-59, -55)).toBe(0)
      expect(await swipe(-130, -120)).toBe(2)
      expect(await swipe(-130, -121)).toBe(0)
    })

    it('is open on the side that is null', async () => {
      // Up to 100 days ago: M2, M6, M7 and M8 had started.
      expect(await mechanics({ p_to: day(-100) })).toMatchObject({ creatives: 5, untyped: 0 })
      // From 40 days ago: M1 and M3 are still running.
      expect(await mechanics({ p_from: day(-40) })).toMatchObject({ creatives: 3, untyped: 1 })
    })

    it('chooses creatives, never days: a creative keeps the numbers of all its days', async () => {
      // One day of M1's flight, the last of A's four days and after B's three.
      const answer = await mechanics({ p_from: day(-26), p_to: day(-26) })
      expect(answer.creatives).toBe(2)
      expect(answer.mechanics.map((m) => [m.mechanic, m.impressions, m.eligible])).toEqual([
        ['Quiz', 3000, 1],
        ['Swipe Card', 4000, 1],
      ])
    })

    it('answers a window without a creative with nothing, never null', async () => {
      expect(await mechanics({ p_from: day(-2000), p_to: day(-1900) })).toEqual({
        creatives: 0,
        untyped: 0,
        mechanics: [],
      })
    })

    it('answers nothing when there is no creative at all', async () => {
      await change('DELETE FROM app.campaign')
      expect(await mechanics()).toEqual({ creatives: 0, untyped: 0, mechanics: [] })
    })
  })

  describe('demand', () => {
    /** The day 3 or 6 months before `from`, as the database counts months. */
    const monthsBefore = async (months: number, from: string): Promise<string> =>
      at(
        await sql<{ day: string }>(
          `SELECT ($1::date - make_interval(months => $2))::date::text AS day`,
          [from, months],
        ),
      ).day
    const plus = (date: string, days: number): string => {
      const moved = new Date(`${date}T00:00:00Z`)
      moved.setUTCDate(moved.getUTCDate() + days)
      return moved.toISOString().slice(0, 10)
    }
    const demand = async (name: string, args: Record<string, unknown> = {}) => {
      const m = await mechanic(name, args)
      return [m.started_recent, m.started_prior]
    }

    it('counts a mechanic’s creatives by when their campaign started: the last 3 months, and the 3 before', async () => {
      // A and E against C and D; B alone; H alone, and G started too long ago for either.
      expect(await demand('Swipe Card')).toEqual([2, 2])
      expect(await demand('Quiz')).toEqual([1, 0])
      expect(await demand('Memory')).toEqual([0, 1])
    })

    it('counts a creative with too few days: it was booked', async () => {
      // E is in no mean and still one of the two recent ones.
      expect((await mechanic('Swipe Card')).eligible).toBe(3)
      expect(await demand('Swipe Card')).toEqual([2, 2])
    })

    it('is not cut by the start of the window: a prior creative whose flight ended before it still counts', async () => {
      // M2 ended 60 days ago: C and D are out of the window, and still booked in the prior months.
      expect(await mechanics({ p_from: day(-40) })).toEqual({
        creatives: 3,
        untyped: 1,
        mechanics: [
          {
            mechanic: 'Swipe Card',
            creatives: 2,
            eligible: 1,
            campaigns: 2,
            impressions: 6000,
            started_recent: 2,
            started_prior: 2,
            stats: {
              ctr: { avg: 0.01, p50: 0.01, p75: 0.01, p90: 0.01, n: 1 },
              viewability: { avg: 0.7, p50: 0.7, p75: 0.7, p90: 0.7, n: 1 },
              engagement_rate: null,
            },
          },
          {
            mechanic: 'Quiz',
            creatives: 1,
            eligible: 1,
            campaigns: 1,
            impressions: 3000,
            started_recent: 1,
            started_prior: 0,
            stats: {
              ctr: { avg: 0.02, p50: 0.02, p75: 0.02, p90: 0.02, n: 1 },
              viewability: { avg: 0.5, p50: 0.5, p75: 0.5, p90: 0.5, n: 1 },
              engagement_rate: { avg: 0.05, p50: 0.05, p75: 0.05, p90: 0.05, n: 1 },
            },
          },
        ],
      })
    })

    it('lists no mechanic that has no creative in the window, whatever was booked before it', async () => {
      // Memory's one creative (M8, prior) is out of this window, so there is no Memory row.
      expect(await names({ p_from: day(-40) })).toEqual(['Swipe Card', 'Quiz'])
      // A window nothing touches stays empty, though M2 started in the 3 months before its end.
      expect(await mechanics({ p_from: day(-50), p_to: day(-50) })).toEqual({
        creatives: 0,
        untyped: 0,
        mechanics: [],
      })
    })

    it('is measured from the end of the window when one is given', async () => {
      // From 100 days ago: M2 and M8 are recent, M7 is prior, and M1 and M3 had not started.
      const args = { p_to: day(-100) }
      expect(await demand('Swipe Card', args)).toEqual([2, 0])
      expect(await demand('Quiz', args)).toEqual([0, 1])
      expect(await demand('Memory', args)).toEqual([1, 0])
    })

    it('leaves out the creatives of an archived campaign and of one without a start date', async () => {
      // M4 would be a third recent Swipe Card.
      expect(await demand('Swipe Card')).toEqual([2, 2])
      await change(`UPDATE app.campaign SET status = 'active' WHERE id = $1`, [M4])
      expect(await demand('Swipe Card')).toEqual([3, 2])
    })

    it('leaves out a creative without impressions', async () => {
      await asService()
      await addCreative(M1, 'zeus', { id: uuid(41), type: 'Quiz' })
      await asReader()
      expect(await demand('Quiz')).toEqual([1, 0])
    })

    it('takes the day 3 months before the end as recent, and the day before it as prior', async () => {
      const edge = await monthsBefore(3, today)
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [M3, edge])
      expect(await demand('Swipe Card')).toEqual([2, 2])
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [
        M3,
        plus(edge, -1),
      ])
      expect(await demand('Swipe Card')).toEqual([1, 3])
    })

    it('takes the day 6 months before the end as prior, and the day before it as neither', async () => {
      const edge = await monthsBefore(6, today)
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [M3, edge])
      expect(await demand('Swipe Card')).toEqual([1, 3])
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [
        M3,
        plus(edge, -1),
      ])
      expect(await demand('Swipe Card')).toEqual([1, 2])
    })

    it('takes the last day of the window as recent, and a later start as neither', async () => {
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [M3, today])
      expect(await demand('Swipe Card')).toEqual([2, 2])
      // A campaign that starts tomorrow and already has rows: in the open window, not yet booked.
      await change(`UPDATE app.campaign SET starts_on = $2::date WHERE id = $1`, [M3, day(1)])
      expect(await mechanic('Swipe Card')).toMatchObject({
        creatives: 4,
        started_recent: 1,
        started_prior: 2,
      })
      // With an end given, today and no end read the same.
      expect(await demand('Swipe Card', { p_from: day(-365), p_to: today })).toEqual([1, 2])
    })
  })
})
