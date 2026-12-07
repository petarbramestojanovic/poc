-- 0027_campaign_creative_functions.sql — a campaign's creatives for the frontend's campaign
-- detail page (analytics-fe, which talks to Supabase only): every creative per measurement source
-- with its numbers, what the source delivered that no creative owns, and one creative's days.
-- Functions only: no table, column, key, index or grant on a table changes. Additive: nothing
-- existing is replaced, and the functions of 0003, 0013, 0024 and 0025 are not touched.
--
-- PHASE 2 WORK, approved by the product owner on 2026-12-07: the "creatives" that 0024 left to a
-- later version of the page. docs/RFC-004 is kept verbatim, so this header is the record.
-- Approved consequences:
--
--   * Two more functions run as their owner (SECURITY DEFINER), under the rules of 0017: an empty
--     search_path, EXECUTE for `authenticated` alone, the arguments compared as data. Not because
--     they hand out anything closed, but because both take their sums from one private helper
--     (section 1), so a creative's days always add up to its totals, and a helper is nobody's to
--     call: a function running as the reader could not call it.
--   * They hand a reader nothing beyond its grants. Everything they read a reader may select:
--     app.creative (0012), the analytics tables, external.campaign_link and external.link_entity
--     (0006), and app.campaign.primary_source. Of a creative they return its id, its name and its
--     type; of the platforms nothing: no platform id, no entity's label, no link's config, and
--     never a tag. app.campaign.creative_types is neither read nor returned.
--
-- THE SOURCES are those of analytics.get_campaign (0024), in its order: the campaign's
-- primary_source, always, then every distinct source it has a link to (enabled or not) by source
-- id. A source with rows and neither a link nor the headline is not listed.
--
-- THE UNIT IS THE CREATIVE, as in 0025, here for one source at a time. A creative's numbers are
-- the analytics rows of its campaign and that source that carry its tag (campaign_id AND
-- campaign_tag = app.creative.tag together: the same text on another campaign is another
-- creative), summed across languages. Never another source, never added across sources.
--
-- WHICH CREATIVES A SOURCE LISTS. A creative of the campaign that an entity of that source points
-- at (external.link_entity.creative_id, whatever the entity's level, through a link of this
-- campaign, enabled or not), or whose tag that source has a row for in advanced_analytics or
-- cta_clicks. One with a link and no row is listed, without numbers. One with neither is not
-- listed under that source.
--
-- UNASSIGNED is what a source delivered that no creative owns: its rows tagged '' (the campaign's
-- own) together with its rows whose tag names no creative of the campaign. Every row of a source
-- is a creative's or unassigned, so for each count the creatives and `unassigned` add up to that
-- source's entry in analytics.get_campaign (null when every part is null).
--
-- THE NUMBERS follow 0024. Absent is not zero: a number is null when the source does not measure
-- it or has no row for it, and a measured 0 is 0. impressions, viewable impressions and
-- engagements are sums of impressions, in_view and game_started in analytics.advanced_analytics;
-- clicks are the cta_counter of the CTAs that are not internal events. A rate divides by the
-- impressions, is rounded once to 4 decimals, half away from zero, is never clamped, and is null
-- over impressions of 0 or null.
--
-- NO CLOCK AND NO PERIOD. Both functions cover every day on record and read no clock.
--
-- An id that names no campaign, or NULL, answers SQL NULL (the frontend reads "not found"): never
-- an error. An archived campaign is answered like any other.
--
-- The argument names (the frontend calls by name) and every JSON key are a contract with the
-- frontend: change them with it.

-- --------------------------------------------------------------------------------------------
-- 1. Private helper, granted to nobody: the two functions of sections 2 and 3 run as their owner
--    and call it. Both take their sums from here, so a creative's days always add up to its
--    totals. analytics.get_campaign (0024, not touched) keeps its own sums: the test that adds
--    the creatives and `unassigned` up to its source entries is what holds the two together, and
--    the `sources` CTE below is 0024's, held to it by a test as well.
--
--    Three kinds of row:
--
--      a source's own     one per source of the campaign, with no creative, no day and no number,
--                         so the callers get the list of sources from here. No row at all = no
--                         such campaign.
--      a linked creative  one per source and creative that an entity of that source points at,
--                         with no day and no number, so a creative without rows is still listed.
--      a day              one per source, creative and day on which the source has a row for the
--                         creative in advanced_analytics or cta_clicks, however many languages
--                         the day is split into. `creative_id` null = unassigned: the rows tagged
--                         '' and the rows whose tag names no creative of the campaign, together.
--
--    A row without a day carries no number. has_delivery: the day has a row in
--    advanced_analytics (first_day / last_day go by these).
--
--    p_creative_id NULL = every creative and the unassigned rest. Otherwise the rows of the
--    second and third kind are that creative's alone, and nothing is unassigned: one creative's
--    days are asked for often (every chart that is opened), and without this each call would
--    group the whole campaign. The sums are the same statement either way.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.campaign_creative_days(p_campaign_id uuid, p_creative_id uuid)
RETURNS TABLE (
  source text, is_primary boolean, creative_id uuid, day date, has_delivery boolean,
  impressions numeric, viewable_impressions numeric, engagements numeric, clicks numeric
)
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH sources AS (
    SELECT c.primary_source AS source, true AS is_primary
      FROM app.campaign c
     WHERE c.id = p_campaign_id
    UNION ALL
    SELECT DISTINCT l.source_id, false
      FROM external.campaign_link l
      JOIN app.campaign c ON c.id = l.campaign_id
     WHERE l.campaign_id = p_campaign_id
       AND l.source_id <> c.primary_source
  ),
  -- A trigger (0012) keeps an entity's creative inside its link's campaign.
  linked AS (
    SELECT DISTINCT l.source_id AS source, e.creative_id
      FROM external.campaign_link l
      JOIN external.link_entity e ON e.link_id = l.id
     WHERE l.campaign_id = p_campaign_id
       AND e.creative_id IS NOT NULL
       AND (p_creative_id IS NULL OR e.creative_id = p_creative_id)
  ),
  -- Every row of the campaign with the creative its tag names, if any. The tag is matched with
  -- its campaign. An internal event is never a click; the day it alone has a row for is still a
  -- day on record, with no click.
  counted AS (
    SELECT a.source, cr.id AS creative_id, a.events_date AS day, true AS is_delivery,
           a.impressions, a.in_view AS viewable_impressions, a.game_started AS engagements,
           NULL::bigint AS clicks
      FROM analytics.advanced_analytics a
      LEFT JOIN app.creative cr ON cr.campaign_id = a.campaign_id AND cr.tag = a.campaign_tag
     WHERE a.campaign_id = p_campaign_id
       AND (p_creative_id IS NULL OR cr.id = p_creative_id)
    UNION ALL
    SELECT k.source, cr.id, k.events_date, false,
           NULL, NULL, NULL,
           CASE WHEN NOT t.is_internal_event THEN k.cta_counter END
      FROM analytics.cta_clicks k
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
      LEFT JOIN app.creative cr ON cr.campaign_id = k.campaign_id AND cr.tag = k.campaign_tag
     WHERE k.campaign_id = p_campaign_id
       AND (p_creative_id IS NULL OR cr.id = p_creative_id)
  ),
  -- Grouping puts every row without a creative into one unit per source and day.
  days AS (
    SELECT n.source, n.creative_id, n.day,
           bool_or(n.is_delivery)      AS has_delivery,
           sum(n.impressions)          AS impressions,
           sum(n.viewable_impressions) AS viewable_impressions,
           sum(n.engagements)          AS engagements,
           sum(n.clicks)               AS clicks
      FROM counted n
     GROUP BY n.source, n.creative_id, n.day
  )
  SELECT s.source, s.is_primary, NULL::uuid, NULL::date, false,
         NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric
    FROM sources s
  UNION ALL
  SELECT s.source, s.is_primary, l.creative_id, NULL::date, false,
         NULL::numeric, NULL::numeric, NULL::numeric, NULL::numeric
    FROM sources s
    JOIN linked l ON l.source = s.source
  UNION ALL
  SELECT s.source, s.is_primary, d.creative_id, d.day, d.has_delivery,
         d.impressions, d.viewable_impressions, d.engagements, d.clicks
    FROM sources s
    JOIN days d ON d.source = s.source
$$;

-- --------------------------------------------------------------------------------------------
-- 2. analytics.campaign_creatives: the creatives of one campaign, per source.
--
--    { sources: [ { source, is_primary, creatives: [ … ], unassigned } ] }
--
--    creatives   [] when the source lists none; otherwise one object per creative, by name
--                without regard to case, then by id:
--
--                  { id, name, mechanic, first_day, last_day, active_days, impressions,
--                    viewable_impressions, engagements, clicks, engagement_rate, ctr,
--                    viewability }
--
--                id is app.creative.id, name app.creative.name. mechanic is app.creative.type as
--                it is spelled, null when not known: the text analytics.benchmark_mechanics
--                (0025) lists a mechanic under.
--
--                first_day / last_day are the first and last day the source has a row for the
--                creative in advanced_analytics, zeros included, as in get_campaign. active_days
--                counts the days whose impressions, summed across languages, are above 0: the
--                count 0025 wants 3 of before a creative is in a mean. A creative with a link and
--                no row has every number and both days null and active_days 0.
--
--    unassigned  null when the source has no row that no creative owns; otherwise one object with
--                the ten number keys of a creative (first_day … viewability), no id, name or
--                mechanic.
--
--    For every source and every count, the creatives and `unassigned` add up to the source's
--    entry in analytics.get_campaign. The rates do not: each divides its own sums.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.campaign_creatives(p_campaign_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH units AS (
    SELECT d.source, d.is_primary, d.creative_id,
           count(d.day)                             AS days_on_record,
           min(d.day) FILTER (WHERE d.has_delivery) AS first_day,
           max(d.day) FILTER (WHERE d.has_delivery) AS last_day,
           count(*) FILTER (WHERE d.impressions > 0) AS active_days,
           sum(d.impressions)          AS impressions,
           sum(d.viewable_impressions) AS viewable_impressions,
           sum(d.engagements)          AS engagements,
           sum(d.clicks)               AS clicks
      FROM analytics.campaign_creative_days(p_campaign_id, NULL) d
     GROUP BY d.source, d.is_primary, d.creative_id
  ),
  -- The number keys are built once: a creative and `unassigned` carry the same ten.
  described AS (
    SELECT u.source, u.is_primary, u.creative_id, u.days_on_record,
           jsonb_build_object(
             'first_day',            u.first_day,
             'last_day',             u.last_day,
             'active_days',          u.active_days,
             'impressions',          u.impressions,
             'viewable_impressions', u.viewable_impressions,
             'engagements',          u.engagements,
             'clicks',               u.clicks,
             'engagement_rate',      round(u.engagements          / nullif(u.impressions, 0), 4),
             'ctr',                  round(u.clicks               / nullif(u.impressions, 0), 4),
             'viewability',          round(u.viewable_impressions / nullif(u.impressions, 0), 4)
           ) AS numbers
      FROM units u
  )
  SELECT jsonb_build_object(
           'sources', jsonb_agg(
                        jsonb_build_object(
                          'source',     s.source,
                          'is_primary', s.is_primary,
                          'creatives',  s.creatives,
                          'unassigned', s.unassigned)
                        ORDER BY s.is_primary DESC, s.source))
    FROM (SELECT x.source, x.is_primary,
                 coalesce(
                   jsonb_agg(
                     jsonb_build_object('id', cr.id, 'name', cr.name, 'mechanic', cr.type)
                       || x.numbers
                     ORDER BY lower(cr.name), cr.id)
                   FILTER (WHERE cr.id IS NOT NULL),
                   '[]'::jsonb) AS creatives,
                 -- A source has one unit without a creative. It is only the source's own row
                 -- (no day on record) when nothing is unassigned: then the key is null.
                 (jsonb_agg(x.numbers)
                    FILTER (WHERE x.creative_id IS NULL AND x.days_on_record > 0)) -> 0 AS unassigned
            FROM described x
            LEFT JOIN app.creative cr ON cr.id = x.creative_id
           GROUP BY x.source, x.is_primary) s
  -- No source = no such campaign: no row, so the answer is NULL.
  HAVING count(*) > 0
$$;

COMMENT ON FUNCTION analytics.campaign_creatives IS
  'The creatives of one campaign per source, as { sources: [{ source, is_primary, creatives, unassigned }] }: each creative with its numbers from that source alone, and what the source delivered that no creative owns. NULL for an unknown id. SECURITY DEFINER for its private helper: it hands out nothing a reader may not select.';

-- --------------------------------------------------------------------------------------------
-- 3. analytics.campaign_creative_daily: every day on record of one creative, per source.
--
--    { sources: [ { source, days: [ { day, impressions, viewable_impressions, engagements,
--                                     clicks } ] } ] }
--
--    analytics.campaign_daily's rules (0024) for one creative. The sources of get_campaign, in
--    its order; a source where the creative has no day has `days` empty. One object per day the
--    source has a row for the creative in advanced_analytics or cta_clicks, ascending. No filler:
--    a day without a row is absent. Counts only, the browser divides. A count with no row behind
--    it that day is null, never 0. Per source, the days add up to the creative's totals in
--    analytics.campaign_creatives.
--
--    SQL NULL when the campaign is unknown, the creative is unknown, the creative belongs to
--    another campaign, or either argument is NULL. A creative of the campaign that no source
--    lists is answered, with every `days` empty.
--
--    Not bounded, like campaign_daily: every day on record of the creative.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.campaign_creative_daily(p_campaign_id uuid, p_creative_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
           'sources', jsonb_agg(
                        jsonb_build_object('source', s.source, 'days', s.days)
                        ORDER BY s.is_primary DESC, s.source))
    FROM (SELECT d.source, d.is_primary,
                 coalesce(
                   jsonb_agg(
                     jsonb_build_object(
                       'day',                  d.day,
                       'impressions',          d.impressions,
                       'viewable_impressions', d.viewable_impressions,
                       'engagements',          d.engagements,
                       'clicks',               d.clicks)
                     ORDER BY d.day)
                   FILTER (WHERE d.creative_id = p_creative_id AND d.day IS NOT NULL),
                   '[]'::jsonb) AS days
            FROM analytics.campaign_creative_days(p_campaign_id, p_creative_id) d
           GROUP BY d.source, d.is_primary) s
   -- The creative is the campaign's own: another campaign's is not found, like one nobody has.
   -- So is NULL, which the helper would otherwise read as "every creative".
   WHERE EXISTS (SELECT
                   FROM app.creative cr
                  WHERE cr.id = p_creative_id
                    AND cr.campaign_id = p_campaign_id)
  -- No source = no such campaign or no such creative of it: no row, so the answer is NULL.
  HAVING count(*) > 0
$$;

COMMENT ON FUNCTION analytics.campaign_creative_daily IS
  'Every day on record of one creative of a campaign, per source, as { sources: [{ source, days }] }: counts only, a day without a row absent, a count without a row null. NULL for an unknown campaign or a creative that is not the campaign''s. SECURITY DEFINER, like analytics.campaign_creatives.';

-- --------------------------------------------------------------------------------------------
-- 4. Who may call what. Postgres grants EXECUTE to PUBLIC on every new function: taken back from
--    all three, then given to a logged-in reader for the two the frontend calls. The helper of
--    section 1 stays with its owner.
-- --------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  analytics.campaign_creative_days(uuid, uuid),
  analytics.campaign_creatives(uuid),
  analytics.campaign_creative_daily(uuid, uuid)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.campaign_creatives(uuid),
  analytics.campaign_creative_daily(uuid, uuid)
  TO authenticated;
