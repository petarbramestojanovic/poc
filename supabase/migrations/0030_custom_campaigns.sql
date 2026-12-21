-- 0030_custom_campaigns.sql — campaigns a person makes by hand, for tracking pages: who the campaign
-- is for and when it runs, so that its pages can carry the tag (0019) without a deal in Salesforce.
--
-- CHANGE TO RFC-004 TABLES and new functions, approved by the product owner on 2026-12-16. docs/
-- RFC-004 is kept verbatim, so this header is the record. Additive: three columns and a CHECK on
-- app.campaign, four functions and four private helpers; nothing existing changes, and no grant on a
-- table is added.
--
-- Until now only the CRM push made campaigns (src/modules/campaigns). These are made by the frontend
-- (analytics-fe, which talks to Supabase only) through the functions below, and they are a kind of
-- their own:
--
--   app.campaign.is_custom    true = made by hand. A custom campaign is never linked to a CRM record
--                             and never gets a platform id: the push finds campaigns by their
--                             reference, and the service refuses ids, creatives and provisioning for
--                             it (409 custom_campaign). Its one source is our own ('brame'), and its
--                             numbers are the page tracker's.
--   created_by, updated_by    the user who made it and the one who last changed it, as auth.uid().
--                             No foreign key: removing a user must neither fail nor erase who it
--                             was. NULL on every campaign the CRM made.
--
-- Approved consequences:
--
--   * Every logged-in user makes, changes, archives and restores every custom campaign, until a
--     user↔company mapping exists. There is no delete: deleting a campaign deletes its counts.
--   * A logged-in user writes to the database for the first time, through three functions and nothing
--     else: no table takes an INSERT, UPDATE or DELETE from a reader.
--   * campaign_form_options hands out every company's id and name, also of those no campaign names.
--
-- The three columns are not granted: since 0010 a column of app.campaign stays closed until a
-- migration grants it. is_custom leaves through the read functions of 0031; who made or changed a
-- campaign leaves through nothing.
--
-- The argument names, the JSON keys and the refusal words are a contract with the frontend: change
-- them with it.

ALTER TABLE app.campaign
  ADD COLUMN is_custom   boolean NOT NULL DEFAULT false,
  ADD COLUMN created_by  uuid,
  ADD COLUMN updated_by  uuid,
  -- What the functions below always write, held for whoever else writes the table.
  ADD CONSTRAINT campaign_custom_shape CHECK (
    NOT is_custom OR (
      external_system IS NULL AND external_id IS NULL
      AND client_company_id IS NOT NULL AND client_type IS NOT NULL
      AND starts_on IS NOT NULL AND (ends_on IS NULL OR ends_on >= starts_on)
      AND primary_source = 'brame')
  );

COMMENT ON COLUMN app.campaign.is_custom IS
  'Made by a person in the frontend for tracking pages; never linked to a CRM record or a platform.';
COMMENT ON COLUMN app.campaign.created_by IS
  'The user (auth.uid()) who made a custom campaign; NULL on a campaign the CRM made.';
COMMENT ON COLUMN app.campaign.updated_by IS
  'The user (auth.uid()) who last changed a custom campaign; NULL on a campaign the CRM made.';

-- --------------------------------------------------------------------------------------------
-- 1. Private helpers, granted to nobody: the functions of section 2 run as their owner and call them.
--
--    A refusal is an exception whose MESSAGE is one fixed word, never what was sent:
--
--      42501  not_signed_in
--      22023  name_required, name_too_long, client_required, client_unknown, account_unknown,
--             start_required, start_out_of_range, end_out_of_range, end_before_start,
--             country_unknown, archived_required, campaign_not_found, campaign_not_custom
--      23505  name_taken
-- --------------------------------------------------------------------------------------------

-- The user behind the request: every change is somebody's.
CREATE FUNCTION analytics.signed_in_user()
RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = ''
AS $$
DECLARE
  who uuid := auth.uid();
BEGIN
  IF who IS NULL THEN
    RAISE EXCEPTION 'not_signed_in' USING ERRCODE = '42501';
  END IF;
  RETURN who;
END
$$;

-- A name on one line, with single spaces and none at its ends: what is stored, and (lower-cased)
-- what two names are compared by. Characters nobody sees are dropped (the soft hyphen, the zero-width
-- space, the direction marks, the word joiner, the byte order mark) and an accented letter has one
-- spelling (NFC), so that two names that look the same are the same.
CREATE FUNCTION analytics.tidy_campaign_name(p_name text)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
  SELECT btrim(regexp_replace(
           normalize(regexp_replace(p_name, '[\u00AD\u200B\u200E\u200F\u2060\uFEFF]', '', 'g'), NFC),
           '[[:space:][:cntrl:]]+', ' ', 'g'))
$$;

-- Locks a custom campaign for a change and answers with it as it is.
CREATE FUNCTION analytics.lock_custom_campaign(p_campaign_id uuid)
RETURNS app.campaign
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  campaign app.campaign;
BEGIN
  SELECT * INTO campaign FROM app.campaign c WHERE c.id = p_campaign_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'campaign_not_found' USING ERRCODE = '22023';
  END IF;
  IF NOT campaign.is_custom THEN
    RAISE EXCEPTION 'campaign_not_custom' USING ERRCODE = '22023';
  END IF;
  RETURN campaign;
END
$$;

-- The form, checked: the values to store, or a refusal. p_campaign_id is the campaign being changed,
-- NULL for a new one.
--
-- A name is one campaign's, over every campaign there is, archived ones and the CRM's included and
-- without regard to case or spacing. It is not a unique index, because the CRM may still send a
-- second campaign of the same name: a push is never refused for it, and a campaign that keeps its
-- own name is not checked again. The lock makes two people who save at once take turns, so the
-- second sees what the first one saved; it is held to the end of the transaction.
--
-- A flight lies between 2000 and 2100. A date outside is a typo (a date field takes 20261 for a year),
-- and Postgres stores years no reader can parse: one such campaign would fail the list for everybody.
CREATE FUNCTION analytics.check_custom_campaign(
  p_campaign_id uuid,
  p_name        text,
  p_client_id   uuid,
  p_starts_on   date,
  p_account_id  uuid,
  p_ends_on     date,
  p_country     text,
  OUT name        text,
  OUT account_id  uuid,
  OUT client_type text,
  OUT country     text
)
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  first_day CONSTANT date := '2000-01-01';
  last_day  CONSTANT date := '2100-12-31';
BEGIN
  name := analytics.tidy_campaign_name(p_name);
  IF coalesce(name, '') = '' THEN
    RAISE EXCEPTION 'name_required' USING ERRCODE = '22023';
  END IF;
  IF char_length(name) > 200 THEN
    RAISE EXCEPTION 'name_too_long' USING ERRCODE = '22023';
  END IF;

  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'client_required' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM app.company co WHERE co.id = p_client_id) THEN
    RAISE EXCEPTION 'client_unknown' USING ERRCODE = '22023';
  END IF;
  -- No account named: the client is its own.
  account_id := coalesce(p_account_id, p_client_id);
  IF NOT EXISTS (SELECT 1 FROM app.company co WHERE co.id = account_id) THEN
    RAISE EXCEPTION 'account_unknown' USING ERRCODE = '22023';
  END IF;
  client_type := CASE WHEN account_id = p_client_id THEN 'direct' ELSE 'indirect' END;

  IF p_starts_on IS NULL THEN
    RAISE EXCEPTION 'start_required' USING ERRCODE = '22023';
  END IF;
  IF p_starts_on NOT BETWEEN first_day AND last_day THEN
    RAISE EXCEPTION 'start_out_of_range' USING ERRCODE = '22023';
  END IF;
  IF p_ends_on NOT BETWEEN first_day AND last_day THEN
    RAISE EXCEPTION 'end_out_of_range' USING ERRCODE = '22023';
  END IF;
  IF p_ends_on < p_starts_on THEN
    RAISE EXCEPTION 'end_before_start' USING ERRCODE = '22023';
  END IF;

  -- A country as the campaigns that are there spell it, so that the filters know one spelling.
  country := nullif(btrim(p_country), '');
  IF country IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM app.campaign c WHERE c.country = check_custom_campaign.country) THEN
    RAISE EXCEPTION 'country_unknown' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('custom-campaign-name'));
  IF NOT EXISTS (SELECT 1
                   FROM app.campaign c
                  WHERE c.id = p_campaign_id
                    AND lower(analytics.tidy_campaign_name(c.name)) = lower(check_custom_campaign.name))
     AND EXISTS (SELECT 1
                   FROM app.campaign c
                  WHERE lower(analytics.tidy_campaign_name(c.name)) = lower(check_custom_campaign.name))
  THEN
    RAISE EXCEPTION 'name_taken' USING ERRCODE = '23505';
  END IF;
END
$$;

-- --------------------------------------------------------------------------------------------
-- 2. The functions of the form. All four run as their owner (SECURITY DEFINER): a reader has no grant
--    on app.company and may write no table. An empty search_path, EXECUTE for `authenticated` alone,
--    and what the caller sends is compared and stored as data.
-- --------------------------------------------------------------------------------------------

-- What the form offers: { companies: [{ id, name, campaigns }], countries }. Every company, for the
-- client and for the account alike, by name; `campaigns` counts the campaigns that name it as either,
-- so that two companies of one name can be told apart. The countries campaigns have.
CREATE FUNCTION analytics.campaign_form_options()
RETURNS jsonb
LANGUAGE sql STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT jsonb_build_object(
    'companies',
      coalesce(
        (SELECT jsonb_agg(
                  jsonb_build_object(
                    'id',        co.id,
                    'name',      co.name,
                    'campaigns', (SELECT count(*)
                                    FROM app.campaign c
                                   WHERE c.company_id = co.id OR c.client_company_id = co.id))
                  ORDER BY lower(co.name), co.name, co.id)
           FROM app.company co),
        '[]'::jsonb),
    'countries',
      coalesce(
        (SELECT jsonb_agg(v.country ORDER BY lower(v.country), v.country)
           FROM (SELECT DISTINCT c.country FROM app.campaign c WHERE c.country IS NOT NULL) v),
        '[]'::jsonb))
$$;

COMMENT ON FUNCTION analytics.campaign_form_options IS
  'Every company and every country a custom campaign can be given, as { companies, countries }. SECURITY DEFINER: it names companies.';

-- A new campaign, active from the moment it is saved: { id }. Its dates say when it is meant to run;
-- the tracker counts its pages whenever they are visited, until it is archived.
CREATE FUNCTION analytics.create_custom_campaign(
  p_name       text,
  p_client_id  uuid,
  p_starts_on  date,
  p_account_id uuid DEFAULT NULL,
  p_ends_on    date DEFAULT NULL,
  p_country    text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  who    uuid := analytics.signed_in_user();
  form   record;
  new_id uuid;
BEGIN
  SELECT * INTO form
    FROM analytics.check_custom_campaign(
           NULL, p_name, p_client_id, p_starts_on, p_account_id, p_ends_on, p_country);
  INSERT INTO app.campaign
    (is_custom, name, company_id, client_company_id, client_type, starts_on, ends_on, country,
     primary_source, created_by, updated_by)
  VALUES
    (true, form.name, form.account_id, p_client_id, form.client_type, p_starts_on, p_ends_on,
     form.country, 'brame', who, who)
  RETURNING id INTO new_id;
  RETURN jsonb_build_object('id', new_id);
END
$$;

COMMENT ON FUNCTION analytics.create_custom_campaign IS
  'Makes a campaign by hand, for tracking pages, as { id }. SECURITY DEFINER: the one way a logged-in user creates a campaign.';

-- Saves the whole form: { id }. What is left out is cleared, as the form shows it; the last save wins.
-- An industry a classifier chose goes with the client it was chosen for, as it does for a push
-- (src/modules/industries); a person's stays.
CREATE FUNCTION analytics.update_custom_campaign(
  p_campaign_id uuid,
  p_name        text,
  p_client_id   uuid,
  p_starts_on   date,
  p_account_id  uuid DEFAULT NULL,
  p_ends_on     date DEFAULT NULL,
  p_country     text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  who     uuid := analytics.signed_in_user();
  was     app.campaign := analytics.lock_custom_campaign(p_campaign_id);
  form    record;
  keeps_industry boolean;
BEGIN
  SELECT * INTO form
    FROM analytics.check_custom_campaign(
           p_campaign_id, p_name, p_client_id, p_starts_on, p_account_id, p_ends_on, p_country);
  keeps_industry := was.industry_source = 'manual' OR was.client_company_id = p_client_id;
  UPDATE app.campaign c
     SET name = form.name,
         company_id = form.account_id,
         client_company_id = p_client_id,
         client_type = form.client_type,
         starts_on = p_starts_on,
         ends_on = p_ends_on,
         country = form.country,
         industry = CASE WHEN keeps_industry THEN c.industry END,
         industry_source = CASE WHEN keeps_industry THEN c.industry_source END,
         updated_by = who,
         updated_at = now()
   WHERE c.id = p_campaign_id;
  RETURN jsonb_build_object('id', p_campaign_id);
END
$$;

COMMENT ON FUNCTION analytics.update_custom_campaign IS
  'Saves the whole form of a campaign made by hand, as { id }; refuses any other campaign. SECURITY DEFINER.';

-- Archives (p_archived, the default) or restores as active: { id }. An archived campaign keeps its
-- numbers, and the tracker stops counting its pages.
CREATE FUNCTION analytics.archive_custom_campaign(
  p_campaign_id uuid,
  p_archived    boolean DEFAULT true
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  who uuid := analytics.signed_in_user();
BEGIN
  PERFORM analytics.lock_custom_campaign(p_campaign_id);
  IF p_archived IS NULL THEN
    RAISE EXCEPTION 'archived_required' USING ERRCODE = '22023';
  END IF;
  UPDATE app.campaign c
     SET status = CASE WHEN p_archived THEN 'archived' ELSE 'active' END,
         updated_by = who,
         updated_at = now()
   WHERE c.id = p_campaign_id;
  RETURN jsonb_build_object('id', p_campaign_id);
END
$$;

COMMENT ON FUNCTION analytics.archive_custom_campaign IS
  'Archives or restores a campaign made by hand, as { id }; refuses any other campaign. SECURITY DEFINER.';

-- --------------------------------------------------------------------------------------------
-- 3. Who may call what. Postgres grants EXECUTE to PUBLIC on every new function: taken back from all
--    of them, then given to a logged-in user for the four the frontend calls. The helpers of section 1
--    stay with their owner.
-- --------------------------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION
  analytics.signed_in_user(),
  analytics.tidy_campaign_name(text),
  analytics.lock_custom_campaign(uuid),
  analytics.check_custom_campaign(uuid, text, uuid, date, uuid, date, text),
  analytics.campaign_form_options(),
  analytics.create_custom_campaign(text, uuid, date, uuid, date, text),
  analytics.update_custom_campaign(uuid, text, uuid, date, uuid, date, text),
  analytics.archive_custom_campaign(uuid, boolean)
  FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  analytics.campaign_form_options(),
  analytics.create_custom_campaign(text, uuid, date, uuid, date, text),
  analytics.update_custom_campaign(uuid, text, uuid, date, uuid, date, text),
  analytics.archive_custom_campaign(uuid, boolean)
  TO authenticated;
