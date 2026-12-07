import { z } from 'zod'
import {
  DeadlineExceededError,
  HttpError,
  NetworkError,
  ResponseBodyError,
  ResponseTooLargeError,
  RetryBudgetExhaustedError,
} from '../../../../core/http/HttpClient.ts'
import { redact } from '../../../../core/http/redact.ts'
import type {
  ProvisionContext,
  ProvisionCampaignInput,
  ProvisionCreativeInput,
  ProvisionedCreative,
  ProvisionedStep,
  Provisioner,
  RawCapture,
} from '../../types.ts'
import { NexdProvisionError } from './errors.ts'
import { placeholderFilename, placeholderZip } from './placeholder.ts'

// Creating a campaign and its creatives on NEXD (apidoc.nexd.com, read 2026-11-08):
//
//   POST /v2/campaigns {name, folder_id, keywords?}             → Campaign {campaign_id}
//   GET  /v2/campaigns/{campaign_id}                            → Campaign {keywords}
//   PUT  /v2/campaigns/{campaign_id} {keywords}                 → the campaign, its other fields kept
//   POST /v2/import/async {campaign_id, import:[…]}             → Creative[] {creative_id, status 71}
//   GET  /public/processing/import/{creative_id}/short          → 408 while importing, 200 when done
//   PUT  /creatives/{creative_id} {name}                        → the creative, renamed
//   POST /creatives/{creative_id}/publish                       → queues publishing (async)
//   GET  /campaigns/{campaign_id}/creatives/live                → {result:{creatives:[{creative_id, live_id}]}}
//
// The live id is what the sync asks NEXD for; it exists once publishing finished and survives a
// re-publish (checked on the account, 2026-11-08). Every step is resumable from the resources it
// already created: `campaign` (the NEXD campaign id) and `creative` (the import's creative id).
// NEXD wraps some answers in {result: …} and documents others bare; both are read.
//
// The folder (NEXD_PROVISION_FOLDER_ID) is where the campaign is created, and only that: the
// import's own folder_id means a folder inside the campaign, and NEXD refuses the account folder
// there (403 "Folder does not belong to the specified campaign", first real run 2026-11-19). The
// creative goes into the campaign's root.
//
// The client is a keyword, not a folder (decided 2026-12-07): a campaign we create carries the
// name of the company it is for in NEXD's `keywords`, which NEXD's campaign list filters by, so
// no folder per client is looked up, created or stored. Checked on the account that day: create
// takes `keywords`, and a PUT of `keywords` alone keeps the name and the folder. The keyword is
// set when the campaign is created and added by any later run that finds it missing (a client
// the CRM named after the campaign was created). It only ever adds: a keyword a person typed
// stays, and so does a previous client's. A campaign a person made and named on the link is
// theirs and is not labelled.
//
// A label never costs a campaign or a creative. Adding the keyword later, whatever goes wrong
// with NEXD (a refusal, an answer we cannot read, no answer) is a run warning, and the next run
// looks again; only the run being stopped ends the step. Creating: a request NEXD refuses as
// written (400, 422) is sent once more without the keyword, and the campaign is created
// unlabelled with a warning. A campaign without keywords answers `keywords: []` (read on the
// account, 2026-12-07), so a list that is missing or null is a changed shape, not "none".
//
// The name stays out of the run record, which every logged-in user may read while a campaign's
// client leaves through the read functions alone: warnings carry no name, and what is kept of a
// request or an answer says how many keywords a campaign has, never which.

export const NEXD_RESOURCE = { campaign: 'campaign', creative: 'creative' } as const

export interface NexdProvisionOptions {
  baseUrl: string
  /** The NEXD folder provisioned campaigns go into; null = the account root. */
  folderId: string | null
  /** How long to wait for an import, and for publishing to produce a live id. */
  importDeadlineMs?: number
  publishDeadlineMs?: number
  pollIntervalMs?: number
}

const DEFAULTS = { importDeadlineMs: 180_000, publishDeadlineMs: 180_000, pollIntervalMs: 3_000 }
const REQUEST_DEADLINE_MS = 60_000

const campaignSchema = z.looseObject({ campaign_id: z.string().min(1) })
// Strict on purpose: the list read here is written back with one keyword more, so an answer
// without the campaign's id or with keywords in another shape is refused, never read as "none"
// (which would replace the keywords a person typed). The id also keeps `unwrap` honest: without
// a required field its bare branch accepts any object, a wrapped one included.
const campaignKeywordsSchema = z.looseObject({
  campaign_id: z.string().min(1),
  keywords: z.array(z.string()),
})
const creativeSchema = z.looseObject({ creative_id: z.string().min(1) })
const liveCreativeSchema = z.looseObject({
  creative_id: z.string().min(1),
  live_id: z.string().nullable().optional(),
})
const liveListSchema = z.looseObject({ creatives: z.array(liveCreativeSchema) })

/** The keyword a client's name becomes; undefined when there is no name to write. */
function clientKeyword(clientName: string | null | undefined): string | undefined {
  const keyword = clientName?.trim()
  return keyword === undefined || keyword === '' ? undefined : keyword
}

/** NEXD keeps a keyword as typed; two spellings that differ only in case are one keyword to us. */
const sameKeyword = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/** What the run record keeps of a keyword list: how many, never which. */
const keywordCount = (keywords: unknown): string =>
  Array.isArray(keywords) ? `<keywords: ${keywords.length}>` : '<keywords>'

/** A request body or an answer, bare or wrapped in {result}, with its keywords counted. */
function withoutKeywords(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  return {
    ...record,
    ...('keywords' in record ? { keywords: keywordCount(record.keywords) } : {}),
    ...('result' in record ? { result: withoutKeywords(record.result) } : {}),
  }
}
/** How the campaign calls are kept: they are the ones that carry keywords. */
const KEYWORDS_COUNTED = { request: withoutKeywords, response: withoutKeywords }

/** Statuses that refuse the request as it was written, with nothing created. */
const REFUSED_AS_WRITTEN: ReadonlySet<number> = new Set([400, 422])

/**
 * A call that ended without an answer we can use: no answer at all, or one that is not JSON or
 * too big. Whether NEXD did what was asked is then not known.
 */
const unanswered = (error: unknown): error is Error =>
  error instanceof NetworkError ||
  error instanceof DeadlineExceededError ||
  error instanceof RetryBudgetExhaustedError ||
  error instanceof ResponseBodyError ||
  error instanceof ResponseTooLargeError

/** `{result: X}` or `X`: NEXD answers both ways. */
function unwrap<T extends z.ZodType>(schema: T) {
  return z.union([
    z.looseObject({ result: schema }).transform((v) => v.result as z.infer<T>),
    schema,
  ])
}

export function createNexdProvisioner(options: NexdProvisionOptions): Provisioner {
  const baseUrl = options.baseUrl.replace(/\/$/, '')
  const importDeadlineMs = options.importDeadlineMs ?? DEFAULTS.importDeadlineMs
  const publishDeadlineMs = options.publishDeadlineMs ?? DEFAULTS.publishDeadlineMs
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULTS.pollIntervalMs

  async function call<T>(
    ctx: ProvisionContext,
    client: 'http' | 'httpNoRetry',
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body: unknown,
    schema: z.ZodType<T> | null,
    // What the run record keeps instead of the request body and the answer as they were.
    kept: { request?: (body: unknown) => unknown; response?: (json: unknown) => unknown } = {},
  ): Promise<{ status: number; data: T }> {
    const url = `${baseUrl}${path}`
    const response = await ctx[client].request({
      method,
      url,
      ...(body === undefined ? {} : { body }),
      headers: { authorization: `Bearer ${ctx.credential.secret}` },
      credentialKey: ctx.credential.id,
      log: ctx.log,
      deadlineMs: REQUEST_DEADLINE_MS,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })
    const json = response.text === '' ? null : response.json()
    const keptBody = kept.request ? kept.request(body) : body
    await ctx.capture?.({
      request: redact({ method, url, ...(keptBody === undefined ? {} : { body: keptBody }) }),
      response: kept.response ? kept.response(json) : json,
      status: response.status,
      fetchedAt: (ctx.now?.() ?? new Date()).toISOString(),
    } satisfies RawCapture)
    if (schema === null) return { status: response.status, data: json as T }
    const parsed = schema.safeParse(json)
    if (!parsed.success) {
      throw new NexdProvisionError(
        `Unexpected NEXD response shape for ${method} ${path}: ${z.prettifyError(parsed.error)}`,
      )
    }
    return { status: response.status, data: parsed.data }
  }

  /** Polls with the no-retry client until `ready` says so or the deadline passes. */
  async function waitFor<T>(
    ctx: ProvisionContext,
    what: string,
    deadlineMs: number,
    attempt: () => Promise<T | undefined>,
  ): Promise<T> {
    const started = (ctx.now?.() ?? new Date()).getTime()
    for (;;) {
      ctx.signal?.throwIfAborted()
      const result = await attempt()
      if (result !== undefined) return result
      const elapsed = (ctx.now?.() ?? new Date()).getTime() - started
      if (elapsed + pollIntervalMs > deadlineMs) {
        throw new NexdProvisionError(`NEXD did not finish ${what} within ${deadlineMs} ms`)
      }
      await ctx.sleep(pollIntervalMs)
    }
  }

  async function importFinished(ctx: ProvisionContext, creativeId: string): Promise<boolean> {
    try {
      await call(
        ctx,
        'httpNoRetry',
        'GET',
        `/public/processing/import/${encodeURIComponent(creativeId)}/short`,
        undefined,
        null,
      )
      return true
    } catch (error) {
      // 408 is NEXD's "still importing", not a timeout of ours.
      if (error instanceof HttpError && error.status === 408) return false
      throw error
    }
  }

  async function liveIdOf(
    ctx: ProvisionContext,
    nexdCampaignId: string,
    creativeId: string,
  ): Promise<string | undefined> {
    const { data } = await call(
      ctx,
      'http',
      'GET',
      `/campaigns/${encodeURIComponent(nexdCampaignId)}/creatives/live`,
      undefined,
      unwrap(liveListSchema),
    )
    const live = data.creatives.find((c) => c.creative_id === creativeId)?.live_id
    // null, missing or '' all mean "not live yet".
    if (!live) return undefined
    return live
  }

  /**
   * Makes sure the campaign carries the keyword, adding it to the ones it has. Whatever goes
   * wrong with NEXD comes back as the warning, never thrown: only the run being stopped, or an
   * error that is not NEXD's, ends the step.
   */
  async function addKeyword(
    ctx: ProvisionContext,
    nexdCampaignId: string,
    keyword: string,
  ): Promise<string[]> {
    const path = `/v2/campaigns/${encodeURIComponent(nexdCampaignId)}`
    try {
      const { data } = await call(
        ctx,
        'http',
        'GET',
        path,
        undefined,
        unwrap(campaignKeywordsSchema),
        KEYWORDS_COUNTED,
      )
      const { keywords } = data
      if (keywords.some((existing) => sameKeyword(existing, keyword))) return []
      await call(
        ctx,
        'http',
        'PUT',
        path,
        { keywords: [...keywords, keyword] },
        null,
        KEYWORDS_COUNTED,
      )
      return []
    } catch (error) {
      // The run being stopped is not NEXD's answer about a label.
      if (ctx.signal?.aborted) throw error
      // No name in a warning: see the note on the run record above.
      if (error instanceof HttpError) {
        return [
          `NEXD refused to label campaign ${nexdCampaignId} with its client (HTTP ${error.status}); its keywords are unchanged`,
        ]
      }
      if (error instanceof NexdProvisionError) {
        return [
          `NEXD answered the keywords of campaign ${nexdCampaignId} in a shape we do not read; its keywords are unchanged`,
        ]
      }
      if (unanswered(error)) {
        return [
          `The client label of campaign ${nexdCampaignId} is not confirmed (${error.name}); the next run looks again`,
        ]
      }
      throw error
    }
  }

  return {
    async provisionCampaign(ctx, input: ProvisionCampaignInput): Promise<ProvisionedStep> {
      const keyword = clientKeyword(input.clientName)
      // A campaign a person already pointed at its NEXD campaign (the link's campaign-level id)
      // is adopted, not created again: its new creatives go into that campaign. It stays theirs:
      // we never label it, on the run that adopts it or on a later one.
      const adopted = input.linked?.find((e) => e.level === 'campaign')
      const known = input.existing.find((r) => r.kind === NEXD_RESOURCE.campaign)
      if (known) {
        // Ours, created by an earlier run: the client may have been named since.
        const warnings =
          keyword === undefined || adopted ? [] : await addKeyword(ctx, known.externalId, keyword)
        return { resources: [], warnings }
      }
      if (adopted) {
        return {
          resources: [{ kind: NEXD_RESOURCE.campaign, externalId: adopted.externalId }],
          warnings: [],
        }
      }
      const create = (keywords: readonly string[] | undefined) =>
        call(
          ctx,
          'http',
          'POST',
          '/v2/campaigns',
          {
            name: input.campaign.name,
            folder_id: options.folderId,
            ...(keywords === undefined ? {} : { keywords }),
          },
          unwrap(campaignSchema),
          KEYWORDS_COUNTED,
        )
      const warnings: string[] = []
      let created: Awaited<ReturnType<typeof create>>
      try {
        created = await create(keyword === undefined ? undefined : [keyword])
      } catch (error) {
        // Refused as written, so nothing was created: the keyword may be what NEXD minds, and a
        // label never costs the campaign. If it was something else, this second request is
        // refused too and that refusal is the run's error.
        if (
          keyword === undefined ||
          !(error instanceof HttpError) ||
          !REFUSED_AS_WRITTEN.has(error.status)
        ) {
          throw error
        }
        created = await create(undefined)
        warnings.push(
          `NEXD refused to create the campaign with its client as a keyword (HTTP ${error.status}); campaign ${created.data.campaign_id} was created without one`,
        )
      }
      return {
        resources: [{ kind: NEXD_RESOURCE.campaign, externalId: created.data.campaign_id }],
        warnings,
      }
    },

    async provisionCreative(ctx, input: ProvisionCreativeInput): Promise<ProvisionedCreative> {
      const nexdCampaignId = input.campaignResources.find(
        (r) => r.kind === NEXD_RESOURCE.campaign,
      )?.externalId
      if (!nexdCampaignId) {
        throw new NexdProvisionError(
          `campaign ${input.campaign.id} has no NEXD campaign yet; provision the campaign first`,
        )
      }
      const resources: ProvisionedCreative['resources'] = []
      const warnings: string[] = []
      const name = `${input.campaign.name} · ${input.creative.name}`

      let creativeId = input.existing.find((r) => r.kind === NEXD_RESOURCE.creative)?.externalId
      if (creativeId === undefined) {
        const zip = placeholderZip({
          campaignName: input.campaign.name,
          creativeName: input.creative.name,
        })
        const item = {
          type: 'zip',
          data: `data:application/zip;base64,${zip.toString('base64')}`,
          filename: placeholderFilename(input.creative.name),
        }
        const { data } = await call(
          ctx,
          'http',
          'POST',
          '/v2/import/async',
          { campaign_id: nexdCampaignId, import: [item] },
          unwrap(z.array(creativeSchema).min(1)),
          // The zip is ours and the same every time: its bytes are not worth storing.
          {
            request: () => ({
              campaign_id: nexdCampaignId,
              import: [{ ...item, data: `<zip ${zip.length} bytes>` }],
            }),
          },
        )
        const [created, ...extra] = data
        if (!created || extra.length > 0) {
          throw new NexdProvisionError(
            `NEXD answered the import of one creative with ${data.length} creatives`,
          )
        }
        creativeId = created.creative_id
        resources.push({ kind: NEXD_RESOURCE.creative, externalId: creativeId })
      }
      const importedId = creativeId

      await waitFor(ctx, `importing creative ${importedId}`, importDeadlineMs, async () =>
        (await importFinished(ctx, importedId)) ? true : undefined,
      )

      // Already published (a run that failed after publishing): nothing more to do.
      const already = await liveIdOf(ctx, nexdCampaignId, importedId)
      if (already !== undefined) {
        return { resources, warnings, entity: { externalId: already, label: input.creative.name } }
      }

      // The import names the creative after its file; a person reading NEXD should see ours.
      try {
        await call(
          ctx,
          'http',
          'PUT',
          `/creatives/${encodeURIComponent(importedId)}`,
          { name },
          null,
        )
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        warnings.push(
          `NEXD refused to rename creative ${importedId} (HTTP ${error.status}); it keeps its import name`,
        )
      }

      await call(
        ctx,
        'http',
        'POST',
        `/creatives/${encodeURIComponent(importedId)}/publish`,
        undefined,
        null,
      )
      const liveId = await waitFor(
        ctx,
        `publishing creative ${importedId}`,
        publishDeadlineMs,
        () => liveIdOf(ctx, nexdCampaignId, importedId),
      )
      return { resources, warnings, entity: { externalId: liveId, label: input.creative.name } }
    },
  }
}
