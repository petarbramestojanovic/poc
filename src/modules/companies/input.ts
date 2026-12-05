import { z } from 'zod'
import { externalRefSchema } from '../../core/external-ref.ts'

/** An existing company by our id, or a company described well enough to create or find it. */
export const companyRefSchema = z.union([
  z.strictObject({ id: z.guid() }),
  z.strictObject({
    name: z.string().trim().min(1).max(200),
    externalRef: externalRefSchema.optional(),
  }),
])
export type CompanyRef = z.infer<typeof companyRefSchema>

/**
 * A company named by its external reference, by a caller that may not know its name (a CRM record
 * that points at a second account). With a name it is created the first time, and renamed when the
 * name changes unless a campaign is billed to it (its own record names it then); without one it is
 * found when it exists, and otherwise stays unresolved: a company has no row without a name.
 */
export const companyByRefSchema = z.strictObject({
  externalRef: externalRefSchema,
  name: z.string().trim().min(1).max(200).optional(),
})
export type CompanyByRef = z.infer<typeof companyByRefSchema>
