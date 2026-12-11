import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import { exportFormat, fromBeforeTo, istDayField, optionalText, rangeIssue, searchField, textOf } from '../field-work/field.shared';

/** Critical Farmer Management (step 18b): Admin Panel A13 (frontend/src/api/officerOps.api.ts) and Officer App O6.1–O6.3. */
export const PRIORITIES = ['NORMAL', 'HIGH', 'CRITICAL'] as const;
export const FOLLOW_UP_STATUSES = ['PENDING', 'FOLLOW_UP_DONE', 'RESOLVED'] as const;
export const REASON_MESSAGE = 'Enter a reason of 10 to 500 characters.';

const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();
const filters = {
  priority: csvList(PRIORITIES).optional(),
  followUpStatus: csvList(FOLLOW_UP_STATUSES).optional(),
  officerId: z.union([z.literal('none'), z.uuid('Invalid officer id')]).optional(),
  locationId: z.uuid('Invalid id').optional(),
  from: istDayField.optional(),
  to: istDayField.optional(),
};
const sorts = ['lastActivityAt', 'markedAt', 'priority'] as const;
export const criticalFarmersQuery = listQuerySchema(sorts, 'lastActivityAt', filters).refine(fromBeforeTo, rangeIssue);
export type CriticalFarmersQuery = z.infer<typeof criticalFarmersQuery>;
export const criticalFarmersExportQuery = listQuerySchema(sorts, 'lastActivityAt', { ...filters, format: exportFormat }).refine(
  fromBeforeTo,
  rangeIssue,
);
export type CriticalFarmersExportQuery = z.infer<typeof criticalFarmersExportQuery>;

export const farmerOptionsQuery = z.object({ search: searchField });
export const ticketOptionsQuery = z.object({ farmerId: z.uuid('Choose a farmer.') });

const nullableTicket = z.uuid('Choose a complaint or query of this farmer.').nullable().optional();
const nullableRemarks = z
  .string()
  .trim()
  .max(500, 'Admin Remarks: at most 500 characters')
  .nullable()
  .optional()
  .transform((v) => (v === undefined ? undefined : v || null));

export const markPrioritySchema = z.strictObject({
  farmerId: z.uuid('Choose a farmer.'),
  priority: z.enum(['HIGH', 'CRITICAL'], 'Choose High Priority or Critical.'),
  reason: z.string(REASON_MESSAGE).trim().min(10, REASON_MESSAGE).max(500, REASON_MESSAGE),
  ticketId: nullableTicket,
  adminRemarks: nullableRemarks,
});
export type MarkPriorityInput = z.infer<typeof markPrioritySchema>;

export const changePrioritySchema = z.strictObject({
  priority: z.enum(PRIORITIES, 'Choose a priority.'),
  reason: z
    .string()
    .trim()
    .max(500, REASON_MESSAGE)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v || null)),
  ticketId: nullableTicket,
  adminRemarks: nullableRemarks,
  expectedUpdatedAt,
});
export type ChangePriorityInput = z.infer<typeof changePrioritySchema>;

export const resolveSchema = z.strictObject({ remarks: optionalText('Remarks', 500), expectedUpdatedAt });
export type ResolveInput = z.infer<typeof resolveSchema>;
export const returnSchema = z.strictObject({ remarks: textOf('Remarks', 10, 500), expectedUpdatedAt });
export type ReturnInput = z.infer<typeof returnSchema>;

// ── Officer App ─────────────────────────────────────────────────────────────
export const myCriticalQuery = z.object({
  priority: z.enum(['HIGH', 'CRITICAL'], 'Use priority=HIGH or CRITICAL').optional(),
  followUpStatus: z.enum(FOLLOW_UP_STATUSES, `Use one of ${FOLLOW_UP_STATUSES.join(', ')}`).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type MyCriticalQuery = z.infer<typeof myCriticalQuery>;
export const followUpSchema = z.strictObject({
  type: z.enum(['CALL', 'OTHER'], 'Use type CALL or OTHER.'),
  details: textOf('Details', 10, 500),
});
export type FollowUpInput = z.infer<typeof followUpSchema>;
