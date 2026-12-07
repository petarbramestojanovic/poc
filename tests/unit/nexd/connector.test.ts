import { describe, expect, it } from 'vitest'
import { NetworkError } from '../../../src/core/http/HttpClient.ts'
import {
  createNexdConnector,
  NexdContractError,
  NexdVerificationError,
} from '../../../src/modules/sync/connectors/nexd/connector.ts'
import {
  connection,
  context,
  entity,
  failingHttp,
  fakeHttp,
  FIXTURE_WINDOW,
  httpStatus,
  KNOWN_TOTALS,
  loadFixture,
  syntheticResponse,
} from './helpers.ts'

const NOW = () => new Date('2026-09-10T10:00:00Z')
const connector = createNexdConnector({ baseUrl: 'https://nexd.test', now: NOW })

const sumMetric = (rows: { metrics: Record<string, number | undefined> }[], id: string) =>
  rows.reduce((acc, r) => acc + (r.metrics[id] ?? 0), 0)

describe('NEXD connector', () => {
  it('fetches one request per live_id, authenticates, captures and maps the fixture', async () => {
    const http = fakeHttp(() => loadFixture())
    const ctx = context(http, FIXTURE_WINDOW)
    const result = await connector.fetchWindow(ctx)

    expect(http.requests).toEqual([
      { url: 'https://nexd.test/analytics/creatives/nx_1', window: FIXTURE_WINDOW },
    ])
    expect(http.meta[0]?.signal).toBe(ctx.signal)
    expect(http.meta[0]?.log).toBe(ctx.log)
    expect(result.rows).toHaveLength(7)
    expect(result.covered).toEqual(FIXTURE_WINDOW)
    expect(sumMetric(result.rows, 'impressions')).toBe(KNOWN_TOTALS.impressions)
    expect(sumMetric(result.rows, 'interactions')).toBe(KNOWN_TOTALS.interactions)
    expect(result.warnings).toEqual([])
    expect(ctx.captures).toHaveLength(1)
    expect(ctx.captures[0]?.request).toEqual({
      method: 'POST',
      url: 'https://nexd.test/analytics/creatives/nx_1',
      body: {
        base: 'impressions',
        startDate: Date.UTC(2026, 7, 31) / 1000,
        endDate: Date.UTC(2026, 8, 6, 23, 59, 59) / 1000,
        traffic: 'all',
        device: 'all',
        incvtr: true,
      },
    })
    expect(JSON.stringify(ctx.captures)).not.toContain('test-key')
  })

  it('computes the request day boundaries in the source day zone, not UTC', async () => {
    const http = fakeHttp(() => loadFixture())
    const ctx = context(http, FIXTURE_WINDOW, [entity('nx_1')], { dayTimezone: 'Europe/Zurich' })
    await connector.fetchWindow(ctx)
    expect(ctx.captures[0]?.request.body).toMatchObject({
      startDate: Date.UTC(2026, 7, 30, 22) / 1000,
      endDate: Date.UTC(2026, 8, 6, 21, 59, 59) / 1000,
    })
  })

  it('gives every live_id its own campaign_tag rows', async () => {
    const http = fakeHttp(() => loadFixture())
    const result = await connector.fetchWindow(
      context(http, FIXTURE_WINDOW, [entity('nx_1', 'v1'), entity('nx_2', 'v2')]),
    )
    expect(http.requests.map((r) => r.url)).toEqual([
      'https://nexd.test/analytics/creatives/nx_1',
      'https://nexd.test/analytics/creatives/nx_2',
    ])
    expect(result.rows.filter((r) => r.campaignTag === 'v1')).toHaveLength(7)
    expect(result.rows.filter((r) => r.campaignTag === 'v2')).toHaveLength(7)
  })

  it('chunks long windows into ≤21-day requests and covers every day once', async () => {
    const http = fakeHttp((_req, window) => syntheticResponse(window))
    const window = { from: '2026-07-01', to: '2026-08-14' } // 45 days
    const result = await connector.fetchWindow(context(http, window))
    expect(http.requests.map((r) => r.window)).toEqual([
      { from: '2026-07-01', to: '2026-07-21' },
      { from: '2026-07-22', to: '2026-08-11' },
      { from: '2026-08-12', to: '2026-08-14' },
    ])
    expect(result.rows).toHaveLength(45)
    expect(new Set(result.rows.map((r) => r.date)).size).toBe(45)
    expect(sumMetric(result.rows, 'interactions')).toBe(45 * 5)
  })

  it('contract: falls back to one request per day reading events[] when eventsList is missing', async () => {
    const fixture = loadFixture()
    const analytics = (fixture.result as { analytics: Record<string, unknown> }).analytics
    delete analytics.eventsList

    const http = fakeHttp(() => fixture)
    const ctx = context(http, FIXTURE_WINDOW)
    const result = await connector.fetchWindow(ctx)

    // 1 window request + 7 per-day requests: the fallback path was exercised.
    expect(http.requests).toHaveLength(8)
    expect(http.requests.slice(1).map((r) => r.window)).toEqual(
      [
        '2026-08-31',
        '2026-09-01',
        '2026-09-02',
        '2026-09-03',
        '2026-09-04',
        '2026-09-05',
        '2026-09-06',
      ].map((d) => ({ from: d, to: d })),
    )
    expect(result.warnings).toEqual([
      'live_id nx_1: eventsList missing, fell back to one request per day',
    ])
    expect(ctx.captures).toHaveLength(8)
    // The fixture's range-total events[] are served for every day, so the per-day interaction
    // count equals the range total; what matters here is that events reached the rows at all.
    expect(result.rows.every((r) => (r.metrics.interactions ?? 0) > 0)).toBe(true)
  })

  it('contract: fails loudly when neither eventsList nor events[] is present', async () => {
    const fixture = loadFixture()
    const analytics = (fixture.result as { analytics: Record<string, unknown> }).analytics
    delete analytics.eventsList
    delete analytics.events
    await expect(
      connector.fetchWindow(
        context(
          fakeHttp(() => fixture),
          FIXTURE_WINDOW,
        ),
      ),
    ).rejects.toThrow(NexdContractError)
  })

  it('fails the run when written days do not add up to summary.totals, keeping the captured payload', async () => {
    const fixture = loadFixture()
    const analytics = (
      fixture.result as { analytics: { summary: { totals: { impressions: number } } } }
    ).analytics
    analytics.summary.totals.impressions += 1
    const ctx = context(
      fakeHttp(() => fixture),
      FIXTURE_WINDOW,
    )
    await expect(connector.fetchWindow(ctx)).rejects.toThrow(NexdVerificationError)
    expect(ctx.captures).toHaveLength(1)
  })

  it('fails when the returned days are not consecutive', async () => {
    const fixture = loadFixture()
    const analytics = (fixture.result as { analytics: { performance: unknown[] } }).analytics
    analytics.performance.splice(3, 1)
    await expect(
      connector.fetchWindow(
        context(
          fakeHttp(() => fixture),
          FIXTURE_WINDOW,
        ),
      ),
    ).rejects.toThrow(/not consecutive/)
  })

  it('rejects an unexpected response shape', async () => {
    const http = fakeHttp(() => ({
      result: { analytics: { performance: [{ impressions: 'many' }] } },
    }))
    await expect(connector.fetchWindow(context(http, FIXTURE_WINDOW))).rejects.toThrow(
      NexdContractError,
    )
  })

  it('makes no further request once the run signal is aborted', async () => {
    const http = fakeHttp(() => loadFixture())
    const controller = new AbortController()
    controller.abort(new Error('SIGTERM'))
    await expect(
      connector.fetchWindow(
        context(http, FIXTURE_WINDOW, [entity('nx_1')], { signal: controller.signal }),
      ),
    ).rejects.toThrow('SIGTERM')
    expect(http.requests).toHaveLength(0)
  })

  it('describes a strict link config: nothing, or the CTA the clicks go to', () => {
    const schema = connector.describe().configSchema
    expect(schema.safeParse({}).success).toBe(true)
    expect(schema.safeParse({ clickthrough_cta_id: 'clickthrough' }).success).toBe(true)
    expect(schema.safeParse({ clickthrough_cta_id: '' }).success).toBe(false)
    expect(schema.safeParse({ liveIds: [] }).success).toBe(false)
  })
})

describe("NEXD clicks (the link's clickthrough_cta_id)", () => {
  const CLICK_CTA = { clickthroughCtaId: 'clickthrough' }
  const clicksOf = (rows: { ctaClicks: { ctaId: string; count: number }[] }[]) =>
    rows.reduce(
      (acc, row) => acc + (row.ctaClicks.find((c) => c.ctaId === 'clickthrough')?.count ?? 0),
      0,
    )
  const clickWarnings = (warnings: string[]) => warnings.filter((w) => w.includes('user-clicktag'))

  it("stores the creative's click-out events, not NEXD's click number, across chunks", async () => {
    const window = { from: '2026-08-01', to: '2026-08-30' } // two chunks of at most 21 days
    const http = fakeHttp((_req, chunk) =>
      syntheticResponse(chunk, true, { nexd: 9, clickOuts: 2 }),
    )
    const result = await connector.fetchWindow(context(http, window, [entity('nx_1')], CLICK_CTA))

    expect(http.requests).toHaveLength(2)
    expect(result.rows).toHaveLength(30)
    expect(result.rows.every((row) => row.ctaClicks.length === 1)).toBe(true)
    expect(clicksOf(result.rows)).toBe(60)
    // The two numbers need not agree: NEXD's is never stored and never fails the run.
    expect(result.warnings).toEqual([])
  })

  it('reads the click-out events of a day from its own request when NEXD sends no eventsList', async () => {
    const window = { from: '2026-09-01', to: '2026-09-03' }
    const http = fakeHttp((_req, asked) => syntheticResponse(asked, false, { clickOuts: 4 }))
    const result = await connector.fetchWindow(context(http, window, [entity('nx_1')], CLICK_CTA))
    expect(result.rows.map((row) => row.ctaClicks)).toEqual(
      Array.from({ length: 3 }, () => [{ ctaId: 'clickthrough', count: 4 }]),
    )
  })

  it('says so, once for the link, when creatives have clicks on NEXD and sent no click-out event', async () => {
    // The fixture's creative is one: 860 clicks as NEXD counts them, and CTR [global] only.
    const http = fakeHttp((req, window) =>
      req.url.endsWith('/nx_ours')
        ? syntheticResponse(window, true, { nexd: 5, clickOuts: 5 })
        : loadFixture(),
    )
    const ctx = context(
      http,
      FIXTURE_WINDOW,
      [entity('nx_1'), entity('nx_ours'), entity('nx_3')],
      CLICK_CTA,
    )
    const result = await connector.fetchWindow(ctx)

    expect(clickWarnings(result.warnings)).toEqual([
      '2 creative(s) with clicks on NEXD sent no user-clicktag event in 2026-08-31..2026-09-06, ' +
        'so no click is stored for them: live_id nx_1 (860), nx_3 (860)',
    ])
    // Nothing is stored for them, not NEXD's number and not a 0; the third creative has its own.
    const byTag = (tag: string) => result.rows.filter((row) => row.campaignTag === tag)
    expect(byTag('nx_1').every((row) => row.ctaClicks.length === 0)).toBe(true)
    expect(clicksOf(byTag('nx_ours'))).toBe(35)
    // The rest of their days is written as ever.
    expect(byTag('nx_1')).toHaveLength(7)
  })

  it('names ten creatives in that warning and counts the others', async () => {
    const entities = Array.from({ length: 13 }, (_unused, index) => entity(`nx_${index + 1}`))
    const window = { from: '2026-09-01', to: '2026-09-02' }
    const result = await connector.fetchWindow(
      context(
        fakeHttp((_req, asked) => syntheticResponse(asked, true, { nexd: 3 })),
        window,
        entities,
        CLICK_CTA,
      ),
    )
    const [warning, ...others] = clickWarnings(result.warnings)
    expect(others).toEqual([])
    expect(warning).toMatch(/^13 creative\(s\) with clicks on NEXD/)
    expect(warning).toMatch(/live_id nx_1 \(6\), .*nx_10 \(6\) and 3 more$/)
    expect(warning).not.toContain('nx_11')
  })

  it('has nothing to say about a creative without clicks anywhere, or one whose days are 0 on NEXD', async () => {
    for (const clicks of [{}, { nexd: 0 }]) {
      const result = await connector.fetchWindow(
        context(
          fakeHttp((_req, chunk) => syntheticResponse(chunk, true, clicks)),
          FIXTURE_WINDOW,
          [entity('nx_1')],
          CLICK_CTA,
        ),
      )
      expect(result.rows).toHaveLength(7)
      expect(result.rows.every((row) => row.ctaClicks.length === 0)).toBe(true)
      expect(result.warnings).toEqual([])
    }
  })

  it('leaves a link without the CTA as it was: clicks from its event map, and no warning', async () => {
    const result = await connector.fetchWindow(
      context(
        fakeHttp(() => loadFixture()),
        FIXTURE_WINDOW,
      ),
    )
    // The helper's event map still sends CTR [global] to the CTA, as before this existed.
    expect(clicksOf(result.rows)).toBe(860)
    expect(clickWarnings(result.warnings)).toEqual([])
  })
})

describe('NEXD checkConnection', () => {
  it.each([
    [401, false, 'rejected the API key'],
    [403, false, 'rejected the API key'],
    [404, true, 'accepted the API key'],
    [429, false, 'not answering normally'],
    [500, false, 'not answering normally'],
    [503, false, 'not answering normally'],
  ])('HTTP %i → ok=%s', async (status, ok, message) => {
    const http = httpStatus(status)
    const check = await connector.checkConnection(connection(http))
    expect(check.ok).toBe(ok)
    expect(check.message).toContain(message)
    expect(http.meta[0]?.deadlineMs).toBe(20_000)
  })

  it('treats a 2xx with an unexpected body as an accepted key', async () => {
    const check = await connector.checkConnection(connection(fakeHttp(() => ({ nope: true }))))
    expect(check.ok).toBe(true)
  })

  it('rethrows failures that say nothing about the key', async () => {
    const http = failingHttp(new NetworkError('https://nexd.test', 0, 'ECONNREFUSED', true, null))
    await expect(connector.checkConnection(connection(http))).rejects.toThrow(NetworkError)
  })
})
