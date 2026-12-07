import { describe, expect, it } from 'vitest'
import { NexdContractError } from '../../../src/modules/sync/connectors/nexd/errors.ts'
import {
  mapNexdRows,
  performanceDate,
  type NexdDay,
} from '../../../src/modules/sync/connectors/nexd/mapper.ts'
import { nexdResponse } from '../../../src/modules/sync/connectors/nexd/schema.ts'
import type { CanonicalDailyRow } from '../../../src/modules/sync/types.ts'
import { EVENT_MAP, KNOWN_TOTALS, loadFixture } from './helpers.ts'

function fixtureDays(): NexdDay[] {
  const { analytics } = nexdResponse.parse(loadFixture()).result
  return analytics.performance.map((performance) => {
    const date = performanceDate(performance)
    return { date, performance, events: analytics.eventsList?.[date] ?? [] }
  })
}

const sum = (rows: CanonicalDailyRow[], pick: (r: CanonicalDailyRow) => number | undefined) =>
  rows.reduce((acc, r) => acc + (pick(r) ?? 0), 0)

describe('NEXD mapper', () => {
  const rows = mapNexdRows({
    language: 'de',
    campaignTag: 'nx_1',
    eventMap: EVENT_MAP,
    days: fixtureDays(),
  })

  it('reproduces the known sample totals', () => {
    expect(rows).toHaveLength(7)
    expect(sum(rows, (r) => r.metrics.impressions)).toBe(KNOWN_TOTALS.impressions)
    expect(sum(rows, (r) => r.metrics.in_view)).toBe(KNOWN_TOTALS.in_view)
    expect(sum(rows, (r) => r.metrics.game_started)).toBe(KNOWN_TOTALS.game_started)
    expect(sum(rows, (r) => r.metrics.interactions)).toBe(KNOWN_TOTALS.interactions)
    expect(sum(rows, (r) => r.metrics.hovered)).toBe(KNOWN_TOTALS.hovered)
  })

  it('stamps language, campaign tag and date, and keeps dwell as a per-day average', () => {
    expect(rows[0]).toMatchObject({ date: '2026-08-31', language: 'de', campaignTag: 'nx_1' })
    expect(rows[0]?.metrics.dwell_avg_ms).toBe(21_000)
    expect(rows.map((r) => r.date)).toEqual([
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
      '2026-09-04',
      '2026-09-05',
      '2026-09-06',
    ])
  })

  it('omits metrics NEXD does not measure instead of writing zero', () => {
    for (const row of rows) {
      expect(row.metrics).not.toHaveProperty('game_finished')
      expect(row.metrics).not.toHaveProperty('unique_impressions_reported')
      expect(row.metrics).not.toHaveProperty('dwell_time')
    }
  })

  it('routes events through the event map into pages, CTAs and unmapped', () => {
    expect(sum(rows, (r) => r.pageViews.find((p) => p.pageId === 'main')?.count)).toBe(
      KNOWN_TOTALS.game_started,
    )
    expect(sum(rows, (r) => r.pageViews.find((p) => p.pageId === 'result')?.count)).toBe(2_140)
    expect(sum(rows, (r) => r.ctaClicks.find((c) => c.ctaId === 'clickthrough')?.count)).toBe(860)
    expect(sum(rows, (r) => r.unmapped.get('Sound on'))).toBe(350)
    expect([...(rows[0]?.unmapped.keys() ?? [])]).toEqual(['Sound on'])
  })

  it('keeps vendor event names as Map keys, so a name like __proto__ cannot touch a prototype', () => {
    const [row] = mapNexdRows({
      language: '',
      campaignTag: '',
      eventMap: [],
      days: [
        {
          date: '2026-09-01',
          performance: {
            impressions: 1,
            viewable: { value: 1 },
            engagement: { value: 1 },
            dwell: 1,
          },
          events: [{ action: { original: '__proto__' }, count: 3 }],
        },
      ],
    })
    expect(row?.unmapped.get('__proto__')).toBe(3)
    expect(Object.getPrototypeOf(row?.unmapped)).toBe(Map.prototype)
  })

  it("lets the link's event map override built-ins and honours ignore", () => {
    const custom = mapNexdRows({
      language: '',
      campaignTag: '',
      eventMap: [
        { eventName: 'Unique [Hover]', targetKind: 'ignore', targetId: null },
        { eventName: 'Sound on', targetKind: 'metric', targetId: 'game_finished' },
      ],
      days: fixtureDays().slice(0, 1),
    })
    expect(custom[0]?.metrics.hovered).toBeUndefined()
    expect(custom[0]?.metrics.game_finished).toBe(50)
    expect(custom[0]?.unmapped).toEqual(
      new Map([
        ['Page seen [Main]', 700],
        ['Page seen [Result]', 300],
        ['CTR [global]', 120],
      ]),
    )
  })

  describe("with the link's click CTA (nexdLinkConfig.clickthrough_cta_id)", () => {
    const base = {
      impressions: 1000,
      viewable: { value: 800 },
      engagement: { value: 90 },
      dwell: 1,
    }
    const event = (name: string, count: number) => ({ action: { original: name }, count })
    const map = (days: NexdDay[], eventMap = EVENT_MAP) =>
      mapNexdRows({
        language: 'de',
        campaignTag: 'nx_1',
        eventMap,
        clickthroughCtaId: 'clickthrough',
        days,
      })

    it("adds the day's click-out events up, whatever the creative called its buttons", () => {
      const [row] = map([
        {
          date: '2026-11-03',
          performance: { ...base, ctr: { value: 500 } },
          events: [
            event('user-clicktag [cta-card-1]', 300),
            event('user-clicktag [cta-card-2]', 150),
            event('user-clicktag [cta-final]', 30),
            event('user-clicktag', 1),
            event('Sound on', 9),
          ],
        },
      ])
      // One entry on the link's CTA: 481, the events' sum, not the 500 NEXD counts for the day.
      expect(row?.ctaClicks).toEqual([{ ctaId: 'clickthrough', count: 481 }])
      // They are known, not strangers: only the event nobody mapped is queued.
      expect(row?.unmapped).toEqual(new Map([['Sound on', 9]]))
    })

    it("never counts NEXD's own click events beside them, though the event map sends CTR [global] to the same CTA", () => {
      // The fixture's week: 860 clicks as NEXD counts them, in ctr.value and as CTR [global].
      const days = fixtureDays().map((day, index) => ({
        ...day,
        events: [...day.events, event('user-clicktag [cta]', 100 + index)],
      }))
      const rows = map(days)
      expect(rows.map((r) => r.ctaClicks)).toEqual(
        days.map((_day, index) => [{ ctaId: 'clickthrough', count: 100 + index }]),
      )
      // Everything else of the day is untouched.
      expect(sum(rows, (r) => r.metrics.impressions)).toBe(KNOWN_TOTALS.impressions)
      expect(sum(rows, (r) => r.metrics.interactions)).toBe(KNOWN_TOTALS.interactions)
      expect(sum(rows, (r) => r.pageViews.find((p) => p.pageId === 'main')?.count)).toBe(
        KNOWN_TOTALS.game_started,
      )
      expect(sum(rows, (r) => r.unmapped.get('Sound on'))).toBe(350)
      expect(rows.every((r) => !r.unmapped.has('CTR [global]'))).toBe(true)
    })

    it('never writes a click event to a second CTA either: a read adds every CTA of the campaign up', () => {
      const [row] = map(
        [
          {
            date: '2026-11-03',
            performance: base,
            events: [
              event('user-clicktag [cta]', 40),
              event('CTR [item1]', 300),
              event('CTR', 2),
              event('Shop opened', 7),
            ],
          },
        ],
        [
          { eventName: 'user-clicktag [cta]', targetKind: 'cta_click', targetId: 'cta_shop' },
          { eventName: 'CTR [item1]', targetKind: 'cta_click', targetId: 'cta_shop' },
          { eventName: 'Shop opened', targetKind: 'cta_click', targetId: 'cta_shop' },
        ],
      )
      expect(row?.ctaClicks).toEqual([
        { ctaId: 'clickthrough', count: 40 },
        { ctaId: 'cta_shop', count: 7 },
      ])
      expect(row?.unmapped.size).toBe(0)
    })

    it("has no click row for a day without a click-out event, whatever NEXD's own number says", () => {
      const rows = map([
        {
          date: '2026-11-03',
          performance: { ...base, ctr: { value: 12 } },
          events: [event('CTR [global]', 12)],
        },
        { date: '2026-11-04', performance: { ...base, ctr: { value: 0 } }, events: [] },
        {
          date: '2026-11-05',
          performance: base,
          events: [event('user-clicktag [cta]', 0)],
        },
      ])
      // Absent is not zero: a creative that sends no such event says nothing about clicks.
      expect(rows[0]?.ctaClicks).toEqual([])
      expect(rows[0]?.unmapped.size).toBe(0)
      expect(rows[1]?.ctaClicks).toEqual([])
      // An event that came with a count of 0 is a 0.
      expect(rows[2]?.ctaClicks).toEqual([{ ctaId: 'clickthrough', count: 0 }])
    })

    it('only takes events that begin with user-clicktag: another button event is an event like any other', () => {
      const [row] = map([
        {
          date: '2026-11-03',
          performance: base,
          events: [
            event('user-interaction [cta]', 9),
            event('user-click [cta]', 4),
            event('User-clicktag [cta]', 2),
            event('my user-clicktag [cta]', 1),
            event('CTRL panel [open]', 3),
          ],
        },
      ])
      expect(row?.ctaClicks).toEqual([])
      expect(row?.unmapped).toEqual(
        new Map([
          ['user-interaction [cta]', 9],
          ['user-click [cta]', 4],
          ['User-clicktag [cta]', 2],
          ['my user-clicktag [cta]', 1],
          ['CTRL panel [open]', 3],
        ]),
      )
    })

    it('leaves a link without one exactly as it was: clicks from the event map, the rest queued', () => {
      const [row] = mapNexdRows({
        language: 'de',
        campaignTag: 'nx_1',
        eventMap: EVENT_MAP,
        days: [
          {
            date: '2026-11-03',
            performance: { ...base, ctr: { value: 500 } },
            events: [
              event('CTR [global]', 3),
              event('CTR [item1]', 300),
              event('user-clicktag [cta]', 290),
            ],
          },
        ],
      })
      expect(row?.ctaClicks).toEqual([{ ctaId: 'clickthrough', count: 3 }])
      expect(row?.unmapped).toEqual(
        new Map([
          ['CTR [item1]', 300],
          ['user-clicktag [cta]', 290],
        ]),
      )
    })
  })

  it('accepts the documented `dt` timestamp as well as `date`, in the source day zone', () => {
    const base = { impressions: 1, viewable: { value: 1 }, engagement: { value: 1 }, dwell: 1 }
    expect(performanceDate({ ...base, date: '2026-09-01' })).toBe('2026-09-01')
    expect(performanceDate({ ...base, dt: Date.UTC(2026, 8, 1, 12) / 1000 })).toBe('2026-09-01')
    expect(performanceDate({ ...base, dt: '2026-09-01T00:00:00Z' })).toBe('2026-09-01')
    const lateUtc = Date.UTC(2026, 7, 31, 22, 30) / 1000
    expect(performanceDate({ ...base, dt: lateUtc })).toBe('2026-08-31')
    expect(performanceDate({ ...base, dt: lateUtc }, 'Europe/Zurich')).toBe('2026-09-01')
    expect(() => performanceDate(base)).toThrow('neither')
  })

  it('rejects an impossible calendar date as a contract error', () => {
    const base = { impressions: 1, viewable: { value: 1 }, engagement: { value: 1 }, dwell: 1 }
    expect(() => performanceDate({ ...base, date: '2026-02-31' })).toThrow(NexdContractError)
  })
})
