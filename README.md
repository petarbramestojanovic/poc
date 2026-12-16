# analytics-be

Phase 1 of the standalone analytics product for playable-ad campaigns. Some creatives are served by third-party ad platforms that own the analytics: **NEXD** and **Zeus** (the adserver behind our ATK tracking pixels). This service pulls those numbers into our own Postgres nightly and on demand, stores them as day-replaced rows per source (never summed across sources), and pushes a signed, versioned JSON report to each client's HTTPS endpoint on a per-client schedule. It is one Node service on Render plus one Supabase Postgres project; there is no UI in phase 1, operators use the CLI.

Design of record: RFC-004 (schema), RFC-003 (connectors and sync), RFC-002 (platform), and the phase 1 plan. This repo holds the application only; those documents, the runbook and the client payload contract live in a `docs/` folder beside it that is deliberately not committed. Working rules for contributors and coding agents: [CLAUDE.md](CLAUDE.md).

## Architecture

```
  NEXD API            Zeus (ATK) API                    client endpoint
      ▲                     ▲                                  ▲
      │ HttpClient          │ HttpClient                       │ POST, signed
      │ (retries, size cap, │                                  │ (X-Signature)
      │  no redirects)      │                                  │
┌─────┴─────────────────────┴──────────────────────────────────┴──────────────┐
│ analytics-be (Node 24, Fastify)                                             │
│                                                                             │
│  modules/                                                                   │
│    sync/          connectors → mapper → engine → day-replace writer         │
│                   nightly pass 00:30 UTC, leader lock key 1                 │
│    webhooks/      minutely tick, leader lock key 2 → build, sign, deliver   │
│    email-reports/ minutely tick, leader lock key 3 → build, email the file  │
│    salesforce/    opportunity webhook → campaigns (POST /inbound/…)         │
│    campaigns/     one setup service; people set platform ids and industry   │
│    industries/    keyword table at create, then LLM (OpenRouter) behind it  │
│    companies/     found or created inside a campaign setup; GET /companies  │
│    health/        GET /healthz · GET /readyz                                │
│  core/            config · db · log · errors · dates · http client · auth   │
│                   mail (one Mailer, providers: resend · memory)             │
│  cli/             npm run sync -- … · mail -- … · industries -- backfill    │
└───────────────────────────────┬─────────────────────────────────────────────┘
                                │ pg pool (10 per instance; sync ≤ 3, webhooks ≤ 2, industries ≤ 1)
                                ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│ Supabase Postgres                                                           │
│  app.*        company · campaign · industry · webhook · webhook_delivery    │
│               email_report · email_report_delivery                          │
│  analytics.*  metric catalog · advanced_analytics · page_views · cta_clicks │
│               + the RFC-004 §7 read functions and build_webhook_payload     │
│  external.*   source · credential (pointers) · campaign_link · link_entity  │
│               event_map · sync_state · sync_run · raw_payload               │
└─────────────────────────────────────────────────────────────────────────────┘
```

Every replica schedules both jobs and a Postgres advisory lock picks the one that runs it, so
scaling out adds capacity without duplicating work. Secrets stay in environment variables — the
database holds only the _name_ of the variable — with one deliberate exception: a webhook's signing
secret, which we mint per client and which signs nothing but our own payloads.

Reads never sum across sources: every function answers for one source, and a campaign's
`primary_source` is its headline. The details that a client's integration depends on are in `docs/WEBHOOK-PAYLOAD-v1.md`; how to
operate all of it is in `docs/RUNBOOK.md`. Both are kept outside this repo.

## Stack

Node 24 (>= 22.18), TypeScript strict ESM, Fastify, `pg`, zod, pino, node-cron + cron-parser, Vitest, ESLint + Prettier, Supabase CLI for migrations and the local stack.

TypeScript source runs directly on Node (native type stripping), so imports use `.ts` extensions and `tsc` rewrites them to `.js` in `dist/`. Keep the code to erasable syntax only (no `enum`, no `namespace`, no parameter properties); the compiler enforces it.

## Local development

Prerequisites: Node 24 (`.nvmrc`), Docker (for the local Supabase stack).

```sh
npm ci
cp .env.example .env            # fill in what you need; .env is git-ignored
npx supabase start               # local Postgres + Studio (from step 2 on)
npm run db:reset                 # apply migrations + seed.sql
npm run dev                      # service with file watching
```

## Sync against the real APIs locally

With real keys you can sync into your local database and inspect the rows directly. Use a campaign of your own rather than the seeded one, because the integration tests reset the seeded campaign's rows.

1. Put `NEXD_API_KEY` and `ZEUS_API_TOKEN` in `.env`.

2. Check both keys. The result is recorded on the credential row.

   ```sh
   npm run sync -- --check-connection nexd-main
   npm run sync -- --check-connection zeus-main
   ```

3. List the ATK pixels the Zeus token can see, and note which column (`code`, `external_id` or `name`) carries the ATK identity.

   ```sh
   npm run sync -- --source zeus --list-pixels
   ```

4. With the service running (`npm run dev`, `INBOUND_CAMPAIGNS_TOKEN` set in `.env`), create the campaign the way production does: push one Salesforce Opportunity record, then give the campaign its platform ids. Replace every `<…>`; leave out the platform you do not have.

   ```sh
   curl -X POST http://127.0.0.1:3000/inbound/salesforce/opportunities \
     -H 'authorization: Bearer <inbound token>' -H 'content-type: application/json' -d '[ {
       "Id": "006<15 letters and digits>", "Name": "<AT2610 name>",
       "AccountId": "001<15 letters and digits>", "Account": { "Name": "<client>" },
       "Campaign_Start_Date__c": "<YYYY-MM-DD>", "Campaign_End_Date__c": "<YYYY-MM-DD>",
       "N_N_Price__c": <CPM>, "CurrencyIsoCode": "EUR" } ]'

   curl -X PUT http://127.0.0.1:3000/campaigns/<campaign id>/platforms/zeus \
     -H 'authorization: Bearer <admin token>' -H 'content-type: application/json' -d '{
       "campaignId": "<campaign id>", "idType": "internal_id",
       "pixels": [ { "code": "<pixel>", "role": "engagement" },
                   { "code": "<pixel>", "role": "finish" } ] }'

   curl -X PUT http://127.0.0.1:3000/campaigns/<campaign id>/platforms/nexd \
     -H 'authorization: Bearer <admin token>' -H 'content-type: application/json' -d '{
       "creatives": [ { "liveId": "<live id>", "label": "<label>" } ] }'
   ```

   `GET /campaigns` gives the campaign id. `idType` says which of Zeus's two ids `campaignId` is, and is never defaulted: the wrong one returns another campaign's rows or nothing. The `PUT` answers with the campaign and its link ids to sync. The console (`dev/console`) has the same id forms.

5. Preview a window, then write it. `--trigger backfill` skips the five-minute cooldown between manual runs.

   ```sh
   npm run sync -- --link 10000000-0000-4000-8000-000000000012 --from 2026-09-01 --to 2026-09-07 --dry-run
   npm run sync -- --link 10000000-0000-4000-8000-000000000012 --from 2026-09-01 --to 2026-09-07 --trigger backfill
   ```

6. Inspect `external.sync_run`, `analytics.advanced_analytics`, `analytics.cta_clicks`, `analytics.page_views`, `external.raw_payload` and `external.unmapped_event`. NEXD event names with no mapping land in `external.unmapped_event`; add them to `external.event_map` and sync again.

`npm run sync -- --all` runs the nightly pass over every enabled link. It skips campaigns that are archived, not started yet, or finished before the 35-day deep lookback. `npm run db:reset` removes everything you created.

### Trigger a sync over HTTP

With the service running (`npm run dev`), trigger a link and poll its run. Replace `<token>` with `SERVICE_ADMIN_TOKEN`.

```sh
curl -X POST http://127.0.0.1:3000/sync/links/10000000-0000-4000-8000-000000000012/run \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \
  -d '{"from": "2026-09-01", "to": "2026-09-07"}'
curl http://127.0.0.1:3000/sync/runs/<sync run id> -H 'authorization: Bearer <token>'
```

The trigger answers `202` with the run id as soon as the run is open, `429` inside the five-minute cooldown and `409` while the link already has a run in progress. A body of `{}` syncs the source's lookback ending yesterday. `"dryRun": true` records a dry run; only the CLI prints its diff. Windows longer than 366 days belong to the CLI.

## Email

`src/core/mail/` sends email for any module through one `Mailer`. A module passes recipients, a subject, plain text, attachments and an idempotency key; the sender comes from `MAIL_FROM`, and the provider (`MAIL_PROVIDER`) is the only code that knows a vendor. Resend is the provider today, called through our own HTTP client (no SDK). Changing provider is a new folder in `src/core/mail/providers/` plus its key in config; nothing that sends email changes.

Check the settings without anything else in the service:

```sh
npm run mail -- test --to <your address> [--to <another address>]
```

It sends one short email with a small UTF-8 CSV attached and prints the provider's message id. Without a verified domain, Resend only accepts its test sender `onboarding@resend.dev` and delivers only to the account's own address; any other recipient is refused (`mail_rejected`).

## Scripts

| Script                     | What it does                                                        |
| -------------------------- | ------------------------------------------------------------------- |
| `npm run dev`              | Run `src/index.ts` on Node with `--watch`, loading `.env`           |
| `npm run build`            | Clean `dist/`, compile `src/`, copy the `sql/` directories          |
| `npm run build:smoke`      | Import the built modules, proving every `.sql` file was copied      |
| `npm run check:migrations` | `-- <base-ref>`: fail if a migration on the base was edited/removed |
| `npm start`                | Run the compiled service with source maps (`dist/index.js`)         |
| `npm run sync -- …`        | Operator sync CLI: one link, the nightly pass, key checks, pixels   |
| `npm run mail -- test …`   | Send one test email with a CSV attached through `MAIL_PROVIDER`     |
| `npm run industries -- …`  | `backfill [--dry-run] [--reclassify]`: classify campaigns' industry |
| `npm run typecheck`        | `tsc --noEmit` over `src/`, `tests/` and config files               |
| `npm run lint`             | ESLint (type-aware) + Prettier check                                |
| `npm run lint:fix`         | Same, applying fixes                                                |
| `npm test`                 | Unit tests (Vitest project `unit`, no database needed)              |
| `npm run test:integration` | Integration tests against the local Supabase Postgres               |
| `npm run test:all`         | Both Vitest projects                                                |
| `npm run db:reset`         | `supabase db reset`: recreate the local DB from migrations + seed   |

## Environment variables

See [.env.example](.env.example). Secrets live only in environment variables (locally in `.env`, on Render in the dashboard). `external.credential` rows store the _name_ of the variable, never the value.

| Variable                         | Purpose                                                                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                   | Postgres URL: local direct; on Render the session pooler (5432) or direct, never the transaction pooler (6543)  |
| `DATABASE_SSL`                   | `verify-full` (default) or `disable` (loopback hosts only)                                                      |
| `DATABASE_SSL_CA`                | PEM of the database CA; empty uses the system CAs                                                               |
| `NEXD_API_KEY`                   | NEXD bearer key                                                                                                 |
| `ZEUS_API_TOKEN`                 | Zeus bearer token                                                                                               |
| `SERVICE_ADMIN_TOKEN`            | Bearer token for `/sync/*` and `/webhooks/*` routes, at least 32 characters                                     |
| `INBOUND_CAMPAIGNS_TOKEN`        | Bearer token of `POST /inbound/salesforce/opportunities`, different from the admin token; unset = no such route |
| `PORT`                           | HTTP port                                                                                                       |
| `LOG_LEVEL`                      | pino level                                                                                                      |
| `TRUST_PROXY_HOPS`               | Reverse proxies in front: 0 locally, 1 on Render, 2 with Cloudflare                                             |
| `SYNC_SCHEDULER_ENABLED`         | Run the 00:30 UTC nightly pass in this process (default `true`)                                                 |
| `WEBHOOK_SCHEDULER_ENABLED`      | Run the minutely webhook tick in this process (default `true`)                                                  |
| `EMAIL_REPORT_SCHEDULER_ENABLED` | Run the minutely email report tick in this process while email is on (default `true`)                           |
| `RENDER_GIT_COMMIT`              | Set by Render; `/healthz` reports it so a deploy can wait for its own commit                                    |
| `MAIL_PROVIDER`                  | `resend` or `memory` (keeps mail in the process, sends nothing); unset = email off                              |
| `RESEND_API_KEY`                 | Resend key with sending access, limited to the sender's domain; required when the provider is `resend`          |
| `MAIL_FROM`                      | Sender, `Name <address>` or `address`, on a domain verified in Resend; required when email is on                |
| `MAIL_REPLY_TO`                  | Optional reply-to address                                                                                       |
| `OPENROUTER_API_KEY`             | OpenRouter key for the industry LLM; unset = keyword table only, unknown brands stay empty                      |
| `TZ`                             | Always `UTC`; sources and schedules carry explicit timezones                                                    |

## Campaigns

**Campaigns come from Salesforce.** Salesforce posts each committed opportunity to `POST /inbound/salesforce/opportunities` as its own REST JSON (one record, or a list of up to 200), with a bearer token of its own (`INBOUND_CAMPAIGNS_TOKEN`), never the admin one. Each record becomes a campaign through the one setup service, `src/modules/campaigns/` (`setUpCampaign`); `src/modules/salesforce/` is the adapter, and Salesforce's field names stop there.

| Opportunity field                                 | Campaign                                                                              |
| ------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `Id`                                              | `externalRef` `salesforce:<Id>`: the same opportunity again updates the same campaign |
| `Name`                                            | name, as sold (`AT2610 …`: market and month stay in the name)                         |
| `AccountId`, `Account.Name` or `Account_Name__c`  | company, keyed by the account id; a renamed account renames its company               |
| `Campaign_Start_Date__c`, `Campaign_End_Date__c`  | flight                                                                                |
| `N_N_Price__c` + `CurrencyIsoCode`                | price: always a CPM, whatever the billing type                                        |
| `Creative_Languages__c`                           | languages (`German` → `de`), when the sender includes it                              |
| `Amount` + `CurrencyIsoCode`                      | deal: its total, up to two decimals                                                   |
| `Type`, `Country__c`                              | deal: its type and country, as Salesforce names them                                  |
| `Creative_Type__c`                                | deal: its creative types (`Catcher;Reveal Ad` → two values)                           |
| `Owner.Name` or `Owner_Name__c`                   | deal: the person who owns it                                                          |
| `Campaign_Manager__c`, `Campaign_Manager__r.Name` | deal: its manager's id and, when it comes, name                                       |
| `LastModifiedDate`                                | deal: when Salesforce last changed the record                                         |

Only campaigns starting on or after 2026-01-01 are taken in: a record starting earlier, or with no start date, is listed under `skipped` and changes nothing. Ids are the 18-character form. The names of the account, the owner and the manager may come inside their relationships (`"Owner": { "Name": … }`) or flat (`"Owner.Name": …`). Everything else in a record (`Description`, `StageName`, …) is ignored and never stored. A push only creates and updates: an opportunity that is not sent again is left alone, a field it leaves out is never cleared, and a campaign never moves to another company. The answer is `200` with what happened to each record (`created`, `updated`, `unchanged`, `skipped`, `rejected` with a reason, `warnings`); the same records sent twice change nothing.

**People set platform ids and the industry, and nothing else.** A campaign arrives without NEXD or Zeus ids:

| Route (admin token)                                  | What it does                                                                |
| ---------------------------------------------------- | --------------------------------------------------------------------------- |
| `GET /companies`                                     | Companies with their campaign counts                                        |
| `GET /campaigns[?companyId=]` · `GET /campaigns/:id` | List with links; one campaign with its platform ids                         |
| `PUT /campaigns/:id/platforms/zeus`                  | The Zeus ids: `{ campaignId, idType, pixels?, creatives? }`                 |
| `PUT /campaigns/:id/platforms/nexd`                  | The NEXD ids: `{ creatives: [{ liveId }] }`                                 |
| `DELETE /campaigns/:id/platforms/:platform`          | Takes the platform off the campaign                                         |
| `PUT /campaigns/:id/industry`                        | `{ industry }`: set it by hand (never overwritten), or `null` to clear it   |
| `GET /industries`                                    | The industries a campaign can have, with their definitions                  |
| `GET /webhooks` · `POST /webhooks`                   | List (never a secret); create — the signing secret is in this response only |

A `PUT` is the whole id list for that platform. Adding ids always works. Changing or dropping one, or a `DELETE`, answers `409 platform_has_data` once that platform has written analytics for the campaign (the rows would stay attributed to the wrong ids), and `409 sync_in_progress` while a sync is fetching. Before that, the link is rebuilt from the request and its sync state forgotten. The headline source follows the ids: Zeus if the campaign has Zeus ids, otherwise NEXD, and Zeus while it has none. There is no create, edit or delete of a campaign by hand.

**Price** is what the client pays for 1000 impressions, up to six decimals, currency as an ISO 4217 code; `NULL` when Salesforce has none, never 0.

**The deal** is what Salesforce says about the deal behind a campaign. It is stored in columns of `app.campaign`. A logged-in reader can select only the manager's, since the rest holds totals and the owner's name: the reader's grant lists its columns, so `SELECT *` is refused. The admin routes return them as `amount`, `dealType`, `country`, `creativeTypes`, `ownerName`, `manager` and `externalModifiedAt`. They describe: no sync, report or rule reads them. A field that cannot be used is left out with a warning, and the campaign is still set up.

**The industry** (`FMCG / CPG`, `Retail`, … one of `GET /industries`) is ours to decide, right after Salesforce pushes the opportunity. A keyword table of known brands (`src/modules/industries/map.ts`, matched against the account name and the campaign name) sets it, source `map`, when the campaign is created. For any other brand an LLM (Gemini 3.1 Flash Lite through OpenRouter, `OPENROUTER_API_KEY`) picks one in the background after the push has been answered, source `llm`; it is sent the campaign name, the account name and the country, nothing else. A failed call leaves it empty, and the next push of that opportunity tries again. Once set, it never changes on its own: a push never touches it, and a value set by hand (source `manual`) is never overwritten. GET `/campaigns` and `/campaigns/:id` return `industry` and `industrySource`, and a logged-in reader may select both columns. The campaigns that already exist are classified with `npm run industries -- backfill` (`--dry-run` first: keyword table only, nothing written; `--reclassify` redoes `map` and `llm` values after the table changed, never `manual` ones).

A new platform needs one preset in `src/modules/campaigns/presets.ts`; another CRM needs one adapter that builds a `CampaignSetup`. Neither touches the service.

## Client report webhooks

A webhook is a row in `app.webhook`, created with `POST /webhooks`: the client's HTTPS endpoint, a
signing secret we generate and show once, a cron expression with a timezone, and which campaigns it
covers. A minutely tick enqueues the period
that has closed, builds the body in Postgres, signs the timestamp and the exact bytes it sends and
POSTs them; one `app.webhook_delivery` row per (webhook, period) is the idempotency record and its id
is the `X-Delivery-Id` header. Failures retry at 1 min, 5 min, 30 min, 2 h and 12 h, six attempts in
all.

**What it delivers** can be narrowed per webhook with a field list (`fields` on `POST /webhooks` or
`PATCH /webhooks/:id`): which metrics, which lists, and calculated fields written as formulas, e.g.
`{ "name": "cost", "formula": "impressions / 1000 * price", "source": "zeus" }`. Formulas are parsed,
never evaluated as code, checked against what their source measures before they are saved, and
computed exactly at every level of the report (`src/modules/webhooks/fields.ts`, `formula.ts`).

```sh
# the body a delivery of this period would carry; stores and sends nothing
curl -X POST http://127.0.0.1:3000/webhooks/<webhook id>/preview \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \
  -d '{"period_start": "2026-09-07", "period_end": "2026-09-13"}'

# an out-of-schedule delivery, e.g. to test a new endpoint
curl -X POST http://127.0.0.1:3000/webhooks/<webhook id>/send-now \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \
  -d '{"period_start": "2026-09-07", "period_end": "2026-09-13"}'
```

The body a client receives, and the rules for reading its numbers, are documented for them in
`docs/WEBHOOK-PAYLOAD-v1.md`. Setting one up from scratch is `docs/RUNBOOK.md` §2–3.

## Email reports

An email report sends a report's file as an attachment to a few people on a schedule: one email
per period, everyone in To. It is a row in `app.email_report` (`src/modules/email-reports/`) with
its own deliveries in `app.email_report_delivery`, built by the same code as a webhook: with the same
column list, the CSV is byte for byte the file a Funnel webhook delivers. It waits for the nightly
sync like a webhook (until 12:00 in its timezone), skips a period without numbers, and retries a
failed email at 1 min, 5 min, 30 min, 2 h and 12 h with the same idempotency key, so a retry is never
a second email. It needs email on (`MAIL_PROVIDER`, see [Email](#email)).

```sh
# create: daily at 03:00 Zurich, the columns of a webhook (copy its "fields")
curl -X POST http://127.0.0.1:3000/email-reports \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' -d '{
    "companyId": "<company id>", "name": "Tchibo Always-on",
    "recipients": ["anna@example.com", "ben@example.com"],
    "campaignIds": ["<campaign id>"], "frequency": "daily", "scheduleCron": "0 3 * * *",
    "settings": { "format": "csv", "fields": <a webhook column list> } }'

# the email a period would be (subject, file name, the file); stores and sends nothing
curl -X POST http://127.0.0.1:3000/email-reports/<report id>/preview \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \
  -d '{"period_start": "2026-11-13", "period_end": "2026-11-13"}'

# send a period now; GET /email-reports shows how it went
curl -X POST http://127.0.0.1:3000/email-reports/<report id>/send-now \
  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \
  -d '{"period_start": "2026-11-13", "period_end": "2026-11-13"}'
```

`PATCH /email-reports/:id` changes anything but the company and the kind (`recipients` is the whole
list; `enabled: false` stops it). There is no delete.

## CI/CD

GitHub Actions, in `.github/workflows/`:

- **`ci.yml`**, on every pull request to `main`: the migration guard (`check:migrations` against the base), `typecheck`, `lint`, unit tests, `build` + `build:smoke`, `npm audit --audit-level=high`, and the integration tests against a Postgres-only local Supabase stack that applies every migration from zero plus `seed.sql`. It needs no secrets.
- **`deploy-staging.yml`**, on every push to `main`: runs `ci.yml` on the merged commit, applies new migrations to the staging database (`supabase db push`, never the seed), deploys that commit through Render's deploy hook, and waits until `/healthz` reports it. Render's own auto-deploy is off, so code never starts before its migration.
- **Dependabot** opens weekly grouped updates for npm and the actions.

Setup, secrets and rollback are in `docs/RUNBOOK.md` §10.

## Branches

`main` is staging: it changes through pull requests only, and every merge deploys. Production comes later from a `release` branch that `main` is merged into once staging is tested; it is not set up yet. Each build step lands on its own feature branch with a green `typecheck`, `lint` and `test`.
