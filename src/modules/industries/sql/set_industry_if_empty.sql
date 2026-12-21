-- The classifier's write: only while the campaign has no industry, so a value set in the meantime
-- (by a person, or by another classification) is never overwritten, and only while it is for the
-- company the answer was decided for ($4), which a push or the form of a custom campaign can change
-- while the LLM is asked. No row = neither.
UPDATE app.campaign
   SET industry = $2, industry_source = $3, updated_at = now()
 WHERE id = $1
   AND industry IS NULL
   AND coalesce(client_company_id, company_id) = $4
RETURNING id;
