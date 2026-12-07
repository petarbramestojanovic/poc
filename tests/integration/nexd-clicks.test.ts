import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Db } from '../../src/core/db.ts'
import type { DateWindow } from '../../src/core/dates.ts'
import { createLimiter } from '../../src/core/limiter.ts'
import { createLogger } from '../../src/core/log.ts'
import { campaignSetupSchema } from '../../src/modules/campaigns/input.ts'
import { PLATFORM_PRESETS } from '../../src/modules/campaigns/presets.ts'
import {
  setPlatformIds,
  setUpCampaign,
  type CampaignDeps,
} from '../../src/modules/campaigns/service.ts'
import { createNexdConnector } from '../../src/modules/sync/connectors/nexd/connector.ts'
import { createZeusConnector } from '../../src/modules/sync/connectors/zeus/connector.ts'
import { runSync, SYNC_MAX_CONNECTIONS, type SyncDeps } from '../../src/modules/sync/engine.ts'
import { createRegistry } from '../../src/modules/sync/registry.ts'
import { at } from '../helpers.ts'
import { fakeHttp, syntheticResponse } from '../unit/nexd/helpers.ts'

// NEXD clicks from the preset to the stored row, against the real schema: the link's config names
// the click CTA, the connector writes the creative's click-out events (`user-clicktag …`) to it,
// and migration 0026 gives a link from before the same. Every row this file writes hangs off a company named 'IT NexdClicks …'
// and uses platform ids starting with 'it-nxclk-', which no other test file touches.

const WINDOW: DateWindow = { from: '2026-09-01', to: '2026-09-03' }
/** The creative's two buttons a day: 4 + 3. */
const CLICK_OUTS_PER_DAY = 7
/** What NEXD itself counts for the same day; it differs on purpose, and is never stored. */
const NEXD_CLICKS_PER_DAY = 9

/** The two statements of the migration, as they are in the file. */
const MIGRATION_0026 = readFileSync(
  new URL('../../supabase/migrations/0026_nexd_click_cta.sql', import.meta.url),
  'utf8',
)
  .split('\n')
  .filter((line) => !line.startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0)

/**
 * A creative of ours as staging has them: two buttons that open the landing page, each with its
 * own `user-clicktag` name, NEXD's count of the same click-outs beside them (`ctr.value` and its
 * `CTR` events), and an event of the creative's own that nobody mapped.
 */
function creativeResponse(window: DateWindow) {
  const response = syntheticResponse(window, true, { nexd: NEXD_CLICKS_PER_DAY })
  const item = (name: string, count: number) => ({ action: { original: name }, count })
  const lists = response.result.analytics.eventsList as Record<string, unknown[]>
  for (const events of Object.values(lists)) {
    events.push(
      item('user-clicktag [cta-card-1]', 4),
      item('user-clicktag [cta-card-2]', 3),
      item('CTR [global]', 8),
      item('CTR [item1]', 1),
      item('user-interaction [answer_1_clicked]', 5),
    )
  }
  return response
}

describe('NEXD clicks', () => {
  let db: Db
  let campaigns: CampaignDeps
  let sync: SyncDeps

  const cleanup = async () => {
    await db.query(
      `DELETE FROM app.campaign WHERE company_id IN (SELECT id FROM app.company WHERE name LIKE 'IT NexdClicks%')`,
    )
    await db.query(`DELETE FROM app.company WHERE name LIKE 'IT NexdClicks%'`)
  }

  beforeAll(async () => {
    db = createDb(process.env.DATABASE_URL ?? '', { max: 6, ssl: 'disable' })
    const registry = createRegistry([
      createNexdConnector({ baseUrl: 'https://nexd.test' }),
      createZeusConnector({ baseUrl: 'https://zeus.test' }),
    ])
    const log = createLogger('silent')
    campaigns = { db, registry, log }
    sync = {
      db,
      registry,
      http: fakeHttp((req, window) =>
        // A NEXD template: clicks as NEXD counts them, and no click-out event of ours.
        req.url.includes('it-nxclk-template')
          ? syntheticResponse(window, true, { nexd: NEXD_CLICKS_PER_DAY })
          : creativeResponse(window),
      ),
      log,
      limiter: createLimiter(SYNC_MAX_CONNECTIONS),
      env: { NEXD_API_KEY: 'scripted-key' },
    }
    await cleanup()
  })
  afterEach(cleanup)
  afterAll(async () => {
    await cleanup()
    await db.close()
  })

  /** A campaign whose only platform is NEXD, one creative, set up the way a person does it. */
  async function nexdCampaign(name: string, liveId = `it-nxclk-${name.toLowerCase()}`) {
    const created = await setUpCampaign(
      campaigns,
      campaignSetupSchema.parse({
        company: { name: `IT NexdClicks ${name}` },
        name: `IT NexdClicks ${name}`,
        startsOn: '2026-09-01',
        endsOn: '2026-09-30',
        sources: [],
      }),
    )
    const change = await setPlatformIds(
      campaigns,
      created.campaign.id,
      PLATFORM_PRESETS.nexd.toSetup(
        PLATFORM_PRESETS.nexd.schema.parse({
          creatives: [{ liveId, label: 'Tiles V1' }],
        }),
      ),
    )
    expect(change.outcome).toBe('created')
    const [link] = await db.query<{ id: string; config: unknown }>(
      `SELECT id, config FROM external.campaign_link WHERE campaign_id = $1 AND source_id = 'nexd'`,
      [created.campaign.id],
    )
    return { campaignId: created.campaign.id, link: at([link]) as { id: string; config: unknown } }
  }

  const clicks = (campaignId: string) =>
    db.query<{ source: string; cta_id: string; events_date: string; cta_counter: string }>(
      `SELECT source, cta_id, events_date::text AS events_date, cta_counter::text AS cta_counter
         FROM analytics.cta_clicks WHERE campaign_id = $1 ORDER BY events_date`,
      [campaignId],
    )
  const ctas = (campaignId: string) =>
    db.query<{ cta_id: string; name: string; is_internal_event: boolean }>(
      'SELECT cta_id, name, is_internal_event FROM analytics.cta WHERE campaign_id = $1 ORDER BY cta_id',
      [campaignId],
    )
  const unmapped = async (linkId: string) =>
    (
      await db.query<{ event_name: string }>(
        'SELECT event_name FROM external.unmapped_event WHERE link_id = $1 ORDER BY event_name',
        [linkId],
      )
    ).map((row) => row.event_name)
  // 'backfill', as the days of a link are pulled again: a manual run has a cooldown per link.
  const run = (linkId: string) => runSync(sync, { linkId, window: WINDOW, trigger: 'backfill' })

  it("stores a new link's clicks: the day's click-out events added up, on the CTA the preset defined", async () => {
    const { campaignId, link } = await nexdCampaign('Fresh')

    expect(link.config).toEqual({ clickthrough_cta_id: 'clickthrough' })
    // The CTA is a click, not an internal event: reads add up the CTAs that are not.
    expect(await ctas(campaignId)).toEqual([
      { cta_id: 'clickthrough', name: 'Click-out', is_internal_event: false },
    ])

    await run(link.id)

    expect(await clicks(campaignId)).toEqual(
      ['2026-09-01', '2026-09-02', '2026-09-03'].map((day) => ({
        source: 'nexd',
        cta_id: 'clickthrough',
        events_date: day,
        cta_counter: String(CLICK_OUTS_PER_DAY),
      })),
    )
    // The click-out events are known and NEXD's click events count the same clicks: neither is a
    // stranger. The creative's own event is.
    expect(await unmapped(link.id)).toEqual(['user-interaction [answer_1_clicked]'])
  })

  it('stores no click for a creative that sends no click-out event, and says so on the run', async () => {
    const { campaignId, link } = await nexdCampaign('Template', 'it-nxclk-template')

    const outcome = await run(link.id)

    // Not NEXD's own number and not a 0: the creative says nothing we count as a click.
    expect(await clicks(campaignId)).toEqual([])
    expect(outcome.warnings).toEqual([
      '1 creative(s) with clicks on NEXD sent no user-clicktag event in 2026-09-01..2026-09-03, ' +
        'so no click is stored for them: live_id it-nxclk-template (27)',
    ])
    // The warning is on the run record, where the console shows it; the days are written as ever.
    const [stored] = await db.query<{ status: string; warnings: string[]; days_written: number }>(
      'SELECT status, warnings, days_written FROM external.sync_run WHERE link_id = $1',
      [link.id],
    )
    expect(stored).toMatchObject({ status: 'succeeded', warnings: outcome.warnings })
    expect(stored?.days_written).toBe(3)
  })

  it('takes another creative on a link that has data: the preset asks for the config the link has', async () => {
    const { campaignId, link } = await nexdCampaign('Grows')
    await run(link.id)

    // With data, a PUT whose config differed from the stored one would be 409 platform_has_data.
    const change = await setPlatformIds(
      campaigns,
      campaignId,
      PLATFORM_PRESETS.nexd.toSetup(
        PLATFORM_PRESETS.nexd.schema.parse({
          creatives: [
            { liveId: 'it-nxclk-grows', label: 'Tiles V1' },
            { liveId: 'it-nxclk-grows-2', label: 'Tiles V2' },
          ],
        }),
      ),
    )
    expect(change.outcome).toBe('added')
  })

  describe('a link from before migration 0026', () => {
    /** As every NEXD link was stored until then: no config, and no CTA unless Zeus brought one. */
    async function oldLink(name: string) {
      const made = await nexdCampaign(name)
      await db.query(`UPDATE external.campaign_link SET config = '{}' WHERE id = $1`, [
        made.link.id,
      ])
      await db.query('DELETE FROM analytics.cta WHERE campaign_id = $1', [made.campaignId])
      return made
    }
    const migrate = async () => {
      for (const statement of MIGRATION_0026) await db.query(statement)
    }
    const configOf = async (linkId: string) =>
      at(
        await db.query<{ config: unknown }>(
          'SELECT config FROM external.campaign_link WHERE id = $1',
          [linkId],
        ),
      ).config

    it('stores no clicks and queues its click events, as it always did', async () => {
      const { campaignId, link } = await oldLink('Old')
      await run(link.id)
      expect(await clicks(campaignId)).toEqual([])
      expect(await unmapped(link.id)).toEqual([
        'CTR [global]',
        'CTR [item1]',
        'user-clicktag [cta-card-1]',
        'user-clicktag [cta-card-2]',
        'user-interaction [answer_1_clicked]',
      ])
    })

    it('gets the CTA and the config key from the migration, and its clicks with the next sync of those days', async () => {
      const { campaignId, link } = await oldLink('Migrated')
      await run(link.id)
      expect(await clicks(campaignId)).toEqual([])

      await migrate()

      expect(await configOf(link.id)).toEqual({ clickthrough_cta_id: 'clickthrough' })
      expect(await ctas(campaignId)).toEqual([
        { cta_id: 'clickthrough', name: 'Click-out', is_internal_event: false },
      ])
      // The migration writes no analytics row: the stored days change when they are synced again.
      expect(await clicks(campaignId)).toEqual([])

      await run(link.id)
      expect((await clicks(campaignId)).map((row) => row.cta_counter)).toEqual(['7', '7', '7'])
    })

    it('keeps what is already there: a CTA of that id as it is named, a config that names another CTA, a Zeus link', async () => {
      const kept = await oldLink('Kept')
      await db.query(
        `INSERT INTO analytics.cta (campaign_id, cta_id, name, url, sort_order)
         VALUES ($1, 'clickthrough', 'Zum Shop', 'https://example.com/shop', 3), ($1, 'cta_shop', 'Shop', NULL, 4)`,
        [kept.campaignId],
      )
      await db.query(
        `UPDATE external.campaign_link SET config = '{"clickthrough_cta_id": "cta_shop"}' WHERE id = $1`,
        [kept.link.id],
      )
      const zeus = await setPlatformIds(
        campaigns,
        kept.campaignId,
        PLATFORM_PRESETS.zeus.toSetup(
          PLATFORM_PRESETS.zeus.schema.parse({
            campaignId: 'it-nxclk-zeus-1',
            idType: 'internal_id',
          }),
        ),
      )
      const zeusLink = at(
        await db.query<{ id: string; config: unknown }>(
          `SELECT id, config FROM external.campaign_link WHERE campaign_id = $1 AND source_id = 'zeus'`,
          [zeus.campaign.id],
        ),
      )

      await migrate()
      await migrate() // a second run finds nothing left to do

      expect(await configOf(kept.link.id)).toEqual({ clickthrough_cta_id: 'cta_shop' })
      expect(await configOf(zeusLink.id)).toEqual(zeusLink.config)
      expect(
        await db.query(
          'SELECT cta_id, name, url, sort_order FROM analytics.cta WHERE campaign_id = $1 ORDER BY cta_id',
          [kept.campaignId],
        ),
      ).toEqual([
        {
          cta_id: 'clickthrough',
          name: 'Zum Shop',
          url: 'https://example.com/shop',
          sort_order: 3,
        },
        { cta_id: 'cta_shop', name: 'Shop', url: null, sort_order: 4 },
      ])
    })

    it('leaves a campaign without a NEXD link alone', async () => {
      const created = await setUpCampaign(
        campaigns,
        campaignSetupSchema.parse({
          company: { name: 'IT NexdClicks Bare' },
          name: 'IT NexdClicks Bare',
          startsOn: '2026-09-01',
          endsOn: '2026-09-30',
          sources: [],
        }),
      )
      await migrate()
      expect(await ctas(created.campaign.id)).toEqual([])
    })
  })
})
