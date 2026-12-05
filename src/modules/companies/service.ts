import type { Tx } from '../../core/db.ts'
import { CompanyNameExistsError, CompanyNotFoundError } from './errors.ts'
import type { CompanyByRef, CompanyRef } from './input.ts'
import * as repo from './repo.ts'

// How a company is found or created. There is no route for it: companies are created only inside
// a campaign setup (campaigns/service.ts setUpCampaign), which the Salesforce webhook drives, so
// these functions take the setup's transaction. Lock order: the companies first, then the campaign.

const refLockKey = (ref: { system: string; id: string }): string =>
  `company-setup:${ref.system}:${ref.id}`

/**
 * Serialises setups naming the same company, so two of them cannot both create it. A setup names
 * its billed company and may name a second one (the campaign's client): their locks are taken in
 * the order of their keys, never in the order the setup names them, so two setups naming the same
 * pair the other way round cannot deadlock.
 */
export async function lockCompanies(tx: Tx, ref: CompanyRef, second?: CompanyByRef): Promise<void> {
  const keys = new Set<string>()
  if (!('id' in ref)) {
    // By reference when there is one; otherwise by name, so two people creating "Rauch" at the
    // same moment cannot both pass the name check.
    keys.add(
      ref.externalRef ? refLockKey(ref.externalRef) : `company-name:${ref.name.toLowerCase()}`,
    )
  }
  if (second) keys.add(refLockKey(second.externalRef))
  for (const key of [...keys].sort()) await tx.xactLock(key)
}

/**
 * The company a setup means: by our id; by its external reference, created the first time and
 * renamed when the name it is pushed with changes; or by a name that must not exist yet.
 *
 * `known` is the company of the campaign a push matched: a push that names that company by name
 * alone means that company, and is not refused as a duplicate name.
 */
export async function resolveCompany(
  tx: Tx,
  ref: CompanyRef,
  known: repo.CompanyRecord | undefined,
): Promise<repo.CompanyRecord> {
  if ('id' in ref) {
    const company = await repo.findCompany(tx, ref.id)
    if (!company) throw new CompanyNotFoundError(`company ${ref.id} does not exist`)
    return company
  }

  if (ref.externalRef) {
    const company = await repo.findCompanyByRef(tx, ref.externalRef)
    if (!company) return repo.insertCompany(tx, ref.name, ref.externalRef)
    return company.name === ref.name ? company : repo.updateCompanyName(tx, company.id, ref.name)
  }

  if (known?.name.toLowerCase() === ref.name.toLowerCase()) return known

  // A name is never matched silently: a company is the boundary a client's webhook reports
  // across, and attaching a campaign to a namesake would leak it into another client's report.
  const namesake = await repo.findCompanyByName(tx, ref.name)
  if (namesake) {
    throw new CompanyNameExistsError(
      `a company named '${namesake.name}' already exists (${namesake.id}); pass company.id to use it`,
    )
  }
  return repo.insertCompany(tx, ref.name, undefined)
}

/**
 * The company an external reference means, for a caller that may not know its name: created the
 * first time a name comes with it; found as it is when none does. Undefined when it is not known
 * yet and came without a name, since a company cannot be created without one.
 *
 * A name that differs renames the company only while no campaign is billed to it. A billed company
 * is named by its own record (resolveCompany) and by nothing else: named here by other companies'
 * records too, two spellings of one name would rename it back and forth with every push.
 * The caller holds the reference's lock (lockCompanies).
 */
export async function resolveCompanyByRef(
  tx: Tx,
  ref: CompanyByRef,
): Promise<repo.CompanyRecord | undefined> {
  const company = await repo.findCompanyByRef(tx, ref.externalRef)
  if (ref.name === undefined) return company
  if (!company) return repo.insertCompany(tx, ref.name, ref.externalRef)
  if (company.name === ref.name) return company
  return (await repo.renameCompanyUnlessBilled(tx, company.id, ref.name)) ?? company
}
