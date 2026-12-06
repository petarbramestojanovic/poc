-- 0023_campaign_list_ended.sql — the campaign list by "ended": one more filter argument of
-- analytics.list_campaigns, for the frontend's Flight filter (All campaigns / Live / Ended).
-- Functions only: no table, column, key, index or grant on a table changes.
--
-- PHASE 2 WORK, approved by the product owner on 2026-12-06. docs/RFC-004 is kept verbatim, so
-- this header is the record. It hands a reader nothing new: `ends_on` is a column a reader may
-- select and a key of every row since 0017, and the argument only narrows which campaigns match.
--
-- Not additive in one respect, approved with it and done as in 0018 and 0021:
-- analytics.list_campaigns is dropped and created again with one more argument, since a second
-- function of the same name would make the frontend's call by argument names ambiguous. Every
-- argument, default, JSON key and sort name of 0017, 0018 and 0021 stays as it was; the new
-- argument comes last. The body is 0021's with the one condition added and nothing else changed.
-- SECURITY DEFINER, the empty search_path and the grants are as in 0017.
-- analytics.list_campaign_filter_options is not touched.

DROP FUNCTION analytics.list_campaigns(
  text, text, uuid[], text[], text[], text[], date, date, text, boolean, integer, integer,
  date, date, text[], text[], uuid[], text[]
);

-- --------------------------------------------------------------------------------------------
-- 1. analytics.list_campaigns: one page of campaigns, with their numbers, and how many match.
--
--    The arguments of 0017, 0018 and 0021 keep their meaning (see those migrations). New:
--
--    p_ended_before  campaigns that ended before this day: ends_on < p_ended_before. NULL = no
--                    filter. A campaign without an end date has not ended and matches none,
--                    whatever its start. Status plays no part: an archived campaign that ended
--                    is ended (p_status filters the status).
--
--    The frontend sends the viewer's own today, worked out in the browser as the period is. The
--    date is compared as data, as the caller sent it: no timezone and no clock of the database
--    decides what today is. It combines with every other argument by AND, p_flight_from and
--    p_flight_to included (a campaign must then have ended before the day and its flight touch
--    the window). Like every filter it decides which campaigns match, so `total` follows it; it
--    never changes a number.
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
  p_ended_before date    DEFAULT NULL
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
             'ctr', 'viewability', 'desktop_share', 'delivery']), false) AS yes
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
           round(dl.delivered_impressions / nullif(k.planned_impressions, 0), 4) AS delivery
      FROM keyed k
      JOIN needed n ON n.id = k.id
      LEFT JOIN delivery dl ON dl.campaign_id = k.id
      LEFT JOIN clicks   ck ON ck.campaign_id = k.id
      LEFT JOIN devices  dv ON dv.campaign_id = k.id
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
                           'delivery',              r.delivery)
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
  'One page of campaigns, searched, filtered and sorted, with their numbers from the primary source, as { total, rows }. SECURITY DEFINER: the one way a reader gets a company''s name, a campaign''s client, country and owner, and its planned impressions.';

-- --------------------------------------------------------------------------------------------
-- 2. Who may call it: a logged-in reader only, as in 0017. The new function starts with EXECUTE
--    granted to PUBLIC, like every new function, so that is taken back first.
-- --------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  analytics.list_campaigns(text, text, uuid[], text[], text[], text[], date, date, text, boolean, integer, integer, date, date, text[], text[], uuid[], text[], date)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.list_campaigns(text, text, uuid[], text[], text[], text[], date, date, text, boolean, integer, integer, date, date, text[], text[], uuid[], text[], date)
  TO authenticated;
