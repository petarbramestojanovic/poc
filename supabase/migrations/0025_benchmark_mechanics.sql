-- 0025_benchmark_mechanics.sql — the benchmark by game mechanic, for the frontend's Benchmarks →
-- Mechanics tab (analytics-fe, which talks to Supabase only): how each mechanic performs and how
-- often it is booked. Functions only: no table, column, key, index or grant on a table changes.
-- Additive: nothing existing is replaced, and the functions of 0022 are not touched.
--
-- PHASE 2 WORK, approved by the product owner on 2026-12-06. docs/RFC-004 is kept verbatim, so
-- this header is the record. Approved consequences:
--
--   * One more function runs as its owner (SECURITY DEFINER), under the rules of 0017: an empty
--     search_path, EXECUTE for `authenticated` alone, arguments compared as data. Not because it
--     hands out anything closed, but because it reuses analytics.benchmark_stats and
--     benchmark_percentile (0022), which nobody is granted: a function running as the reader could
--     not call them, and the math stays in one place.
--   * It hands a reader nothing beyond what 0012 and the analytics grants already do. The mechanic
--     is app.creative.type, which a reader may select; the numbers are sums of analytics rows a
--     reader may select. The answer names no company, no campaign and no creative: only mechanics
--     with counts and rates. app.campaign.creative_types is neither read nor returned.
--
-- THE MECHANIC is app.creative.type: the creative type as the CRM names it ('Swipe Card'),
-- compared as it is spelled. A creative without a type is in no mechanic.
--
-- THE UNIT IS THE CREATIVE, where 0022's is the campaign: a mechanic belongs to a creative, and
-- one campaign can run several. A creative's numbers are the analytics rows of its campaign that
-- carry its tag (campaign_id AND campaign_tag = app.creative.tag together: a tag is unique per
-- campaign, not globally), summed across languages. Rows with the tag '' are the campaign's own
-- and belong to no creative; rows whose tag names no creative of the campaign count nowhere.
--
-- THE NUMBERS follow 0022, per creative. Every one comes from the campaign's primary_source only:
-- never another source, never added across sources. Absent is not zero: a number is null when the
-- source does not measure it or has no row for it. impressions, viewable impressions and
-- engagements are sums of impressions, in_view and game_started in analytics.advanced_analytics;
-- clicks are the cta_counter of the CTAs that are not internal events; ctr, viewability and
-- engagement_rate divide by the impressions, are rounded once to 4 decimals, half away from zero,
-- and are never clamped.
--
-- THE RULES, where 0022's apply they are 0022's:
--
--   The window. A creative is in when its campaign's flight touches p_from..p_to (both included;
--   NULL = open on that side). Both NULL = flights that end on or after the day 12 months before
--   today (UTC), and those with no end. The window chooses creatives, never days: a creative's
--   numbers always cover every day it has.
--
--   Who is in. Creatives of a campaign that is not archived and has a start date, with
--   impressions. A creative with fewer than 3 days of impressions counts in `creatives`,
--   `campaigns` and `impressions` and is left out of every mean and percentile, so one first-day
--   snapshot cannot set a benchmark. A creative whose source does not measure a metric is not in
--   that metric's n. No `low_sample` here: the frontend decides from n what it shows.
--
--   Statistics. The plain mean of the eligible creatives' rates, with the median, p75 and p90
--   (linear interpolation) and n, from analytics.benchmark_stats.
--
--   Demand, where 0022 has a trend of rates: how often a mechanic is booked. `started_recent`
--   counts the mechanic's creatives whose campaign started in the 3 months up to the end of the
--   window (p_to, or today UTC when it is NULL; that day and the day 3 months before it both
--   included), `started_prior` those in the 3 months before that. Both are counted among every
--   creative that passes "who is in", whatever p_from is: the start of the window never cuts
--   them, so a creative can count here and not in `creatives`. The frontend turns the two counts
--   into improving / stable / declining.
--
-- THE ANSWER
--
--   { creatives, untyped,
--     mechanics: [ { mechanic, creatives, eligible, campaigns, impressions,
--                    started_recent, started_prior,
--                    stats: { ctr, viewability, engagement_rate } } ] }
--
--   each stat is { avg, p50, p75, p90, n } or null.
--
--   Top-level `creatives` counts the creatives of the window that have a type (what a mechanic's
--   share divides by), `untyped` those that have none. A mechanic's `creatives`, `campaigns`
--   (distinct campaigns) and `impressions` count every one of its creatives in the window;
--   `eligible` and `stats` only those with 3 days of impressions. A mechanic is listed when it
--   has a creative in the window: one that only the demand counts know is not. Most creatives
--   first, then by the mechanic's name without regard to case. A window without a creative
--   answers { creatives: 0, untyped: 0, mechanics: [] }, never null.
--
-- The argument names (the frontend calls by name) and every JSON key are a contract with the
-- frontend: change them with it.

-- --------------------------------------------------------------------------------------------
-- 1. Private helper, granted to nobody: the function of section 2 runs as its owner and calls
--    it. One row per creative with impressions that the answer needs: those of the window, and
--    those the demand counts need (a campaign that started in the 6 months up to the end of the
--    window), from one reading of the analytics tables.
--
--    in_window  the campaign's flight touches the window
--    period     'recent' for a campaign that started in the 3 months up to the end of the window,
--               'prior' for the 3 months before, else null
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.benchmark_creatives(p_from date, p_to date)
RETURNS TABLE (
  creative_id uuid, campaign_id uuid, mechanic text, in_window boolean, period text,
  eligible boolean, impressions numeric, ctr numeric, viewability numeric, engagement_rate numeric
)
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH clock AS (
    SELECT (now() AT TIME ZONE 'UTC')::date AS today
  ),
  bounds AS (
    SELECT CASE WHEN p_from IS NULL AND p_to IS NULL
                THEN (k.today - interval '12 months')::date
                ELSE p_from
           END AS lo,
           p_to AS hi,
           coalesce(p_to, k.today) AS edge
      FROM clock k
  ),
  known AS (
    SELECT cr.id AS creative_id, cr.campaign_id, cr.tag, cr.type AS mechanic, c.primary_source,
           (b.hi IS NULL OR c.starts_on <= b.hi)
             AND (b.lo IS NULL OR c.ends_on IS NULL OR c.ends_on >= b.lo) AS in_window,
           CASE WHEN c.starts_on > b.edge THEN NULL
                WHEN c.starts_on >= (b.edge - interval '3 months')::date THEN 'recent'
                WHEN c.starts_on >= (b.edge - interval '6 months')::date THEN 'prior'
           END AS period
      FROM app.creative cr
      JOIN app.campaign c ON c.id = cr.campaign_id
     CROSS JOIN bounds b
     WHERE c.status <> 'archived'
       AND c.starts_on IS NOT NULL
  ),
  -- The creatives the analytics tables are read for. Read by both CTEs below, so worked out once.
  scope AS MATERIALIZED (
    SELECT k.* FROM known k WHERE k.in_window OR k.period IS NOT NULL
  ),
  -- A day is one row however many languages it is split into. The tag is matched with its
  -- campaign: the same text on another campaign is another creative.
  days AS (
    SELECT s.creative_id, a.events_date,
           sum(a.impressions)  AS impressions,
           sum(a.in_view)      AS viewable_impressions,
           sum(a.game_started) AS engagements
      FROM analytics.advanced_analytics a
      JOIN scope s ON s.campaign_id = a.campaign_id
                  AND s.tag = a.campaign_tag
                  AND s.primary_source = a.source
     GROUP BY s.creative_id, a.events_date
  ),
  delivered AS (
    SELECT d.creative_id,
           sum(d.impressions)          AS impressions,
           sum(d.viewable_impressions) AS viewable_impressions,
           sum(d.engagements)          AS engagements,
           count(*) FILTER (WHERE d.impressions > 0) AS active_days
      FROM days d
     GROUP BY d.creative_id
  ),
  clicked AS (
    SELECT s.creative_id, sum(k.cta_counter) AS clicks
      FROM analytics.cta_clicks k
      JOIN scope s ON s.campaign_id = k.campaign_id
                  AND s.tag = k.campaign_tag
                  AND s.primary_source = k.source
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
     WHERE NOT t.is_internal_event
     GROUP BY s.creative_id
  )
  SELECT s.creative_id, s.campaign_id, s.mechanic, s.in_window, s.period,
         d.active_days >= 3,
         d.impressions,
         round(ck.clicks              / d.impressions, 4),
         round(d.viewable_impressions / d.impressions, 4),
         round(d.engagements          / d.impressions, 4)
    FROM scope s
    JOIN delivered d ON d.creative_id = s.creative_id
    LEFT JOIN clicked ck ON ck.creative_id = s.creative_id
   WHERE d.impressions > 0
$$;

-- --------------------------------------------------------------------------------------------
-- 2. analytics.benchmark_mechanics: every mechanic of the window, most creatives first.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.benchmark_mechanics(
  p_from date DEFAULT NULL,
  p_to   date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH pool AS MATERIALIZED (
    SELECT b.* FROM analytics.benchmark_creatives(p_from, p_to) b
  ),
  grouped AS (
    SELECT p.mechanic,
           count(*) FILTER (WHERE p.in_window)                     AS creatives,
           count(*) FILTER (WHERE p.in_window AND p.eligible)      AS eligible,
           count(DISTINCT p.campaign_id) FILTER (WHERE p.in_window) AS campaigns,
           sum(p.impressions) FILTER (WHERE p.in_window)           AS impressions,
           count(*) FILTER (WHERE p.period = 'recent')             AS started_recent,
           count(*) FILTER (WHERE p.period = 'prior')              AS started_prior,
           jsonb_build_object(
             'ctr',             analytics.benchmark_stats(
                                  array_agg(p.ctr) FILTER (WHERE p.in_window AND p.eligible)),
             'viewability',     analytics.benchmark_stats(
                                  array_agg(p.viewability) FILTER (WHERE p.in_window AND p.eligible)),
             'engagement_rate', analytics.benchmark_stats(
                                  array_agg(p.engagement_rate) FILTER (WHERE p.in_window AND p.eligible))
           ) AS stats
      FROM pool p
     WHERE p.mechanic IS NOT NULL
     GROUP BY p.mechanic
    HAVING count(*) FILTER (WHERE p.in_window) > 0
  )
  SELECT jsonb_build_object(
    'creatives', (SELECT count(*) FROM pool p WHERE p.in_window AND p.mechanic IS NOT NULL),
    'untyped',   (SELECT count(*) FROM pool p WHERE p.in_window AND p.mechanic IS NULL),
    'mechanics', coalesce(
                   (SELECT jsonb_agg(
                             jsonb_build_object(
                               'mechanic',       g.mechanic,
                               'creatives',      g.creatives,
                               'eligible',       g.eligible,
                               'campaigns',      g.campaigns,
                               'impressions',    g.impressions,
                               'started_recent', g.started_recent,
                               'started_prior',  g.started_prior,
                               'stats',          g.stats)
                             ORDER BY g.creatives DESC, lower(g.mechanic), g.mechanic)
                      FROM grouped g),
                   '[]'::jsonb))
$$;

COMMENT ON FUNCTION analytics.benchmark_mechanics IS
  'The benchmark of every game mechanic (app.creative.type) across the creatives of the window, with how often it was booked lately, as { creatives, untyped, mechanics }. SECURITY DEFINER: it calls the benchmark helpers nobody is granted; it names no company, campaign or creative.';

-- --------------------------------------------------------------------------------------------
-- 3. Who may call what. Postgres grants EXECUTE to PUBLIC on every new function: taken back from
--    both, then given to a logged-in reader for the one the frontend calls. The helper stays with
--    its owner.
-- --------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  analytics.benchmark_creatives(date, date),
  analytics.benchmark_mechanics(date, date)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.benchmark_mechanics(date, date)
  TO authenticated;
