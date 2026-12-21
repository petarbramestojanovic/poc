-- FOR UPDATE: a platform-id change locks the campaign first and its link second, like a push.
SELECT id, company_id, name, primary_source, timezone, languages, starts_on, ends_on, status,
       price, currency, amount, amount_currency, deal_type, country, creative_types, owner_name,
       manager_external_id, manager_name, external_modified_at, industry, industry_source,
       client_company_id, client_type, is_custom, external_system, external_id, created_at,
       updated_at
  FROM app.campaign
 WHERE id = $1
   FOR UPDATE;
