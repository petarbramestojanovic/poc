-- The campaigns a webhook reports on (never archived ones), with what its formulas need: a price,
-- and a link to the webhook's source ($3). $2 NULL = every campaign of the company, but for those made
-- by hand (migration 0030): they never get a link, so a warning about one would never go away. One
-- that $2 names is here: whoever chose it should know that it has no rows.
SELECT c.name,
       c.price IS NOT NULL AS has_price,
       EXISTS (SELECT 1
                 FROM external.campaign_link l
                WHERE l.campaign_id = c.id AND l.source_id = $3) AS linked
  FROM app.campaign c
 WHERE c.company_id = $1
   AND c.status <> 'archived'
   AND (CASE WHEN $2::uuid[] IS NULL THEN NOT c.is_custom ELSE c.id = ANY ($2::uuid[]) END)
 ORDER BY c.name, c.id;
