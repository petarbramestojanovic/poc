-- 0022_clients_and_benchmarks.sql — the clients list and the benchmarks, for the frontend
-- (analytics-fe, which talks to Supabase only). Functions only: no table, column, key, index or
-- grant on a table changes. Additive: nothing existing is replaced.
--
-- PHASE 2 WORK, approved by the product owner on 2026-12-03 (the frontend's Clients and Benchmarks
-- pages). docs/RFC-004 is kept verbatim, so this header is the record. Approved consequences:
--
--   * Five functions run as their owner (SECURITY DEFINER), under the rules of 0017: an empty
--     search_path, EXECUTE for `authenticated` alone, arguments compared as data. They hand out
--     company names, and a reader has no grant on app.company.
--   * Through them every logged-in user reads every client and every billed company by name, with
--     its campaigns' numbers, until a user↔company mapping exists. A campaign's client, its client
--     type and its country leave here as they do in 0018 and 0021; their grants stay closed.
--   * A benchmark campaign carries `delivery` (delivered ÷ planned impressions). Planned
--     impressions come from the closed deal amount, as in 0018, so the amount can be worked out
--     here as it can there. `amount`, `amount_currency`, `deal_type`, `creative_types`,
--     `owner_name` and `external_modified_at` never leave these functions.
--
-- THE CLIENT is the company in app.campaign.client_company_id (0020). `company_*` keeps meaning
-- the company a campaign is billed to, as in the campaign list.
--
-- THE NUMBERS follow 0018. Every one comes from the campaign's primary_source only: never another
-- source, never added across sources. Absent is not zero: a number is null when the source does not
-- measure it or has no row for it. impressions, viewable impressions and engagements are sums of
-- impressions, in_view and game_started in analytics.advanced_analytics; clicks are the cta_counter
-- of the CTAs that are not internal events; ctr, viewability and engagement_rate divide by the
-- impressions, are rounded once to 4 decimals, half away from zero, and are never clamped.
--
-- BENCHMARKS (the rules of the prototype, which are those of Brame's KPI platform)
--
--   The unit is the campaign. A campaign's rate over every day on record is one observation. A
--   group's number is the plain mean of its campaigns' rates, with the median, p75 and p90
--   (linear interpolation) and n, the campaigns that count for that metric. Statistics are worked
--   out in numeric from the campaigns' rates as they are handed out (4 decimals), and rounded to
--   4 decimals themselves, so a browser that groups the pool gets the same numbers.
--
--   The window. A campaign is in when its flight touches p_from..p_to (both included; NULL = open
--   on that side). Both NULL = flights that end on or after the day 12 months before today (UTC),
--   and those with no end. The window chooses campaigns, never days: a campaign's numbers always
--   cover every day it has.
--
--   Who is in. Not an archived campaign, not one without a start date, not one without
--   impressions. A campaign with fewer than 3 days of impressions counts in `campaigns` and
--   `impressions` and is left out of every mean and percentile (`eligible` false), so one first-day
--   snapshot cannot set a benchmark. A campaign whose source does not measure a metric is not in
--   that metric's n. A group with fewer than 5 eligible campaigns is `low_sample`.
--
--   Trend, per metric: the mean of the eligible campaigns that started in the last 3 months
--   against the mean of those that started in the 3 months before. `improving` above +2%,
--   `declining` below -2%, else `stable`, with the change; null without both means or with a prior
--   mean of 0. Measured from today, whatever the window.
--
--   Dimensions. industry: the campaign's industry. client: its client. market: its country, as the
--   CRM spells it. account: the company it is billed to, but every deal the CRM calls direct is in
--   one group with the key 'direct' and no name. A campaign without a value for the dimension is
--   in no group; it still counts in `overall`, and `ungrouped` says how many there are.
--
-- A SUMMARY is what every benchmark function says about a set of campaigns:
--
--   { key, name, campaigns, eligible, impressions, engagements, low_sample, sources,
--     stats:  { ctr, viewability, engagement_rate }   each { avg, p50, p75, p90, n } or null
--     trends: { ctr, viewability, engagement_rate } } each { trend, change } or null
--
-- A BENCHMARK CAMPAIGN is one row of the pool:
--
--   { id, name, company_id, company_name, client_id, client_name, client_type, industry, country,
--     primary_source, starts_on, ends_on, active_days, eligible, impressions, engagements, clicks,
--     ctr, viewability, engagement_rate, delivery }
--
-- The argument names, the dimension and sort names and the JSON keys are a contract with the
-- frontend: change them with it.

-- --------------------------------------------------------------------------------------------
-- 1. Private helpers. None is granted to a reader: the five functions of sections 2 and 3 run as
--    their owner and call them. The math lives here, once.
-- --------------------------------------------------------------------------------------------

-- The value at fraction p of an ascending list, by linear interpolation between its neighbours.
CREATE FUNCTION analytics.benchmark_percentile(p_sorted numeric[], p numeric)
RETURNS numeric
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_sorted[r.low + 1]
         + (p_sorted[least(r.low + 2, r.n)] - p_sorted[r.low + 1]) * (r.rank - r.low)
    FROM (SELECT cardinality(p_sorted) AS n,
                 (cardinality(p_sorted) - 1) * p AS rank,
                 floor((cardinality(p_sorted) - 1) * p)::integer AS low) r
$$;

-- { avg, p50, p75, p90, n } of the values that are not null; null when there is none.
CREATE FUNCTION analytics.benchmark_stats(p_values numeric[])
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN s.n = 0 THEN NULL ELSE jsonb_build_object(
           'avg', round(s.mean, 4),
           'p50', round(analytics.benchmark_percentile(s.sorted, 0.5), 4),
           'p75', round(analytics.benchmark_percentile(s.sorted, 0.75), 4),
           'p90', round(analytics.benchmark_percentile(s.sorted, 0.9), 4),
           'n',   s.n)
         END
    FROM (SELECT array_agg(v ORDER BY v) AS sorted, count(*) AS n, avg(v) AS mean
            FROM unnest(p_values) AS v
           WHERE v IS NOT NULL) s
$$;

-- { trend, change } of a recent mean against the one before it; null without both, or over 0.
CREATE FUNCTION analytics.benchmark_trend(p_recent numeric, p_prior numeric)
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN c.change IS NULL THEN NULL ELSE jsonb_build_object(
           'trend',  CASE WHEN c.change > 0.02  THEN 'improving'
                          WHEN c.change < -0.02 THEN 'declining'
                          ELSE 'stable' END,
           'change', round(c.change, 4))
         END
    FROM (SELECT (p_recent - p_prior) / nullif(p_prior, 0) AS change) c
$$;

-- One row per campaign of the window: what a benchmark knows about it. `period` is 'recent' for a
-- flight that started in the last 3 months, 'prior' for the 3 months before, else null. `doc` is
-- the campaign as the functions hand it out.
CREATE FUNCTION analytics.benchmark_campaigns(p_from date, p_to date)
RETURNS TABLE (
  id uuid, name text, company_id uuid, company_name text, client_id uuid, client_name text,
  client_type text, industry text, country text, primary_source text, starts_on date,
  eligible boolean, impressions numeric, engagements numeric, ctr numeric, viewability numeric,
  engagement_rate numeric, period text, doc jsonb
)
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH clock AS (
    SELECT (now() AT TIME ZONE 'UTC')::date AS today
  ),
  bounds AS (
    SELECT k.today,
           CASE WHEN p_from IS NULL AND p_to IS NULL
                THEN (k.today - interval '12 months')::date
                ELSE p_from
           END AS lo,
           p_to AS hi
      FROM clock k
  ),
  scope AS (
    SELECT c.id, c.name, c.company_id, co.name AS company_name,
           c.client_company_id AS client_id, cl.name AS client_name, c.client_type,
           c.industry, c.country, c.primary_source, c.starts_on, c.ends_on,
           CASE WHEN c.amount_currency = c.currency
                THEN round(c.amount * 1000 / nullif(c.price, 0))
           END AS planned_impressions,
           CASE WHEN c.starts_on >= (b.today - interval '3 months')::date THEN 'recent'
                WHEN c.starts_on >= (b.today - interval '6 months')::date THEN 'prior'
           END AS period
      FROM app.campaign c
      JOIN app.company co ON co.id = c.company_id
      LEFT JOIN app.company cl ON cl.id = c.client_company_id
     CROSS JOIN bounds b
     WHERE c.status <> 'archived'
       AND c.starts_on IS NOT NULL
       AND (b.hi IS NULL OR c.starts_on <= b.hi)
       AND (b.lo IS NULL OR c.ends_on IS NULL OR c.ends_on >= b.lo)
  ),
  -- A day is one row however many languages and creatives it is split into.
  days AS (
    SELECT a.campaign_id, a.events_date,
           sum(a.impressions)  AS impressions,
           sum(a.in_view)      AS viewable_impressions,
           sum(a.game_started) AS engagements
      FROM analytics.advanced_analytics a
      JOIN scope s ON s.id = a.campaign_id AND s.primary_source = a.source
     GROUP BY a.campaign_id, a.events_date
  ),
  delivered AS (
    SELECT d.campaign_id,
           sum(d.impressions)          AS impressions,
           sum(d.viewable_impressions) AS viewable_impressions,
           sum(d.engagements)          AS engagements,
           count(*) FILTER (WHERE d.impressions > 0) AS active_days
      FROM days d
     GROUP BY d.campaign_id
  ),
  clicked AS (
    SELECT k.campaign_id, sum(k.cta_counter) AS clicks
      FROM analytics.cta_clicks k
      JOIN scope s ON s.id = k.campaign_id AND s.primary_source = k.source
      JOIN analytics.cta t ON t.campaign_id = k.campaign_id AND t.cta_id = k.cta_id
     WHERE NOT t.is_internal_event
     GROUP BY k.campaign_id
  ),
  measured AS (
    SELECT s.*, d.active_days, d.active_days >= 3 AS eligible,
           d.impressions, d.engagements, ck.clicks,
           round(ck.clicks              / d.impressions, 4) AS ctr,
           round(d.viewable_impressions / d.impressions, 4) AS viewability,
           round(d.engagements          / d.impressions, 4) AS engagement_rate,
           round(d.impressions / nullif(s.planned_impressions, 0), 4) AS delivery
      FROM scope s
      JOIN delivered d ON d.campaign_id = s.id
      LEFT JOIN clicked ck ON ck.campaign_id = s.id
     WHERE d.impressions > 0
  )
  SELECT m.id, m.name, m.company_id, m.company_name, m.client_id, m.client_name, m.client_type,
         m.industry, m.country, m.primary_source, m.starts_on, m.eligible, m.impressions,
         m.engagements, m.ctr, m.viewability, m.engagement_rate, m.period,
         jsonb_build_object(
           'id',              m.id,
           'name',            m.name,
           'company_id',      m.company_id,
           'company_name',    m.company_name,
           'client_id',       m.client_id,
           'client_name',     m.client_name,
           'client_type',     m.client_type,
           'industry',        m.industry,
           'country',         m.country,
           'primary_source',  m.primary_source,
           'starts_on',       m.starts_on,
           'ends_on',         m.ends_on,
           'active_days',     m.active_days,
           'eligible',        m.eligible,
           'impressions',     m.impressions,
           'engagements',     m.engagements,
           'clicks',          m.clicks,
           'ctr',             m.ctr,
           'viewability',     m.viewability,
           'engagement_rate', m.engagement_rate,
           'delivery',        m.delivery)
    FROM measured m
$$;

-- One summary per group of every dimension asked for, from one reading of the window: whatever a
-- function hands out (a group, its campaigns, the whole window beside it) comes from the same pass
-- over the analytics tables, never from one pass each.
--
-- p_dimensions holds industry | client | market | account, each compared as data, and 'all', which
-- puts every campaign in one group with the key 'all': the whole window. A campaign without a value
-- for a dimension is in none of its groups. With p_with_campaigns every group of a dimension other
-- than 'all' also carries its campaigns, most impressions first; else `campaigns` is null.
-- An empty window has no row, not even for 'all' (benchmark_nothing).
CREATE FUNCTION analytics.benchmark_summaries(
  p_dimensions     text[],
  p_from           date,
  p_to             date,
  p_with_campaigns boolean
)
RETURNS TABLE (dimension text, key text, impressions numeric, summary jsonb, campaigns jsonb)
LANGUAGE sql STABLE
SET search_path = ''
AS $$
  WITH pool AS MATERIALIZED (
    SELECT b.* FROM analytics.benchmark_campaigns(p_from, p_to) b
  ),
  keyed AS (
    SELECT d.dimension,
           CASE d.dimension
             WHEN 'all'      THEN 'all'
             WHEN 'industry' THEN b.industry
             WHEN 'client'   THEN b.client_id::text
             WHEN 'market'   THEN b.country
             WHEN 'account'  THEN CASE WHEN b.client_type = 'direct' THEN 'direct'
                                       ELSE b.company_id::text END
           END AS key,
           -- The name the group goes by; the direct deals and the whole window have none.
           CASE d.dimension
             WHEN 'industry' THEN b.industry
             WHEN 'client'   THEN b.client_name
             WHEN 'market'   THEN b.country
             WHEN 'account'  THEN CASE WHEN b.client_type = 'direct' THEN NULL
                                       ELSE b.company_name END
           END AS label,
           b.primary_source, b.eligible, b.impressions, b.engagements, b.ctr, b.viewability,
           b.engagement_rate, b.period, b.doc
      FROM pool b
     CROSS JOIN unnest(p_dimensions) AS d(dimension)
  )
  SELECT k.dimension, k.key, sum(k.impressions),
         jsonb_build_object(
           'key',         k.key,
           'name',        max(k.label),
           'campaigns',   count(*),
           'eligible',    count(*) FILTER (WHERE k.eligible),
           'impressions', sum(k.impressions),
           'engagements', sum(k.engagements),
           'low_sample',  count(*) FILTER (WHERE k.eligible) < 5,
           'sources',     to_jsonb(array_agg(DISTINCT k.primary_source ORDER BY k.primary_source)),
           'stats', jsonb_build_object(
             'ctr',             analytics.benchmark_stats(
                                  array_agg(k.ctr) FILTER (WHERE k.eligible)),
             'viewability',     analytics.benchmark_stats(
                                  array_agg(k.viewability) FILTER (WHERE k.eligible)),
             'engagement_rate', analytics.benchmark_stats(
                                  array_agg(k.engagement_rate) FILTER (WHERE k.eligible))),
           'trends', jsonb_build_object(
             'ctr',             analytics.benchmark_trend(
                                  avg(k.ctr) FILTER (WHERE k.eligible AND k.period = 'recent'),
                                  avg(k.ctr) FILTER (WHERE k.eligible AND k.period = 'prior')),
             'viewability',     analytics.benchmark_trend(
                                  avg(k.viewability) FILTER (WHERE k.eligible AND k.period = 'recent'),
                                  avg(k.viewability) FILTER (WHERE k.eligible AND k.period = 'prior')),
             'engagement_rate', analytics.benchmark_trend(
                                  avg(k.engagement_rate) FILTER (WHERE k.eligible AND k.period = 'recent'),
                                  avg(k.engagement_rate) FILTER (WHERE k.eligible AND k.period = 'prior')))),
         jsonb_agg(k.doc ORDER BY k.impressions DESC, k.doc ->> 'id')
           FILTER (WHERE p_with_campaigns AND k.dimension <> 'all')
    FROM keyed k
   WHERE k.key IS NOT NULL
   GROUP BY k.dimension, k.key
$$;

-- The summary of a window without a campaign: what `overall` says then, never null.
CREATE FUNCTION analytics.benchmark_nothing()
RETURNS jsonb
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'key', 'all', 'name', NULL, 'campaigns', 0, 'eligible', 0, 'impressions', 0,
    'engagements', NULL, 'low_sample', true, 'sources', '[]'::jsonb,
    'stats',  jsonb_build_object('ctr', NULL, 'viewability', NULL, 'engagement_rate', NULL),
    'trends', jsonb_build_object('ctr', NULL, 'viewability', NULL, 'engagement_rate', NULL))
$$;

-- A client's industry: the one most of its campaigns have, archived ones left out; on a tie the
-- one of the campaign that started last, then by name. No row for a client whose campaigns have
-- none. Industry stays a fact of the campaign (0015); this only reads it.
CREATE FUNCTION analytics.client_industries()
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
           GROUP BY c.client_company_id, c.industry) t
   ORDER BY t.client_id, t.campaigns DESC, t.latest DESC NULLS LAST, t.industry
$$;

-- --------------------------------------------------------------------------------------------
-- 2. The benchmark functions.
-- --------------------------------------------------------------------------------------------

-- Every campaign of the window, most impressions first, as { total, rows }: what the Compare view
-- slices in the browser.
CREATE FUNCTION analytics.benchmark_pool(
  p_from date DEFAULT NULL,
  p_to   date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'total', count(*),
    'rows',  coalesce(jsonb_agg(b.doc ORDER BY b.impressions DESC, b.id), '[]'::jsonb))
    FROM analytics.benchmark_campaigns(p_from, p_to) b
$$;

COMMENT ON FUNCTION analytics.benchmark_pool IS
  'Every campaign of the benchmark window with its numbers over its whole flight, as { total, rows }. SECURITY DEFINER: it names companies.';

-- The groups of one dimension, most impressions first, beside the whole window:
-- { dimension, overall, ungrouped, groups }. p_dimension is industry | client | market | account,
-- compared as data; anything else (NULL included) is refused with 22023.
CREATE FUNCTION analytics.benchmark_rankings(
  p_dimension text,
  p_from      date DEFAULT NULL,
  p_to        date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_dimension IS NULL OR p_dimension NOT IN ('industry', 'client', 'market', 'account') THEN
    RAISE EXCEPTION 'p_dimension must be one of industry, client, market, account'
      USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH summaries AS MATERIALIZED (
      SELECT s.dimension, s.key, s.impressions, s.summary
        FROM analytics.benchmark_summaries(ARRAY[p_dimension, 'all'], p_from, p_to, false) s
    ),
    whole AS (
      SELECT coalesce((SELECT s.summary FROM summaries s WHERE s.dimension = 'all'),
                      analytics.benchmark_nothing()) AS summary
    )
    SELECT jsonb_build_object(
             'dimension', p_dimension,
             'overall',   w.summary,
             'ungrouped', (w.summary ->> 'campaigns')::bigint
                          - coalesce((SELECT sum((g.summary ->> 'campaigns')::bigint)
                                        FROM summaries g
                                       WHERE g.dimension = p_dimension), 0),
             'groups',    coalesce(
                            (SELECT jsonb_agg(g.summary ORDER BY g.impressions DESC, g.key)
                               FROM summaries g
                              WHERE g.dimension = p_dimension),
                            '[]'::jsonb))
      FROM whole w
  );
END
$$;

COMMENT ON FUNCTION analytics.benchmark_rankings IS
  'The benchmark of every group along one dimension (industry, client, market, account) beside the whole window, as { dimension, overall, ungrouped, groups }. SECURITY DEFINER: it names companies.';

-- One group of a dimension, with its campaigns, most impressions first:
-- { dimension, key, group, overall, campaigns }. `group` is null and `campaigns` empty when the
-- window has no campaign under that key. p_dimension as for benchmark_rankings; p_key is the
-- group's key as benchmark_rankings gives it (a client's or a company's id, an industry, a
-- country, 'direct'), compared as data.
CREATE FUNCTION analytics.benchmark_group(
  p_dimension text,
  p_key       text,
  p_from      date DEFAULT NULL,
  p_to        date DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_dimension IS NULL OR p_dimension NOT IN ('industry', 'client', 'market', 'account') THEN
    RAISE EXCEPTION 'p_dimension must be one of industry, client, market, account'
      USING ERRCODE = '22023';
  END IF;

  RETURN (
    WITH summaries AS MATERIALIZED (
      SELECT s.dimension, s.key, s.summary, s.campaigns
        FROM analytics.benchmark_summaries(ARRAY[p_dimension, 'all'], p_from, p_to, true) s
    )
    SELECT jsonb_build_object(
             'dimension', p_dimension,
             'key',       p_key,
             'group',     (SELECT g.summary
                             FROM summaries g
                            WHERE g.dimension = p_dimension AND g.key = p_key),
             'overall',   coalesce((SELECT g.summary FROM summaries g WHERE g.dimension = 'all'),
                                   analytics.benchmark_nothing()),
             'campaigns', coalesce(
                            (SELECT g.campaigns
                               FROM summaries g
                              WHERE g.dimension = p_dimension AND g.key = p_key),
                            '[]'::jsonb))
  );
END
$$;

COMMENT ON FUNCTION analytics.benchmark_group IS
  'One benchmark group with its campaigns, beside the whole window, as { dimension, key, group, overall, campaigns }. SECURITY DEFINER: it names companies.';

-- A client against its industry and against everything:
-- { client, client_stats, industry_stats, network_stats }. `client` is { id, name, industry },
-- or null when the company is nobody's client; its industry is the one most of its campaigns have
-- (client_industries). Each of the three is a summary; the first two are null when the window has
-- no campaign for them.
CREATE FUNCTION analytics.benchmark_context(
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
                    WHERE c.client_company_id = co.id AND c.status <> 'archived')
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

COMMENT ON FUNCTION analytics.benchmark_context IS
  'A client''s benchmark beside its industry''s and the whole window''s, as { client, client_stats, industry_stats, network_stats }. SECURITY DEFINER: it names companies.';

-- --------------------------------------------------------------------------------------------
-- 3. analytics.list_clients: one page of clients, and how many match, as { total, rows }.
--
--    A client is a company that is the client of at least one campaign that is not archived.
--    Archived campaigns count nowhere below.
--
--    p_search        every word must be in the client's name, one of its industries or one of
--                    its countries, without regard to case.
--    p_industries    clients with a campaign in any of these industries.
--    p_countries     clients with a campaign in any of these countries.
--    p_account_ids   clients with a campaign billed to any of these companies.
--    p_live_only     true = only clients with a live campaign.
--    p_from, p_to    the days the numbers cover, both included; NULL = no bound on that side.
--                    They never change which clients match, nor `total`.
--    p_sort          name | industry | campaigns | live_campaigns | impressions |
--                    engagement_rate | ctr | viewability; anything else is the default, by name.
--                    Text without regard to case, NULLs last in both directions, every order
--                    ending with the name, then the id.
--    p_limit         1–100, default 10. p_offset from 0.
--
--    The analytics tables are read for the campaigns of the page's clients only, unless the order
--    itself depends on a summed number (impressions, engagement_rate, ctr, viewability): then for
--    every matching client's, as in analytics.list_campaigns.
--
--    A row: id, name, industry (client_industries), industries, countries and sources (each value
--    once, sorted), accounts (the companies its campaigns are billed to, as { id, name }, by
--    name), campaigns, live_campaigns (status active and today inside the flight, in the
--    campaign's own timezone), direct_campaigns (client_type 'direct'), impressions (the sum over
--    its campaigns), and ctr, viewability and engagement_rate: the plain mean of its campaigns'
--    own rates over the days covered, each campaign once, without the campaigns that have no
--    impressions on those days or whose source does not measure the metric.
-- --------------------------------------------------------------------------------------------

CREATE FUNCTION analytics.list_clients(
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

COMMENT ON FUNCTION analytics.list_clients IS
  'One page of clients (the companies campaigns are for), searched, filtered and sorted, with their campaigns'' numbers from each primary source, as { total, rows }. SECURITY DEFINER: it names companies.';

-- --------------------------------------------------------------------------------------------
-- 4. Who may call what. Postgres grants EXECUTE to PUBLIC on every new function: taken back from
--    all of them, then given to a logged-in reader for the five the frontend calls. The helpers
--    of section 1 stay with their owner.
-- --------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  analytics.benchmark_percentile(numeric[], numeric),
  analytics.benchmark_stats(numeric[]),
  analytics.benchmark_trend(numeric, numeric),
  analytics.benchmark_campaigns(date, date),
  analytics.benchmark_summaries(text[], date, date, boolean),
  analytics.benchmark_nothing(),
  analytics.client_industries(),
  analytics.benchmark_pool(date, date),
  analytics.benchmark_rankings(text, date, date),
  analytics.benchmark_group(text, text, date, date),
  analytics.benchmark_context(uuid, date, date),
  analytics.list_clients(text, text[], text[], uuid[], boolean, date, date, text, boolean, integer, integer)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.benchmark_pool(date, date),
  analytics.benchmark_rankings(text, date, date),
  analytics.benchmark_group(text, text, date, date),
  analytics.benchmark_context(uuid, date, date),
  analytics.list_clients(text, text[], text[], uuid[], boolean, date, date, text, boolean, integer, integer)
  TO authenticated;
