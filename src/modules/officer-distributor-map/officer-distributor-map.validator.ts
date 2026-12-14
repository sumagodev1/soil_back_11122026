import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { fromBeforeTo, istDayField, rangeIssue } from '../field-work/field.shared';

/** Officer–Distributor Mapping (Admin Panel §9.4, A07). Shapes: frontend/src/api/officerMapping.api.ts. */
const MAX_IDS = 500;
const distributorIds = z.array(z.uuid('Invalid distributor id')).max(MAX_IDS, 'At most 500 distributors per save').default([]);

export const saveMappingSchema = z.strictObject({
  officerId: z.uuid('Choose an active officer.'),
  assign: distributorIds,
  remove: distributorIds,
  /** Required true to move distributors mapped to another officer (409 MOVE_CONFIRMATION_REQUIRED otherwise). */
  confirmMoves: z.boolean().optional(),
});
export type SaveMappingInput = z.infer<typeof saveMappingSchema>;

export const mappingListQuery = listQuerySchema(['createdAt', 'businessName', 'mappedAt'], 'createdAt', {
  officerId: z.uuid().optional(),
  mapped: z.enum(['mapped', 'unmapped']).optional(),
  tierId: z.uuid().optional(),
  /** An assigned area overlaps this location. */
  locationId: z.uuid().optional(),
  accountStatus: z.enum(['PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED', 'ALL']).default('ACTIVE'),
  // Newest distributor first by default (sortBy createdAt, sortOrder desc).
});
export type MappingListQuery = z.infer<typeof mappingListQuery>;

export const mappingHistoryQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    distributorId: z.uuid().optional(),
    /** As the old or the new officer. */
    officerId: z.uuid().optional(),
    action: z.enum(['ASSIGNED', 'MOVED', 'REMOVED']).optional(),
    source: z.enum(['MAPPING_SCREEN', 'DISTRIBUTOR_FORM', 'OFFICER_DEACTIVATION']).optional(),
    from: istDayField.optional(),
    to: istDayField.optional(),
  })
  .refine(fromBeforeTo, rangeIssue);
export type MappingHistoryQuery = z.infer<typeof mappingHistoryQuery>;

export const distributorIdParam = z.object({ distributorId: z.uuid('Invalid distributor id') });
