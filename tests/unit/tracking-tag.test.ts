import { readFileSync } from 'node:fs'
import { runInContext, createContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { TAG_SCRIPT, TAG_STUB } from '../../src/modules/tracking/tag.ts'

// The script a client's page loads (GET /pages/tag.js), run as a browser would run it: the exact
// bytes the service serves, in a fresh context with a fake window. It must count one visit per page
// load, remember where the visitor came from for the length of the tab, report a conversion with
// those values, and never break the page it runs on.

const SRC = 'https://analytics.example.com/pages/tag.js'
const ENDPOINT = 'https://analytics.example.com/pages/event'
const CAMPAIGN = '7f1c9a52-3b9e-4c8e-9a51-2f6b1d0c4e88'
const OTHER = '0b7d2c11-1111-4a2b-8c3d-9e8f7a6b5c4d'

interface Sent {
  via: 'beacon' | 'fetch'
  url: string
  body: Record<string, unknown>
  init?: Record<string, unknown>
}

interface PageOptions {
  url?: string
  referrer?: string
  campaign?: string | null
  language?: string
  /** Simulates a tag manager that leaves document.currentScript unset. */
  noCurrentScript?: boolean
  beacon?: 'ok' | 'refused' | 'throws' | 'missing'
  storage?: Map<string, string> | 'throws'
  prerendering?: boolean
  /** Script the page runs before the tag has loaded: the tag is async, so the page is first. */
  before?: string
  /** An element with id="klea": the browser shows it as window.klea, inherited and not its own. */
  element?: object
  /** The page had already loaded when the tag was added, by a tag manager or a single-page app. */
  loaded?: boolean
}

class FakeScript {
  readonly src: string
  private readonly attributes: Record<string, string>

  constructor(src: string, attributes: Record<string, string>) {
    this.src = src
    this.attributes = attributes
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null
  }
}

/** A browser tab: one page, its sessionStorage and everything the tag sends from it. */
function page(options: PageOptions = {}) {
  const sent: Sent[] = []
  const errors: unknown[] = []
  const listeners = new Map<string, (() => void)[]>()
  const storage = options.storage ?? new Map<string, string>()
  const attributes: Record<string, string> = {}
  if (options.campaign !== null) attributes['data-campaign'] = options.campaign ?? CAMPAIGN
  if (options.language !== undefined) attributes['data-language'] = options.language
  const script = new FakeScript(SRC, attributes)
  const location = new URL(options.url ?? 'https://shop.example.com/landing')

  const sessionStorage =
    storage === 'throws'
      ? {
          getItem() {
            throw new Error('SecurityError')
          },
          setItem() {
            throw new Error('SecurityError')
          },
        }
      : {
          getItem: (key: string) => storage.get(key) ?? null,
          setItem: (key: string, value: string) => storage.set(key, value),
        }

  const beacon = options.beacon ?? 'ok'
  const navigator =
    beacon === 'missing'
      ? {}
      : {
          sendBeacon(url: string, data: unknown) {
            if (beacon === 'throws') throw new TypeError('Illegal invocation')
            if (beacon === 'refused') return false
            expect(typeof data).toBe('string') // a string is sent as text/plain: no preflight
            sent.push({
              via: 'beacon',
              url,
              body: JSON.parse(data as string) as Record<string, unknown>,
            })
            return true
          },
        }

  const document: { currentScript: FakeScript | null } & Record<string, unknown> = {
    currentScript: options.noCurrentScript ? null : script,
    // An async tag of the page itself always runs before 'complete': the load event waits for it.
    readyState: options.loaded ? 'complete' : 'interactive',
    referrer: options.referrer ?? '',
    prerendering: options.prerendering ?? false,
    querySelector: (selector: string) => {
      expect(selector).toContain('data-campaign')
      return script
    },
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener])
    },
  }

  const inherited: object = options.element === undefined ? {} : { klea: options.element }
  const globals: object = Object.assign(Object.create(inherited) as object, {
    document,
    navigator,
    location: { href: location.href, search: location.search },
    sessionStorage,
    URL,
    URLSearchParams,
    fetch(url: string, init: Record<string, unknown>) {
      sent.push({
        via: 'fetch',
        url,
        body: JSON.parse(init.body as string) as Record<string, unknown>,
        init,
      })
      return Promise.resolve({})
    },
  })
  const context = createContext(globals) as Record<string, unknown>
  context.window = context
  if (options.before !== undefined) runInContext(options.before, context)

  const run = () => {
    try {
      runInContext(TAG_SCRIPT, context)
    } catch (error) {
      errors.push(error)
    }
  }
  run()

  return {
    sent,
    errors,
    storage,
    window: context as { klea?: { conversion?: (campaign?: unknown) => void } },
    /** The conversions sent so far, by campaign. */
    conversions: () =>
      sent.filter((s) => s.body.event === 'conversion').map((s) => s.body.campaign_id),
    /** Runs the tag again in the same page, as a second <script> tag would. */
    loadAgain: run,
    /** Runs a script of the page's own. */
    run: (code: string) => void runInContext(code, context),
    /** A second tag on the same page, for another campaign. */
    loadTag(campaign: string) {
      document.currentScript = new FakeScript(SRC, { 'data-campaign': campaign })
      run()
    },
    /** The page has loaded: a tag from here on was added to it later. */
    finishLoading() {
      document.readyState = 'complete'
    },
    fire(type: string) {
      for (const listener of listeners.get(type) ?? []) listener()
    },
    /** A later page load in the same tab: a new window, the same sessionStorage. */
    next(url: string, referrer: string, more: PageOptions = {}) {
      return page({ ...options, ...more, url, referrer, storage })
    },
  }
}

const values = (over: Record<string, string> = {}) => ({
  referrer: '',
  utm_source: '',
  utm_medium: '',
  utm_campaign: '',
  utm_content: '',
  utm_term: '',
  klea_1: '',
  klea_2: '',
  klea_3: '',
  ...over,
})

describe('the page tag (GET /pages/tag.js)', () => {
  it('is the file the service serves, small and without modules', () => {
    const file = readFileSync(
      new URL('../../src/modules/tracking/assets/tag.js', import.meta.url),
      'utf8',
    )
    expect(TAG_SCRIPT).toBe(file)
    expect(Buffer.byteLength(TAG_SCRIPT)).toBeLessThan(4096)
    expect(TAG_SCRIPT).not.toMatch(/^\s*(import|export)\s/m)
  })

  it('posts one visit with the page URL parameters and the referrer', () => {
    const tab = page({
      url: 'https://shop.example.com/landing?utm_source=Brame&utm_medium=display&utm_campaign=kw47&utm_content=tiles&utm_term=kaffee&klea_1=a&klea_2=b&klea_3=c&gclid=x',
      referrer: 'https://news.example.com/article',
      language: 'de',
    })
    expect(tab.errors).toEqual([])
    expect(tab.sent).toEqual([
      {
        via: 'beacon',
        url: ENDPOINT,
        body: {
          campaign_id: CAMPAIGN,
          event: 'visit',
          language: 'de',
          ...values({
            referrer: 'https://news.example.com/article',
            utm_source: 'Brame',
            utm_medium: 'display',
            utm_campaign: 'kw47',
            utm_content: 'tiles',
            utm_term: 'kaffee',
            klea_1: 'a',
            klea_2: 'b',
            klea_3: 'c',
          }),
        },
      },
    ])
  })

  it('posts a visit without parameters too: every page load counts, as before', () => {
    const tab = page({ url: 'https://shop.example.com/' })
    expect(tab.sent).toHaveLength(1)
    expect(tab.sent[0]?.body).toEqual({
      campaign_id: CAMPAIGN,
      event: 'visit',
      language: '',
      ...values(),
    })
  })

  it('reports a conversion on a later page with the values the visitor arrived with', () => {
    const landing = page({
      url: 'https://shop.example.com/?utm_source=Brame&utm_medium=display',
      referrer: 'https://news.example.com/',
      language: 'fr',
    })
    const form = landing.next('https://shop.example.com/form', 'https://shop.example.com/')
    expect(form.sent[0]?.body).toMatchObject({
      event: 'visit',
      referrer: 'https://shop.example.com/',
      utm_source: '',
    })

    form.window.klea?.conversion?.()
    expect(form.sent[1]).toEqual({
      via: 'beacon',
      url: ENDPOINT,
      body: {
        campaign_id: CAMPAIGN,
        event: 'conversion',
        language: 'fr',
        ...values({
          referrer: 'https://news.example.com/',
          utm_source: 'Brame',
          utm_medium: 'display',
        }),
      },
    })
  })

  it('keeps the landing referrer for a conversion when the visitor came without parameters', () => {
    const landing = page({ url: 'https://shop.example.com/', referrer: 'https://www.google.com/' })
    const form = landing.next('https://shop.example.com/form', 'https://shop.example.com/')
    form.window.klea?.conversion?.()
    expect(form.sent[1]?.body).toEqual({
      campaign_id: CAMPAIGN,
      event: 'conversion',
      language: '',
      ...values({ referrer: 'https://www.google.com/' }),
    })
  })

  it('lets a new click with parameters in the same tab replace what was kept', () => {
    const first = page({ url: 'https://shop.example.com/?utm_source=Newsletter' })
    const second = first.next(
      'https://shop.example.com/?utm_source=Brame',
      'https://news.example.com/',
    )
    second.window.klea?.conversion?.()
    expect(second.sent[1]?.body).toMatchObject({
      event: 'conversion',
      utm_source: 'Brame',
      referrer: 'https://news.example.com/',
    })
  })

  it('stores nothing but the values it sends, and only in sessionStorage', () => {
    const tab = page({ url: 'https://shop.example.com/?utm_source=Brame' })
    expect([...(tab.storage as Map<string, string>).keys()]).toEqual([`klea:${CAMPAIGN}`])
    expect(JSON.parse((tab.storage as Map<string, string>).get(`klea:${CAMPAIGN}`) ?? '')).toEqual(
      values({ utm_source: 'Brame' }),
    )
  })

  it('still counts the visit when sessionStorage is blocked, and converts with this page', () => {
    const tab = page({ url: 'https://shop.example.com/?utm_source=Brame', storage: 'throws' })
    expect(tab.errors).toEqual([])
    expect(tab.sent).toHaveLength(1)
    tab.window.klea?.conversion?.()
    expect(tab.sent[1]?.body).toMatchObject({ event: 'conversion', utm_source: 'Brame' })
  })

  it('falls back to fetch with keepalive when sendBeacon is missing or refuses', () => {
    for (const beacon of ['missing', 'refused', 'throws'] as const) {
      const tab = page({ beacon })
      expect(tab.errors).toEqual([])
      expect(tab.sent).toHaveLength(1)
      expect(tab.sent[0]).toMatchObject({
        via: 'fetch',
        url: ENDPOINT,
        init: {
          method: 'POST',
          keepalive: true,
          mode: 'no-cors',
          credentials: 'omit',
          headers: { 'Content-Type': 'text/plain' },
        },
      })
    }
  })

  it('does nothing without data-campaign, and never throws', () => {
    const tab = page({ campaign: null })
    expect(tab.errors).toEqual([])
    expect(tab.sent).toEqual([])
  })

  it('finds its own tag when the tag manager leaves currentScript unset', () => {
    const tab = page({ noCurrentScript: true })
    expect(tab.sent).toHaveLength(1)
    expect(tab.sent[0]?.url).toBe(ENDPOINT)
  })

  it('waits while the browser only pre-renders the page', () => {
    const tab = page({ prerendering: true })
    expect(tab.sent).toEqual([])
    tab.fire('prerenderingchange')
    expect(tab.sent).toHaveLength(1)
  })

  it('counts a page once when the same tag is on it twice', () => {
    const tab = page()
    tab.loadAgain()
    expect(tab.sent).toHaveLength(1)
  })

  it('converts for every campaign on the page, or only the one named', () => {
    const tab = page()
    tab.loadTag(OTHER)
    expect(tab.sent.map((s) => s.body.campaign_id)).toEqual([CAMPAIGN, OTHER])

    tab.window.klea?.conversion?.(OTHER)
    expect(tab.conversions()).toEqual([OTHER])
    tab.window.klea?.conversion?.()
    expect(tab.conversions()).toEqual([OTHER, CAMPAIGN, OTHER])
    tab.window.klea?.conversion?.('not-on-this-page')
    expect(tab.conversions()).toHaveLength(3)
  })

  it('takes anything but an id as no id: a page may hand klea.conversion to a click listener', () => {
    const tab = page()
    for (const argument of [{ type: 'click' }, null, '', 0]) tab.window.klea?.conversion?.(argument)
    expect(tab.conversions()).toEqual([CAMPAIGN, CAMPAIGN, CAMPAIGN, CAMPAIGN])
  })

  it('leaves the old names alone: nothing on the page is called brame any more', () => {
    const tab = page({ url: 'https://shop.example.com/?brame_1=a' })
    expect(Object.keys(tab.window)).not.toContain('brame')
    expect(tab.sent[0]?.body).toEqual({
      campaign_id: CAMPAIGN,
      event: 'visit',
      language: '',
      ...values(),
    })
  })

  // The tag is async, so a page can report a conversion before it has loaded. The snippet's first
  // line keeps such a call until the tag is there.
  describe('a conversion reported before the tag has loaded', () => {
    it('is sent once the tag is there, after the visit and with its values', () => {
      const tab = page({
        url: 'https://shop.example.com/thanks?utm_source=Newsletter',
        before: `${TAG_STUB}; klea.conversion()`,
      })
      expect(tab.errors).toEqual([])
      expect(tab.sent.map((s) => [s.body.event, s.body.utm_source])).toEqual([
        ['visit', 'Newsletter'],
        ['conversion', 'Newsletter'],
      ])
    })

    it('is sent once, however often the page reports another one after', () => {
      const tab = page({ before: `${TAG_STUB}; klea.conversion()` })
      tab.window.klea?.conversion?.()
      expect(tab.conversions()).toEqual([CAMPAIGN, CAMPAIGN])
      tab.loadAgain()
      expect(tab.conversions()).toHaveLength(2)
    })

    it('reaches every campaign on the page, whichever tag loads last, or only the one named', () => {
      const tab = page({ before: `${TAG_STUB}; klea.conversion(); klea.conversion('${OTHER}')` })
      expect(tab.conversions()).toEqual([CAMPAIGN])
      tab.loadTag(OTHER)
      expect(tab.conversions()).toEqual([CAMPAIGN, OTHER, OTHER])
    })

    it('reaches a second campaign whose tag loads after a conversion the first has sent', () => {
      const tab = page()
      tab.window.klea?.conversion?.()
      tab.loadTag(OTHER)
      expect(tab.conversions()).toEqual([CAMPAIGN, OTHER])
    })

    it('is sent at once when the page handed the function on before the tag was there', () => {
      const tab = page({ before: `${TAG_STUB}; var submitted = klea.conversion` })
      const { submitted } = tab.window as unknown as { submitted: (event: unknown) => void }
      expect(tab.conversions()).toEqual([])
      submitted({ type: 'submit' })
      expect(tab.conversions()).toEqual([CAMPAIGN])
      tab.loadTag(OTHER)
      submitted(OTHER)
      expect(tab.conversions()).toEqual([CAMPAIGN, OTHER, OTHER])
    })

    it('waits for the visit of a page the browser only pre-renders', () => {
      const tab = page({ prerendering: true, before: `${TAG_STUB}; klea.conversion()` })
      tab.window.klea?.conversion?.()
      expect(tab.sent).toEqual([])
      tab.fire('prerenderingchange')
      expect(tab.sent.map((s) => s.body.event)).toEqual(['visit', 'conversion', 'conversion'])
    })

    it('does not trip over a window.klea that is not ours', () => {
      for (const value of ['{}', '{ q: 5 }', '{ conversion: 5 }', 'null', '5', "'x'", 'true']) {
        const before = `window.klea = ${value};`
        const late = page({ before })
        late.window.klea?.conversion?.()
        const early = page({ before: `${before} ${TAG_STUB}; klea.conversion()` })
        for (const tab of [late, early]) {
          expect(tab.errors).toEqual([])
          expect(tab.sent.map((s) => s.body.event)).toEqual(['visit', 'conversion'])
        }
      }
    })

    it('leaves what the page keeps in its own window.klea', () => {
      const tab = page({
        before: `window.klea = { theme: 'dark' }; ${TAG_STUB}; klea.conversion()`,
      })
      expect(tab.conversions()).toEqual([CAMPAIGN])
      expect(tab.window.klea).toMatchObject({ theme: 'dark' })
    })

    it('counts on a page with an element of the id "klea", and leaves the element alone', () => {
      const element = Object.freeze({ nodeType: 1, id: 'klea' })
      const early = page({ element, before: `${TAG_STUB}; klea.conversion()` })
      const withoutStub = page({ element })
      withoutStub.window.klea?.conversion?.()
      for (const tab of [early, withoutStub]) {
        expect(tab.errors).toEqual([])
        expect(tab.sent.map((s) => s.body.event)).toEqual(['visit', 'conversion'])
        expect(tab.window.klea).not.toBe(element)
      }
    })

    it('loses and repeats nothing when the snippet is on the page twice', () => {
      const tab = page({ before: `${TAG_STUB}; klea.conversion(); ${TAG_STUB}; klea.conversion()` })
      expect(tab.conversions()).toEqual([CAMPAIGN, CAMPAIGN])
      tab.run(TAG_STUB)
      tab.window.klea?.conversion?.()
      expect(tab.conversions()).toEqual([CAMPAIGN, CAMPAIGN, CAMPAIGN])
    })
  })

  // A single-page app keeps one window for every page it shows, and adds a campaign's tag when it
  // shows that campaign's page: what was converted before is not that campaign's.
  describe('a tag added after the page has loaded', () => {
    it('is not credited with the conversions another campaign has sent', () => {
      const tab = page({ before: `${TAG_STUB}; klea.conversion()` })
      tab.window.klea?.conversion?.()
      tab.finishLoading()
      tab.loadTag(OTHER)
      expect(tab.sent.map((s) => [s.body.event, s.body.campaign_id])).toEqual([
        ['visit', CAMPAIGN],
        ['conversion', CAMPAIGN],
        ['conversion', CAMPAIGN],
        ['visit', OTHER],
      ])
    })

    it('counts every conversion from then on', () => {
      const tab = page()
      tab.window.klea?.conversion?.()
      tab.finishLoading()
      tab.loadTag(OTHER)
      tab.window.klea?.conversion?.(OTHER)
      expect(tab.conversions()).toEqual([CAMPAIGN, OTHER])
      tab.window.klea?.conversion?.()
      expect(tab.conversions()).toEqual([CAMPAIGN, OTHER, CAMPAIGN, OTHER])
    })

    it('still gets a conversion that names its campaign', () => {
      const tab = page()
      tab.finishLoading()
      tab.window.klea?.conversion?.()
      tab.window.klea?.conversion?.(OTHER)
      tab.loadTag(OTHER)
      expect(tab.conversions()).toEqual([CAMPAIGN, OTHER])
    })

    it('still gets a conversion no tag has sent: a tag manager may add the only one late', () => {
      const tab = page({ loaded: true, before: `${TAG_STUB}; klea.conversion()` })
      expect(tab.sent.map((s) => s.body.event)).toEqual(['visit', 'conversion'])
    })
  })

  it('never lets an error reach the page, even when sending throws', () => {
    const tab = page({ beacon: 'throws' })
    const broken = tab.window as { fetch?: unknown }
    broken.fetch = () => {
      throw new Error('blocked by an extension')
    }
    expect(() => tab.window.klea?.conversion?.()).not.toThrow()
  })
})
