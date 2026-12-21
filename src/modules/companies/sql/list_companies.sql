-- `campaigns` are those billed to the company: one made by hand (migration 0030) bills nobody, as in
-- rename_company_unless_billed.sql. It does have a client, so `client_campaigns` counts it.
SELECT co.id, co.name, co.external_system, co.external_id,
       (SELECT count(*)::int FROM app.campaign c WHERE c.company_id = co.id AND NOT c.is_custom)
         AS campaigns,
       (SELECT count(*)::int FROM app.campaign c WHERE c.client_company_id = co.id)
         AS client_campaigns
  FROM app.company co
 ORDER BY lower(co.name), co.created_at
 LIMIT 500;
