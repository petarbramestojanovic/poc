-- 0020_campaign_client.sql — the client a campaign is for, beside the company it is billed to.
--
-- CHANGE TO RFC-004 TABLES, approved by the product owner on 2026-12-03 (the rule for direct deals
-- on 2026-12-04). RFC-004 has one company per campaign; this adds two columns to app.campaign.
-- docs/RFC-004 is kept verbatim, so this header is the record of the deviation. Additive: nothing
-- existing changes, and no grant is added.
--
-- A campaign's company (company_id) is who Salesforce bills: often a media agency. The client is
-- the advertiser the campaign runs for. Both are Salesforce Accounts, so both are rows of
-- app.company, keyed by the account's id (0004), and no company is one kind or the other: the same
-- company is billed on one campaign and is the client of another, reached through an agency.
--
--   app.campaign.client_company_id  the client, a row of app.company. On a deal through an agency
--                                   another company than company_id; on a direct deal usually the
--                                   same one. NULL = the CRM has not said who it is.
--   app.campaign.client_type        what the CRM says the deal is: 'direct' or 'indirect'. NULL =
--                                   not stated. Never derived from the two pointers.
--
-- The CRM push sets both (src/modules/salesforce/opportunity.ts decides who the client is) and the
-- client follows it when it changes. company_id keeps its rule: a campaign never moves to another
-- billed company, and webhooks and email reports keep reporting across the billed company.
--
-- Neither column is granted: since 0010 a column of app.campaign stays closed until a migration
-- grants it. A reader gets the client's id, name and type through read functions only.

ALTER TABLE app.campaign
  ADD COLUMN client_company_id  uuid REFERENCES app.company(id),
  ADD COLUMN client_type        text,
  ADD CONSTRAINT campaign_client_type_known
    CHECK (client_type IN ('direct', 'indirect'));

-- Every foreign-key column is indexed (CLAUDE.md); the client filter and the benchmarks group by it.
CREATE INDEX campaign_client_company_id_idx ON app.campaign (client_company_id);

COMMENT ON COLUMN app.campaign.client_company_id IS
  'The client (advertiser) the campaign is for, a row of app.company; NULL until the CRM says who.';
COMMENT ON COLUMN app.campaign.client_type IS
  'direct or indirect, as the CRM states the deal; NULL when not stated.';
