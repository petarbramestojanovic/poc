-- 0024_campaign_detail_functions.sql — one campaign for the frontend's campaign detail page
-- (analytics-fe, which talks to Supabase only): the campaign with its numbers per measurement
-- source, and every day on record per source. Functions only: no table, column, key, index or
-- grant on a table changes. Additive: nothing existing is replaced, and analytics.list_campaigns
-- is not touched.
--
-- PHASE 2 WORK, approved by the product owner on 2026-12-06. docs/RFC-004 is kept verbatim, so
-- this header is the record. Approved consequences:
--
--   * Two more functions run as their owner (SECURITY DEFINER), under the rules of 0017: an empty
--     search_path, EXECUTE for `authenticated` alone, the argument compared as data. They hand out
--     what the campaign list hands out about a campaign (its company's and its client's name, its
--     country and owner), and a reader has no grant on those.
--   * `amount` and `amount_currency` leave a function for the first time, through
--     analytics.get_campaign and nowhere else. Every logged-in user reads every campaign's deal
--     amount, until a user↔company mapping exists. (It could already be worked out from the
--     planned impressions × price ÷ 1000 of 0018.) Everything else the deal keeps closed stays
--     closed (`deal_type`, `creative_types`, `external_modified_at`), and no grant on
--     app.campaign changes: a reader still cannot select `amount`. (`manager_external_id` is not
--     closed: 0010 grants it to a reader with the manager's name. Neither function returns it.)
--
-- THE SOURCES of a campaign, for both functions: its primary_source, always, and every distinct
-- source it has a link to (external.campaign_link, enabled or not, as the list's `sources`). The
-- primary source first, then by source id. A source with rows and neither a link nor the headline
-- is not listed.
--
-- THE NUMBERS follow 0018, for one source at a time: never another source, never added across
-- sources. Absent is not zero: a number is null when the source does not measure it or has no row
-- for it, and a measured 0 is 0. impressions, viewable impressions and engagements are sums of
-- impressions, in_view and game_started in analytics.advanced_analytics, across languages and
-- creative tags; clicks are the cta_counter of that source's CTAs that are not internal events.
-- A rate divides by the impressions, is rounded once to 4 decimals, half away from zero, is never
-- clamped, and is null over impressions of 0 or null.
--
-- THE DEVICES follow 0018 too: `mobile` is the device types mobile and tablet together, `desktop`
-- is desktop, and `unknown` is in neither but in the whole a share divides by, so the two shares
-- can add up to less than 1. A count a platform does not measure per device is null.
--
-- NO CLOCK AND NO PERIOD. Both functions cover every day on record and read no clock: the browser
-- works out the pace from the flight dates, as it does for the list.
--
-- An id that names no campaign, or NULL, answers SQL NULL (the frontend reads "not found"): never
-- an error. An archived campaign is answered like any other.
--
-- The argument name (the frontend calls by name) and every JSON key are a contract with the
-- frontend: change them with it.

-- --------------------------------------------------------------------------------------------
-- 1. Private helper, granted to nobody: the two functions of sections 2 and 3 run as their owner
--    and call it. Both take their sums from here, so a source's days always add up to its totals.
--    analytics.list_campaigns (0023, not touched) keeps its own sums: the test that compares its
--    row with get_campaign's `campaign` is what holds the two together.
--
--    One row per source of the campaign and day on which that source has a row in any of
--    advanced_analytics, cta_clicks or device_daily, however many languages and creatives the day
--    is split into. A source without any day still has one row, with `day` null and no number,
--    so the callers get the list of sources from here as well. No row at all = no such campaign.
--
--    has_delivery  the day has a row in advanced_analytics (first_day / last_day go by these)
--    has_devices   the day has a row in device_daily
--    device_impressions is every device row's, `unknown` included: the whole a share divides by.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.campaign_source_days(p_campaign_id uuid)
RETURNS TABLE (
  source text, is_primary boolean, day date, has_delivery boolean, has_devices boolean,
  impressions numeric, viewable_impressions numeric, engagements numeric, clicks numeric,
  mobile_impressions numeric, desktop_impressions numeric, device_impressions numeric,
  mobile_viewable_impressions numeric, desktop_viewable_impressions numeric,
  mobile_clicks numeric, desktop_clicks numeric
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
  delivery AS (
    SELECT a.source, a.events_date AS day,
           sum(a.impressions)  AS impressions,
           sum(a.in_view)      AS viewable_impressions,
           sum(a.game_started) AS engagements
      FROM analytics.advanced_analytics a
     WHERE a.campaign_id = p_campaign_id
     GROUP BY a.source, a.events_date
  ),
  -- An internal event is never a click. A day it alone has a row for is still a day on record,
  -- with no click.
  clicks AS (
    SELECT k.source, k.events_date AS day,
           sum(k.cta_counter) FILTER (WHERE NOT t.is_internal_event) AS clicks
      FROM analytics.cta_clicks k
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
     WHERE k.campaign_id = p_campaign_id
     GROUP BY k.source, k.events_date
  ),
  devices AS (
    SELECT d.source, d.events_date AS day,
           sum(d.impressions) FILTER (WHERE d.device_type IN ('mobile', 'tablet')) AS mobile_impressions,
           sum(d.impressions) FILTER (WHERE d.device_type = 'desktop')              AS desktop_impressions,
           sum(d.impressions)                                                      AS device_impressions,
           sum(d.in_view)     FILTER (WHERE d.device_type IN ('mobile', 'tablet')) AS mobile_viewable_impressions,
           sum(d.in_view)     FILTER (WHERE d.device_type = 'desktop')              AS desktop_viewable_impressions,
           sum(d.clicks)      FILTER (WHERE d.device_type IN ('mobile', 'tablet')) AS mobile_clicks,
           sum(d.clicks)      FILTER (WHERE d.device_type = 'desktop')              AS desktop_clicks
      FROM analytics.device_daily d
     WHERE d.campaign_id = p_campaign_id
     GROUP BY d.source, d.events_date
  ),
  days AS (
    SELECT dl.source, dl.day FROM delivery dl
    UNION
    SELECT ck.source, ck.day FROM clicks ck
    UNION
    SELECT dv.source, dv.day FROM devices dv
  )
  SELECT s.source, s.is_primary, y.day,
         dl.day IS NOT NULL AS has_delivery,
         dv.day IS NOT NULL AS has_devices,
         dl.impressions, dl.viewable_impressions, dl.engagements, ck.clicks,
         dv.mobile_impressions, dv.desktop_impressions, dv.device_impressions,
         dv.mobile_viewable_impressions, dv.desktop_viewable_impressions,
         dv.mobile_clicks, dv.desktop_clicks
    FROM sources s
    LEFT JOIN days     y  ON y.source  = s.source
    LEFT JOIN delivery dl ON dl.source = y.source AND dl.day = y.day
    LEFT JOIN clicks   ck ON ck.source = y.source AND ck.day = y.day
    LEFT JOIN devices  dv ON dv.source = y.source AND dv.day = y.day
$$;

-- --------------------------------------------------------------------------------------------
-- 2. analytics.get_campaign: one campaign with everything the page shows above its charts.
--
--    { campaign, sources }
--
--    campaign   exactly the keys and values of the campaign's row in analytics.list_campaigns
--               (0023) called without p_from and p_to: the record, the primary source's numbers
--               over every day on record, the device counts and shares, planned and delivered
--               impressions, delivery. A test compares the two key by key, so they cannot drift:
--               a key added to the list is added here in the same change. Plus two keys:
--
--                 amount, amount_currency   the deal's total as stored: both or neither, null when
--                                           not known, 0 only when the CRM says 0. Handed out as
--                                           it is when its currency is not the price's
--                                           (planned_impressions is then null, as in the list).
--
--    sources    one object per source of the campaign, the primary first:
--
--                 { source, is_primary, first_day, last_day, impressions, viewable_impressions,
--                   engagements, clicks, engagement_rate, ctr, viewability, devices }
--
--               first_day / last_day are the first and last day the source has a row for in
--               advanced_analytics. They are not the sync's "complete through" day
--               (external.sync_state.data_complete_through), which this function does not read.
--               A source without rows has every number and both days null and `devices` empty.
--               The primary source's entry carries the numbers of `campaign`.
--
--    devices    [] when the source has no row in analytics.device_daily for the campaign;
--               otherwise exactly two objects, `mobile` then `desktop`:
--
--                 { device, impressions, viewable_impressions, clicks, share, viewability, ctr }
--
--               share divides the device's impressions by all of the source's device rows'
--               impressions, as mobile_share / desktop_share do; viewability and ctr divide by
--               the device's own impressions.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.get_campaign(p_campaign_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH totals AS (
    SELECT d.source, d.is_primary,
           min(d.day) FILTER (WHERE d.has_delivery) AS first_day,
           max(d.day) FILTER (WHERE d.has_delivery) AS last_day,
           bool_or(d.has_devices)                   AS has_devices,
           sum(d.impressions)                  AS impressions,
           sum(d.viewable_impressions)         AS viewable_impressions,
           sum(d.engagements)                  AS engagements,
           sum(d.clicks)                       AS clicks,
           sum(d.mobile_impressions)           AS mobile_impressions,
           sum(d.desktop_impressions)          AS desktop_impressions,
           sum(d.device_impressions)           AS device_impressions,
           sum(d.mobile_viewable_impressions)  AS mobile_viewable_impressions,
           sum(d.desktop_viewable_impressions) AS desktop_viewable_impressions,
           sum(d.mobile_clicks)                AS mobile_clicks,
           sum(d.desktop_clicks)               AS desktop_clicks
      FROM analytics.campaign_source_days(p_campaign_id) d
     GROUP BY d.source, d.is_primary
  ),
  numbers AS (
    SELECT t.*,
           round(t.engagements          / nullif(t.impressions, 0), 4)        AS engagement_rate,
           round(t.clicks               / nullif(t.impressions, 0), 4)        AS ctr,
           round(t.viewable_impressions / nullif(t.impressions, 0), 4)        AS viewability,
           round(t.mobile_impressions   / nullif(t.device_impressions, 0), 4) AS mobile_share,
           round(t.desktop_impressions  / nullif(t.device_impressions, 0), 4) AS desktop_share,
           round(t.mobile_viewable_impressions  / nullif(t.mobile_impressions, 0), 4)  AS mobile_viewability,
           round(t.desktop_viewable_impressions / nullif(t.desktop_impressions, 0), 4) AS desktop_viewability,
           round(t.mobile_clicks        / nullif(t.mobile_impressions, 0), 4)  AS mobile_ctr,
           round(t.desktop_clicks       / nullif(t.desktop_impressions, 0), 4) AS desktop_ctr
      FROM totals t
  ),
  -- The columns are named, as in the list: nothing of app.campaign is in reach by accident.
  record AS (
    SELECT c.id, c.company_id, co.name AS company_name,
           c.client_company_id, cl.name AS client_name, c.client_type,
           c.name, c.status, c.primary_source,
           ARRAY(SELECT DISTINCT l.source_id
                   FROM external.campaign_link l
                  WHERE l.campaign_id = c.id
                  ORDER BY l.source_id) AS sources,
           c.languages, c.starts_on, c.ends_on, c.price, c.currency, c.manager_name,
           c.industry, c.industry_source, c.created_at, c.updated_at, c.country, c.owner_name,
           c.amount, c.amount_currency,
           -- As in the list: the impressions the amount buys at the price, in one currency.
           CASE WHEN c.amount_currency = c.currency
                THEN round(c.amount * 1000 / nullif(c.price, 0))
           END AS planned_impressions
      FROM app.campaign c
      JOIN app.company co ON co.id = c.company_id
      -- The client is a company too, and a campaign may have none yet.
      LEFT JOIN app.company cl ON cl.id = c.client_company_id
     WHERE c.id = p_campaign_id
  )
  SELECT jsonb_build_object(
    'campaign', jsonb_build_object(
      'id',                    r.id,
      'company_id',            r.company_id,
      'company_name',          r.company_name,
      'client_id',             r.client_company_id,
      'client_name',           r.client_name,
      'client_type',           r.client_type,
      'name',                  r.name,
      'status',                r.status,
      'primary_source',        r.primary_source,
      'sources',               r.sources,
      'languages',             r.languages,
      'starts_on',             r.starts_on,
      'ends_on',               r.ends_on,
      'price',                 r.price,
      'currency',              r.currency,
      'manager_name',          r.manager_name,
      'industry',              r.industry,
      'industry_source',       r.industry_source,
      'created_at',            r.created_at,
      'updated_at',            r.updated_at,
      'country',               r.country,
      'owner_name',            r.owner_name,
      'impressions',           p.impressions,
      'viewable_impressions',  p.viewable_impressions,
      'engagements',           p.engagements,
      'clicks',                p.clicks,
      'engagement_rate',       p.engagement_rate,
      'ctr',                   p.ctr,
      'viewability',           p.viewability,
      'desktop_impressions',   p.desktop_impressions,
      'mobile_impressions',    p.mobile_impressions,
      'desktop_share',         p.desktop_share,
      'mobile_share',          p.mobile_share,
      'planned_impressions',   r.planned_impressions,
      'delivered_impressions', p.impressions,
      'delivery',              round(p.impressions / nullif(r.planned_impressions, 0), 4),
      -- The deal's total, as stored: approved to leave here and nowhere else.
      'amount',                r.amount,
      'amount_currency',       r.amount_currency),
    'sources', (
      SELECT jsonb_agg(
               jsonb_build_object(
                 'source',               n.source,
                 'is_primary',           n.is_primary,
                 'first_day',            n.first_day,
                 'last_day',             n.last_day,
                 'impressions',          n.impressions,
                 'viewable_impressions', n.viewable_impressions,
                 'engagements',          n.engagements,
                 'clicks',               n.clicks,
                 'engagement_rate',      n.engagement_rate,
                 'ctr',                  n.ctr,
                 'viewability',          n.viewability,
                 'devices',              CASE WHEN n.has_devices THEN jsonb_build_array(
                   jsonb_build_object(
                     'device',               'mobile',
                     'impressions',          n.mobile_impressions,
                     'viewable_impressions', n.mobile_viewable_impressions,
                     'clicks',               n.mobile_clicks,
                     'share',                n.mobile_share,
                     'viewability',          n.mobile_viewability,
                     'ctr',                  n.mobile_ctr),
                   jsonb_build_object(
                     'device',               'desktop',
                     'impressions',          n.desktop_impressions,
                     'viewable_impressions', n.desktop_viewable_impressions,
                     'clicks',               n.desktop_clicks,
                     'share',                n.desktop_share,
                     'viewability',          n.desktop_viewability,
                     'ctr',                  n.desktop_ctr))
                   ELSE '[]'::jsonb END)
               ORDER BY n.is_primary DESC, n.source)
        FROM numbers n))
    FROM record r
    -- A campaign always has its primary source's row in `numbers`, with or without a day.
    JOIN numbers p ON p.is_primary
$$;

COMMENT ON FUNCTION analytics.get_campaign IS
  'One campaign as { campaign, sources }: its row of analytics.list_campaigns plus the deal''s amount, and its numbers per source with the device split. NULL for an unknown id. SECURITY DEFINER: the one way a reader gets a campaign''s amount and amount_currency.';

-- --------------------------------------------------------------------------------------------
-- 3. analytics.campaign_daily: every day on record of one campaign, per source.
--
--    { sources: [ { source, days: [ { day, impressions, viewable_impressions, engagements, clicks,
--                                     mobile_impressions, desktop_impressions,
--                                     mobile_viewable_impressions, desktop_viewable_impressions,
--                                     mobile_clicks, desktop_clicks } ] } ] }
--
--    The sources of get_campaign, in its order; a source without a day has `days` empty. One
--    object per day the source has a row for in advanced_analytics, cta_clicks or device_daily,
--    ascending. No filler: a day without a row is absent. Counts only, the browser divides. A
--    count with no row behind it that day is null, never 0: a day without device rows has six
--    null device keys. Per source, the days add up to the source's totals in get_campaign.
--
--    Not bounded: with no period argument the answer has every day on record, so it grows with
--    the flight (a campaign that runs all year: one object per source and day). A period or a
--    page is a later version's, and asks first.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.campaign_daily(p_campaign_id uuid)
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
                       'day',                          d.day,
                       'impressions',                  d.impressions,
                       'viewable_impressions',         d.viewable_impressions,
                       'engagements',                  d.engagements,
                       'clicks',                       d.clicks,
                       'mobile_impressions',           d.mobile_impressions,
                       'desktop_impressions',          d.desktop_impressions,
                       'mobile_viewable_impressions',  d.mobile_viewable_impressions,
                       'desktop_viewable_impressions', d.desktop_viewable_impressions,
                       'mobile_clicks',                d.mobile_clicks,
                       'desktop_clicks',               d.desktop_clicks)
                     ORDER BY d.day)
                   FILTER (WHERE d.day IS NOT NULL),
                   '[]'::jsonb) AS days
            FROM analytics.campaign_source_days(p_campaign_id) d
           GROUP BY d.source, d.is_primary) s
  -- No source = no such campaign: no row, so the answer is NULL.
  HAVING count(*) > 0
$$;

COMMENT ON FUNCTION analytics.campaign_daily IS
  'Every day on record of one campaign, per source, as { sources: [{ source, days }] }: counts only, a day without a row absent, a count without a row null. NULL for an unknown id. SECURITY DEFINER, like analytics.get_campaign.';

-- --------------------------------------------------------------------------------------------
-- 4. Who may call what. Postgres grants EXECUTE to PUBLIC on every new function: taken back from
--    all three, then given to a logged-in reader for the two the frontend calls. The helper of
--    section 1 stays with its owner.
-- --------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  analytics.campaign_source_days(uuid),
  analytics.get_campaign(uuid),
  analytics.campaign_daily(uuid)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.get_campaign(uuid),
  analytics.campaign_daily(uuid)
  TO authenticated;
