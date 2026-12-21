-- 0031_custom_campaign_reads.sql — the functions that read campaigns, with the campaigns made by hand
-- (0030) and what the page tracker counted (0019) in them. Functions only: no table, column, key,
-- index or grant on a table changes.
--
-- PHASE 2 WORK, approved by the product owner on 2026-12-16. docs/RFC-004 is kept verbatim, so this
-- header is the record. A custom campaign is one of the campaigns: it is in the list, the filter
-- options and the detail page, flagged. It is in nothing that compares measured delivery:
--
--   * analytics.list_campaigns, analytics.get_campaign: three more keys, `is_custom`, `visits` and
--     `conversions`, for every campaign, and one more filter argument of the list. get_campaign also
--     says from when to when pages were tracked.
--   * analytics.list_clients, analytics.client_industries, analytics.benchmark_context: a custom
--     campaign is left out, like an archived one. A client's campaigns, accounts, countries, industry
--     and numbers are those of its real campaigns, and a company that only has custom ones is nobody's
--     client there.
--   * The other benchmark functions (0022, 0025) and analytics.portfolio_daily (0028) need no change:
--     they take campaigns with impressions, and our own source reports none. A test holds that.
--
-- What it hands a reader beyond its grants: that a campaign was made by hand (is_custom is not
-- granted). Visits and conversions come from a table a reader may select. Who made or changed a
-- campaign (created_by, updated_by) leaves through nothing.
--
-- Not additive in one respect, approved with it and done as in 0018, 0021 and 0023:
-- analytics.list_campaigns is dropped and created again with one more argument, since a second
-- function of the same name would make the frontend's call by argument names ambiguous. Every
-- argument, default, JSON key and sort name stays as it was; the new argument comes last. The other
-- four are replaced in place and keep their grants. Every body is its last migration's, with the
-- lines named below and nothing else changed.

DROP FUNCTION analytics.list_campaigns(
  text, text, uuid[], text[], text[], text[], date, date, text, boolean, integer, integer,
  date, date, text[], text[], uuid[], text[], date
);

-- --------------------------------------------------------------------------------------------
-- 1. analytics.list_campaigns (0023's body).
--
--    The arguments of 0017, 0018, 0021 and 0023 keep their meaning (see those migrations). New:
--
--    p_custom        true = only campaigns made by hand, false = only the others. NULL = both.
--
--    New on a row:
--
--    is_custom       made by hand (0030).
--    visits, conversions
--                    what the page tracker counted for the campaign over p_from..p_to, like the
--                    other numbers: every language and combination added up. Null without a tracked
--                    day in the period, whatever the campaign is; 0 conversions are measured.
--
--    Both numbers can be sorted by, under their names. They are the tracker's, never added to or
--    divided by a platform's: a visit is not an impression.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.list_campaigns(
  p_search       text    DEFAULT NULL,
  p_status       text    DEFAULT NULL,
  p_company_ids  uuid[]  DEFAULT NULL,
  p_industries   text[]  DEFAULT NULL,
  p_managers     text[]  DEFAULT NULL,
  p_sources      text[]  DEFAULT NULL,
  p_flight_from  date    DEFAULT NULL,
  p_flight_to    date    DEFAULT NULL,
  p_sort         text    DEFAULT NULL,
  p_sort_desc    boolean DEFAULT false,
  p_limit        integer DEFAULT 10,
  p_offset       integer DEFAULT 0,
  p_from         date    DEFAULT NULL,
  p_to           date    DEFAULT NULL,
  p_countries    text[]  DEFAULT NULL,
  p_owners       text[]  DEFAULT NULL,
  p_client_ids   uuid[]  DEFAULT NULL,
  p_client_types text[]  DEFAULT NULL,
  p_ended_before date    DEFAULT NULL,
  p_custom       boolean DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH matching AS (
    SELECT c.id, c.company_id, co.name AS company_name,
           c.client_company_id AS client_id, cl.name AS client_name, c.client_type,
           c.name, c.status, c.primary_source,
           ARRAY(SELECT DISTINCT l.source_id
                   FROM external.campaign_link l
                  WHERE l.campaign_id = c.id
                  ORDER BY l.source_id) AS sources,
           c.languages, c.starts_on, c.ends_on, c.price, c.currency, c.manager_name,
           c.industry, c.industry_source, c.created_at, c.updated_at, c.country, c.owner_name,
           c.is_custom,
           -- The amount never leaves: only the impressions it buys at the price.
           CASE WHEN c.amount_currency = c.currency
                THEN round(c.amount * 1000 / nullif(c.price, 0))
           END AS planned_impressions
      FROM app.campaign c
      JOIN app.company co ON co.id = c.company_id
      -- The client is a company too, and a campaign may have none yet.
      LEFT JOIN app.company cl ON cl.id = c.client_company_id
     WHERE (p_status      IS NULL OR c.status = p_status)
       AND (p_company_ids IS NULL OR c.company_id = ANY (p_company_ids))
       AND (p_client_ids   IS NULL OR c.client_company_id = ANY (p_client_ids))
       AND (p_client_types IS NULL OR c.client_type = ANY (p_client_types))
       AND (p_industries  IS NULL OR c.industry = ANY (p_industries))
       AND (p_managers    IS NULL OR c.manager_name = ANY (p_managers))
       AND (p_countries   IS NULL OR c.country = ANY (p_countries))
       AND (p_owners      IS NULL OR c.owner_name = ANY (p_owners))
       AND (p_sources     IS NULL OR EXISTS (
              SELECT 1
                FROM external.campaign_link l
               WHERE l.campaign_id = c.id AND l.source_id = ANY (p_sources)))
       AND (p_flight_to   IS NULL OR c.starts_on <= p_flight_to)
       AND (p_flight_from IS NULL OR c.ends_on IS NULL OR c.ends_on >= p_flight_from)
       AND ((p_flight_from IS NULL AND p_flight_to IS NULL)
            OR c.starts_on IS NOT NULL OR c.ends_on IS NOT NULL)
       -- Ended: the last day of the flight is before the caller's day. No end date, not ended.
       AND (p_ended_before IS NULL OR c.ends_on < p_ended_before)
       AND (p_custom IS NULL OR c.is_custom = p_custom)
       -- No word of the search is missing. The fields are joined by a space, which no word
       -- contains, so a word never matches across two of them.
       AND NOT EXISTS (
             SELECT 1
               FROM regexp_split_to_table(coalesce(p_search, ''), '\s+') AS word
              WHERE word <> ''
                AND position(lower(word) IN
                      lower(concat_ws(' ', c.name, co.name, cl.name, c.manager_name))) = 0)
  ),
  -- Whether the order depends on numbers that are summed from the analytics tables.
  by_number AS (
    SELECT coalesce(p_sort = ANY (ARRAY[
             'impressions', 'viewable_impressions', 'engagements', 'engagement_rate', 'clicks',
             'ctr', 'viewability', 'desktop_share', 'delivery', 'visits', 'conversions']), false) AS yes
  ),
  -- The sort column as one text key or one number key, for the sort names that need no sums;
  -- both NULL otherwise, which leaves the tie-breaker: newest first.
  keyed AS (
    SELECT m.*,
           CASE p_sort
             WHEN 'name'           THEN lower(m.name)
             WHEN 'company_name'   THEN lower(m.company_name)
             WHEN 'client_name'    THEN lower(m.client_name)
             WHEN 'client_type'    THEN lower(m.client_type)
             WHEN 'industry'       THEN lower(m.industry)
             WHEN 'manager_name'   THEN lower(m.manager_name)
             WHEN 'primary_source' THEN lower(m.primary_source)
             WHEN 'country'        THEN lower(m.country)
             WHEN 'owner_name'     THEN lower(m.owner_name)
           END AS sort_text,
           CASE p_sort
             WHEN 'price'               THEN m.price
             WHEN 'status'              THEN array_position(ARRAY['draft', 'active', 'archived'], m.status)
             WHEN 'starts_on'           THEN extract(epoch FROM m.starts_on)
             WHEN 'ends_on'             THEN extract(epoch FROM m.ends_on)
             WHEN 'created_at'          THEN extract(epoch FROM m.created_at)
             WHEN 'updated_at'          THEN extract(epoch FROM m.updated_at)
             WHEN 'planned_impressions' THEN m.planned_impressions
           END AS sort_number
      FROM matching m
  ),
  -- Not sorted by a summed number: the page is cut here, before any sum.
  page_first AS (
    SELECT k.id
      FROM keyed k
     WHERE NOT (SELECT yes FROM by_number)
     ORDER BY CASE WHEN NOT coalesce(p_sort_desc, false) THEN k.sort_text   END ASC  NULLS LAST,
              CASE WHEN coalesce(p_sort_desc, false)     THEN k.sort_text   END DESC NULLS LAST,
              CASE WHEN NOT coalesce(p_sort_desc, false) THEN k.sort_number END ASC  NULLS LAST,
              CASE WHEN coalesce(p_sort_desc, false)     THEN k.sort_number END DESC NULLS LAST,
              k.created_at DESC, k.id
    OFFSET greatest(coalesce(p_offset, 0), 0)
     LIMIT least(greatest(coalesce(p_limit, 10), 1), 100)
  ),
  -- The campaigns whose numbers are needed: every matching one when the order depends on them,
  -- else the page's.
  needed AS (
    SELECT k.id, k.primary_source FROM keyed k WHERE (SELECT yes FROM by_number)
    UNION ALL
    SELECT k.id, k.primary_source FROM keyed k JOIN page_first p ON p.id = k.id
  ),
  delivery AS (
    SELECT a.campaign_id,
           sum(a.impressions)  FILTER (WHERE (p_from IS NULL OR a.events_date >= p_from)
                                         AND (p_to   IS NULL OR a.events_date <= p_to)) AS impressions,
           sum(a.in_view)      FILTER (WHERE (p_from IS NULL OR a.events_date >= p_from)
                                         AND (p_to   IS NULL OR a.events_date <= p_to)) AS viewable_impressions,
           sum(a.game_started) FILTER (WHERE (p_from IS NULL OR a.events_date >= p_from)
                                         AND (p_to   IS NULL OR a.events_date <= p_to)) AS engagements,
           sum(a.impressions) AS delivered_impressions
      FROM analytics.advanced_analytics a
      JOIN needed n ON n.id = a.campaign_id AND n.primary_source = a.source
     GROUP BY a.campaign_id
  ),
  clicks AS (
    SELECT k.campaign_id, sum(k.cta_counter) AS clicks
      FROM analytics.cta_clicks k
      JOIN needed n ON n.id = k.campaign_id AND n.primary_source = k.source
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
     WHERE NOT t.is_internal_event
       AND (p_from IS NULL OR k.events_date >= p_from)
       AND (p_to   IS NULL OR k.events_date <= p_to)
     GROUP BY k.campaign_id
  ),
  devices AS (
    SELECT d.campaign_id,
           sum(d.impressions) FILTER (WHERE d.device_type = 'desktop')              AS desktop_impressions,
           sum(d.impressions) FILTER (WHERE d.device_type IN ('mobile', 'tablet')) AS mobile_impressions,
           sum(d.impressions)                                                      AS device_impressions
      FROM analytics.device_daily d
      JOIN needed n ON n.id = d.campaign_id AND n.primary_source = d.source
     WHERE (p_from IS NULL OR d.events_date >= p_from)
       AND (p_to   IS NULL OR d.events_date <= p_to)
     GROUP BY d.campaign_id
  ),
  -- What the page tracker counted, whatever the campaign's primary source is.
  tracked AS (
    SELECT u.campaign_id, sum(u.visits) AS visits, sum(u.conversions) AS conversions
      FROM analytics.utm_daily u
      JOIN needed n ON n.id = u.campaign_id
     WHERE (p_from IS NULL OR u.events_date >= p_from)
       AND (p_to   IS NULL OR u.events_date <= p_to)
     GROUP BY u.campaign_id
  ),
  numbers AS (
    SELECT k.*,
           dl.impressions, dl.viewable_impressions, dl.engagements, ck.clicks,
           round(dl.engagements          / nullif(dl.impressions, 0), 4)        AS engagement_rate,
           round(ck.clicks               / nullif(dl.impressions, 0), 4)        AS ctr,
           round(dl.viewable_impressions / nullif(dl.impressions, 0), 4)        AS viewability,
           dv.desktop_impressions, dv.mobile_impressions,
           round(dv.desktop_impressions  / nullif(dv.device_impressions, 0), 4) AS desktop_share,
           round(dv.mobile_impressions   / nullif(dv.device_impressions, 0), 4) AS mobile_share,
           dl.delivered_impressions,
           round(dl.delivered_impressions / nullif(k.planned_impressions, 0), 4) AS delivery,
           tr.visits, tr.conversions
      FROM keyed k
      JOIN needed n ON n.id = k.id
      LEFT JOIN delivery dl ON dl.campaign_id = k.id
      LEFT JOIN clicks   ck ON ck.campaign_id = k.id
      LEFT JOIN devices  dv ON dv.campaign_id = k.id
      LEFT JOIN tracked  tr ON tr.campaign_id = k.id
  ),
  ranked AS (
    SELECT n.*,
           row_number() OVER (
             ORDER BY CASE WHEN NOT coalesce(p_sort_desc, false) THEN n.sort_text   END ASC  NULLS LAST,
                      CASE WHEN coalesce(p_sort_desc, false)     THEN n.sort_text   END DESC NULLS LAST,
                      CASE WHEN NOT coalesce(p_sort_desc, false) THEN n.sort_number END ASC  NULLS LAST,
                      CASE WHEN coalesce(p_sort_desc, false)     THEN n.sort_number END DESC NULLS LAST,
                      CASE WHEN NOT coalesce(p_sort_desc, false) THEN n.sort_sum    END ASC  NULLS LAST,
                      CASE WHEN coalesce(p_sort_desc, false)     THEN n.sort_sum    END DESC NULLS LAST,
                      n.created_at DESC, n.id
           ) AS position
      FROM (SELECT nb.*,
                   CASE p_sort
                     WHEN 'impressions'          THEN nb.impressions
                     WHEN 'viewable_impressions' THEN nb.viewable_impressions
                     WHEN 'engagements'          THEN nb.engagements
                     WHEN 'engagement_rate'      THEN nb.engagement_rate
                     WHEN 'clicks'               THEN nb.clicks
                     WHEN 'ctr'                  THEN nb.ctr
                     WHEN 'viewability'          THEN nb.viewability
                     WHEN 'desktop_share'        THEN nb.desktop_share
                     WHEN 'delivery'             THEN nb.delivery
                     WHEN 'visits'               THEN nb.visits
                     WHEN 'conversions'          THEN nb.conversions
                   END AS sort_sum
              FROM numbers nb) n
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM matching),
    'rows',  coalesce(
               (SELECT jsonb_agg(
                         jsonb_build_object(
                           'id',                    r.id,
                           'company_id',            r.company_id,
                           'company_name',          r.company_name,
                           'client_id',             r.client_id,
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
                           'impressions',           r.impressions,
                           'viewable_impressions',  r.viewable_impressions,
                           'engagements',           r.engagements,
                           'clicks',                r.clicks,
                           'engagement_rate',       r.engagement_rate,
                           'ctr',                   r.ctr,
                           'viewability',           r.viewability,
                           'desktop_impressions',   r.desktop_impressions,
                           'mobile_impressions',    r.mobile_impressions,
                           'desktop_share',         r.desktop_share,
                           'mobile_share',          r.mobile_share,
                           'planned_impressions',   r.planned_impressions,
                           'delivered_impressions', r.delivered_impressions,
                           'delivery',              r.delivery,
                           'is_custom',             r.is_custom,
                           'visits',                r.visits,
                           'conversions',           r.conversions)
                         ORDER BY r.position)
                  FROM ranked r
                 -- Sorted by a summed number, every matching campaign is ranked and the page is cut
                 -- here; otherwise `ranked` holds the page cut in page_first, in the same order.
                 WHERE NOT (SELECT yes FROM by_number)
                    OR (r.position >  greatest(coalesce(p_offset, 0), 0)
                        AND r.position <= greatest(coalesce(p_offset, 0), 0)
                                          + least(greatest(coalesce(p_limit, 10), 1), 100))),
               '[]'::jsonb))
$$;

COMMENT ON FUNCTION analytics.list_campaigns IS
  'One page of campaigns, searched, filtered and sorted, with their numbers from the primary source and the page tracker''s visits, as { total, rows }. SECURITY DEFINER: the one way a reader gets a company''s name, a campaign''s client, country and owner, its planned impressions, and whether it was made by hand.';

REVOKE EXECUTE ON FUNCTION
  analytics.list_campaigns(text, text, uuid[], text[], text[], text[], date, date, text, boolean, integer, integer, date, date, text[], text[], uuid[], text[], date, boolean)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.list_campaigns(text, text, uuid[], text[], text[], text[], date, date, text, boolean, integer, integer, date, date, text[], text[], uuid[], text[], date, boolean)
  TO authenticated;

-- --------------------------------------------------------------------------------------------
-- 2. analytics.get_campaign (0024's body): { campaign, sources, tracking }.
--
--    `campaign` keeps being the campaign's row of list_campaigns called without p_from and p_to, plus
--    the amount, so it has the list's three new keys (the test that compares the two holds it).
--
--    `tracking` is { first_day, last_day }: the first and last day the page tracker counted
--    something for the campaign, in the day zone of our own source; null while it has counted
--    nothing. The days between are analytics.utm_days (0029).
-- --------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION analytics.get_campaign(p_campaign_id uuid)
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
           c.amount, c.amount_currency, c.is_custom,
           -- As in the list: the impressions the amount buys at the price, in one currency.
           CASE WHEN c.amount_currency = c.currency
                THEN round(c.amount * 1000 / nullif(c.price, 0))
           END AS planned_impressions
      FROM app.campaign c
      JOIN app.company co ON co.id = c.company_id
      -- The client is a company too, and a campaign may have none yet.
      LEFT JOIN app.company cl ON cl.id = c.client_company_id
     WHERE c.id = p_campaign_id
  ),
  -- What the page tracker counted, whatever the campaign's sources are. Always one row, all of it
  -- null for a campaign without a visit.
  tracked AS (
    SELECT sum(u.visits) AS visits, sum(u.conversions) AS conversions,
           min(u.events_date) AS first_day, max(u.events_date) AS last_day
      FROM analytics.utm_daily u
     WHERE u.campaign_id = p_campaign_id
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
      'is_custom',             r.is_custom,
      'visits',                t.visits,
      'conversions',           t.conversions,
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
        FROM numbers n),
    'tracking', CASE WHEN t.first_day IS NOT NULL THEN
      jsonb_build_object('first_day', t.first_day, 'last_day', t.last_day) END)
    FROM record r
   CROSS JOIN tracked t
    -- A campaign always has its primary source's row in `numbers`, with or without a day.
    JOIN numbers p ON p.is_primary
$$;

COMMENT ON FUNCTION analytics.get_campaign IS
  'One campaign as { campaign, sources, tracking }: its row of analytics.list_campaigns plus the deal''s amount, its numbers per source with the device split, and the days its pages were tracked. NULL for an unknown id. SECURITY DEFINER: the one way a reader gets a campaign''s amount and amount_currency.';

-- --------------------------------------------------------------------------------------------
-- 3. The clients (0022's bodies), each with one condition more: AND NOT c.is_custom.
-- --------------------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION analytics.client_industries()
RETURNS TABLE (client_id uuid, industry text)
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  SELECT DISTINCT ON (t.client_id) t.client_id, t.industry
    FROM (SELECT c.client_company_id AS client_id, c.industry,
                 count(*) AS campaigns, max(c.starts_on) AS latest
            FROM app.campaign c
           WHERE c.client_company_id IS NOT NULL
             AND c.industry IS NOT NULL
             AND c.status <> 'archived'
             AND NOT c.is_custom
           GROUP BY c.client_company_id, c.industry) t
   ORDER BY t.client_id, t.campaigns DESC, t.latest DESC NULLS LAST, t.industry
$$;

CREATE OR REPLACE FUNCTION analytics.benchmark_context(
  p_client_id uuid,
  p_from      date DEFAULT NULL,
  p_to        date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH who AS MATERIALIZED (
    SELECT co.id, co.name, i.industry
      FROM app.company co
      LEFT JOIN analytics.client_industries() i ON i.client_id = co.id
     WHERE co.id = p_client_id
       AND EXISTS (SELECT 1
                     FROM app.campaign c
                    WHERE c.client_company_id = co.id
                      AND c.status <> 'archived'
                      AND NOT c.is_custom)
  ),
  summaries AS MATERIALIZED (
    SELECT s.dimension, s.key, s.summary
      FROM analytics.benchmark_summaries(ARRAY['client', 'industry', 'all'], p_from, p_to, false) s
  )
  SELECT jsonb_build_object(
    'client',
      (SELECT jsonb_build_object('id', w.id, 'name', w.name, 'industry', w.industry) FROM who w),
    'client_stats',
      (SELECT g.summary
         FROM summaries g
        WHERE g.dimension = 'client' AND g.key = (SELECT w.id::text FROM who w)),
    'industry_stats',
      (SELECT g.summary
         FROM summaries g
        WHERE g.dimension = 'industry' AND g.key = (SELECT w.industry FROM who w)),
    'network_stats',
      coalesce((SELECT g.summary FROM summaries g WHERE g.dimension = 'all'),
               analytics.benchmark_nothing()))
$$;

CREATE OR REPLACE FUNCTION analytics.list_clients(
  p_search      text    DEFAULT NULL,
  p_industries  text[]  DEFAULT NULL,
  p_countries   text[]  DEFAULT NULL,
  p_account_ids uuid[]  DEFAULT NULL,
  p_live_only   boolean DEFAULT false,
  p_from        date    DEFAULT NULL,
  p_to          date    DEFAULT NULL,
  p_sort        text    DEFAULT NULL,
  p_sort_desc   boolean DEFAULT false,
  p_limit       integer DEFAULT 10,
  p_offset      integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH own AS (
    SELECT c.id, c.client_company_id AS client_id, c.company_id, co.name AS company_name,
           c.client_type, c.industry, c.country, c.primary_source,
           c.status = 'active'
             AND c.starts_on <= (now() AT TIME ZONE c.timezone)::date
             AND (c.ends_on IS NULL OR c.ends_on >= (now() AT TIME ZONE c.timezone)::date) AS live
      FROM app.campaign c
      JOIN app.company co ON co.id = c.company_id
     WHERE c.client_company_id IS NOT NULL
       AND c.status <> 'archived'
       AND NOT c.is_custom
  ),
  facts AS (
    SELECT o.client_id,
           count(*)                                       AS campaigns,
           count(*) FILTER (WHERE o.live)                 AS live_campaigns,
           count(*) FILTER (WHERE o.client_type = 'direct') AS direct_campaigns,
           coalesce(array_agg(DISTINCT o.industry ORDER BY o.industry)
                      FILTER (WHERE o.industry IS NOT NULL), '{}') AS industries,
           coalesce(array_agg(DISTINCT o.country ORDER BY o.country)
                      FILTER (WHERE o.country IS NOT NULL), '{}')  AS countries,
           array_agg(DISTINCT o.primary_source ORDER BY o.primary_source) AS sources
      FROM own o
     GROUP BY o.client_id
  ),
  matching AS (
    SELECT cl.id, cl.name, i.industry, f.industries, f.countries, f.sources, f.campaigns,
           f.live_campaigns, f.direct_campaigns
      FROM facts f
      JOIN app.company cl ON cl.id = f.client_id
      LEFT JOIN analytics.client_industries() i ON i.client_id = cl.id
     WHERE (p_industries  IS NULL OR f.industries && p_industries)
       AND (p_countries   IS NULL OR f.countries && p_countries)
       AND (p_account_ids IS NULL OR EXISTS (
              SELECT 1 FROM own o
               WHERE o.client_id = cl.id AND o.company_id = ANY (p_account_ids)))
       AND (NOT coalesce(p_live_only, false) OR f.live_campaigns > 0)
       -- No word of the search is missing.
       AND NOT EXISTS (
             SELECT 1
               FROM regexp_split_to_table(coalesce(p_search, ''), '\s+') AS word
              WHERE word <> ''
                AND position(lower(word) IN
                      lower(concat_ws(' ', cl.name, array_to_string(f.industries, ' '),
                                      array_to_string(f.countries, ' ')))) = 0)
  ),
  -- Whether the order depends on numbers that are summed from the analytics tables.
  by_number AS (
    SELECT coalesce(p_sort = ANY (ARRAY[
             'impressions', 'engagement_rate', 'ctr', 'viewability']), false) AS yes
  ),
  -- The sort column as one text key or one number key, for the sort names that need no sums;
  -- both NULL otherwise, which leaves the tie-breaker: by name.
  keyed AS (
    SELECT m.*,
           CASE p_sort
             WHEN 'name'     THEN lower(m.name)
             WHEN 'industry' THEN lower(m.industry)
           END AS sort_text,
           CASE p_sort
             WHEN 'campaigns'      THEN m.campaigns
             WHEN 'live_campaigns' THEN m.live_campaigns
           END AS sort_number
      FROM matching m
  ),
  -- Not sorted by a summed number: the page is cut here, before any sum.
  page_first AS (
    SELECT k.id
      FROM keyed k
     WHERE NOT (SELECT yes FROM by_number)
     ORDER BY CASE WHEN NOT coalesce(p_sort_desc, false) THEN k.sort_text   END ASC  NULLS LAST,
              CASE WHEN coalesce(p_sort_desc, false)     THEN k.sort_text   END DESC NULLS LAST,
              CASE WHEN NOT coalesce(p_sort_desc, false) THEN k.sort_number END ASC  NULLS LAST,
              CASE WHEN coalesce(p_sort_desc, false)     THEN k.sort_number END DESC NULLS LAST,
              lower(k.name), k.name, k.id
    OFFSET greatest(coalesce(p_offset, 0), 0)
     LIMIT least(greatest(coalesce(p_limit, 10), 1), 100)
  ),
  -- The clients whose numbers are needed: every matching one when the order depends on them, else
  -- the page's. Then their campaigns: the only ones the analytics tables are read for.
  needed AS (
    SELECT k.id FROM keyed k WHERE (SELECT yes FROM by_number)
    UNION ALL
    SELECT p.id FROM page_first p
  ),
  counted AS (
    SELECT o.id, o.client_id, o.primary_source
      FROM own o
      JOIN needed n ON n.id = o.client_id
  ),
  delivered AS (
    SELECT a.campaign_id,
           sum(a.impressions)  AS impressions,
           sum(a.in_view)      AS viewable_impressions,
           sum(a.game_started) AS engagements
      FROM analytics.advanced_analytics a
      JOIN counted o ON o.id = a.campaign_id AND o.primary_source = a.source
     WHERE (p_from IS NULL OR a.events_date >= p_from)
       AND (p_to   IS NULL OR a.events_date <= p_to)
     GROUP BY a.campaign_id
  ),
  clicked AS (
    SELECT k.campaign_id, sum(k.cta_counter) AS clicks
      FROM analytics.cta_clicks k
      JOIN counted o ON o.id = k.campaign_id AND o.primary_source = k.source
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
     WHERE NOT t.is_internal_event
       AND (p_from IS NULL OR k.events_date >= p_from)
       AND (p_to   IS NULL OR k.events_date <= p_to)
     GROUP BY k.campaign_id
  ),
  -- Each campaign's own rates over the days covered, then their plain mean per client.
  numbers AS (
    SELECT o.client_id,
           sum(d.impressions) AS impressions,
           round(avg(round(ck.clicks              / nullif(d.impressions, 0), 4)), 4) AS ctr,
           round(avg(round(d.viewable_impressions / nullif(d.impressions, 0), 4)), 4) AS viewability,
           round(avg(round(d.engagements          / nullif(d.impressions, 0), 4)), 4) AS engagement_rate
      FROM counted o
      JOIN delivered d ON d.campaign_id = o.id
      LEFT JOIN clicked ck ON ck.campaign_id = o.id
     GROUP BY o.client_id
  ),
  ranked AS (
    SELECT k.*, n.impressions, n.ctr, n.viewability, n.engagement_rate,
           row_number() OVER (
             ORDER BY CASE WHEN NOT coalesce(p_sort_desc, false) THEN k.sort_text   END ASC  NULLS LAST,
                      CASE WHEN coalesce(p_sort_desc, false)     THEN k.sort_text   END DESC NULLS LAST,
                      CASE WHEN NOT coalesce(p_sort_desc, false) THEN k.sort_number END ASC  NULLS LAST,
                      CASE WHEN coalesce(p_sort_desc, false)     THEN k.sort_number END DESC NULLS LAST,
                      CASE WHEN NOT coalesce(p_sort_desc, false) THEN s.sort_sum    END ASC  NULLS LAST,
                      CASE WHEN coalesce(p_sort_desc, false)     THEN s.sort_sum    END DESC NULLS LAST,
                      lower(k.name), k.name, k.id
           ) AS position
      FROM keyed k
      JOIN needed nd ON nd.id = k.id
      LEFT JOIN numbers n ON n.client_id = k.id
     CROSS JOIN LATERAL (
       SELECT CASE p_sort
                WHEN 'impressions'     THEN n.impressions
                WHEN 'engagement_rate' THEN n.engagement_rate
                WHEN 'ctr'             THEN n.ctr
                WHEN 'viewability'     THEN n.viewability
              END AS sort_sum) s
  )
  SELECT jsonb_build_object(
    'total', (SELECT count(*) FROM matching),
    'rows',  coalesce(
               (SELECT jsonb_agg(
                         jsonb_build_object(
                           'id',               r.id,
                           'name',             r.name,
                           'industry',         r.industry,
                           'industries',       r.industries,
                           'countries',        r.countries,
                           'accounts',         coalesce(
                             (SELECT jsonb_agg(jsonb_build_object('id', a.company_id, 'name', a.company_name)
                                               ORDER BY lower(a.company_name), a.company_name, a.company_id)
                                FROM (SELECT DISTINCT o.company_id, o.company_name
                                        FROM own o
                                       WHERE o.client_id = r.id) a),
                             '[]'::jsonb),
                           'campaigns',        r.campaigns,
                           'live_campaigns',   r.live_campaigns,
                           'direct_campaigns', r.direct_campaigns,
                           'impressions',      r.impressions,
                           'engagement_rate',  r.engagement_rate,
                           'ctr',              r.ctr,
                           'viewability',      r.viewability,
                           'sources',          r.sources)
                         ORDER BY r.position)
                  FROM ranked r
                 -- Sorted by a summed number, every matching client is ranked and the page is cut
                 -- here; otherwise `ranked` holds the page cut in page_first, in the same order.
                 WHERE NOT (SELECT yes FROM by_number)
                    OR (r.position >  greatest(coalesce(p_offset, 0), 0)
                        AND r.position <= greatest(coalesce(p_offset, 0), 0)
                                          + least(greatest(coalesce(p_limit, 10), 1), 100))),
               '[]'::jsonb))
$$;
