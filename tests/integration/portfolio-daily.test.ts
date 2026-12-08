import { beforeEach, describe, expect, it } from 'vitest'
import { at } from '../helpers.ts'
import { sqlstateOf, useTransactionalClient } from './db.ts'

// Migration 0028: analytics.portfolio_daily, the Overview's trend. Per day of the window, the
// counts of every campaign that is not archived, from its primary source, each rate's count with
// the impressions of the campaigns that measure it. It runs as the caller.
//
// Every test runs in a transaction that is rolled back. It first removes the campaigns that are
// there, so the fixture below is the whole world. Every call is made as `authenticated`, the role a
// signed-in browser has, by the arguments' names and with only those that are set.
//
// The fixture is built so that each rule can be broken. May 2026, unless said otherwise:
//
//   A  zeus  active, flight May. 2 May: 3 rows (2 languages, 2 tags); 3 May: game_started null;
//            4 May: a click and no impressions; 6 May: an internal event alone; 20 April: before
//            the window. NEXD rows far larger, and an internal CTA far larger than the real one,
//            so adding them in would show. 8 May: a device row alone.
//   B  nexd  active, no start date. Never measures in_view. 3 May: no engagement, no click row.
//            7 May: the only campaign that day.
//   C  zeus  archived, with numbers that would show.
//   D  zeus  flight April, a day in May. in_view measured on 15 April only, outside the window;
//            never game_started, never a click.
//   E  nexd  draft, no dates. 5 May: measured zeros, a click row of 0.

const DENIED = '42501' // insufficient_privilege
const SIGNATURE = 'analytics.portfolio_daily(date,date)'

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-0000000028${String(n).padStart(2, '0')}`

const COMPANY = uuid(1)
const A = uuid(11)
const B = uuid(12)
const C = uuid(13)
const D = uuid(14)
const E = uuid(15)
const IN_SCOPE = [A, B, D, E]

/** The four counts of analytics.campaign_daily this function shares. */
type CountKey = 'impressions' | 'viewable_impressions' | 'engagements' | 'clicks'
const DAY_KEYS = [
  'day',
  'campaigns',
  'impressions',
  'viewable_impressions',
  'viewability_impressions',
  'engagements',
  'engagement_rate_impressions',
  'clicks',
  'ctr_impressions',
].sort()

type Count = number | null
interface Day {
  day: string
  campaigns: number
  impressions: Count
  viewable_impressions: Count
  viewability_impressions: Count
  engagements: Count
  engagement_rate_impressions: Count
  clicks: Count
  ctr_impressions: Count
}
interface Portfolio {
  campaigns: number
  days: Day[]
}
type CampaignDay = Record<CountKey, Count> & { day: string }
interface CampaignDaily {
  sources: { source: string; days: CampaignDay[] }[]
}

const MAY = { p_from: '2026-05-01', p_to: '2026-05-31' }
const ALL_TIME = { p_from: '2000-01-01' }

/** A day with rows and nothing to divide: no campaign delivered impressions above 0. */
const nothingToRate = (day: string, impressions: Count): Day => ({
  day,
  campaigns: 0,
  impressions,
  viewable_impressions: null,
  viewability_impressions: null,
  engagements: null,
  engagement_rate_impressions: null,
  clicks: null,
  ctr_impressions: null,
})

const MAY_2: Day = {
  day: '2026-05-02',
  campaigns: 2,
  // A's three rows (1800) and B (4000); not A's NEXD rows, not C.
  impressions: 5800,
  // B never measures in_view: its impressions are not in the base.
  viewable_impressions: 1500,
  viewability_impressions: 1800,
  engagements: 155,
  engagement_rate_impressions: 5800,
  // A: 20 + 5, not the internal swipe nor its NEXD clicks; B: 8.
  clicks: 33,
  ctr_impressions: 5800,
}
const MAY_3: Day = {
  day: '2026-05-03',
  campaigns: 3,
  impressions: 2800,
  // A 500; D measured in_view in April only and adds 0, with its 200 impressions in the base.
  viewable_impressions: 500,
  viewability_impressions: 800,
  // A and B measure game_started and have none today: 0 over their 2600. D never measures it.
  engagements: 0,
  engagement_rate_impressions: 2600,
  // A and B measure clicks and have no click row today; D never had a click.
  clicks: 0,
  ctr_impressions: 2600,
}
const MAY_7: Day = {
  day: '2026-05-07',
  campaigns: 1,
  impressions: 1000,
  // B alone: nobody that day measures viewability.
  viewable_impressions: null,
  viewability_impressions: null,
  engagements: 20,
  engagement_rate_impressions: 1000,
  clicks: 3,
  ctr_impressions: 1000,
}
const MAY_DAYS: Day[] = [
  MAY_2,
  MAY_3,
  // A's click and no impressions: the day is on record, with nothing to divide.
  nothingToRate('2026-05-04', null),
  // E's measured zeros.
  nothingToRate('2026-05-05', 0),
  // A's internal event alone.
  nothingToRate('2026-05-06', null),
  MAY_7,
]
const APRIL_DAYS: Day[] = [
  {
    day: '2026-04-15',
    campaigns: 1,
    impressions: 100,
    viewable_impressions: 80,
    viewability_impressions: 100,
    engagements: null,
    engagement_rate_impressions: null,
    clicks: null,
    ctr_impressions: null,
  },
  {
    day: '2026-04-20',
    campaigns: 1,
    impressions: 50,
    viewable_impressions: 40,
    viewability_impressions: 50,
    engagements: 2,
    engagement_rate_impressions: 50,
    clicks: 0,
    ctr_impressions: 50,
  },
]

describe('analytics.portfolio_daily (0028)', () => {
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

  /** Called the way the frontend calls it: by name, with only the arguments that are set. */
  const portfolio = async (args: Record<string, unknown> = {}): Promise<Portfolio> => {
    const named = Object.keys(args).map((name, index) => `${name} => $${index + 1}`)
    return at(
      await sql<{ answer: Portfolio }>(
        `SELECT analytics.portfolio_daily(${named.join(', ')}) AS answer`,
        Object.values(args),
      ),
    ).answer
  }
  const daysOf = async (args: Record<string, unknown>): Promise<string[]> =>
    (await portfolio(args)).days.map((day) => day.day)
  const dayOf = async (day: string): Promise<Day> => {
    const found = (await portfolio(ALL_TIME)).days.find((d) => d.day === day)
    if (!found) throw new Error(`no day ${day}`)
    return found
  }

  beforeEach(async () => {
    await sql('DELETE FROM app.campaign')
    await sql(`INSERT INTO app.company (id, name) VALUES ($1, 'pfd Company')`, [COMPANY])
    await sql(
      `INSERT INTO app.campaign
         (id, company_id, name, status, primary_source, starts_on, ends_on)
       VALUES
         ($1, $6, 'pfd A', 'active',   'zeus', '2026-05-01', '2026-05-31'),
         ($2, $6, 'pfd B', 'active',   'nexd', NULL,         NULL),
         ($3, $6, 'pfd C', 'archived', 'zeus', '2026-05-01', '2026-05-31'),
         ($4, $6, 'pfd D', 'active',   'zeus', '2026-04-01', '2026-04-30'),
         ($5, $6, 'pfd E', 'draft',    'nexd', NULL,         NULL)`,
      [A, B, C, D, E, COMPANY],
    )
    await sql(
      `INSERT INTO analytics.advanced_analytics
         (campaign_id, source, language, campaign_tag, events_date,
          impressions, in_view, game_started, data_source)
       VALUES
         ($1, 'zeus', 'de', 'a', '2026-05-02',  1000,   900,    40, 'sync'),
         ($1, 'zeus', 'fr', 'a', '2026-05-02',   500,   400,    10, 'sync'),
         ($1, 'zeus', 'de', 'b', '2026-05-02',   300,   200,     5, 'sync'),
         ($1, 'zeus', 'de', 'a', '2026-05-03',   600,   500,  NULL, 'sync'),
         ($1, 'zeus', 'de', 'a', '2026-04-20',    50,    40,     2, 'sync'),
         ($1, 'nexd', 'de', '',  '2026-05-02', 99999, 99998, 99997, 'sync'),
         ($2, 'nexd', 'de', '',  '2026-05-02',  4000,  NULL,   100, 'sync'),
         ($2, 'nexd', 'de', '',  '2026-05-03',  2000,  NULL,  NULL, 'sync'),
         ($2, 'nexd', 'de', '',  '2026-05-07',  1000,  NULL,    20, 'sync'),
         ($3, 'zeus', 'de', '',  '2026-05-02', 77777, 77777, 77777, 'sync'),
         ($4, 'zeus', 'de', '',  '2026-04-15',   100,    80,  NULL, 'sync'),
         ($4, 'zeus', 'de', '',  '2026-05-03',   200,  NULL,  NULL, 'sync'),
         ($5, 'nexd', 'de', '',  '2026-05-05',     0,     0,     0, 'sync')`,
      [A, B, C, D, E],
    )
    await sql(
      `INSERT INTO analytics.cta (campaign_id, cta_id, name, is_internal_event) VALUES
         ($1, 'go', 'Go', false), ($1, 'swipe', 'Swipe', true),
         ($2, 'clickthrough', 'Click', false),
         ($3, 'go', 'Go', false),
         ($4, 'clickthrough', 'Click', false)`,
      [A, B, C, E],
    )
    await sql(
      `INSERT INTO analytics.cta_clicks
         (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
       VALUES
         ($1, 'zeus', 'de', 'a', 'go',           '2026-05-02',   20, 'sync'),
         ($1, 'zeus', 'de', 'b', 'go',           '2026-05-02',    5, 'sync'),
         ($1, 'zeus', 'de', 'a', 'swipe',        '2026-05-02',  400, 'sync'),
         ($1, 'zeus', 'de', 'a', 'go',           '2026-05-04',    7, 'sync'),
         ($1, 'zeus', 'de', 'a', 'swipe',        '2026-05-06',    9, 'sync'),
         ($1, 'nexd', 'de', '',  'go',           '2026-05-02', 7777, 'sync'),
         ($2, 'nexd', 'de', '',  'clickthrough', '2026-05-02',    8, 'sync'),
         ($2, 'nexd', 'de', '',  'clickthrough', '2026-05-07',    3, 'sync'),
         ($3, 'zeus', 'de', '',  'go',           '2026-05-02', 5555, 'sync'),
         ($4, 'nexd', 'de', '',  'clickthrough', '2026-05-05',    0, 'sync')`,
      [A, B, C, E],
    )
    await sql(
      `INSERT INTO analytics.device_daily
         (campaign_id, source, language, campaign_tag, device_type, events_date, impressions)
       VALUES ($1, 'zeus', 'de', 'a', 'mobile', '2026-05-08', 70)`,
      [A],
    )
    await asReader()
  })

  describe('access', () => {
    it('lets a logged-in reader call it with no argument, one, or both', async () => {
      expect(await portfolio(MAY)).toEqual({ campaigns: 3, days: MAY_DAYS })
      expect((await portfolio({ p_to: '2026-05-31' })).days).toEqual([...APRIL_DAYS, ...MAY_DAYS])
      expect((await portfolio()).days).toEqual(expect.any(Array))
    })

    it('refuses the browser key before a login', async () => {
      await asAnon()
      expect(await sqlstateOf(() => portfolio(MAY))).toBe(DENIED)
    })

    it('grants EXECUTE to authenticated only, not to PUBLIC', async () => {
      const [row] = await sql<{ reader: boolean; anon: boolean; everyone: boolean }>(
        `SELECT has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS reader,
                has_function_privilege('anon', $1::regprocedure, 'EXECUTE') AS anon,
                has_function_privilege('public', $1::regprocedure, 'EXECUTE') AS everyone`,
        [SIGNATURE],
      )
      expect(row).toEqual({ reader: true, anon: false, everyone: false })
    })

    it('runs as the caller with an empty search path, and reads nothing of the deal or a company', async () => {
      const [row] = await sql<{
        definer: boolean
        config: string[] | null
        volatility: string
        body: string
      }>(
        `SELECT prosecdef AS definer, proconfig AS config, provolatile AS volatility,
                prosrc AS body
           FROM pg_proc WHERE oid = $1::regprocedure`,
        [SIGNATURE],
      )
      expect(row).toMatchObject({ definer: false, config: ['search_path=""'], volatility: 's' })
      expect(row?.body).not.toMatch(/amount|price|app\.company|device_daily/i)
    })

    // No answer changes without it, only the time: inlined, Postgres asked every campaign what it
    // measures once per day it has (103 s instead of 5 on the migration header's larger data).
    it('asks each campaign once what it measures', async () => {
      const [row] = await sql<{ body: string }>(
        'SELECT prosrc AS body FROM pg_proc WHERE oid = $1::regprocedure',
        [SIGNATURE],
      )
      expect(row?.body).toMatch(/\bmeasures AS MATERIALIZED \(/)
    })

    it('takes two dates named p_from and p_to, both optional, and answers jsonb', async () => {
      const [row] = await sql<{
        names: string[]
        arguments: number
        defaults: number
        returns: string
      }>(
        `SELECT proargnames AS names, pronargs::int AS arguments,
                pronargdefaults::int AS defaults, prorettype::regtype::text AS returns
           FROM pg_proc WHERE oid = $1::regprocedure`,
        [SIGNATURE],
      )
      expect(row).toEqual({
        names: ['p_from', 'p_to'],
        arguments: 2,
        defaults: 2,
        returns: 'jsonb',
      })
    })

    it('is the one function this migration added: none is left open by accident', async () => {
      await asService()
      const rows = await sql<{ signature: string }>(
        `SELECT p.oid::regprocedure::text AS signature
           FROM pg_proc p
          WHERE p.pronamespace = 'analytics'::regnamespace AND p.proname LIKE 'portfolio%'`,
      )
      expect(rows.map((row) => row.signature)).toEqual([SIGNATURE])
    })
  })

  describe('the days', () => {
    it('answers every key of a day, and nothing else', async () => {
      const { days } = await portfolio(ALL_TIME)
      expect(days.length).toBeGreaterThan(0)
      for (const day of days) expect(Object.keys(day).sort()).toEqual(DAY_KEYS)
    })

    it('adds two campaigns up on one day, and never a second source or an archived campaign', async () => {
      expect(await dayOf('2026-05-02')).toEqual(MAY_2)
    })

    it('counts a day split by language and creative tag once', async () => {
      // A has three rows on 2 May and one on 3 May: one campaign each day.
      expect((await dayOf('2026-05-02')).campaigns).toBe(2)
      await asServiceDo(() => sql(`UPDATE app.campaign SET status = 'archived' WHERE id = $1`, [B]))
      expect(await dayOf('2026-05-02')).toEqual({
        day: '2026-05-02',
        campaigns: 1,
        impressions: 1800,
        viewable_impressions: 1500,
        viewability_impressions: 1800,
        engagements: 55,
        engagement_rate_impressions: 1800,
        clicks: 25,
        ctr_impressions: 1800,
      })
    })

    it('takes a campaign without a start date and a day outside a flight, but no archived campaign', async () => {
      // B has no start date; D's flight is April and it delivered on 3 May.
      expect((await dayOf('2026-05-03')).impressions).toBe(2800)
      expect((await dayOf('2026-05-07')).impressions).toBe(1000)
      // C is archived: its numbers are nowhere. Made active, they would show.
      await asServiceDo(() => sql(`UPDATE app.campaign SET status = 'active' WHERE id = $1`, [C]))
      expect((await dayOf('2026-05-02')).impressions).toBe(5800 + 77777)
      expect((await dayOf('2026-05-02')).clicks).toBe(33 + 5555)
    })

    it('lists only the days with a row, ascending, a device row alone not counting', async () => {
      expect(await daysOf(ALL_TIME)).toEqual([
        '2026-04-15',
        '2026-04-20',
        '2026-05-02',
        '2026-05-03',
        '2026-05-04',
        '2026-05-05',
        '2026-05-06',
        '2026-05-07',
      ])
    })

    it('keeps a day of click rows only, with null impressions and nothing to divide', async () => {
      expect(await dayOf('2026-05-04')).toEqual(nothingToRate('2026-05-04', null))
      // An internal event alone is a row too, and no click.
      expect(await dayOf('2026-05-06')).toEqual(nothingToRate('2026-05-06', null))
    })

    it('rates nothing on a day of measured zeros: a base is never 0', async () => {
      expect(await dayOf('2026-05-05')).toEqual(nothingToRate('2026-05-05', 0))
      const bases = (await portfolio(ALL_TIME)).days.flatMap((day) => [
        day.viewability_impressions,
        day.engagement_rate_impressions,
        day.ctr_impressions,
      ])
      expect(bases).not.toContain(0)
    })
  })

  describe('the window', () => {
    it('chooses days, both ends included', async () => {
      expect(await daysOf({ p_from: '2026-05-02', p_to: '2026-05-03' })).toEqual([
        '2026-05-02',
        '2026-05-03',
      ])
      expect(await daysOf({ p_from: '2026-05-03', p_to: '2026-05-03' })).toEqual(['2026-05-03'])
      expect(await daysOf({ p_from: '2026-04-21', p_to: '2026-05-01' })).toEqual([])
    })

    it('chooses days, never campaigns: a campaign brings only its days in the window', async () => {
      // A delivered on 20 April too; that day is not in May's answer.
      expect((await portfolio(MAY)).days.map((day) => day.day)).not.toContain('2026-04-20')
      expect((await portfolio({ p_from: '2026-04-20', p_to: '2026-04-20' })).days).toEqual([
        APRIL_DAYS[1],
      ])
    })

    it('is open on the side that is null', async () => {
      expect(await daysOf({ p_to: '2026-04-30' })).toEqual(['2026-04-15', '2026-04-20'])
      expect(await daysOf({ p_to: '2026-04-30', p_from: null })).toEqual([
        '2026-04-15',
        '2026-04-20',
      ])
      expect(await daysOf({ p_from: '2026-05-06' })).toEqual(['2026-05-06', '2026-05-07'])
    })

    it('is the last 12 months when both are null, as in the benchmarks', async () => {
      const { first, before } = at(
        await sql<{ first: string; before: string }>(
          `SELECT ((now() AT TIME ZONE 'UTC')::date - interval '12 months')::date AS first,
                  ((now() AT TIME ZONE 'UTC')::date - interval '12 months')::date - 1 AS before`,
        ),
      )
      await asServiceDo(() =>
        sql(
          `INSERT INTO analytics.advanced_analytics
             (campaign_id, source, language, campaign_tag, events_date, impressions, data_source)
           VALUES ($1, 'zeus', 'de', 'window', $2, 11, 'sync'),
                  ($1, 'zeus', 'de', 'window', $3, 13, 'sync')`,
          [A, first, before],
        ),
      )
      for (const args of [{}, { p_from: null, p_to: null }]) {
        const days = await daysOf(args)
        expect(days).toContain(first)
        expect(days).not.toContain(before)
      }
      // All time, as the frontend asks for it, reaches further back.
      expect(await daysOf(ALL_TIME)).toContain(before)
    })

    it('answers an empty window with no day and no campaign, never null', async () => {
      const empty = { campaigns: 0, days: [] }
      expect(await portfolio({ p_from: '2026-05-31', p_to: '2026-05-01' })).toEqual(empty)
      expect(await portfolio({ p_from: '2030-01-01' })).toEqual(empty)
      await asServiceDo(() => sql('DELETE FROM app.campaign'))
      expect(await portfolio(ALL_TIME)).toEqual(empty)
    })
  })

  describe('a rate divides by the impressions of the campaigns that measure it', () => {
    it('leaves a campaign that never measures viewability out of its base, and nulls a day nobody measures it', async () => {
      // B measures no viewability: in the impressions, not in the base.
      expect(await dayOf('2026-05-02')).toMatchObject({
        impressions: 5800,
        viewable_impressions: 1500,
        viewability_impressions: 1800,
      })
      // 7 May is B's alone.
      expect(await dayOf('2026-05-07')).toMatchObject({
        impressions: 1000,
        viewable_impressions: null,
        viewability_impressions: null,
      })
    })

    it('measures over every day on record, inside the window or not', async () => {
      // D's in_view is from 15 April; in May's window it still measures viewability on 3 May.
      expect((await portfolio(MAY)).days.find((day) => day.day === '2026-05-03')).toEqual(MAY_3)
    })

    it('adds 0 for a measured count without a value that day, with the impressions in the base', async () => {
      expect(await dayOf('2026-05-03')).toEqual(MAY_3)
    })

    it('never counts an internal event as a click, and a campaign with internal events only measures no clicks', async () => {
      await asServiceDo(async () => {
        // A's only real CTA becomes internal: A then measures no clicks at all.
        await sql(`UPDATE analytics.cta SET is_internal_event = true WHERE campaign_id = $1`, [A])
        await sql(`UPDATE app.campaign SET status = 'archived' WHERE id IN ($1, $2)`, [B, D])
      })
      expect(await dayOf('2026-05-02')).toMatchObject({ clicks: null, ctr_impressions: null })
      expect(await dayOf('2026-04-20')).toMatchObject({ clicks: null, ctr_impressions: null })
    })

    it('leaves clicks on a day without impressions out of the count', async () => {
      // A's 7 clicks of 4 May would show on 3 May's CTR if they were added in elsewhere.
      expect((await dayOf('2026-05-04')).clicks).toBeNull()
      // 2 May's 33 and 7 May's 3: nothing else is a click with impressions behind it.
      const clicks = (await portfolio(ALL_TIME)).days.reduce(
        (sum, day) => sum + (day.clicks ?? 0),
        0,
      )
      expect(clicks).toBe(33 + 3)
    })

    it('reads a campaign’s measures from its primary source only', async () => {
      // B's primary source, NEXD, never measures in_view. A Zeus row of B's with in_view does not
      // make B measure viewability, and is no day of its own.
      await asServiceDo(() =>
        sql(
          `INSERT INTO analytics.advanced_analytics
             (campaign_id, source, language, campaign_tag, events_date, impressions, in_view,
              data_source)
           VALUES ($1, 'zeus', 'de', '', '2026-03-01', 10, 10, 'sync')`,
          [B],
        ),
      )
      expect(await dayOf('2026-05-07')).toMatchObject({ viewability_impressions: null })
      expect(await daysOf(ALL_TIME)).not.toContain('2026-03-01')
    })
  })

  describe('campaigns', () => {
    it('counts a campaign once across the window, and per day on each day', async () => {
      const may = await portfolio(MAY)
      // A, B and D delivered in May; E only zeros, C is archived.
      expect(may.campaigns).toBe(3)
      expect(may.days.map((day) => day.campaigns)).toEqual([2, 3, 0, 0, 0, 1])
      expect((await portfolio(ALL_TIME)).campaigns).toBe(3)
      expect((await portfolio({ p_to: '2026-04-30' })).campaigns).toBe(2)
    })
  })

  // For one campaign alone, the days are its primary source's days in analytics.campaign_daily
  // (0024), with the two differences the migration's header names: no day for a device row alone,
  // and the rate rule. What a campaign measures is read from campaign_daily too: a count it has a
  // value for on some day.
  describe('for one campaign alone', () => {
    const DEVICE_ROW_ONLY: Record<string, string[]> = { [A]: ['2026-05-08'] }

    it.each(IN_SCOPE)('agrees with analytics.campaign_daily for %s', async (id) => {
      await asServiceDo(() =>
        sql(`UPDATE app.campaign SET status = 'archived' WHERE id <> $1`, [id]),
      )
      const [primary] = at(
        await sql<{ doc: CampaignDaily }>('SELECT analytics.campaign_daily($1) AS doc', [id]),
      ).doc.sources
      if (!primary) throw new Error(`campaign ${id} has no source`)
      const measures = (key: CountKey): boolean => primary.days.some((day) => day[key] !== null)

      const expected = primary.days
        .filter((day) => !(DEVICE_ROW_ONLY[id] ?? []).includes(day.day))
        .map((day): Day => {
          const active = (day.impressions ?? 0) > 0
          const rated = (key: 'viewable_impressions' | 'engagements' | 'clicks') =>
            active && measures(key)
          return {
            day: day.day,
            campaigns: active ? 1 : 0,
            impressions: day.impressions,
            viewable_impressions: rated('viewable_impressions')
              ? (day.viewable_impressions ?? 0)
              : null,
            viewability_impressions: rated('viewable_impressions') ? day.impressions : null,
            engagements: rated('engagements') ? (day.engagements ?? 0) : null,
            engagement_rate_impressions: rated('engagements') ? day.impressions : null,
            clicks: rated('clicks') ? (day.clicks ?? 0) : null,
            ctr_impressions: rated('clicks') ? day.impressions : null,
          }
        })
      const answer = await portfolio(ALL_TIME)

      expect(expected.length).toBeGreaterThan(0)
      expect(answer.days).toEqual(expected)
      expect(answer.campaigns).toBe(expected.some((day) => day.campaigns > 0) ? 1 : 0)
    })
  })
})
