-- What classifying a campaign reads: the names the keyword table and the LLM go by, the country the
-- LLM is told, and what the campaign has now. The company name is the client's when the campaign
-- has one (migration 0020), since the billed company is often an agency; else the billed company's.
-- company_id is that company: the classifier's writes compare it, so a late answer never lands on a
-- campaign that is for another one by then.
SELECT c.id, c.name, c.country, c.industry, c.industry_source,
       coalesce(c.client_company_id, c.company_id) AS company_id,
       coalesce(cl.name, co.name) AS company_name
  FROM app.campaign c
  JOIN app.company co ON co.id = c.company_id
  LEFT JOIN app.company cl ON cl.id = c.client_company_id
 WHERE c.id = $1;
