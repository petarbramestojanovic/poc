import { beforeEach, describe, expect, it } from 'vitest'
import { at } from '../helpers.ts'
import { sqlstateOf, useTransactionalClient } from './db.ts'

// Migration 0027: the two functions the frontend's campaign detail page reads for its Creatives
// view. A campaign's creatives per measurement source, with what the source delivered that no
// creative owns (analytics.campaign_creatives), and one creative's days per source
// (analytics.campaign_creative_daily). Both run as their owner, because they share a helper that
// nobody is granted; they hand out nothing a reader may not select.
//
// Every test runs in a transaction that is rolled back. It first removes the campaigns that are
// there, so the fixture below is the whole world. Every call is made as `authenticated`, the role
// a signed-in browser has.
//
// The fixture is built so that each rule can be broken:
//
//   K1  zeus   on both platforms, two links to Zeus (one per language). Its creatives:
//                A  typed, tagged with a text another campaign's creative carries too. Linked on
//                   Zeus through both links and on NEXD. Zeus: two languages, two days of zeros
//                   (one of them its last day), a day that is 0 in one language and not in the
//                   other, an internal event far larger than its clicks, a day only an internal
//                   event has. NEXD: far larger numbers, no in_view, engagements measured as 0,
//                   no click row.
//                B  no type, tagged with its own id. Linked on Zeus by a pixel only. One day
//                   whose rates round half way.
//                C  linked on NEXD only, no row anywhere.
//                D  neither a link nor a row.
//                E  no link: two click rows on Zeus, one of them an internal event.
//              Zeus also has rows of the campaign's own (tag '') and rows whose tag names no
//              creative. Rows of a third source it has no link to carry A's tag.
//   K2  nexd   no link at all. Its creative F carries A's tag text. One day of measured zeros
//              that is the campaign's own.
//   K3  nexd   archived, no creative: a row whose tag names nobody and one of its own. NEXD does
//              not measure in_view here. Linked to Zeus, which has no row.
//   K4  zeus   no row and no creative; its NEXD link is disabled.

const DENIED = '42501' // insufficient_privilege

const CREATIVES_FUNCTION = 'analytics.campaign_creatives(uuid)'
const DAILY_FUNCTION = 'analytics.campaign_creative_daily(uuid,uuid)'
const PUBLIC_FUNCTIONS = [CREATIVES_FUNCTION, DAILY_FUNCTION]
const PRIVATE_FUNCTIONS = ['analytics.campaign_creative_days(uuid,uuid)']

const uuid = (n: number): string =>
  `00000000-0000-4000-8000-0000000027${String(n).padStart(2, '0')}`

const COMPANY = uuid(1)

const K1 = uuid(11)
const K2 = uuid(12)
const K3 = uuid(13)
const K4 = uuid(14)
const EVERY_CAMPAIGN = [K1, K2, K3, K4]

const A = uuid(21)
const B = uuid(22)
const C = uuid(23)
const D = uuid(24)
const E = uuid(25)
const F = uuid(26)

const K1_ZEUS_DE = uuid(31)
const K1_ZEUS_FR = uuid(32)
const K1_NEXD = uuid(33)
const K4_NEXD = uuid(34)

/** An id that is well formed and names neither a campaign nor a creative. */
const NOBODY = uuid(99)

/** The same text on two campaigns: two creatives, never one. */
const SHARED_TAG = 'cc-shared-tag'
/** A tag no creative of K1 has. */
const GHOST_TAG = 'cc-ghost-tag'

const NEXD_CREDENTIAL = '00000000-0000-4000-8000-000000000011'
const ZEUS_CREDENTIAL = '00000000-0000-4000-8000-000000000012'

const COUNT_KEYS = ['impressions', 'viewable_impressions', 'engagements', 'clicks'] as const
const NUMBER_KEYS = [
  'first_day',
  'last_day',
  'active_days',
  ...COUNT_KEYS,
  'engagement_rate',
  'ctr',
  'viewability',
]
const UNASSIGNED_KEYS = [...NUMBER_KEYS].sort()
const CREATIVE_KEYS = ['id', 'name', 'mechanic', ...NUMBER_KEYS].sort()
const SOURCE_KEYS = ['creatives', 'is_primary', 'source', 'unassigned']
const DAY_KEYS = ['day', ...COUNT_KEYS].sort()

type Count = number | null
type CountKey = (typeof COUNT_KEYS)[number]

type Numbers = Record<CountKey, Count> & {
  first_day: string | null
  last_day: string | null
  active_days: number
  engagement_rate: Count
  ctr: Count
  viewability: Count
}
type Creative = Numbers & { id: string; name: string; mechanic: string | null }
interface SourceEntry {
  source: string
  is_primary: boolean
  creatives: Creative[]
  unassigned: Numbers | null
}
interface Creatives {
  sources: SourceEntry[]
}
type Day = Record<CountKey, Count> & { day: string }
interface Daily {
  sources: { source: string; days: Day[] }[]
}
/** A source's entry in analytics.get_campaign (0024), as far as these tests read it. */
type DetailSource = Record<CountKey, Count> & { source: string; is_primary: boolean }

/** A creative, or the unassigned rest, without a row: no number, no day, no active day. */
const NO_NUMBERS: Numbers = {
  first_day: null,
  last_day: null,
  active_days: 0,
  impressions: null,
  viewable_impressions: null,
  engagements: null,
  clicks: null,
  engagement_rate: null,
  ctr: null,
  viewability: null,
}
const NO_COUNTS = { impressions: null, viewable_impressions: null, engagements: null, clicks: null }
const ZEROS = { impressions: 0, viewable_impressions: 0, engagements: 0, clicks: 0 }

/** What counts add up to: null when none of them is there, as a sum over no row is. */
const sumOf = (counts: Count[]): Count => {
  const known = counts.filter((count) => count !== null)
  return known.length === 0 ? null : known.reduce((sum, count) => sum + count, 0)
}

describe('the campaign creative functions (0027)', () => {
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
  const change = (text: string, params: unknown[] = []): Promise<void> =>
    asServiceDo(() => sql(text, params))

  // Both are called the way the frontend calls them: by the arguments' names.
  const creativesOrNull = async (id: string | null): Promise<Creatives | null> =>
    at(
      await sql<{ doc: Creatives | null }>(
        'SELECT analytics.campaign_creatives(p_campaign_id => $1) AS doc',
        [id],
      ),
    ).doc
  const dailyOrNull = async (
    campaignId: string | null,
    creativeId: string | null,
  ): Promise<Daily | null> =>
    at(
      await sql<{ doc: Daily | null }>(
        `SELECT analytics.campaign_creative_daily(p_campaign_id => $1, p_creative_id => $2)
                  AS doc`,
        [campaignId, creativeId],
      ),
    ).doc
  const creatives = async (id: string): Promise<Creatives> => {
    const doc = await creativesOrNull(id)
    if (!doc) throw new Error(`no campaign ${id}`)
    return doc
  }
  const daily = async (campaignId: string, creativeId: string): Promise<Daily> => {
    const doc = await dailyOrNull(campaignId, creativeId)
    if (!doc) throw new Error(`no creative ${creativeId} of campaign ${campaignId}`)
    return doc
  }
  const sourceOf = async (id: string, source: string): Promise<SourceEntry> => {
    const entry = (await creatives(id)).sources.find((s) => s.source === source)
    if (!entry) throw new Error(`campaign ${id} has no source ${source}`)
    return entry
  }
  const creativeOf = async (id: string, source: string, creativeId: string): Promise<Creative> => {
    const creative = (await sourceOf(id, source)).creatives.find((c) => c.id === creativeId)
    if (!creative) throw new Error(`${source} of campaign ${id} lists no creative ${creativeId}`)
    return creative
  }
  const idsOf = async (id: string, source: string): Promise<string[]> =>
    (await sourceOf(id, source)).creatives.map((creative) => creative.id)
  const unassignedOf = async (id: string, source: string): Promise<Numbers | null> =>
    (await sourceOf(id, source)).unassigned
  const daysOf = async (campaignId: string, creativeId: string, source: string): Promise<Day[]> => {
    const entry = (await daily(campaignId, creativeId)).sources.find((s) => s.source === source)
    if (!entry) throw new Error(`campaign ${campaignId} has no source ${source}`)
    return entry.days
  }
  /** The sources of analytics.get_campaign: what both functions must agree with. */
  const detailSources = async (id: string): Promise<DetailSource[]> =>
    at(
      await sql<{ sources: DetailSource[] }>(
        `SELECT analytics.get_campaign(p_campaign_id => $1) -> 'sources' AS sources`,
        [id],
      ),
    ).sources
  /** A value of campaign_creatives as the JSON text the function wrote, to see its decimals. */
  const rawOf = async (id: string, path: string): Promise<string | null> =>
    at(
      await sql<{ value: string | null }>(
        'SELECT analytics.campaign_creatives($1) #>> $2::text[] AS value',
        [id, `{${path}}`],
      ),
    ).value

  const delivered = (
    campaignId: string,
    source: string,
    tag: string,
    day: string,
    impressions: Count,
    inView: Count = null,
    started: Count = null,
    language = 'de',
  ): Promise<void> =>
    change(
      `INSERT INTO analytics.advanced_analytics
         (campaign_id, source, language, campaign_tag, events_date,
          impressions, in_view, game_started, data_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sync')`,
      [campaignId, source, language, tag, day, impressions, inView, started],
    )
  const clicked = (
    campaignId: string,
    source: string,
    tag: string,
    ctaId: string,
    day: string,
    count: number,
  ): Promise<void> =>
    change(
      `INSERT INTO analytics.cta_clicks
         (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
       VALUES ($1, $2, 'de', $3, $4, $5, $6, 'sync')`,
      [campaignId, source, tag, ctaId, day, count],
    )

  beforeEach(async () => {
    await sql('DELETE FROM app.campaign')
    await sql(`INSERT INTO app.company (id, name) VALUES ($1, 'ccf Agency')`, [COMPANY])
    await sql(
      `INSERT INTO app.campaign
         (id, company_id, name, status, primary_source, languages, starts_on, ends_on)
       VALUES
         ($1, $5, 'ccf Main',     'active',   'zeus', '{de,fr}', '2026-03-01', '2026-03-31'),
         ($2, $5, 'ccf Unlinked', 'active',   'nexd', '{de}',    '2026-09-01', NULL),
         ($3, $5, 'ccf Archived', 'archived', 'nexd', '{}',      NULL,         '2026-04-30'),
         ($4, $5, 'ccf Silent',   'draft',    'zeus', '{de}',    NULL,         NULL)`,
      [K1, K2, K3, K4, COMPANY],
    )
    // B, C, D and E are tagged with their own id, as a creative created since 0012 is. A and F
    // carry the same text, each on its own campaign.
    await sql(
      `INSERT INTO app.creative (id, campaign_id, tag, type, name) VALUES
         ($1, $7, $9,       'Swipe Card', 'Swipe Card DE'),
         ($2::uuid, $7, $2::text, NULL, 'alpha Quiz'),
         ($3::uuid, $7, $3::text, 'Memory', 'Beta'),
         ($4::uuid, $7, $4::text, 'Quiz', 'Delta'),
         ($5::uuid, $7, $5::text, NULL, 'Echo'),
         ($6, $8, $9,       'Swipe Card', 'Other A')`,
      [A, B, C, D, E, F, K1, K2, SHARED_TAG],
    )
    await sql(
      `INSERT INTO external.campaign_link
         (id, campaign_id, source_id, credential_id, language, enabled, config)
       VALUES
         ($1, $5, 'zeus', $9, 'de', true,  '{"ccf_config": "ccf-closed-config"}'),
         ($2, $5, 'zeus', $9, 'fr', true,  '{}'),
         ($3, $5, 'nexd', $8, 'de', true,  '{}'),
         (gen_random_uuid(), $6, 'nexd', $8, 'de', true,  '{}'),
         (gen_random_uuid(), $6, 'zeus', $9, 'de', true,  '{}'),
         (gen_random_uuid(), $7, 'zeus', $9, 'de', true,  '{}'),
         ($4, $7, 'nexd', $8, 'de', false, '{}')`,
      [K1_ZEUS_DE, K1_ZEUS_FR, K1_NEXD, K4_NEXD, K1, K3, K4, NEXD_CREDENTIAL, ZEUS_CREDENTIAL],
    )
    // A is linked on Zeus through both links and on NEXD; B on Zeus by a pixel alone; C on NEXD
    // alone. The campaign-level entity names no creative.
    await sql(
      `INSERT INTO external.link_entity
         (link_id, source_id, level, external_id, role, label, campaign_tag, creative_id)
       VALUES
         ($1, 'zeus', 'campaign', 'ccf-zeus-campaign', NULL,         NULL,              '',       NULL),
         ($1, 'zeus', 'creative', 'ccf-zeus-a-de',     NULL,         'ccf Label A',     $7,       $4),
         ($2, 'zeus', 'creative', 'ccf-zeus-a-fr',     NULL,         'ccf Label A fr',  $7,       $4),
         ($1, 'zeus', 'pixel',    'ccf-zeus-pixel-b',  'engagement', 'ccf Label B',     $5::text, $5::uuid),
         ($3, 'nexd', 'creative', 'ccf-nexd-a',        NULL,         'ccf Label A too', $7,       $4),
         ($3, 'nexd', 'creative', 'ccf-nexd-c',        NULL,         'ccf Label C',     $6::text, $6::uuid)`,
      [K1_ZEUS_DE, K1_ZEUS_FR, K1_NEXD, A, B, C, SHARED_TAG],
    )
    await sql(
      `INSERT INTO analytics.advanced_analytics
         (campaign_id, source, language, campaign_tag, events_date,
          impressions, in_view, game_started, data_source)
       VALUES
         -- A on Zeus: 2200 impressions over 4 days, 2 of them with impressions.
         ($1, 'zeus',  'de', $4,       '2026-03-01',  1000,   900,    50, 'sync'),
         ($1, 'zeus',  'fr', $4,       '2026-03-01',   500,   450,    10, 'sync'),
         ($1, 'zeus',  'de', $4,       '2026-03-02',     0,     0,     0, 'sync'),
         ($1, 'zeus',  'fr', $4,       '2026-03-02',     0,     0,     0, 'sync'),
         ($1, 'zeus',  'de', $4,       '2026-03-03',     0,     0,     0, 'sync'),
         ($1, 'zeus',  'fr', $4,       '2026-03-03',   700,   600,     4, 'sync'),
         ($1, 'zeus',  'de', $4,       '2026-03-04',     0,     0,     0, 'sync'),
         -- B on Zeus: 1/32 and 3/32 are exactly half way between two 4-decimal numbers.
         ($1, 'zeus',  'de', $5::text, '2026-03-02',    32,     3,     1, 'sync'),
         -- Zeus's rows that no creative owns: the campaign's own, and a tag nobody has.
         ($1, 'zeus',  'de', '',       '2026-02-27',   300,   200,  NULL, 'sync'),
         ($1, 'zeus',  'de', '',       '2026-02-28',   100,    50,  NULL, 'sync'),
         ($1, 'zeus',  'de', $6,       '2026-02-28',    40,    30,     6, 'sync'),
         ($1, 'zeus',  'de', $6,       '2026-03-01',     0,     0,     0, 'sync'),
         -- A on NEXD: no in_view, engagements measured as 0.
         ($1, 'nexd',  'de', $4,       '2026-03-01', 90000,  NULL,     0, 'sync'),
         ($1, 'nexd',  'de', $4,       '2026-03-02', 10000,  NULL,     0, 'sync'),
         -- A third source K1 has no link to.
         ($1, 'brame', '',   $4,       '2026-03-01', 55555, 55555, 55555, 'live'),
         -- K2: F under A's tag text, and a day of zeros that is the campaign's own.
         ($2, 'nexd',  'de', $4,       '2026-09-01',   777,   700,    70, 'sync'),
         ($2, 'nexd',  'de', '',       '2026-09-02',     0,     0,     0, 'sync'),
         -- K3: no creative at all.
         ($3, 'nexd',  'de', 'x',      '2026-04-01',  5000,  NULL,   250, 'sync'),
         ($3, 'nexd',  'de', '',       '2026-04-02',   100,  NULL,     5, 'sync')`,
      [K1, K2, K3, SHARED_TAG, B, GHOST_TAG],
    )
    await sql(
      `INSERT INTO analytics.cta (campaign_id, cta_id, name, is_internal_event) VALUES
         ($1, 'go', 'Go', false), ($1, 'swipe', 'Swipe', true),
         ($2, 'clickthrough', 'Click', false)`,
      [K1, K2],
    )
    await sql(
      `INSERT INTO analytics.cta_clicks
         (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
       VALUES
         ($1, 'zeus', 'de', $3,       'go',           '2026-03-01',  30, 'sync'),
         ($1, 'zeus', 'fr', $3,       'go',           '2026-03-01',   5, 'sync'),
         ($1, 'zeus', 'de', $3,       'go',           '2026-03-03',   5, 'sync'),
         ($1, 'zeus', 'de', $3,       'swipe',        '2026-03-01', 500, 'sync'),
         ($1, 'zeus', 'de', $3,       'swipe',        '2026-03-05',   9, 'sync'),
         ($1, 'zeus', 'de', $4::text, 'go',           '2026-03-02',   1, 'sync'),
         ($1, 'zeus', 'de', $5::text, 'swipe',        '2026-03-06',   4, 'sync'),
         ($1, 'zeus', 'de', $5::text, 'go',           '2026-03-07',   2, 'sync'),
         ($1, 'zeus', 'de', '',       'go',           '2026-02-27',   7, 'sync'),
         ($1, 'zeus', 'de', $6,       'go',           '2026-03-08',   3, 'sync'),
         ($2, 'nexd', 'de', $3,       'clickthrough', '2026-09-01',   7, 'sync'),
         ($2, 'nexd', 'de', '',       'clickthrough', '2026-09-02',   0, 'sync')`,
      [K1, K2, SHARED_TAG, B, E, GHOST_TAG],
    )
    await asReader()
  })

  /** A on Zeus: two languages, four days of delivery, two of them with impressions. */
  const A_ON_ZEUS: Creative = {
    id: A,
    name: 'Swipe Card DE',
    mechanic: 'Swipe Card',
    first_day: '2026-03-01',
    last_day: '2026-03-04',
    active_days: 2,
    impressions: 2200,
    viewable_impressions: 1950,
    engagements: 64,
    clicks: 40,
    engagement_rate: 0.0291,
    ctr: 0.0182,
    viewability: 0.8864,
  }
  const B_ON_ZEUS: Creative = {
    id: B,
    name: 'alpha Quiz',
    mechanic: null,
    first_day: '2026-03-02',
    last_day: '2026-03-02',
    active_days: 1,
    impressions: 32,
    viewable_impressions: 3,
    engagements: 1,
    clicks: 1,
    engagement_rate: 0.0313,
    ctr: 0.0313,
    viewability: 0.0938,
  }
  /** E has clicks and no delivery row. */
  const E_ON_ZEUS: Creative = { id: E, name: 'Echo', mechanic: null, ...NO_NUMBERS, clicks: 2 }
  /** What Zeus delivered for K1 that no creative owns: 300 + 100 of its own, 40 + 0 of a ghost. */
  const K1_ZEUS_UNASSIGNED: Numbers = {
    first_day: '2026-02-27',
    last_day: '2026-03-01',
    active_days: 2,
    impressions: 440,
    viewable_impressions: 280,
    engagements: 6,
    clicks: 10,
    engagement_rate: 0.0136,
    ctr: 0.0227,
    viewability: 0.6364,
  }
  /** A on NEXD: the other platform, which measures no in_view and has no click row. */
  const A_ON_NEXD: Creative = {
    id: A,
    name: 'Swipe Card DE',
    mechanic: 'Swipe Card',
    first_day: '2026-03-01',
    last_day: '2026-03-02',
    active_days: 2,
    impressions: 100000,
    viewable_impressions: null,
    engagements: 0,
    clicks: null,
    engagement_rate: 0,
    ctr: null,
    viewability: null,
  }
  const C_ON_NEXD: Creative = { id: C, name: 'Beta', mechanic: 'Memory', ...NO_NUMBERS }

  describe('access', () => {
    it('lets a logged-in reader call both', async () => {
      expect((await creatives(K1)).sources).toHaveLength(2)
      expect((await daily(K1, A)).sources).toHaveLength(2)
    })

    it('refuses the browser key before a login', async () => {
      await asAnon()
      expect(await sqlstateOf(() => creativesOrNull(K1))).toBe(DENIED)
      expect(await sqlstateOf(() => dailyOrNull(K1, A))).toBe(DENIED)
      // Not found is refused like found: an id cannot be probed without a login.
      expect(await sqlstateOf(() => creativesOrNull(NOBODY))).toBe(DENIED)
      expect(await sqlstateOf(() => dailyOrNull(K1, NOBODY))).toBe(DENIED)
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

    it.each([
      [CREATIVES_FUNCTION, 'p_campaign_id uuid'],
      [DAILY_FUNCTION, 'p_campaign_id uuid, p_creative_id uuid'],
    ])('takes on %s the arguments (%s) and answers jsonb', async (signature, expected) => {
      const [row] = await sql<{ arguments: string; returns: string }>(
        `SELECT pg_get_function_identity_arguments(oid) AS arguments,
                prorettype::regtype::text AS returns
           FROM pg_proc WHERE oid = $1::regprocedure`,
        [signature],
      )
      expect(row).toEqual({ arguments: expected, returns: 'jsonb' })
    })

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

    // The other campaign_ functions are 0024's, listed in campaign-detail-functions.test.ts.
    it('lists every function this migration added to the schema: none is left open by accident', async () => {
      await asService()
      const rows = await sql<{ signature: string }>(
        `SELECT p.oid::regprocedure::text AS signature
           FROM pg_proc p
          WHERE p.pronamespace = 'analytics'::regnamespace
            AND p.proname LIKE 'campaign\\_creative%'`,
      )
      expect(rows.map((row) => row.signature).sort()).toEqual(
        [...PUBLIC_FUNCTIONS, ...PRIVATE_FUNCTIONS].sort(),
      )
    })

    it('refuses a reader who calls the helper directly', async () => {
      expect(
        await sqlstateOf(() =>
          sql('SELECT * FROM analytics.campaign_creative_days($1, NULL)', [K1]),
        ),
      ).toBe(DENIED)
    })

    it('reads only what a reader may select anyway: the functions hand out nothing closed', async () => {
      const [row] = await sql<{ tables: boolean[]; primary_source: boolean; company: boolean }>(
        `SELECT ARRAY(SELECT has_table_privilege('authenticated', t, 'SELECT')
                        FROM unnest($1::text[]) AS t) AS tables,
                has_column_privilege('authenticated', 'app.campaign', 'primary_source', 'SELECT')
                  AS primary_source,
                has_table_privilege('authenticated', 'app.company', 'SELECT') AS company`,
        [
          [
            'app.creative',
            'analytics.advanced_analytics',
            'analytics.cta_clicks',
            'analytics.cta',
            'external.campaign_link',
            'external.link_entity',
          ],
        ],
      )
      expect(row).toEqual({
        tables: [true, true, true, true, true, true],
        primary_source: true,
        company: false,
      })
      // Nothing else is named in a body: these six tables and app.campaign for the headline.
      const bodies = await sql<{ body: string }>(
        `SELECT prosrc AS body FROM pg_proc
          WHERE pronamespace = 'analytics'::regnamespace AND proname LIKE 'campaign\\_creative%'`,
      )
      expect(bodies).toHaveLength(3)
      const read = new Set(
        bodies.flatMap(({ body }) => body.match(/\b(?:app|external|analytics)\.\w+/g) ?? []),
      )
      expect([...read].sort()).toEqual([
        'analytics.advanced_analytics',
        'analytics.campaign_creative_days',
        'analytics.cta',
        'analytics.cta_clicks',
        'app.campaign',
        'app.creative',
        'external.campaign_link',
        'external.link_entity',
      ])
      for (const { body } of bodies) {
        expect(body).not.toMatch(/creative_types|external_id|label|config|amount|owner_name/)
      }
    })

    it('returns no platform id, no label, no config, no tag and nothing of the deal', async () => {
      await change(
        `UPDATE app.campaign
            SET creative_types = '{ccf Closed Creative Type}', deal_type = 'ccf Closed Deal',
                amount = 98765.43, amount_currency = 'XAU', owner_name = 'ccf Closed Owner',
                country = 'ccf Closedland', external_system = 'salesforce',
                external_id = '006CLOSEDREF000027'
          WHERE id = $1`,
        [K1],
      )
      const text = JSON.stringify([
        await creatives(K1),
        await daily(K1, A),
        await daily(K1, B),
        await creatives(K2),
      ])
      for (const unreturned of [
        'ccf-zeus-campaign',
        'ccf-zeus-a-de',
        'ccf-zeus-a-fr',
        'ccf-zeus-pixel-b',
        'ccf-nexd-a',
        'ccf-nexd-c',
        'ccf Label',
        'ccf-closed-config',
        'ccf_config',
        SHARED_TAG,
        GHOST_TAG,
        'ccf Closed',
        '98765.43',
        'XAU',
        '006CLOSEDREF000027',
        'ccf Agency',
        'ccf Main',
        '"tag"',
        'label',
        'external_id',
        'creative_types',
      ]) {
        expect(text, unreturned).not.toContain(unreturned)
      }
    })
  })

  describe('not found', () => {
    it('answers NULL for an id that names no campaign: not an error, not an empty object', async () => {
      expect(await creativesOrNull(NOBODY)).toBeNull()
      expect(await dailyOrNull(NOBODY, A)).toBeNull()
    })

    it('answers NULL for a creative nobody has', async () => {
      expect(await dailyOrNull(K1, NOBODY)).toBeNull()
      // A campaign's id is not a creative's.
      expect(await dailyOrNull(K1, K1)).toBeNull()
    })

    it('answers NULL for a creative of another campaign, whichever way round', async () => {
      expect(await dailyOrNull(K1, F)).toBeNull()
      expect(await dailyOrNull(K2, A)).toBeNull()
      // Both exist, and each is answered under its own campaign.
      expect(await dailyOrNull(K1, A)).not.toBeNull()
      expect(await dailyOrNull(K2, F)).not.toBeNull()
    })

    it('answers NULL for NULL, in either argument or both', async () => {
      expect(await creativesOrNull(null)).toBeNull()
      expect(await dailyOrNull(null, A)).toBeNull()
      expect(await dailyOrNull(K1, null)).toBeNull()
      expect(await dailyOrNull(null, null)).toBeNull()
    })

    it('answers NULL as SQL NULL, not as the JSON null', async () => {
      const [row] = await sql<Record<string, boolean>>(
        `SELECT analytics.campaign_creatives($1) IS NULL AS no_campaign,
                analytics.campaign_creatives(NULL) IS NULL AS null_campaign,
                analytics.campaign_creative_daily($1, $2) IS NULL AS daily_no_campaign,
                analytics.campaign_creative_daily($3, $1) IS NULL AS daily_no_creative,
                analytics.campaign_creative_daily($3, $4) IS NULL AS daily_other_campaign,
                analytics.campaign_creative_daily($3, NULL) IS NULL AS daily_null_creative,
                analytics.campaign_creative_daily(NULL, $2) IS NULL AS daily_null_campaign`,
        [NOBODY, A, K1, F],
      )
      expect(row).toEqual({
        no_campaign: true,
        null_campaign: true,
        daily_no_campaign: true,
        daily_no_creative: true,
        daily_other_campaign: true,
        daily_null_creative: true,
        daily_null_campaign: true,
      })
    })

    it('refuses an id that is no uuid, as the type does', async () => {
      expect(await sqlstateOf(() => creativesOrNull('not-an-id'))).toBe('22P02')
      expect(await sqlstateOf(() => dailyOrNull('not-an-id', A))).toBe('22P02')
      expect(await sqlstateOf(() => dailyOrNull(K1, 'not-an-id'))).toBe('22P02')
    })

    it('returns an archived campaign like any other', async () => {
      expect((await creatives(K3)).sources.map((s) => s.source)).toEqual(['nexd', 'zeus'])
      await change(`UPDATE app.campaign SET status = 'archived' WHERE id = $1`, [K1])
      expect(await creativeOf(K1, 'zeus', A)).toEqual(A_ON_ZEUS)
      expect(await daysOf(K1, A, 'zeus')).toHaveLength(5)
    })

    it('answers a campaign without a creative and without a row: sources, nothing in them', async () => {
      expect(await creatives(K4)).toEqual({
        sources: [
          { source: 'zeus', is_primary: true, creatives: [], unassigned: null },
          { source: 'nexd', is_primary: false, creatives: [], unassigned: null },
        ],
      })
    })
  })

  describe('analytics.campaign_creatives', () => {
    describe('shape', () => {
      it.each(EVERY_CAMPAIGN)('has exactly the listed keys at every level for %s', async (id) => {
        const doc = await creatives(id)
        expect(Object.keys(doc)).toEqual(['sources'])
        expect(doc.sources.length).toBeGreaterThan(0)
        for (const source of doc.sources) {
          expect(Object.keys(source).sort()).toEqual(SOURCE_KEYS)
          expect(Array.isArray(source.creatives)).toBe(true)
          for (const creative of source.creatives) {
            expect(Object.keys(creative).sort()).toEqual(CREATIVE_KEYS)
          }
          if (source.unassigned !== null) {
            expect(Object.keys(source.unassigned).sort()).toEqual(UNASSIGNED_KEYS)
          }
        }
      })

      it('gives a creative 13 keys and the unassigned rest its 10 number keys', async () => {
        const zeus = await sourceOf(K1, 'zeus')
        expect(Object.keys(at(zeus.creatives))).toHaveLength(13)
        expect(Object.keys(zeus.unassigned ?? {})).toHaveLength(10)
      })

      it('answers the whole of K1', async () => {
        expect(await creatives(K1)).toEqual({
          sources: [
            {
              source: 'zeus',
              is_primary: true,
              creatives: [B_ON_ZEUS, E_ON_ZEUS, A_ON_ZEUS],
              unassigned: K1_ZEUS_UNASSIGNED,
            },
            {
              source: 'nexd',
              is_primary: false,
              creatives: [C_ON_NEXD, A_ON_NEXD],
              unassigned: null,
            },
          ],
        })
      })
    })

    describe('sources', () => {
      it.each(EVERY_CAMPAIGN)('are those of get_campaign for %s, in its order', async (id) => {
        const expected = (await detailSources(id)).map((s) => [s.source, s.is_primary])
        expect(expected.length).toBeGreaterThan(0)
        expect((await creatives(id)).sources.map((s) => [s.source, s.is_primary])).toEqual(expected)
      })

      it('list the primary source without a link, and a link that is switched off', async () => {
        expect((await creatives(K2)).sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['nexd', true],
        ])
        expect((await creatives(K4)).sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['zeus', true],
          ['nexd', false],
        ])
      })

      it('do not list a source the campaign has rows of and no link to, whatever tag they carry', async () => {
        // K1 has rows of `brame` under A's tag: neither linked nor the headline.
        expect((await creatives(K1)).sources.map((s) => s.source)).toEqual(['zeus', 'nexd'])
        expect((await daily(K1, A)).sources.map((s) => s.source)).toEqual(['zeus', 'nexd'])
      })

      it('follow the primary source when it changes: only the order and the flag move', async () => {
        await change(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [K1])
        expect(await creatives(K1)).toEqual({
          sources: [
            {
              source: 'nexd',
              is_primary: true,
              creatives: [C_ON_NEXD, A_ON_NEXD],
              unassigned: null,
            },
            {
              source: 'zeus',
              is_primary: false,
              creatives: [B_ON_ZEUS, E_ON_ZEUS, A_ON_ZEUS],
              unassigned: K1_ZEUS_UNASSIGNED,
            },
          ],
        })
        expect((await daily(K1, A)).sources.map((s) => s.source)).toEqual(['nexd', 'zeus'])
        expect((await detailSources(K1)).map((s) => s.source)).toEqual(['nexd', 'zeus'])
      })

      it('list a primary source that is neither platform, with the creatives its rows name', async () => {
        await change(`UPDATE app.campaign SET primary_source = 'brame' WHERE id = $1`, [K1])
        const doc = await creatives(K1)
        expect(doc.sources.map((s) => [s.source, s.is_primary])).toEqual([
          ['brame', true],
          ['nexd', false],
          ['zeus', false],
        ])
        expect(at(doc.sources).creatives).toEqual([
          {
            id: A,
            name: 'Swipe Card DE',
            mechanic: 'Swipe Card',
            first_day: '2026-03-01',
            last_day: '2026-03-01',
            active_days: 1,
            impressions: 55555,
            viewable_impressions: 55555,
            engagements: 55555,
            clicks: null,
            engagement_rate: 1,
            ctr: null,
            viewability: 1,
          },
        ])
      })
    })

    describe('which creatives a source lists', () => {
      it('lists a creative with a link and no row, with every number and both days null and no active day', async () => {
        expect(await creativeOf(K1, 'nexd', C)).toEqual(C_ON_NEXD)
      })

      it('lists it only under the source it is linked on', async () => {
        expect(await idsOf(K1, 'nexd')).toContain(C)
        expect(await idsOf(K1, 'zeus')).not.toContain(C)
      })

      it('does not list a creative with neither a link nor a row, under any source', async () => {
        const doc = await creatives(K1)
        for (const source of doc.sources) {
          expect(
            source.creatives.map((c) => c.id),
            source.source,
          ).not.toContain(D)
        }
        expect(JSON.stringify(doc)).not.toContain('Delta')
      })

      it('lists a creative with rows and no link, and drops it once the rows are gone', async () => {
        // E has two click rows on Zeus and no entity anywhere.
        expect(await creativeOf(K1, 'zeus', E)).toEqual(E_ON_ZEUS)
        await change(
          `DELETE FROM analytics.cta_clicks WHERE campaign_id = $1 AND campaign_tag = $2`,
          [K1, E],
        )
        expect(await idsOf(K1, 'zeus')).toEqual([B, A])
      })

      it('lists a creative that only an internal event has a row for, without a number', async () => {
        await change(
          `DELETE FROM analytics.cta_clicks
            WHERE campaign_id = $1 AND campaign_tag = $2 AND cta_id = 'go'`,
          [K1, E],
        )
        expect(await creativeOf(K1, 'zeus', E)).toEqual({
          id: E,
          name: 'Echo',
          mechanic: null,
          ...NO_NUMBERS,
        })
      })

      it('lists a creative whose only entity is a pixel: any level counts', async () => {
        // B is on Zeus by its engagement pixel alone. Without its rows it is still listed.
        await change(
          `DELETE FROM analytics.advanced_analytics WHERE campaign_id = $1 AND campaign_tag = $2`,
          [K1, B],
        )
        await change(
          `DELETE FROM analytics.cta_clicks WHERE campaign_id = $1 AND campaign_tag = $2`,
          [K1, B],
        )
        expect(await creativeOf(K1, 'zeus', B)).toEqual({
          id: B,
          name: 'alpha Quiz',
          mechanic: null,
          ...NO_NUMBERS,
        })
      })

      it('lists a creative once per source, however many links and entities point at it', async () => {
        // A has an entity on each of K1's two Zeus links.
        expect((await idsOf(K1, 'zeus')).filter((id) => id === A)).toHaveLength(1)
        expect((await idsOf(K1, 'nexd')).filter((id) => id === A)).toHaveLength(1)
      })

      it('lists a creative linked through a link that is switched off', async () => {
        const created = uuid(41)
        await asServiceDo(async () => {
          await sql(
            `INSERT INTO app.creative (id, campaign_id, tag, name) VALUES ($1::uuid, $2, $1::text, 'Late')`,
            [created, K4],
          )
          await sql(
            `INSERT INTO external.link_entity
               (link_id, source_id, level, external_id, campaign_tag, creative_id)
             VALUES ($1, 'nexd', 'creative', 'ccf-nexd-late', $2::text, $2::uuid)`,
            [K4_NEXD, created],
          )
        })
        expect(await creatives(K4)).toEqual({
          sources: [
            { source: 'zeus', is_primary: true, creatives: [], unassigned: null },
            {
              source: 'nexd',
              is_primary: false,
              creatives: [{ id: created, name: 'Late', mechanic: null, ...NO_NUMBERS }],
              unassigned: null,
            },
          ],
        })
      })

      it('lists a creative under a second source as soon as that source has a row for its tag', async () => {
        await delivered(K1, 'zeus', C, '2026-03-09', 12)
        expect(await creativeOf(K1, 'zeus', C)).toMatchObject({
          impressions: 12,
          first_day: '2026-03-09',
          active_days: 1,
        })
        // Still without a number where it has a link and no row.
        expect(await creativeOf(K1, 'nexd', C)).toEqual(C_ON_NEXD)
      })

      it('gives a source without a creative an empty list, never null', async () => {
        for (const source of (await creatives(K3)).sources) {
          expect(source.creatives, source.source).toEqual([])
        }
      })
    })

    describe('order', () => {
      it('is by name without regard to case', async () => {
        // By bytes it would be Echo, Swipe Card DE, alpha Quiz.
        expect((await sourceOf(K1, 'zeus')).creatives.map((c) => c.name)).toEqual([
          'alpha Quiz',
          'Echo',
          'Swipe Card DE',
        ])
        expect((await sourceOf(K1, 'nexd')).creatives.map((c) => c.name)).toEqual([
          'Beta',
          'Swipe Card DE',
        ])
      })

      it('is by id between names that differ in case only, whichever is spelled how', async () => {
        await change(`UPDATE app.creative SET name = 'ECHO' WHERE id = $1`, [B])
        expect(await idsOf(K1, 'zeus')).toEqual([B, E, A])
        await asServiceDo(async () => {
          await sql(`UPDATE app.creative SET name = 'echo' WHERE id = $1`, [B])
          await sql(`UPDATE app.creative SET name = 'ECHO' WHERE id = $1`, [E])
        })
        expect(await idsOf(K1, 'zeus')).toEqual([B, E, A])
      })

      it('follows a creative that is renamed', async () => {
        await change(`UPDATE app.creative SET name = 'zulu' WHERE id = $1`, [B])
        expect(await idsOf(K1, 'zeus')).toEqual([E, A, B])
      })
    })

    describe('a creative’s numbers', () => {
      it('are the rows of its campaign and source that carry its tag: never the other platform', async () => {
        expect(await creativeOf(K1, 'zeus', A)).toEqual(A_ON_ZEUS)
        expect(await creativeOf(K1, 'nexd', A)).toEqual(A_ON_NEXD)
      })

      it('sum the languages: a day split in two is one day', async () => {
        // 03-01 is 1000 in German and 500 in French; one more language adds to the same day.
        await delivered(K1, 'zeus', SHARED_TAG, '2026-03-01', 10, 9, 1, 'it')
        expect(await creativeOf(K1, 'zeus', A)).toMatchObject({
          impressions: 2210,
          viewable_impressions: 1959,
          engagements: 65,
          active_days: 2,
        })
        expect(at(await daysOf(K1, A, 'zeus'))).toEqual({
          day: '2026-03-01',
          impressions: 1510,
          viewable_impressions: 1359,
          engagements: 61,
          clicks: 35,
        })
      })

      it('treat the same tag on another campaign as another creative', async () => {
        // F of K2 carries A's tag text: 777 impressions that are not A's, and A's are not F's.
        expect(await creatives(K2)).toEqual({
          sources: [
            {
              source: 'nexd',
              is_primary: true,
              creatives: [
                {
                  id: F,
                  name: 'Other A',
                  mechanic: 'Swipe Card',
                  first_day: '2026-09-01',
                  last_day: '2026-09-01',
                  active_days: 1,
                  impressions: 777,
                  viewable_impressions: 700,
                  engagements: 70,
                  clicks: 7,
                  engagement_rate: 0.0901,
                  ctr: 0.009,
                  viewability: 0.9009,
                },
              ],
              unassigned: {
                ...NO_NUMBERS,
                ...ZEROS,
                first_day: '2026-09-02',
                last_day: '2026-09-02',
              },
            },
          ],
        })
        expect((await creativeOf(K1, 'nexd', A)).impressions).toBe(100000)
        expect(JSON.stringify(await creatives(K1))).not.toContain(F)
      })

      it('leave a row that carries another campaign’s creative’s tag unassigned', async () => {
        // B is K1's. A row of K2 under B's tag names no creative of K2.
        await delivered(K2, 'nexd', B, '2026-09-03', 60)
        expect(await idsOf(K2, 'nexd')).toEqual([F])
        expect(await unassignedOf(K2, 'nexd')).toMatchObject({ impressions: 60, active_days: 1 })
        expect((await creativeOf(K1, 'zeus', B)).impressions).toBe(32)
      })

      it('carry the mechanic as it is spelled, and null when it is not known', async () => {
        expect((await creativeOf(K1, 'zeus', A)).mechanic).toBe('Swipe Card')
        expect((await creativeOf(K1, 'zeus', B)).mechanic).toBeNull()
        await change(`UPDATE app.creative SET type = 'swipe  card ' WHERE id = $1`, [A])
        expect((await creativeOf(K1, 'zeus', A)).mechanic).toBe('swipe  card ')
      })

      it('carry the mechanic that benchmark_mechanics lists the creative under', async () => {
        // The benchmark counts a creative of a campaign that is not archived and has a start
        // date, by its primary source: A on Zeus.
        const [row] = await sql<{ mechanics: string[] }>(
          `SELECT ARRAY(SELECT m->>'mechanic'
                          FROM jsonb_array_elements(
                                 analytics.benchmark_mechanics(p_from => '2026-03-01',
                                                               p_to => '2026-03-31')
                                 ->'mechanics') AS m) AS mechanics`,
        )
        expect(row?.mechanics).toContain((await creativeOf(K1, 'zeus', A)).mechanic)
      })
    })

    describe('clicks', () => {
      it('never count an internal event', async () => {
        // A's swipe (internal) has 509 over two days; only the 40 of `go` count.
        expect((await creativeOf(K1, 'zeus', A)).clicks).toBe(40)
        // E's swipe has 4; only the 2 of `go` count.
        expect((await creativeOf(K1, 'zeus', E)).clicks).toBe(2)
      })

      it('are null when only internal events were clicked', async () => {
        await change(`DELETE FROM analytics.cta_clicks WHERE campaign_id = $1 AND cta_id = 'go'`, [
          K1,
        ])
        expect(await creativeOf(K1, 'zeus', A)).toMatchObject({ clicks: null, ctr: null })
        expect(await unassignedOf(K1, 'zeus')).toMatchObject({ clicks: null, ctr: null })
      })

      it('count an event again once it is no longer internal', async () => {
        await change(
          `UPDATE analytics.cta SET is_internal_event = false
            WHERE campaign_id = $1 AND cta_id = 'swipe'`,
          [K1],
        )
        expect((await creativeOf(K1, 'zeus', A)).clicks).toBe(549)
        expect((await creativeOf(K1, 'zeus', E)).clicks).toBe(6)
      })
    })

    describe('unassigned', () => {
      it('is the rows tagged empty together with the rows whose tag names no creative', async () => {
        expect(await unassignedOf(K1, 'zeus')).toEqual(K1_ZEUS_UNASSIGNED)
      })

      it('takes in a row whose tag names no creative of the campaign', async () => {
        await delivered(K1, 'zeus', 'ccf-nobodys-tag', '2026-03-20', 500, 400, 20)
        expect(await unassignedOf(K1, 'zeus')).toMatchObject({
          impressions: 940,
          viewable_impressions: 680,
          engagements: 26,
          last_day: '2026-03-20',
          active_days: 3,
        })
        // No creative gained anything, and none appeared.
        expect((await sourceOf(K1, 'zeus')).creatives).toEqual([B_ON_ZEUS, E_ON_ZEUS, A_ON_ZEUS])
      })

      it('gives its rows up to a creative once one carries their tag', async () => {
        const created = uuid(42)
        await change(
          `INSERT INTO app.creative (id, campaign_id, tag, name) VALUES ($1, $2, $3, 'Found')`,
          [created, K1, GHOST_TAG],
        )
        expect(await creativeOf(K1, 'zeus', created)).toMatchObject({
          impressions: 40,
          viewable_impressions: 30,
          engagements: 6,
          clicks: 3,
          first_day: '2026-02-28',
          last_day: '2026-03-01',
          active_days: 1,
        })
        // What is left is the campaign's own: 300 + 100, no engagement measured, 7 clicks.
        expect(await unassignedOf(K1, 'zeus')).toEqual({
          first_day: '2026-02-27',
          last_day: '2026-02-28',
          active_days: 2,
          impressions: 400,
          viewable_impressions: 250,
          engagements: null,
          clicks: 7,
          engagement_rate: null,
          ctr: 0.0175,
          viewability: 0.625,
        })
      })

      it('is null when the source has no such row, beside creatives that have rows', async () => {
        expect(await unassignedOf(K1, 'nexd')).toBeNull()
        expect(await unassignedOf(K3, 'zeus')).toBeNull()
        const [row] = await sql<{ kind: string }>(
          `SELECT jsonb_typeof(analytics.campaign_creatives($1) #> '{sources,1,unassigned}') AS kind`,
          [K1],
        )
        expect(row).toEqual({ kind: 'null' })
      })

      it('is everything a source delivered when the campaign has no creative', async () => {
        expect(await sourceOf(K3, 'nexd')).toEqual({
          source: 'nexd',
          is_primary: true,
          creatives: [],
          unassigned: {
            first_day: '2026-04-01',
            last_day: '2026-04-02',
            active_days: 2,
            impressions: 5100,
            viewable_impressions: null,
            engagements: 255,
            clicks: null,
            engagement_rate: 0.05,
            ctr: null,
            viewability: null,
          },
        })
      })

      it('is an object without a number when only an internal event is unassigned', async () => {
        await asServiceDo(async () => {
          await sql(
            `INSERT INTO analytics.cta (campaign_id, cta_id, name, is_internal_event)
                     VALUES ($1, 'swipe', 'Swipe', true)`,
            [K4],
          )
          await sql(
            `INSERT INTO analytics.cta_clicks
               (campaign_id, source, language, campaign_tag, cta_id, events_date, cta_counter, data_source)
             VALUES ($1, 'zeus', 'de', '', 'swipe', '2026-05-01', 8, 'sync')`,
            [K4],
          )
        })
        expect(await unassignedOf(K4, 'zeus')).toEqual(NO_NUMBERS)
      })
    })

    describe('null and zero', () => {
      it('keeps a number the source does not measure null, beside a measured 0', async () => {
        // NEXD measures no in_view for A, counts 0 engagements and has no click row.
        expect(await creativeOf(K1, 'nexd', A)).toMatchObject({
          impressions: 100000,
          viewable_impressions: null,
          engagements: 0,
          clicks: null,
          engagement_rate: 0,
          ctr: null,
          viewability: null,
        })
        const [row] = await sql<{ engagements: string; viewable: string }>(
          `SELECT jsonb_typeof(c->'engagements') AS engagements,
                  jsonb_typeof(c->'viewable_impressions') AS viewable
             FROM jsonb_array_elements(
                    analytics.campaign_creatives($1) #> '{sources,1,creatives}') AS c
            WHERE c->>'id' = $2`,
          [K1, A],
        )
        expect(row).toEqual({ engagements: 'number', viewable: 'null' })
      })

      it('keeps measured zeros 0, with no rate over them: never null and never an error', async () => {
        expect(await unassignedOf(K2, 'nexd')).toEqual({
          first_day: '2026-09-02',
          last_day: '2026-09-02',
          active_days: 0,
          impressions: 0,
          viewable_impressions: 0,
          engagements: 0,
          clicks: 0,
          engagement_rate: null,
          ctr: null,
          viewability: null,
        })
      })

      it('gives no rate when the impressions are not measured, beside what is', async () => {
        await delivered(K1, 'nexd', C, '2026-03-05', null, null, 5)
        expect(await creativeOf(K1, 'nexd', C)).toEqual({
          ...C_ON_NEXD,
          first_day: '2026-03-05',
          last_day: '2026-03-05',
          engagements: 5,
        })
      })

      it('never clamps a rate above 1', async () => {
        await delivered(K1, 'nexd', C, '2026-03-05', 100, 125, 300)
        expect(await creativeOf(K1, 'nexd', C)).toMatchObject({
          viewability: 1.25,
          engagement_rate: 3,
        })
      })

      it('divides the sums, not the days: 64 of 2200 is not the mean of 4% and 0.57%', async () => {
        expect((await creativeOf(K1, 'zeus', A)).engagement_rate).toBe(0.0291)
      })

      it('rounds once to 4 decimals, half away from zero', async () => {
        // B is the first creative of Zeus: 1/32 = 0.03125 and 3/32 = 0.09375, exactly half way.
        expect(await rawOf(K1, 'sources,0,creatives,0,id')).toBe(B)
        expect(await rawOf(K1, 'sources,0,creatives,0,engagement_rate')).toBe('0.0313')
        expect(await rawOf(K1, 'sources,0,creatives,0,ctr')).toBe('0.0313')
        expect(await rawOf(K1, 'sources,0,creatives,0,viewability')).toBe('0.0938')
        // Unassigned: 6/440 = 0.01363…, 10/440 = 0.02272…, 280/440 = 0.63636…
        expect(await rawOf(K1, 'sources,0,unassigned,engagement_rate')).toBe('0.0136')
        expect(await rawOf(K1, 'sources,0,unassigned,ctr')).toBe('0.0227')
        expect(await rawOf(K1, 'sources,0,unassigned,viewability')).toBe('0.6364')
      })
    })

    describe('first day, last day and active days', () => {
      it('take the first and last day from advanced_analytics: a day of zeros counts, a day of clicks does not', async () => {
        // A's 03-04 is a row of zeros, its 03-05 an internal event alone.
        expect(await creativeOf(K1, 'zeus', A)).toMatchObject({
          first_day: '2026-03-01',
          last_day: '2026-03-04',
        })
        // The unassigned rest has a click on 03-08 and its last delivery row on 03-01.
        expect(await unassignedOf(K1, 'zeus')).toMatchObject({
          first_day: '2026-02-27',
          last_day: '2026-03-01',
        })
      })

      it('are each source’s own', async () => {
        expect(await creativeOf(K1, 'zeus', A)).toMatchObject({ last_day: '2026-03-04' })
        expect(await creativeOf(K1, 'nexd', A)).toMatchObject({ last_day: '2026-03-02' })
      })

      it('count as active only the days with impressions above 0', async () => {
        // A has delivery rows on four days; 03-02 and 03-04 are zeros.
        expect((await creativeOf(K1, 'zeus', A)).active_days).toBe(2)
        expect(
          (await daysOf(K1, A, 'zeus')).filter((day) => day.impressions !== null),
        ).toHaveLength(4)
      })

      it('count a day once, by its impressions across languages', async () => {
        // 03-03 is 0 in German and 700 in French: one active day. 03-01 has both: one as well.
        await change(
          `DELETE FROM analytics.advanced_analytics
            WHERE campaign_id = $1 AND source = 'zeus' AND campaign_tag = $2
              AND events_date <> '2026-03-03'`,
          [K1, SHARED_TAG],
        )
        expect(await creativeOf(K1, 'zeus', A)).toMatchObject({
          active_days: 1,
          impressions: 700,
          first_day: '2026-03-03',
          last_day: '2026-03-03',
        })
      })

      it('count no active day for impressions that are not measured or 0, and say 0, not null', async () => {
        expect((await creativeOf(K1, 'nexd', C)).active_days).toBe(0)
        expect((await creativeOf(K1, 'zeus', E)).active_days).toBe(0)
        expect((await unassignedOf(K2, 'nexd'))?.active_days).toBe(0)
        await delivered(K1, 'nexd', C, '2026-03-05', null, null, 5)
        expect((await creativeOf(K1, 'nexd', C)).active_days).toBe(0)
      })

      it('reach 3 where the benchmark of 0025 wants 3', async () => {
        await delivered(K1, 'zeus', SHARED_TAG, '2026-03-10', 1)
        expect((await creativeOf(K1, 'zeus', A)).active_days).toBe(3)
      })
    })

    describe('adding up to get_campaign', () => {
      /** For every source and count: the creatives and the unassigned rest are the source. */
      const addsUp = async (id: string): Promise<number> => {
        const doc = await creatives(id)
        const detail = await detailSources(id)
        expect(doc.sources.map((s) => s.source)).toEqual(detail.map((s) => s.source))
        let compared = 0
        for (const [index, source] of doc.sources.entries()) {
          const whole = at(detail, index)
          for (const key of COUNT_KEYS) {
            const parts = [
              ...source.creatives.map((creative) => creative[key]),
              source.unassigned?.[key] ?? null,
            ]
            expect(sumOf(parts), `${source.source} ${key}`).toBe(whole[key])
            compared += 1
          }
        }
        return compared
      }

      it.each(EVERY_CAMPAIGN)(
        'holds for every source and count of %s, null when every part is null',
        async (id) => {
          expect(await addsUp(id)).toBeGreaterThanOrEqual(4)
        },
      )

      it('is not empty: K1’s Zeus is 2672 impressions, 2233 in view, 71 engagements, 53 clicks', async () => {
        expect(at(await detailSources(K1))).toMatchObject({
          source: 'zeus',
          impressions: 2672,
          viewable_impressions: 2233,
          engagements: 71,
          clicks: 53,
        })
        // NEXD: one creative with rows, one without, nothing unassigned.
        expect(at(await detailSources(K1), 1)).toMatchObject({
          source: 'nexd',
          impressions: 100000,
          viewable_impressions: null,
          engagements: 0,
          clicks: null,
        })
      })

      it('still holds after the primary source changed', async () => {
        await change(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [K1])
        expect(await addsUp(K1)).toBe(8)
      })

      it('still holds when rows move between a creative and the unassigned rest', async () => {
        await asServiceDo(async () => {
          await sql(
            `INSERT INTO app.creative (id, campaign_id, tag, name) VALUES ($1, $2, $3, 'Found')`,
            [uuid(42), K1, GHOST_TAG],
          )
          await sql(`UPDATE analytics.cta SET is_internal_event = false WHERE campaign_id = $1`, [
            K1,
          ])
        })
        await delivered(K1, 'zeus', 'ccf-nobodys-tag', '2026-03-20', 500, 400, 20)
        expect(await addsUp(K1)).toBe(8)
        expect(at(await detailSources(K1)).impressions).toBe(3172)
      })
    })
  })

  describe('analytics.campaign_creative_daily', () => {
    describe('shape', () => {
      it.each([
        [K1, A],
        [K1, B],
        [K1, C],
        [K1, D],
        [K1, E],
        [K2, F],
      ])('has exactly the listed keys at every level for %s and %s', async (campaignId, id) => {
        const doc = await daily(campaignId, id)
        expect(Object.keys(doc)).toEqual(['sources'])
        expect(doc.sources.length).toBeGreaterThan(0)
        for (const source of doc.sources) {
          expect(Object.keys(source).sort()).toEqual(['days', 'source'])
          expect(Array.isArray(source.days)).toBe(true)
          for (const day of source.days) expect(Object.keys(day).sort()).toEqual(DAY_KEYS)
        }
      })

      it('has no rate anywhere: counts only', async () => {
        expect(DAY_KEYS).toHaveLength(5)
        const text = JSON.stringify([await daily(K1, A), await daily(K1, B), await daily(K2, F)])
        for (const rate of ['rate', 'ctr', '"viewability"', 'active_days', 'first_day']) {
          expect(text, rate).not.toContain(rate)
        }
      })

      it('writes a day as a date, without a time', async () => {
        for (const day of await daysOf(K1, A, 'zeus'))
          expect(day.day).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      })
    })

    describe('sources', () => {
      it.each([
        [K1, A],
        [K1, C],
        [K1, D],
        [K2, F],
      ])('are those of get_campaign for %s and %s, in its order', async (campaignId, id) => {
        expect((await daily(campaignId, id)).sources.map((s) => s.source)).toEqual(
          (await detailSources(campaignId)).map((s) => s.source),
        )
      })

      it('give a source where the creative has no day an empty list, never null', async () => {
        // B has rows on Zeus only; C has a link on NEXD and no row.
        expect((await daily(K1, B)).sources.map((s) => [s.source, s.days.length])).toEqual([
          ['zeus', 1],
          ['nexd', 0],
        ])
        expect(await daily(K1, C)).toEqual({
          sources: [
            { source: 'zeus', days: [] },
            { source: 'nexd', days: [] },
          ],
        })
      })

      it('answer a creative of the campaign that no source lists: every list empty, not NULL', async () => {
        expect(await daily(K1, D)).toEqual({
          sources: [
            { source: 'zeus', days: [] },
            { source: 'nexd', days: [] },
          ],
        })
      })
    })

    describe('days', () => {
      it('are one object per day, whatever languages it is split into, ascending', async () => {
        expect(await daysOf(K1, A, 'zeus')).toEqual([
          // Two languages and three click rows, one of them an internal event.
          {
            day: '2026-03-01',
            impressions: 1500,
            viewable_impressions: 1350,
            engagements: 60,
            clicks: 35,
          },
          // Measured zeros, no click row.
          {
            day: '2026-03-02',
            impressions: 0,
            viewable_impressions: 0,
            engagements: 0,
            clicks: null,
          },
          {
            day: '2026-03-03',
            impressions: 700,
            viewable_impressions: 600,
            engagements: 4,
            clicks: 5,
          },
          {
            day: '2026-03-04',
            impressions: 0,
            viewable_impressions: 0,
            engagements: 0,
            clicks: null,
          },
          // Only an internal event: a day on record, with no click.
          { day: '2026-03-05', ...NO_COUNTS },
        ])
      })

      it('are each source’s own: the other platform’s day is its own object, never added in', async () => {
        expect(await daysOf(K1, A, 'nexd')).toEqual([
          {
            day: '2026-03-01',
            impressions: 90000,
            viewable_impressions: null,
            engagements: 0,
            clicks: null,
          },
          {
            day: '2026-03-02',
            impressions: 10000,
            viewable_impressions: null,
            engagements: 0,
            clicks: null,
          },
        ])
      })

      it('are the creative’s own: not another creative’s, not the campaign’s own, not another campaign’s', async () => {
        expect(await daysOf(K1, B, 'zeus')).toEqual([
          {
            day: '2026-03-02',
            impressions: 32,
            viewable_impressions: 3,
            engagements: 1,
            clicks: 1,
          },
        ])
        expect(await daysOf(K2, F, 'nexd')).toEqual([
          {
            day: '2026-09-01',
            impressions: 777,
            viewable_impressions: 700,
            engagements: 70,
            clicks: 7,
          },
        ])
      })

      it('include a day that only cta_clicks has, with no delivery count', async () => {
        expect(await daysOf(K1, E, 'zeus')).toEqual([
          { day: '2026-03-06', ...NO_COUNTS },
          { day: '2026-03-07', ...NO_COUNTS, clicks: 2 },
        ])
      })

      it('have no filler: a day without a row is absent', async () => {
        await delivered(K1, 'zeus', SHARED_TAG, '2026-03-20', 11)
        await delivered(K1, 'zeus', SHARED_TAG, '2026-02-10', 12)
        expect((await daysOf(K1, A, 'zeus')).map((day) => day.day)).toEqual([
          '2026-02-10',
          '2026-03-01',
          '2026-03-02',
          '2026-03-03',
          '2026-03-04',
          '2026-03-05',
          '2026-03-20',
        ])
      })

      it('never count an internal event', async () => {
        // 03-01 has 500 of the internal swipe beside the 35 of `go`.
        expect(at(await daysOf(K1, A, 'zeus')).clicks).toBe(35)
      })
    })

    describe('totals', () => {
      /** Per source: a creative's days are its entry in campaign_creatives. */
      const addsUp = async (campaignId: string): Promise<number> => {
        let compared = 0
        for (const source of (await creatives(campaignId)).sources) {
          for (const creative of source.creatives) {
            const days = await daysOf(campaignId, creative.id, source.source)
            const label = `${source.source} ${creative.name}`
            for (const key of COUNT_KEYS) {
              expect(sumOf(days.map((day) => day[key])), `${label} ${key}`).toBe(creative[key])
              compared += 1
            }
            // In this fixture every delivery row measures impressions.
            const withDelivery = days.filter((day) => day.impressions !== null)
            expect(withDelivery.at(0)?.day ?? null, `${label} first day`).toBe(creative.first_day)
            expect(withDelivery.at(-1)?.day ?? null, `${label} last day`).toBe(creative.last_day)
            expect(
              days.filter((day) => (day.impressions ?? 0) > 0),
              `${label} active days`,
            ).toHaveLength(creative.active_days)
          }
        }
        return compared
      }

      it('of every creative of K1 in campaign_creatives are what its days add up to, per source', async () => {
        // Three creatives on Zeus and two on NEXD, four counts each.
        expect(await addsUp(K1)).toBe(20)
      })

      it('of the creative of K2 are what its days add up to', async () => {
        expect(await addsUp(K2)).toBe(4)
      })

      it('still add up after the primary source changed and rows were added', async () => {
        await change(`UPDATE app.campaign SET primary_source = 'nexd' WHERE id = $1`, [K1])
        await delivered(K1, 'zeus', C, '2026-03-09', 12, 6, 3)
        await clicked(K1, 'nexd', SHARED_TAG, 'go', '2026-03-02', 44)
        expect(await addsUp(K1)).toBe(24)
        expect((await creativeOf(K1, 'nexd', A)).clicks).toBe(44)
      })
    })
  })
})
