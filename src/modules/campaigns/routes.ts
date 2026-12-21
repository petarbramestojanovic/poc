import type { FastifyPluginAsync } from 'fastify'
import { z } from 'zod'
import { CampaignNotFoundError } from './errors.ts'
import { externalRefSchema } from '../../core/external-ref.ts'
import { INDUSTRY_SOURCES } from '../industries/map.ts'
import { CLIENT_TYPES, type SourceSetup } from './input.ts'
import { PLATFORM_PRESETS, type PresetPlatform } from './presets.ts'
import * as repo from './repo.ts'
import {
  PLATFORM_OUTCOMES,
  describeExternalIds,
  removePlatform,
  setPlatformIds,
  type CampaignDeps,
  type ExternalIdView,
} from './service.ts'

// /campaigns, registered inside its own admin scope, so the bearer check runs first. Companies are
// created only by the Salesforce webhook (POST /inbound/salesforce/opportunities), and so is every
// campaign but the custom ones (`isCustom`), which the frontend makes through Supabase (migration
// 0030). Their own fields belong to whoever made them: a person reads them here and sets two things:
// each platform's ids, here, through the same presets the setup service has always used, and the
// campaign's industry (PUT /campaigns/:id/industry, src/modules/industries/routes.ts).
//
// PUT /campaigns/:id/platforms/:platform is the whole id list for that platform. Adding ids and
// renaming them (their labels) always works; changing or dropping an id answers 409
// platform_has_data once that platform has written analytics for the campaign. DELETE takes the
// platform off under the same rule. A custom campaign takes no platform: 409 custom_campaign.

const externalRefResponse = externalRefSchema.nullable()

const campaignResponse = z.object({
  id: z.guid(),
  companyId: z.guid(),
  name: z.string(),
  primarySource: z.string(),
  timezone: z.string(),
  languages: z.array(z.string()),
  startsOn: z.iso.date().nullable(),
  endsOn: z.iso.date().nullable(),
  status: z.enum(['draft', 'active', 'archived']),
  price: z.object({ value: z.number(), currency: z.string() }).nullable(),
  amount: z.object({ value: z.number(), currency: z.string() }).nullable(),
  dealType: z.string().nullable(),
  country: z.string().nullable(),
  creativeTypes: z.array(z.string()),
  ownerName: z.string().nullable(),
  manager: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
  externalModifiedAt: z.iso.datetime().nullable(),
  /** One of GET /industries, or null until classified; industrySource says who set it. */
  industry: z.string().nullable(),
  industrySource: z.enum(INDUSTRY_SOURCES).nullable(),
  /** The client the campaign is for (a company, GET /companies); null until the CRM says who. */
  clientCompanyId: z.guid().nullable(),
  clientType: z.enum(CLIENT_TYPES).nullable(),
  /** Made by hand for tracking pages: no CRM record, no platform ids. */
  isCustom: z.boolean(),
  externalRef: externalRefResponse,
  createdAt: z.date(),
  updatedAt: z.date(),
})

const linkSummary = z.object({
  id: z.guid(),
  source: z.string(),
  language: z.string(),
  enabled: z.boolean(),
  entities: z.number(),
})

const linkDetail = linkSummary.extend({
  config: z.record(z.string(), z.unknown()),
  entities: z.array(
    z.object({
      level: z.string(),
      externalId: z.string(),
      role: z.string().nullable(),
      label: z.string().nullable(),
      campaignTag: z.string(),
      creativeId: z.guid().nullable(),
    }),
  ),
})

/** A creative of the campaign: ours, the thing each platform's creative ids point at. */
const creativeSummary = z.object({
  id: z.guid(),
  tag: z.string(),
  type: z.string().nullable(),
  name: z.string(),
  createdAt: z.iso.datetime({ offset: true }),
})

// --- /campaigns -----------------------------------------------------------------------------

const campaignParams = z.object({ id: z.guid() })
/** `companyId` narrows to the campaigns billed to a company, `clientId` to a client's. */
const listQuery = z.strictObject({ companyId: z.guid().optional(), clientId: z.guid().optional() })
const platformQuery = z.strictObject({ language: z.string().trim().max(16).default('') })
/**
 * An id another platform must be told for this campaign (connector capability
 * `deriveExternalIds`): what a person hands ATK today. `linked` = the campaign has it already.
 */
const externalIdView = z.object({
  source: z.string(),
  level: z.enum(['campaign', 'creative']),
  creativeId: z.guid().nullable(),
  externalId: z.string(),
  linked: z.boolean(),
})

const detailResponse = campaignResponse.extend({
  companyName: z.string(),
  clientName: z.string().nullable(),
  creatives: z.array(creativeSummary),
  links: z.array(linkDetail),
  externalIds: z.array(externalIdView),
})
const changeResponse = z.object({
  outcome: z.enum(PLATFORM_OUTCOMES),
  campaign: detailResponse,
})

async function detail(
  deps: CampaignDeps,
  id: string,
): Promise<repo.CampaignDetail & { externalIds: ExternalIdView[] }> {
  const campaign = await repo.getCampaign(deps.db, id)
  if (!campaign) throw new CampaignNotFoundError(`campaign ${id} does not exist`)
  return { ...campaign, externalIds: await describeExternalIds(deps, campaign) }
}

export const campaignRoutes: FastifyPluginAsync<{ deps: CampaignDeps }> = async (app, { deps }) => {
  app.get<{ Querystring: z.infer<typeof listQuery> }>(
    '/',
    {
      schema: {
        querystring: listQuery,
        response: {
          200: z.array(
            campaignResponse.extend({
              companyName: z.string(),
              clientName: z.string().nullable(),
              links: z.array(linkSummary),
            }),
          ),
        },
      },
    },
    async (request) => repo.listCampaigns(deps.db, request.query),
  )

  app.get<{ Params: z.infer<typeof campaignParams> }>(
    '/:id',
    { schema: { params: campaignParams, response: { 200: detailResponse } } },
    async (request) => detail(deps, request.params.id),
  )

  for (const platform of Object.keys(PLATFORM_PRESETS) as PresetPlatform[]) {
    const preset = PLATFORM_PRESETS[platform]

    app.put<{ Params: z.infer<typeof campaignParams>; Body: z.infer<typeof preset.schema> }>(
      `/:id/platforms/${platform}`,
      {
        schema: { params: campaignParams, body: preset.schema, response: { 200: changeResponse } },
      },
      async (request) => {
        // Each preset's toSetup takes its own schema's output; the loop cannot see the pairing.
        const toSetup = preset.toSetup as (input: typeof request.body) => SourceSetup
        const { outcome } = await setPlatformIds(deps, request.params.id, toSetup(request.body))
        return { outcome, campaign: await detail(deps, request.params.id) }
      },
    )

    app.delete<{
      Params: z.infer<typeof campaignParams>
      Querystring: z.infer<typeof platformQuery>
    }>(
      `/:id/platforms/${platform}`,
      {
        schema: {
          params: campaignParams,
          querystring: platformQuery,
          response: { 200: detailResponse },
        },
      },
      async (request) => {
        await removePlatform(deps, request.params.id, platform, request.query.language)
        return detail(deps, request.params.id)
      },
    )
  }
}
