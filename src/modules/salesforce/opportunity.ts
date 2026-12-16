import { z } from 'zod'
import {
  CLIENT_TYPES,
  amountSchema,
  campaignSetupSchema,
  creativeTypesSchema,
  dealTextSchema,
  dealTimestampSchema,
  priceSchema,
  type Amount,
  type CampaignSetup,
  type Price,
} from '../campaigns/input.ts'

// Salesforce's webhook of "Opportunity (BMS)" records, as Salesforce itself posts them to
// POST /inbound/salesforce/opportunities (its REST JSON: API field names, an `attributes` block),
// and how one record becomes a CampaignSetup. Pure: no I/O. Salesforce's field names stop at this
// file. The fields it sends are those of the tab '2.11.2026' of "All Opportunities - BMS", with the
// names of the account, the owner and the manager behind their relationships (relatedName), and
// since 2026-12 the three that say who the client is (clientFields).
//
// A record arrives whenever the opportunity is committed or changed. Only campaigns starting on or
// after INGEST_FROM are taken in; the rest are skipped. One that never arrives again
// means nothing, so a push only ever creates or updates. Of a record, only the fields in
// recordSchema, dealFields and clientFields are read; the rest (Description, StageName,
// Probability …) is ignored and never stored.

/** externalRef.system of the campaigns and companies this webhook creates. */
export const REF_SYSTEM = 'salesforce'

/**
 * Records in one delivery: Salesforce hands a trigger at most 200 at a time. Each one is about
 * 10 KB when the sender sends every field, so the route's body limit is 4 MiB.
 */
export const MAX_RECORDS = 200

/**
 * One Opportunity or a list of them. Records are checked one by one, in toCampaignSetup, so one
 * bad record never refuses the others.
 */
export const opportunityDeliverySchema = z.union([
  z.array(z.unknown()).max(MAX_RECORDS),
  z.looseObject({}),
])
export type OpportunityDelivery = z.infer<typeof opportunityDeliverySchema>

/** The records of a delivery, in the order they came. */
export const recordsOf = (delivery: OpportunityDelivery): unknown[] =>
  Array.isArray(delivery) ? delivery : [delivery]

/**
 * An 18-character Salesforce id with its key prefix (006 an opportunity, 001 an account). Never
 * the 15-character form: the same record under two spellings would become two campaigns.
 */
const salesforceId = (prefix: string, what: string) =>
  z
    .string()
    .trim()
    .regex(new RegExp(`^${prefix}[0-9A-Za-z]{15}$`), `not an 18-character Salesforce ${what} id`)

const opportunityId = salesforceId('006', 'opportunity')

const accountId = salesforceId('001', 'account')

const userId = salesforceId('005', 'user')

/**
 * The first campaign start taken in. A campaign starting earlier, or with no start date, is
 * skipped whatever else the record says: it is neither set up nor updated, and not an error.
 */
export const INGEST_FROM = '2026-01-01'

const startSchema = z.looseObject({ Campaign_Start_Date__c: z.iso.date().nullish() })

const accountName = z.string().trim().min(1).max(200)

/**
 * The name behind a relationship. REST JSON nests it, { Owner: { attributes, Name } }, and a
 * flattened record has it under 'Owner.Name' beside Owner: '[User]'. Either may come.
 */
const relatedName = (opp: Record<string, unknown>, relationship: string): unknown =>
  (opp[relationship] as { Name?: unknown } | null | undefined)?.Name ?? opp[`${relationship}.Name`]

/** The field a sender may still send, or the relationship. The field wins when both come. */
const companyNameOf = (opp: Record<string, unknown>): unknown =>
  opp.Account_Name__c ?? relatedName(opp, 'Account')

const recordSchema = z
  .looseObject({
    Id: opportunityId,
    Name: z.string().trim().min(1).max(200),
    AccountId: accountId,
    Account_Name__c: accountName.nullish(),
    CurrencyIsoCode: z.string().trim().nullish(),
    Campaign_Start_Date__c: z.iso.date(),
    Campaign_End_Date__c: z.iso.date().nullish(),
    /** Not among the fields the webhook promises; read when it comes. */
    Creative_Languages__c: z.string().nullish(),
    /** The CPM the campaign is sold at. Always a CPM, whatever the billing type says. */
    N_N_Price__c: z.number().nullish(),
  })
  .refine((opp) => accountName.safeParse(companyNameOf(opp)).success, {
    error: 'no account name, here or in Account.Name',
    path: ['Account_Name__c'],
  })

export type RecordOutcome =
  | { kind: 'setup'; opportunityId: string; setup: CampaignSetup; warnings: string[] }
  | { kind: 'skipped'; opportunityId: string | null; reason: string }
  | { kind: 'invalid'; opportunityId: string | null; message: string }

/**
 * One Opportunity record as a CampaignSetup, why it is skipped, or why it cannot be one. The start
 * date is looked at first, so a record before INGEST_FROM is skipped even if the rest of it would
 * be refused. Never throws.
 */
export function toCampaignSetup(record: unknown): RecordOutcome {
  const start = startSchema.safeParse(record)
  if (!start.success) {
    return { kind: 'invalid', opportunityId: idOf(record), message: describe(start.error) }
  }
  const startsOn = start.data.Campaign_Start_Date__c
  if (!startsOn) {
    return { kind: 'skipped', opportunityId: idOf(record), reason: 'no Campaign_Start_Date__c' }
  }
  if (startsOn < INGEST_FROM) {
    return {
      kind: 'skipped',
      opportunityId: idOf(record),
      reason: `Campaign_Start_Date__c is before ${INGEST_FROM}`,
    }
  }

  const parsed = recordSchema.safeParse(record)
  if (!parsed.success) {
    return { kind: 'invalid', opportunityId: idOf(record), message: describe(parsed.error) }
  }
  const opp = parsed.data
  const warnings: string[] = []

  const languages = languageCodes(opp.Creative_Languages__c)
  if (languages.unknown.length > 0) {
    warnings.push(`Creative_Languages__c not recognised, left out: ${languages.unknown.join(', ')}`)
  }

  const price = toPrice(opp.N_N_Price__c, opp.CurrencyIsoCode)
  if (price.warning !== undefined) warnings.push(price.warning)

  const deal = dealFields(opp, warnings)
  const company = {
    name: companyNameOf(opp),
    externalRef: { system: REF_SYSTEM, id: opp.AccountId },
  }

  const setup = campaignSetupSchema.safeParse({
    externalRef: { system: REF_SYSTEM, id: opp.Id },
    company,
    ...clientFields(opp, company, warnings),
    // The name as sold, market and month prefix included ('AT2610 Alpenmilch App Launch').
    name: opp.Name,
    startsOn: opp.Campaign_Start_Date__c,
    // Left out rather than null: a push never clears what it does not state.
    ...(opp.Campaign_End_Date__c ? { endsOn: opp.Campaign_End_Date__c } : {}),
    ...(languages.codes.length > 0 ? { languages: languages.codes } : {}),
    ...(price.value === undefined ? {} : { price: price.value }),
    ...deal,
  })
  if (!setup.success) {
    return { kind: 'invalid', opportunityId: opp.Id, message: describe(setup.error) }
  }
  return { kind: 'setup', opportunityId: opp.Id, setup: setup.data, warnings }
}

/** Salesforce's language names → the codes our links and campaigns use ('de'). */
const LANGUAGE_CODES: ReadonlyMap<string, string> = new Map([
  ['albanian', 'sq'],
  ['bosnian', 'bs'],
  ['bulgarian', 'bg'],
  ['croatian', 'hr'],
  ['czech', 'cs'],
  ['danish', 'da'],
  ['dutch', 'nl'],
  ['english', 'en'],
  ['finnish', 'fi'],
  ['french', 'fr'],
  ['german', 'de'],
  ['greek', 'el'],
  ['hungarian', 'hu'],
  ['italian', 'it'],
  ['macedonian', 'mk'],
  ['norwegian', 'no'],
  ['polish', 'pl'],
  ['portuguese', 'pt'],
  ['romanian', 'ro'],
  ['russian', 'ru'],
  ['serbian', 'sr'],
  ['slovak', 'sk'],
  ['slovene', 'sl'],
  ['slovenian', 'sl'],
  ['spanish', 'es'],
  ['swedish', 'sv'],
  ['turkish', 'tr'],
  ['ukrainian', 'uk'],
])

/** 'German' → ['de']. Several languages come separated by ';' (a multi-select picklist) or ','. */
export function languageCodes(value: string | null | undefined): {
  codes: string[]
  unknown: string[]
} {
  const codes: string[] = []
  const unknown: string[] = []
  for (const name of (value ?? '').split(/[;,]/)) {
    const trimmed = name.trim()
    if (trimmed === '') continue
    const code = LANGUAGE_CODES.get(trimmed.toLowerCase())
    if (code === undefined) unknown.push(trimmed)
    else if (!codes.includes(code)) codes.push(code)
  }
  return { codes, unknown }
}

/**
 * N_N_Price__c in the record's currency. A price that cannot be stored exactly is left out with a
 * warning, never rounded: the campaign is still set up, and its cost fields stay null until it has one.
 */
function toPrice(
  value: number | null | undefined,
  currency: string | null | undefined,
): { value?: Price; warning?: string } {
  if (value === null || value === undefined)
    return { warning: 'no N_N_Price__c: the campaign has no price yet' }
  if (!currency) return { warning: 'N_N_Price__c without a CurrencyIsoCode: left out' }
  const price = priceSchema.safeParse({ value, currency: currency.toUpperCase() })
  if (!price.success) return { warning: `N_N_Price__c left out: ${describe(price.error)}` }
  return { value: price.data }
}

/** A multi-select picklist as its values: 'Catcher;Reveal Ad'. */
const creativeTypes = z
  .string()
  .transform((value) => [
    ...new Set(
      value
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean),
    ),
  ])
  .pipe(creativeTypesSchema)

/** Salesforce writes the offset without its colon ('…000+0000'), which the ISO check refuses. */
const salesforceTimestamp = z
  .string()
  .transform((value) => value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'))
  .pipe(dealTimestampSchema)

/**
 * What the record says about the deal. None of it decides anything, so a field that cannot be used
 * is left out with a warning and never costs the campaign; one the record does not have is simply
 * not known, and is no warning. Left out rather than null: a push never clears what it does not state.
 */
function dealFields(
  opp: z.infer<typeof recordSchema>,
  warnings: string[],
): Record<string, unknown> {
  const managerId = read('Campaign_Manager__c', opp.Campaign_Manager__c, userId, warnings)
  const managerName = read(
    'Campaign_Manager__r.Name',
    relatedName(opp, 'Campaign_Manager__r'),
    dealTextSchema,
    warnings,
  )
  if (managerName !== undefined && managerId === undefined) {
    warnings.push('Campaign_Manager__r.Name left out: no usable Campaign_Manager__c')
  }

  const fields = {
    amount: toAmount(opp.Amount, opp.CurrencyIsoCode, warnings),
    dealType: read('Type', opp.Type, dealTextSchema, warnings),
    country: read('Country__c', opp.Country__c, dealTextSchema, warnings),
    creativeTypes: read('Creative_Type__c', opp.Creative_Type__c, creativeTypes, warnings),
    ownerName: read(
      'Owner_Name__c',
      opp.Owner_Name__c ?? relatedName(opp, 'Owner'),
      dealTextSchema,
      warnings,
    ),
    manager:
      managerId === undefined
        ? undefined
        : { id: managerId, ...(managerName === undefined ? {} : { name: managerName }) },
    externalModifiedAt: read(
      'LastModifiedDate',
      opp.LastModifiedDate,
      salesforceTimestamp,
      warnings,
    ),
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

function read<S extends z.ZodType>(
  field: string,
  value: unknown,
  schema: S,
  warnings: string[],
): z.output<S> | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  warnings.push(`${field} left out: ${describe(parsed.error)}`)
  return undefined
}

/**
 * Accounts that stand in Related_Account__c where a deal has no related account: Salesforce fills
 * the field on direct deals with one account of its own, named 'Direct Booking' (178 of the 183
 * direct deals in the export of 2026-12-03, across 109 billed accounts). It names nobody, so it is
 * read as "no related account" and never becomes a company.
 */
export const NO_CLIENT_ACCOUNT_IDS: ReadonlySet<string> = new Set(['001Vj000006tjXKIAY'])

const clientType = z.string().trim().toLowerCase().pipe(z.enum(CLIENT_TYPES))

/**
 * Who the campaign is for, from Client_Type__c, Related_Account__c and the related account's name
 * (Related_Account_Name__c, or the name behind Related_Account__r when that comes instead).
 *
 *   a real related account          the client, on a direct deal too (a subsidiary billed for its
 *                                   parent's campaign). Without a name it is taken only if we know
 *                                   that account already; the setup service says so in a warning.
 *   Direct, no related account      the billed account is its own client
 *   Indirect, no related account    not stated, with a warning: an agency is never the client
 *   no type, no related account     not stated; a sender that does not know the fields changes nothing
 *
 * "No related account" is an empty field or one of NO_CLIENT_ACCOUNT_IDS. A related account that
 * cannot be read is left out with a warning and nothing is assumed in its place. Like a deal field,
 * none of this costs the campaign, and what is not stated stays as it is.
 */
function clientFields(
  opp: z.infer<typeof recordSchema>,
  billed: { name: unknown; externalRef: { system: string; id: string } },
  warnings: string[],
): Record<string, unknown> {
  const type = read('Client_Type__c', opp.Client_Type__c, clientType, warnings)
  const typed = type === undefined ? {} : { clientType: type }

  const stated = opp.Related_Account__c
  const related = read('Related_Account__c', stated, accountId, warnings)
  const name = read(
    'Related_Account_Name__c',
    opp.Related_Account_Name__c ?? relatedName(opp, 'Related_Account__r'),
    accountName,
    warnings,
  )

  if (related !== undefined && !NO_CLIENT_ACCOUNT_IDS.has(related)) {
    return {
      ...typed,
      client: {
        externalRef: { system: REF_SYSTEM, id: related },
        ...(name === undefined ? {} : { name }),
      },
    }
  }
  // Sent, and not an account id: already a warning. Who the client is must not be guessed from it.
  const unreadable =
    related === undefined && stated !== null && stated !== undefined && stated !== ''
  if (unreadable) return typed

  if (type === 'direct') return { ...typed, client: billed }
  if (type === 'indirect') {
    warnings.push('indirect deal without a related account: the client is left as it is')
  }
  return typed
}

/** Amount in the record's currency. Like the price, what cannot be stored exactly is left out. */
function toAmount(
  value: unknown,
  currency: string | null | undefined,
  warnings: string[],
): Amount | undefined {
  if (value === null || value === undefined) return undefined
  if (!currency) {
    warnings.push('Amount without a CurrencyIsoCode: left out')
    return undefined
  }
  return read('Amount', { value, currency: currency.toUpperCase() }, amountSchema, warnings)
}

/** Field paths and messages only: never the values, which may be confidential deal terms. */
function describe(error: z.ZodError): string {
  return error.issues
    .map((issue) =>
      issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
    )
    .join('; ')
}

/** The record's opportunity id, if it has a usable one, so a refusal can name the record. */
function idOf(record: unknown): string | null {
  const id = (record as { Id?: unknown } | null)?.Id
  return typeof id === 'string' && opportunityId.safeParse(id).success ? id.trim() : null
}
