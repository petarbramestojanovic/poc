import { describe, expect, it } from 'vitest'
import {
  DeadlineExceededError,
  HttpError,
  NetworkError,
  ResponseBodyError,
  ResponseTooLargeError,
  RetryBudgetExhaustedError,
  type HttpClient,
  type HttpRequest,
  type HttpResponse,
} from '../../../src/core/http/HttpClient.ts'
import { createLogger } from '../../../src/core/log.ts'
import { at } from '../../helpers.ts'
import { createNexdConnector } from '../../../src/modules/sync/connectors/nexd/connector.ts'
import { NexdProvisionError } from '../../../src/modules/sync/connectors/nexd/errors.ts'
import {
  createNexdProvisioner,
  NEXD_RESOURCE,
} from '../../../src/modules/sync/connectors/nexd/provision.ts'
import {
  provisions,
  type ProvisionContext,
  type ProvisionedResourceRecord,
  type RawCapture,
} from '../../../src/modules/sync/types.ts'

// Creating a campaign and a creative on NEXD against a scripted API (apidoc.nexd.com, 2026-11-08):
// which endpoint gets what, how the 408 of a running import is waited out without the retrying
// client, how a run that failed halfway resumes, and what is captured.

const CAMPAIGN = {
  id: 'c0c0c0c0-0000-4000-8000-000000000003',
  name: 'DE2611 Tchibo Winter',
  externalRef: { system: 'salesforce', id: '006Rp00000ABCDE' },
}
const CREATIVE = {
  id: 'a0a0a0a0-0000-4000-8000-000000000001',
  tag: 'a0a0a0a0-0000-4000-8000-000000000001',
  type: 'Swipe Card',
  name: 'Swipe Card',
}
const resource = (
  kind: string,
  externalId: string,
  creativeId: string | null = null,
): ProvisionedResourceRecord => ({ source: 'nexd', kind, externalId, creativeId })

interface Seen {
  client: 'http' | 'httpNoRetry'
  method: string
  path: string
  body: unknown
}

/**
 * A NEXD that imports in `importPolls` + 1 status polls and, once publishing was asked for, goes
 * live after `livePolls` + 1 looks at the live list; `alreadyLive` = published in an earlier run.
 */
function fakeNexd(
  over: {
    importPolls?: number
    livePolls?: number
    wrapped?: boolean
    alreadyLive?: boolean
    /** What the campaign nxCamp carries already; null = NEXD answers without the field. */
    keywords?: string[] | null
  } = {},
) {
  const seen: Seen[] = []
  let importPolls = over.importPolls ?? 2
  let livePolls = over.livePolls ?? (over.alreadyLive ? 0 : 1)
  let published = over.alreadyLive ?? false
  const wrap = (value: unknown) => ((over.wrapped ?? true) ? { result: value } : value)

  const respond = (req: HttpRequest, client: Seen['client']): HttpResponse => {
    const path = new URL(req.url).pathname
    seen.push({ client, method: req.method, path, body: req.body })
    const json = (value: unknown, status = 200): HttpResponse => ({
      status,
      headers: new Headers(),
      text: JSON.stringify(value),
      json: () => value,
    })
    if (req.method === 'POST' && path === '/v2/campaigns') {
      // The campaign as created, with the keywords it was sent.
      const sent = (req.body as { keywords?: string[] }).keywords
      return json(wrap({ campaign_id: 'nxCamp', keywords: sent ?? [] }))
    }
    if (req.method === 'GET' && path === '/v2/campaigns/nxCamp') {
      return json(
        wrap({
          campaign_id: 'nxCamp',
          name: 'DE2611 Tchibo Winter',
          ...(over.keywords === null ? {} : { keywords: over.keywords ?? [] }),
        }),
      )
    }
    if (req.method === 'PUT' && path === '/v2/campaigns/nxCamp') {
      const sent = (req.body as { keywords?: string[] }).keywords
      return json(wrap({ campaign_id: 'nxCamp', keywords: sent ?? [] }))
    }
    if (req.method === 'POST' && path === '/v2/import/async') {
      return json(wrap([{ creative_id: 'nxCr1', status: 71 }]))
    }
    if (path === '/public/processing/import/nxCr1/short') {
      if (importPolls-- > 0) throw new HttpError(408, req.url, '')
      return json({ creative_id: 'nxCr1', imported: true })
    }
    if (req.method === 'PUT' && path === '/creatives/nxCr1')
      return json(wrap({ creative_id: 'nxCr1' }))
    if (req.method === 'POST' && path === '/creatives/nxCr1/publish') {
      published = true
      return { status: 200, headers: new Headers(), text: '', json: () => null }
    }
    if (path === '/campaigns/nxCamp/creatives/live') {
      const live = published && livePolls-- <= 0 ? 'LIVE1' : null
      return json(wrap({ creatives: [{ creative_id: 'nxCr1', live_id: live }] }))
    }
    throw new Error(`unexpected ${req.method} ${path}`)
  }
  const client = (name: Seen['client']): HttpClient => ({
    request: (req) => {
      try {
        return Promise.resolve(respond(req, name))
      } catch (error) {
        return Promise.reject(error instanceof Error ? error : new Error(String(error)))
      }
    },
  })
  return { seen, http: client('http'), httpNoRetry: client('httpNoRetry') }
}

function context(
  fake: ReturnType<typeof fakeNexd>,
): ProvisionContext & { captures: RawCapture[]; slept: number[] } {
  const captures: RawCapture[] = []
  const slept: number[] = []
  // A fake clock: every faked sleep moves it, so the deadlines are real without waiting.
  let clock = Date.UTC(2026, 10, 8, 12, 0, 0)
  return {
    credential: { id: 'cred', name: 'nexd-main', secret: 'sk-secret', accountScope: {} },
    http: fake.http,
    httpNoRetry: fake.httpNoRetry,
    log: createLogger('silent'),
    capture: async (raw) => {
      captures.push(raw)
    },
    sleep: async (ms) => {
      slept.push(ms)
      clock += ms
    },
    now: () => new Date(clock),
    captures,
    slept,
  }
}

const provisioner = (over: { folderId?: string | null } = {}) =>
  createNexdProvisioner({
    baseUrl: 'https://nexd.test',
    folderId: over.folderId ?? 'folder-1',
    pollIntervalMs: 100,
    importDeadlineMs: 1_000,
    publishDeadlineMs: 1_000,
  })

describe('NEXD provisioning', () => {
  it('creates the campaign in the configured folder and hands its id back as a resource', async () => {
    const fake = fakeNexd()
    const step = await provisioner().provisionCampaign(context(fake), {
      campaign: CAMPAIGN,
      existing: [],
    })

    expect(step).toEqual({
      resources: [{ kind: NEXD_RESOURCE.campaign, externalId: 'nxCamp' }],
      warnings: [],
    })
    expect(fake.seen).toEqual([
      {
        client: 'http',
        method: 'POST',
        path: '/v2/campaigns',
        body: { name: 'DE2611 Tchibo Winter', folder_id: 'folder-1' },
      },
    ])
  })

  it('creates no second campaign when the resource is already there', async () => {
    const fake = fakeNexd()
    const step = await provisioner().provisionCampaign(context(fake), {
      campaign: CAMPAIGN,
      existing: [resource(NEXD_RESOURCE.campaign, 'nxCamp')],
    })
    expect(step.resources).toEqual([])
    expect(fake.seen).toEqual([])
  })

  it('imports the placeholder, waits out the 408s without retries, renames, publishes, and returns the live id', async () => {
    const fake = fakeNexd({ importPolls: 2, livePolls: 1 })
    const ctx = context(fake)

    const step = await provisioner().provisionCreative(ctx, {
      campaign: CAMPAIGN,
      campaignResources: [resource(NEXD_RESOURCE.campaign, 'nxCamp')],
      creative: CREATIVE,
      existing: [],
    })

    expect(step.resources).toEqual([{ kind: NEXD_RESOURCE.creative, externalId: 'nxCr1' }])
    expect(step.entity).toEqual({ externalId: 'LIVE1', label: 'Swipe Card' })
    expect(step.warnings).toEqual([])

    const calls = fake.seen.map((s) => `${s.client} ${s.method} ${s.path}`)
    expect(calls).toEqual([
      'http POST /v2/import/async',
      'httpNoRetry GET /public/processing/import/nxCr1/short', // 408
      'httpNoRetry GET /public/processing/import/nxCr1/short', // 408
      'httpNoRetry GET /public/processing/import/nxCr1/short', // done
      'http GET /campaigns/nxCamp/creatives/live', // not published yet: nothing live
      'http PUT /creatives/nxCr1',
      'http POST /creatives/nxCr1/publish',
      'http GET /campaigns/nxCamp/creatives/live', // live_id null: publishing
      'http GET /campaigns/nxCamp/creatives/live', // LIVE1
    ])
    expect(ctx.slept).toEqual([100, 100, 100])

    // The import body: one zip item for the campaign, named after the creative. No folder: the
    // import's folder_id is a folder inside the campaign, and NEXD answers the account folder
    // the campaign sits in with 403 "Folder does not belong to the specified campaign".
    const imported = at(fake.seen).body as {
      campaign_id: string
      import: { type: string; data: string; filename: string }[]
    }
    expect(imported.campaign_id).toBe('nxCamp')
    expect(imported).not.toHaveProperty('folder_id')
    expect(imported.import).toHaveLength(1)
    const item = at(imported.import)
    expect(item.type).toBe('zip')
    expect(item.data.startsWith('data:application/zip;base64,UEsDB')).toBe(true) // PK\x03\x04
    expect(item.filename).toBe('swipe-card-300x600.zip')
    expect(at(fake.seen, 5).body).toEqual({ name: 'DE2611 Tchibo Winter · Swipe Card' })

    // Every answer is captured (a 408 is a refusal, not an answer), the zip bytes are not, and the
    // secret is nowhere.
    expect(ctx.captures).toHaveLength(7)
    const importCapture = JSON.stringify(ctx.captures[0])
    expect(importCapture).toContain('<zip ')
    expect(importCapture).not.toContain('UEsDB')
    expect(JSON.stringify(ctx.captures)).not.toContain('sk-secret')
  })

  it('resumes: an imported creative is not imported again, a published one is not published again', async () => {
    const fake = fakeNexd({ importPolls: 0, alreadyLive: true })
    const step = await provisioner().provisionCreative(context(fake), {
      campaign: CAMPAIGN,
      campaignResources: [resource(NEXD_RESOURCE.campaign, 'nxCamp')],
      creative: CREATIVE,
      existing: [resource(NEXD_RESOURCE.creative, 'nxCr1', CREATIVE.id)],
    })

    expect(step.resources).toEqual([])
    expect(step.entity).toEqual({ externalId: 'LIVE1', label: 'Swipe Card' })
    expect(fake.seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /public/processing/import/nxCr1/short',
      'GET /campaigns/nxCamp/creatives/live', // already live: done
    ])
  })

  it('refuses a creative before its campaign exists on NEXD', async () => {
    const fake = fakeNexd()
    await expect(
      provisioner().provisionCreative(context(fake), {
        campaign: CAMPAIGN,
        campaignResources: [],
        creative: CREATIVE,
        existing: [],
      }),
    ).rejects.toBeInstanceOf(NexdProvisionError)
    expect(fake.seen).toEqual([])
  })

  it('gives up when the import never finishes, as a provision error (502, retryable)', async () => {
    const fake = fakeNexd({ importPolls: 100 })
    const error = await provisioner()
      .provisionCreative(context(fake), {
        campaign: CAMPAIGN,
        campaignResources: [resource(NEXD_RESOURCE.campaign, 'nxCamp')],
        creative: CREATIVE,
        existing: [],
      })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(NexdProvisionError)
    expect(error).toMatchObject({ code: 'provision_failed', status: 502, retryable: true })
    expect((error as Error).message).toContain('importing creative nxCr1')
  })

  it('reads NEXD answers bare or wrapped in result', async () => {
    const fake = fakeNexd({ wrapped: false, importPolls: 0, livePolls: 0 })
    const step = await provisioner().provisionCreative(context(fake), {
      campaign: CAMPAIGN,
      campaignResources: [resource(NEXD_RESOURCE.campaign, 'nxCamp')],
      creative: CREATIVE,
      existing: [],
    })
    expect(step.entity?.externalId).toBe('LIVE1')
  })

  it('keeps going when the rename is refused: the name is a courtesy, the live id is the point', async () => {
    const fake = fakeNexd({ importPolls: 0, livePolls: 0 })
    const refusing: HttpClient = {
      request: (req) =>
        req.method === 'PUT'
          ? Promise.reject(new HttpError(403, req.url, ''))
          : fake.http.request(req),
    }
    const step = await provisioner().provisionCreative(
      { ...context(fake), http: refusing },
      {
        campaign: CAMPAIGN,
        campaignResources: [resource(NEXD_RESOURCE.campaign, 'nxCamp')],
        creative: CREATIVE,
        existing: [],
      },
    )
    expect(step.entity?.externalId).toBe('LIVE1')
    expect(step.warnings).toEqual([
      'NEXD refused to rename creative nxCr1 (HTTP 403); it keeps its import name',
    ])
  })

  it('adopts the NEXD campaign a person already named on the link instead of creating one', async () => {
    const fake = fakeNexd()
    const step = await provisioner().provisionCampaign(context(fake), {
      campaign: CAMPAIGN,
      existing: [],
      linked: [
        { level: 'creative', externalId: 'oldLive' },
        { level: 'campaign', externalId: 'nxExisting' },
      ],
    })
    expect(step.resources).toEqual([{ kind: NEXD_RESOURCE.campaign, externalId: 'nxExisting' }])
    expect(fake.seen).toEqual([]) // nothing asked of NEXD
  })

  describe('the client as a keyword', () => {
    const ours = [resource(NEXD_RESOURCE.campaign, 'nxCamp')]
    const calls = (fake: ReturnType<typeof fakeNexd>) =>
      fake.seen.map((s) => `${s.method} ${s.path}`)

    it('creates the campaign with the client name as its keyword', async () => {
      const fake = fakeNexd()
      const ctx = context(fake)
      const step = await provisioner().provisionCampaign(ctx, {
        campaign: CAMPAIGN,
        existing: [],
        clientName: '  Tchibo GmbH & Co. KG ',
      })
      expect(step.warnings).toEqual([])
      // The run record keeps how many keywords went out and came back, never which.
      expect(ctx.captures).toHaveLength(1)
      expect(at(ctx.captures).request).toMatchObject({
        body: { name: 'DE2611 Tchibo Winter', folder_id: 'folder-1', keywords: '<keywords: 1>' },
      })
      expect(at(ctx.captures).response).toEqual({
        result: { campaign_id: 'nxCamp', keywords: '<keywords: 1>' },
      })
      expect(JSON.stringify(ctx.captures)).not.toContain('GmbH')
      expect(fake.seen).toEqual([
        {
          client: 'http',
          method: 'POST',
          path: '/v2/campaigns',
          body: {
            name: 'DE2611 Tchibo Winter',
            folder_id: 'folder-1',
            keywords: ['Tchibo GmbH & Co. KG'],
          },
        },
      ])
    })

    it.each([null, undefined, '', '   '])(
      'sends no keywords at all for a client that is not known (%j)',
      async (clientName) => {
        const fake = fakeNexd()
        await provisioner().provisionCampaign(context(fake), {
          campaign: CAMPAIGN,
          existing: [],
          ...(clientName === undefined ? {} : { clientName }),
        })
        expect(at(fake.seen).body).toEqual({ name: 'DE2611 Tchibo Winter', folder_id: 'folder-1' })
      },
    )

    it('adds the keyword on a later run, beside the ones the campaign has', async () => {
      const fake = fakeNexd({ keywords: ['Q4', 'retail'] })
      const ctx = context(fake)
      const step = await provisioner().provisionCampaign(ctx, {
        campaign: CAMPAIGN,
        existing: ours,
        clientName: 'Tchibo',
      })
      expect(step).toEqual({ resources: [], warnings: [] })
      expect(calls(fake)).toEqual(['GET /v2/campaigns/nxCamp', 'PUT /v2/campaigns/nxCamp'])
      // Keywords alone: NEXD keeps the name and the folder of a campaign it is not sent.
      expect(at(fake.seen, 1).body).toEqual({ keywords: ['Q4', 'retail', 'Tchibo'] })
      expect(ctx.captures).toHaveLength(2)
      expect(JSON.stringify(ctx.captures)).not.toContain('sk-secret')
      // Neither the client nor a keyword a person typed enters the run record: counts only.
      expect(
        ctx.captures.map((c) => (c.response as { result: { keywords: unknown } }).result),
      ).toEqual([
        { campaign_id: 'nxCamp', name: 'DE2611 Tchibo Winter', keywords: '<keywords: 2>' },
        { campaign_id: 'nxCamp', keywords: '<keywords: 3>' },
      ])
      expect(at(ctx.captures, 1).request).toMatchObject({ body: { keywords: '<keywords: 3>' } })
      const kept = JSON.stringify(ctx.captures)
      for (const word of ['Tchibo"', 'Q4', 'retail']) expect(kept).not.toContain(word)
    })

    it('writes nothing when the campaign has the keyword already, whatever its case', async () => {
      const fake = fakeNexd({ keywords: ['retail', ' TCHIBO '] })
      const step = await provisioner().provisionCampaign(context(fake), {
        campaign: CAMPAIGN,
        existing: ours,
        clientName: 'Tchibo',
      })
      expect(step).toEqual({ resources: [], warnings: [] })
      expect(calls(fake)).toEqual(['GET /v2/campaigns/nxCamp'])
    })

    it('writes nothing when NEXD answers the campaign without its keywords', async () => {
      const fake = fakeNexd({ keywords: null })
      const step = await provisioner().provisionCampaign(context(fake), {
        campaign: CAMPAIGN,
        existing: ours,
        clientName: 'Tchibo',
      })
      // Not read as "none": writing ['Tchibo'] would replace keywords we could not see.
      expect(calls(fake)).toEqual(['GET /v2/campaigns/nxCamp'])
      expect(step.warnings).toEqual([
        'NEXD answered the keywords of campaign nxCamp in a shape we do not read; its keywords are unchanged',
      ])
    })

    it('asks NEXD nothing on a later run while no client is known', async () => {
      const fake = fakeNexd()
      await provisioner().provisionCampaign(context(fake), {
        campaign: CAMPAIGN,
        existing: ours,
        clientName: null,
      })
      expect(fake.seen).toEqual([])
    })

    it('never labels a campaign a person made: not when adopting it, not on a later run', async () => {
      const fake = fakeNexd()
      const linked = [{ level: 'campaign' as const, externalId: 'nxCamp' }]
      const adopting = await provisioner().provisionCampaign(context(fake), {
        campaign: CAMPAIGN,
        existing: [],
        linked,
        clientName: 'Tchibo',
      })
      expect(adopting.resources).toEqual([{ kind: NEXD_RESOURCE.campaign, externalId: 'nxCamp' }])
      const later = await provisioner().provisionCampaign(context(fake), {
        campaign: CAMPAIGN,
        existing: ours,
        linked,
        clientName: 'Tchibo',
      })
      expect(later).toEqual({ resources: [], warnings: [] })
      expect(fake.seen).toEqual([])
    })

    it.each([
      ['the read', 'GET', 404],
      ['the write', 'PUT', 403],
    ])(
      'keeps going when NEXD refuses %s: a warning without the name',
      async (_what, method, status) => {
        const fake = fakeNexd()
        const refusing: HttpClient = {
          request: (req) =>
            req.method === method
              ? Promise.reject(new HttpError(status, req.url, ''))
              : fake.http.request(req),
        }
        const step = await provisioner().provisionCampaign(
          { ...context(fake), http: refusing },
          { campaign: CAMPAIGN, existing: ours, clientName: 'Tchibo' },
        )
        expect(step).toEqual({
          resources: [],
          warnings: [
            `NEXD refused to label campaign nxCamp with its client (HTTP ${status}); its keywords are unchanged`,
          ],
        })
      },
    )

    it('keeps going when the keywords come in a shape it does not read, and writes nothing', async () => {
      const fake = fakeNexd()
      const odd: HttpClient = {
        request: (req) =>
          req.method === 'GET'
            ? Promise.resolve({
                status: 200,
                headers: new Headers(),
                text: '{"result":{"keywords":"Q4, retail"}}',
                json: () => ({ result: { keywords: 'Q4, retail' } }),
              })
            : fake.http.request(req),
      }
      const step = await provisioner().provisionCampaign(
        { ...context(fake), http: odd },
        { campaign: CAMPAIGN, existing: ours, clientName: 'Tchibo' },
      )
      expect(step.warnings).toEqual([
        'NEXD answered the keywords of campaign nxCamp in a shape we do not read; its keywords are unchanged',
      ])
      expect(fake.seen).toEqual([]) // no PUT: a list we cannot read is not overwritten
    })

    it.each([
      ['no answer', new NetworkError('https://nexd.test/x', 2, 'ECONNRESET', true, null)],
      ['a deadline', new DeadlineExceededError('https://nexd.test/x', 60_000)],
      [
        'a spent retry budget',
        new RetryBudgetExhaustedError('cred', { maxRetries: 1, windowMs: 1 }),
      ],
      [
        'a body that is not JSON',
        new ResponseBodyError(200, 'https://nexd.test/x', null, '<html>', null),
      ],
      ['a body too big', new ResponseTooLargeError('https://nexd.test/x', 1)],
    ])(
      'keeps going on %s, on the read or on the write: a warning, never a failed run',
      async (_what, error) => {
        for (const method of ['GET', 'PUT']) {
          const fake = fakeNexd()
          const failing: HttpClient = {
            request: (req) =>
              req.method === method ? Promise.reject(error) : fake.http.request(req),
          }
          const step = await provisioner().provisionCampaign(
            { ...context(fake), http: failing },
            { campaign: CAMPAIGN, existing: ours, clientName: 'Tchibo' },
          )
          expect(step).toEqual({
            resources: [],
            warnings: [
              `The client label of campaign nxCamp is not confirmed (${error.name}); the next run looks again`,
            ],
          })
        }
      },
    )

    it('stops when the run is stopped, whatever the call failed with', async () => {
      const fake = fakeNexd()
      const stop = new AbortController()
      const stopped: HttpClient = {
        request: (req) => {
          stop.abort(new Error('shutting down'))
          return Promise.reject(new NetworkError(req.url, 0, undefined, false, stop.signal.reason))
        },
      }
      await expect(
        provisioner().provisionCampaign(
          { ...context(fake), http: stopped, signal: stop.signal },
          { campaign: CAMPAIGN, existing: ours, clientName: 'Tchibo' },
        ),
      ).rejects.toBeInstanceOf(NetworkError)
    })

    it("does not turn an error that is not NEXD's into a warning", async () => {
      const fake = fakeNexd()
      const broken: HttpClient = { request: () => Promise.reject(new TypeError('not a function')) }
      await expect(
        provisioner().provisionCampaign(
          { ...context(fake), http: broken },
          { campaign: CAMPAIGN, existing: ours, clientName: 'Tchibo' },
        ),
      ).rejects.toThrow('not a function')
    })

    /** A NEXD that refuses a campaign sent with keywords, and creates one sent without. */
    const refusingKeywords = (fake: ReturnType<typeof fakeNexd>, status: number) => {
      const refused: unknown[] = []
      const http: HttpClient = {
        request: (req) => {
          if ((req.body as { keywords?: unknown }).keywords === undefined)
            return fake.http.request(req)
          refused.push(req.body)
          return Promise.reject(new HttpError(status, req.url, '{"error":"keywords: Tchibo"}'))
        },
      }
      return { http, refused }
    }

    it.each([400, 422])(
      'creates the campaign without the keyword when NEXD refuses it as written (HTTP %i)',
      async (status) => {
        const fake = fakeNexd()
        const { http, refused } = refusingKeywords(fake, status)
        const step = await provisioner().provisionCampaign(
          { ...context(fake), http },
          { campaign: CAMPAIGN, existing: [], clientName: 'Tchibo' },
        )
        // The label did not cost the campaign, and the warning names nobody.
        expect(step).toEqual({
          resources: [{ kind: NEXD_RESOURCE.campaign, externalId: 'nxCamp' }],
          warnings: [
            `NEXD refused to create the campaign with its client as a keyword (HTTP ${status}); campaign nxCamp was created without one`,
          ],
        })
        expect(refused).toHaveLength(1)
        expect(fake.seen.map((s) => s.body)).toEqual([
          { name: 'DE2611 Tchibo Winter', folder_id: 'folder-1' },
        ])
      },
    )

    it.each([403, 500])(
      'does not ask a second time after a failure that is not about the request (HTTP %i)',
      async (status) => {
        const fake = fakeNexd()
        const { http, refused } = refusingKeywords(fake, status)
        await expect(
          provisioner().provisionCampaign(
            { ...context(fake), http },
            { campaign: CAMPAIGN, existing: [], clientName: 'Tchibo' },
          ),
        ).rejects.toBeInstanceOf(HttpError)
        // A 5xx may have created the campaign: a second request could make a second one.
        expect(refused).toHaveLength(1)
        expect(fake.seen).toEqual([])
      },
    )

    it('fails when NEXD refuses the campaign with or without the keyword', async () => {
      const fake = fakeNexd()
      const bodies: unknown[] = []
      const refusing: HttpClient = {
        request: (req) => {
          bodies.push(req.body)
          return Promise.reject(new HttpError(400, req.url, ''))
        },
      }
      await expect(
        provisioner().provisionCampaign(
          { ...context(fake), http: refusing },
          { campaign: CAMPAIGN, existing: [], clientName: 'Tchibo' },
        ),
      ).rejects.toBeInstanceOf(HttpError)
      expect(bodies).toEqual([
        { name: 'DE2611 Tchibo Winter', folder_id: 'folder-1', keywords: ['Tchibo'] },
        { name: 'DE2611 Tchibo Winter', folder_id: 'folder-1' },
      ])
    })

    it('fails on a refused request when there was no keyword to leave out', async () => {
      const fake = fakeNexd()
      let asked = 0
      const refusing: HttpClient = {
        request: (req) => {
          asked += 1
          return Promise.reject(new HttpError(422, req.url, ''))
        },
      }
      await expect(
        provisioner().provisionCampaign(
          { ...context(fake), http: refusing },
          { campaign: CAMPAIGN, existing: [], clientName: null },
        ),
      ).rejects.toBeInstanceOf(HttpError)
      expect(asked).toBe(1)
    })
  })

  it('is a capability the NEXD connector declares, with the folder it was given', async () => {
    const connector = createNexdConnector({
      baseUrl: 'https://nexd.test',
      provisioning: { folderId: 'folder-9' },
    })
    expect(provisions(connector)).toBe(true)
    const fake = fakeNexd()
    await connector.provisionCampaign(context(fake), { campaign: CAMPAIGN, existing: [] })
    expect(at(fake.seen).body).toEqual({ name: CAMPAIGN.name, folder_id: 'folder-9' })
  })
})
