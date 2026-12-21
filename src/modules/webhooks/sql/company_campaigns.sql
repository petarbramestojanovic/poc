-- Does the company exist, and which of the wanted campaigns are really its own. A webhook reports
-- across one company; a campaign of another company must never be attached to it. `custom` are those of
-- them made by hand (migration 0030): never with numbers to report, and their account can change.
SELECT co.id AS company_id,
       coalesce(
         (SELECT array_agg(c.id)
            FROM app.campaign c
           WHERE c.company_id = co.id AND c.id = ANY ($2::uuid[])),
         '{}'::uuid[]) AS owned,
       coalesce(
         (SELECT array_agg(c.id)
            FROM app.campaign c
           WHERE c.company_id = co.id AND c.id = ANY ($2::uuid[]) AND c.is_custom),
         '{}'::uuid[]) AS custom
  FROM app.company co
 WHERE co.id = $1;
