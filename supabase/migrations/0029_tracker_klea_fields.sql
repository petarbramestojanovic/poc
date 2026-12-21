-- 0029_tracker_klea_fields.sql — the page tracker's three free parameters are called klea_1, klea_2
-- and klea_3 (they were brame_1 … brame_3), its two read functions answer with at most 100 rows, and
-- a third one gives a campaign's visits and conversions per day.
--
-- Approved by the product owner on 2026-12-16 with the plan for campaigns made by hand (0030, 0031).
--
--   * THE NAMES. A client writes these parameters into its links and its page, so they carry the
--     product's name of today: ?klea_1=…, klea.conversion(). The old names are not read any more;
--     no page used them (the tracker has been live on staging only, unused). `source` stays
--     'brame': the id of our own source in external.source, which no client sees.
--     The generated column combination_key and the CHECKs follow a renamed column by themselves, so
--     a row already stored keeps its key.
--   * AT MOST 100 ROWS. A campaign can get 2,000 combinations a day, and one field can hold as many
--     values. utm_breakdown and utm_source_medium now answer with the 100 rows with the most visits
--     and with `total_rows`, the number there are; the totals still count every visit. Whoever needs
--     every row selects the table (the frontend's CSV export).
--   * PER DAY. analytics.utm_days, for the frontend's chart.
--
-- NOT ADDITIVE: three columns are renamed and 'brame_1' … 'brame_3' are no longer dimensions. The
-- service names these columns in its upsert, so migration and service go together: between
-- `supabase db push` and the end of the deploy, posts to /pages/event fail (500, not counted), and an
-- older build of the service cannot count until the columns are renamed back. Nothing else reads the
-- table. No index, grant or key changes.

ALTER TABLE analytics.utm_daily RENAME COLUMN brame_1 TO klea_1;
ALTER TABLE analytics.utm_daily RENAME COLUMN brame_2 TO klea_2;
ALTER TABLE analytics.utm_daily RENAME COLUMN brame_3 TO klea_3;

COMMENT ON TABLE analytics.utm_daily IS
  'Page visits and conversions per campaign, day, language and combination of referrer + utm_ + klea_ values, counted by POST /pages/event.';

-- --------------------------------------------------------------------------------------------
-- The read functions: 0019's rules, unchanged but for the names and the cut. They run as the caller.
-- The argument names, the dimension names and the JSON keys are a contract with the frontend.
--
-- p_from and p_to are days, both included; NULL leaves that side open. p_language NULL = every
-- language; '' = the rows not split by language. Totals count every visit of the period, those
-- without a value and the overflow rows included.
-- --------------------------------------------------------------------------------------------

-- One field: { visits, conversions, total_rows, rows: [{ value, visits, conversions }] }. The empty
-- value is in the totals and not a row. p_dimension is one of the nine field names, compared as data
-- and never used as a column name; anything else (NULL included) is refused with 22023.
CREATE OR REPLACE FUNCTION analytics.utm_breakdown(
  p_campaign_id uuid,
  p_dimension text,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_language text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET search_path = ''
AS $$
DECLARE
  result jsonb;
BEGIN
  IF p_campaign_id IS NULL THEN
    RAISE EXCEPTION 'p_campaign_id is required' USING ERRCODE = '22023';
  END IF;
  IF p_dimension IS NULL OR p_dimension NOT IN (
    'referrer', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term',
    'klea_1', 'klea_2', 'klea_3'
  ) THEN
    RAISE EXCEPTION 'p_dimension must be one of referrer, utm_source, utm_medium, utm_campaign, utm_content, utm_term, klea_1, klea_2, klea_3'
      USING ERRCODE = '22023';
  END IF;

  WITH period AS (
    SELECT CASE p_dimension
             WHEN 'referrer'     THEN u.referrer
             WHEN 'utm_source'   THEN u.utm_source
             WHEN 'utm_medium'   THEN u.utm_medium
             WHEN 'utm_campaign' THEN u.utm_campaign
             WHEN 'utm_content'  THEN u.utm_content
             WHEN 'utm_term'     THEN u.utm_term
             WHEN 'klea_1'       THEN u.klea_1
             WHEN 'klea_2'       THEN u.klea_2
             WHEN 'klea_3'       THEN u.klea_3
           END AS value,
           u.visits, u.conversions
      FROM analytics.utm_daily u
     WHERE u.campaign_id = p_campaign_id
       AND (p_from IS NULL OR u.events_date >= p_from)
       AND (p_to IS NULL OR u.events_date <= p_to)
       AND (p_language IS NULL OR u.language = p_language)
  ),
  grouped AS (
    SELECT p.value, sum(p.visits) AS visits, sum(p.conversions) AS conversions
      FROM period p
     WHERE p.value <> ''
     GROUP BY p.value
  ),
  shown AS (
    SELECT g.value, g.visits, g.conversions
      FROM grouped g
     ORDER BY g.visits DESC, g.value COLLATE "C"
     LIMIT 100
  )
  SELECT jsonb_build_object(
           'visits', (SELECT coalesce(sum(p.visits), 0) FROM period p),
           'conversions', (SELECT coalesce(sum(p.conversions), 0) FROM period p),
           'total_rows', (SELECT count(*) FROM grouped),
           'rows', coalesce(
             (SELECT jsonb_agg(
                       jsonb_build_object('value', s.value, 'visits', s.visits,
                                          'conversions', s.conversions)
                       ORDER BY s.visits DESC, s.value COLLATE "C")
                FROM shown s),
             '[]'::jsonb))
    INTO result;
  RETURN result;
END
$$;

COMMENT ON FUNCTION analytics.utm_breakdown IS
  'Visits and conversions of one campaign by one field (referrer, utm_*, klea_*), as { visits, conversions, total_rows, rows }, at most 100 rows.';

-- Source and medium together: { visits, conversions, total_rows, rows: [{ utm_source, utm_medium,
-- visits, conversions }] }, leaving out the visits where both are empty.
CREATE OR REPLACE FUNCTION analytics.utm_source_medium(
  p_campaign_id uuid,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_language text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH period AS (
    SELECT u.utm_source, u.utm_medium, u.visits, u.conversions
      FROM analytics.utm_daily u
     WHERE u.campaign_id = p_campaign_id
       AND (p_from IS NULL OR u.events_date >= p_from)
       AND (p_to IS NULL OR u.events_date <= p_to)
       AND (p_language IS NULL OR u.language = p_language)
  ),
  grouped AS (
    SELECT p.utm_source, p.utm_medium, sum(p.visits) AS visits, sum(p.conversions) AS conversions
      FROM period p
     WHERE NOT (p.utm_source = '' AND p.utm_medium = '')
     GROUP BY p.utm_source, p.utm_medium
  ),
  shown AS (
    SELECT g.utm_source, g.utm_medium, g.visits, g.conversions
      FROM grouped g
     ORDER BY g.visits DESC, g.utm_source COLLATE "C", g.utm_medium COLLATE "C"
     LIMIT 100
  )
  SELECT jsonb_build_object(
           'visits', (SELECT coalesce(sum(p.visits), 0) FROM period p),
           'conversions', (SELECT coalesce(sum(p.conversions), 0) FROM period p),
           'total_rows', (SELECT count(*) FROM grouped),
           'rows', coalesce(
             (SELECT jsonb_agg(
                       jsonb_build_object('utm_source', s.utm_source, 'utm_medium', s.utm_medium,
                                          'visits', s.visits, 'conversions', s.conversions)
                       ORDER BY s.visits DESC, s.utm_source COLLATE "C", s.utm_medium COLLATE "C")
                FROM shown s),
             '[]'::jsonb))
$$;

COMMENT ON FUNCTION analytics.utm_source_medium IS
  'Visits and conversions of one campaign by utm_source and utm_medium together, as { visits, conversions, total_rows, rows }, at most 100 rows.';

-- Per day: { visits, conversions, days: [{ day, visits, conversions }] }, one object per day the
-- campaign has a row for, in order, and no filler: a day that is missing had no visit.
CREATE FUNCTION analytics.utm_days(
  p_campaign_id uuid,
  p_from date DEFAULT NULL,
  p_to date DEFAULT NULL,
  p_language text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH by_day AS (
    SELECT u.events_date, sum(u.visits) AS visits, sum(u.conversions) AS conversions
      FROM analytics.utm_daily u
     WHERE u.campaign_id = p_campaign_id
       AND (p_from IS NULL OR u.events_date >= p_from)
       AND (p_to IS NULL OR u.events_date <= p_to)
       AND (p_language IS NULL OR u.language = p_language)
     GROUP BY u.events_date
  )
  SELECT jsonb_build_object(
           'visits', coalesce(sum(d.visits), 0),
           'conversions', coalesce(sum(d.conversions), 0),
           'days', coalesce(
             jsonb_agg(jsonb_build_object('day', d.events_date, 'visits', d.visits,
                                          'conversions', d.conversions)
                       ORDER BY d.events_date),
             '[]'::jsonb))
    FROM by_day d
$$;

COMMENT ON FUNCTION analytics.utm_days IS
  'Visits and conversions of one campaign per day, as { visits, conversions, days }.';

-- Postgres grants EXECUTE to PUBLIC on every new function: taken back, then given to a reader. The
-- two replaced ones keep their grants.
REVOKE EXECUTE ON FUNCTION analytics.utm_days(uuid, date, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.utm_days(uuid, date, date, text) TO authenticated;
