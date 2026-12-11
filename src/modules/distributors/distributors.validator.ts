import { z } from 'zod';
import { areaIdsSchema, mobileSchema, optionalEmail, optionalText, profileListQuery } from '../profiles/profiles.shared';

const businessText = z.string().trim().min(2).max(150);
export const gstin = z
  .string()
  .trim()
  .toUpperCase()
  .transform((v) => v || null)
  .pipe(
    z
      .string()
      .regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'Enter a valid 15-character GSTIN')
      .nullable(),
  )
  .nullable()
  .optional();

const ACCOUNT = ['PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED'] as const;
const VERIFICATION = ['NOT_STARTED', 'DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'REJECTED'] as const;
const latitude = z.number().min(-90).max(90).nullable().optional();
const longitude = z.number().min(-180).max(180).nullable().optional();
const pinPair = (v: { latitude?: number | null; longitude?: number | null }) =>
  v.latitude === undefined && v.longitude === undefined ? true : ((v.latitude ?? null) === null) === ((v.longitude ?? null) === null);
const PIN_MSG = { message: 'Give both latitude and longitude of the map pin, or neither', path: ['latitude'] };

export const listDistributorsQuery = profileListQuery(['createdAt', 'code', 'businessName', 'mobile'], {
  /** Account Status. */
  status: z.enum(ACCOUNT).optional(),
  /** Profile Verification Status. */
  verification: z.enum(VERIFICATION).optional(),
  tierId: z.uuid().optional(),
  /** A Distributor's direct subordinates, or 'root' for those directly under the SCT Main Company. */
  parentId: z.union([z.uuid(), z.literal('root')]).optional(),
  officerId: z.uuid().optional(),
  /** Distributors covering this location or a place inside it. */
  areaId: z.uuid().optional(),
});

export const createDistributorSchema = z
  .strictObject({
    businessName: businessText,
    ownerName: businessText,
    mobile: mobileSchema,
    email: optionalEmail,
    gstin,
    tierId: z.uuid(),
    parentId: z.uuid().nullable().optional(),
    officerId: z.uuid().nullable().optional(),
    areaIds: areaIdsSchema,
    userId: z.uuid().nullable().optional(),
    latitude,
    longitude,
  })
  .refine(pinPair, PIN_MSG);

/**
 * The tier is changed by promotion / demotion (later), the parent by Change Parent, areas by the area
 * endpoints: not by editing.
 */
export const updateDistributorSchema = z
  .strictObject({
    businessName: businessText.optional(),
    ownerName: businessText.optional(),
    mobile: mobileSchema.optional(),
    email: optionalEmail,
    gstin,
    officerId: z.uuid().nullable().optional(),
    latitude,
    longitude,
  })
  .refine(pinPair, PIN_MSG);

export const accountStatusSchema = z.strictObject({
  status: z.enum(['ACTIVE', 'SUSPENDED', 'DEACTIVATED']),
  reason: z.string().trim().min(3, 'Give a reason').max(500).optional(),
});
export const loginPermissionSchema = z.strictObject({ loginEnabled: z.boolean() });

export const eligibleParentsQuery = z.object({
  tierId: z.uuid(),
  /** The Distributor being placed or moved: it and its subordinates are left out. */
  excludeId: z.uuid().optional(),
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
});

export const changeParentPreviewSchema = z.strictObject({ newParentId: z.uuid() });
export const changeParentSchema = z.strictObject({
  newParentId: z.uuid(),
  effectiveFrom: z.iso.date('Use YYYY-MM-DD'),
  reason: z.string().trim().min(5, 'Reason: 5–500 characters').max(500),
  /** One for each direct subordinate: who becomes its parent instead. */
  replacements: z
    .array(z.strictObject({ subordinateId: z.uuid(), newParentId: z.uuid() }))
    .max(1000)
    .default([]),
});
export const hierarchyHistoryQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  distributorId: z.uuid().optional(),
});

export const addAreasSchema = z.strictObject({
  locationIds: areaIdsSchema,
  /** Defaults to today. */
  assignedFrom: z.iso.date('Use YYYY-MM-DD').optional(),
});
export const removeAreaSchema = z.strictObject({ reason: z.string().trim().min(3, 'Give a reason').max(500) });
export const areaParams = z.object({ id: z.uuid(), locationId: z.uuid() });

export type ListDistributorsQuery = z.infer<typeof listDistributorsQuery>;
export type CreateDistributorInput = z.infer<typeof createDistributorSchema>;
export type UpdateDistributorInput = z.infer<typeof updateDistributorSchema>;
export type AccountStatusInput = z.infer<typeof accountStatusSchema>;
export type ChangeParentInput = z.infer<typeof changeParentSchema>;
export type HierarchyHistoryQuery = z.infer<typeof hierarchyHistoryQuery>;
export type AddAreasInput = z.infer<typeof addAreasSchema>;

/** GET /distributors/map (DA12). */
export const mapQuery = z.object({
  tierId: z.uuid().optional(),
  status: z.enum(['PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED']).optional(),
  /** Step 19: a location of any level (Distributors whose areas are in it or contain it). */
  locationId: z.uuid('Choose a location.').optional(),
});
