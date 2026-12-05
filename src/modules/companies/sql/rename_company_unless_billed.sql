-- A company named as somebody's client under another name. A company a campaign is billed to is
-- named by its own record (update_company_name.sql, from the push that bills it) and by nothing
-- else, so two records can never rename it back and forth. No row = it is billed: its name stays.
UPDATE app.company co
   SET name = $2, updated_at = now()
 WHERE co.id = $1
   AND NOT EXISTS (SELECT 1 FROM app.campaign c WHERE c.company_id = co.id)
RETURNING co.id, co.name, co.external_system, co.external_id;
