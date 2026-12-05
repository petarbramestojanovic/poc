-- A push changed the company the campaign is classified by (campaigns/service.ts applyPush): what
-- the keyword table or the LLM decided was decided for another company, so it is undone and the
-- campaign is classified again like one that never had an industry. Never a person's value.
-- No row = nothing to undo.
UPDATE app.campaign
   SET industry = NULL, industry_source = NULL, updated_at = now()
 WHERE id = $1 AND industry_source IN ('map', 'llm')
RETURNING id;
