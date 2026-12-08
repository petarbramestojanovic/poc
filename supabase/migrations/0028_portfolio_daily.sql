-- 0028_portfolio_daily.sql — the Overview's trend, for the frontend (analytics-fe, which talks to
-- Supabase only): one point per day, added up across every campaign, for the period the page
-- shows. Functions only: no table, column, key, index or grant on a table changes. Additive:
-- nothing existing is replaced.
--
-- PHASE 2 WORK, approved on 2026-12-08 (the frontend's Overview page). docs/RFC-004 is kept
-- verbatim, so this header is the record. It hands a reader nothing new:
--
--   * It runs as the caller (SECURITY INVOKER), like the read functions of 0003 and 0019. It reads
--     analytics.advanced_analytics, analytics.cta_clicks, analytics.cta and three columns of
--     app.campaign (id, status, primary_source), all of which a reader may already select. It
--     names no company and no campaign: the answer is counts per day.
--   * The prototype's "Delivery" line (the window's impressions against the planned impressions of
--     the campaigns in it) is left out. It would read the closed deal amount, so the function
--     would have to run as its owner, and over a window that cuts flights it would compare part of
--     a delivery with whole bookings. Adding it is a later version's, and asks first.
--
-- THE WINDOW CHOOSES DAYS, NOT CAMPAIGNS. That is the one difference from 0022, where the window
-- chooses campaigns and their numbers cover the whole flight. A day is in when
-- p_from <= day <= p_to, both included; NULL is open on that side. Both NULL = from the day 12
-- months before today (UTC) on, as in 0022, so the Overview means the same window here and in
-- analytics.benchmark_rankings. p_from after p_to is an empty answer, not an error.
--
-- WHO IS IN. Every campaign that is not archived. Flight dates play no part: a day a campaign
-- delivered on counts, inside its flight or not, with or without a start date.
--
-- THE NUMBERS follow 0018 and 0024: the campaign's primary_source only, never another source,
-- never added across sources. A campaign's day is one row however many languages and creative
-- tags it is split into. impressions, viewable impressions and engagements are sums of
-- impressions, in_view and game_started in analytics.advanced_analytics; clicks are the
-- cta_counter of the CTAs that are not internal events. Counts only, never rounded: the browser
-- divides.
--
-- A RATE DIVIDES BY THE IMPRESSIONS OF THE CAMPAIGNS THAT MEASURE IT. Sources differ in what they
-- measure, and dividing every click by every impression would lower the CTR on a day a source
-- without clicks delivers a lot. So each count comes with its own base:
--
--   count                  base                           the rate the browser works out
--   viewable_impressions   viewability_impressions        viewability
--   engagements            engagement_rate_impressions    engagement rate
--   clicks                 ctr_impressions                CTR
--
--   A campaign measures a count when its primary source has a value for it on any day on record,
--   inside the window or not: in_view or game_started not null on a row, for clicks a row of a
--   CTA that is not an internal event. It is the test that makes a campaign's rate non-null in
--   0022. On a day, a count and its base cover the same campaigns: those that measure the count
--   and delivered impressions above 0 that day. The base is their impressions; the count is
--   theirs, a campaign without a value that day adding 0. Clicks on a day without impressions are
--   in neither: a rate would divide them by nothing. With no such campaign that day the count and
--   its base are both null, a gap in the chart and not a zero. A base is never 0.
--
-- THE ANSWER
--
--   { campaigns, days: [ { day, campaigns, impressions, viewable_impressions,
--                          viewability_impressions, engagements, engagement_rate_impressions,
--                          clicks, ctr_impressions } ] }
--
--   campaigns            the campaigns with impressions above 0 on at least one day of the window
--                        (the browser cannot work it out from the days)
--   days                 ascending. One object per day on which a campaign in scope has a row in
--                        advanced_analytics or cta_clicks for its primary source, an internal
--                        event's included. No filler: a day without a row is absent.
--   days[].campaigns     the campaigns with impressions above 0 that day
--   days[].impressions   every campaign's; null when the day has only click rows
--
--   A window without a day answers { "campaigns": 0, "days": [] }, never SQL NULL. Not paged: one
--   object per day, so 366 at most for the default window; all time grows with the years on
--   record. Weeks and months are added up in the browser.
--
-- FOR ONE CAMPAIGN ALONE the days are its primary source's days in analytics.campaign_daily
-- (0024), with two differences: a day there only for a device row is absent here, and a count
-- here follows the rule above (a measured count without a value that day is 0, a day without
-- impressions above 0 has none). A test holds the two together.
--
-- SPEED. The function reads every row of the window once, across every campaign, then probes each
-- campaign with a day in the window once for what it measures (`measures` is MATERIALIZED:
-- inlined, Postgres probed once per campaign and day, and the larger data below took 103 s
-- instead of 5). Its time grows with the rows in the window. Measured on the local stack
-- (work_mem 4 MB), as a reader, 2026-12-08:
--
--   300 campaigns of 60 days, 5 creatives, 1 or 2 languages:   12 months 0.63 s, 30 days 0.06 s
--     (120,000 advanced_analytics rows, 210,000 cta_clicks rows)
--   300 campaigns delivering every day of 400, 5 creatives,    12 months 5.3 s,  30 days 0.8 s
--   2 languages (1.2 million and 1.8 million rows)
--
-- An index on events_date would not help the default window, which reads nearly every row; it is
-- a schema change and asks first. A day rollup table would, and is one too.
--
-- The argument names (the frontend calls by name, with only the arguments it sets) and every JSON
-- key are a contract with the frontend: change them with it.

CREATE FUNCTION analytics.portfolio_daily(p_from date DEFAULT NULL, p_to date DEFAULT NULL)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH bounds AS (
    -- Both ends as days, read once (each use below is a single value), so the window is one range
    -- every row is compared with.
    SELECT coalesce(CASE WHEN p_from IS NULL AND p_to IS NULL
                         THEN ((now() AT TIME ZONE 'UTC')::date - interval '12 months')::date
                         ELSE p_from
                    END, '-infinity'::date) AS lo,
           coalesce(p_to, 'infinity'::date) AS hi
  ),
  -- The columns are named: nothing of the deal is in reach.
  scope AS (
    SELECT c.id, c.primary_source
      FROM app.campaign c
     WHERE c.status <> 'archived'
  ),
  -- A campaign's day is one row, however many languages and creative tags it is split into.
  delivery AS (
    SELECT a.campaign_id, a.events_date AS day,
           sum(a.impressions)  AS impressions,
           sum(a.in_view)      AS viewable_impressions,
           sum(a.game_started) AS engagements
      FROM analytics.advanced_analytics a
      JOIN scope s ON s.id = a.campaign_id AND s.primary_source = a.source
     WHERE a.events_date BETWEEN (SELECT b.lo FROM bounds b) AND (SELECT b.hi FROM bounds b)
     GROUP BY a.campaign_id, a.events_date
  ),
  -- An internal event is never a click. A day it alone has a row for is still a day on record,
  -- with no click.
  clicked AS (
    SELECT k.campaign_id, k.events_date AS day,
           sum(k.cta_counter) FILTER (WHERE NOT t.is_internal_event) AS clicks
      FROM analytics.cta_clicks k
      JOIN scope s ON s.id = k.campaign_id AND s.primary_source = k.source
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
     WHERE k.events_date BETWEEN (SELECT b.lo FROM bounds b) AND (SELECT b.hi FROM bounds b)
     GROUP BY k.campaign_id, k.events_date
  ),
  -- impressions is null on a day of click rows only.
  campaign_days AS (
    SELECT campaign_id, day, d.impressions, d.viewable_impressions, d.engagements, k.clicks
      FROM delivery d
      FULL JOIN clicked k USING (campaign_id, day)
  ),
  -- What a campaign's primary source measures, over every day on record: asked only of the
  -- campaigns with a day in the window, once each. MATERIALIZED, or Postgres inlines it into the
  -- join below and asks again for every day.
  measures AS MATERIALIZED (
    SELECT s.id AS campaign_id,
           EXISTS (SELECT 1 FROM analytics.advanced_analytics a
                    WHERE a.campaign_id = s.id AND a.source = s.primary_source
                      AND a.in_view IS NOT NULL) AS viewability,
           EXISTS (SELECT 1 FROM analytics.advanced_analytics a
                    WHERE a.campaign_id = s.id AND a.source = s.primary_source
                      AND a.game_started IS NOT NULL) AS engagement_rate,
           EXISTS (SELECT 1 FROM analytics.cta_clicks k
                     JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
                    WHERE k.campaign_id = s.id AND k.source = s.primary_source
                      AND NOT t.is_internal_event) AS ctr
      FROM scope s
     WHERE s.id IN (SELECT cd.campaign_id FROM campaign_days cd)
  ),
  -- A campaign is in a count and its base on a day when it measures the count and delivered
  -- impressions above 0 that day.
  rated AS (
    SELECT cd.campaign_id, cd.day, cd.impressions, cd.viewable_impressions, cd.engagements,
           cd.clicks, a.active,
           a.active AND m.viewability     AS for_viewability,
           a.active AND m.engagement_rate AS for_engagement_rate,
           a.active AND m.ctr             AS for_ctr
      FROM campaign_days cd
      JOIN measures m ON m.campaign_id = cd.campaign_id
     CROSS JOIN LATERAL (SELECT coalesce(cd.impressions > 0, false) AS active) a
  ),
  per_day AS (
    -- A sum over no campaign is null: the count and its base are null together.
    SELECT r.day,
           count(*) FILTER (WHERE r.active) AS campaigns,
           sum(r.impressions)               AS impressions,
           sum(coalesce(r.viewable_impressions, 0)) FILTER (WHERE r.for_viewability) AS viewable_impressions,
           sum(r.impressions)                       FILTER (WHERE r.for_viewability) AS viewability_impressions,
           sum(coalesce(r.engagements, 0))  FILTER (WHERE r.for_engagement_rate) AS engagements,
           sum(r.impressions)               FILTER (WHERE r.for_engagement_rate) AS engagement_rate_impressions,
           sum(coalesce(r.clicks, 0))       FILTER (WHERE r.for_ctr) AS clicks,
           sum(r.impressions)               FILTER (WHERE r.for_ctr) AS ctr_impressions
      FROM rated r
     GROUP BY r.day
  )
  SELECT jsonb_build_object(
    'campaigns', (SELECT count(DISTINCT r.campaign_id) FROM rated r WHERE r.active),
    'days', coalesce(
      (SELECT jsonb_agg(
                jsonb_build_object(
                  'day',                         p.day,
                  'campaigns',                   p.campaigns,
                  'impressions',                 p.impressions,
                  'viewable_impressions',        p.viewable_impressions,
                  'viewability_impressions',     p.viewability_impressions,
                  'engagements',                 p.engagements,
                  'engagement_rate_impressions', p.engagement_rate_impressions,
                  'clicks',                      p.clicks,
                  'ctr_impressions',             p.ctr_impressions)
                ORDER BY p.day)
         FROM per_day p),
      '[]'::jsonb))
$$;

COMMENT ON FUNCTION analytics.portfolio_daily IS
  'The Overview''s trend as { campaigns, days }: per day of the window, the counts of every campaign that is not archived, from its primary source, each rate''s count with the impressions of the campaigns that measure it. Counts only. Both dates NULL = the last 12 months. Runs as the caller.';

-- Postgres grants EXECUTE to PUBLIC on every new function: taken back, then given to a logged-in
-- reader alone.
REVOKE EXECUTE ON FUNCTION analytics.portfolio_daily(date, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.portfolio_daily(date, date) TO authenticated;
