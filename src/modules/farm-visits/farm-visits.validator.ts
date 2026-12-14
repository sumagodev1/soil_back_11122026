import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import { exportFormat, fromBeforeTo, istDayField, langField, optionalText, rangeIssue, textOf } from '../field-work/field.shared';
import { visitPhotosSchema } from '../field-work/visits.shared';

/**
 * Farm visits & visit requests (step 18b): Admin Panel DA24 / §6.6 (view-only; shapes in frontend/src/api/visits.api.ts),
 * Farmer App F11.1–F11.5, Distributor App D11.1–D11.6 and D12.1–D12.8.
 */
export const FARMER_VISIT_STATUSES = ['SCHEDULED', 'VISIT_DONE', 'NOT_COMPLETED', 'CANCELLED'] as const;
export const SENIOR_VISIT_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'COMPLETED', 'CANCELLED'] as const;
export const LOCATION_FLAGS = ['OK', 'LOCATION_MISMATCH', 'NOT_APPLICABLE'] as const;

const optionalId = (message = 'Invalid id') => z.uuid(message).optional();
const range = { from: istDayField.optional(), to: istDayField.optional() };

// ── Admin Panel ─────────────────────────────────────────────────────────────
const farmVisitFilters = {
  distributorId: optionalId(),
  tierId: optionalId(),
  locationId: optionalId(),
  farmerId: optionalId(),
  purposeId: optionalId(),
  locationFlag: z.enum(LOCATION_FLAGS, `Use one of ${LOCATION_FLAGS.join(', ')}`).optional(),
  ...range,
};
export const farmVisitsQuery = listQuerySchema(['visitedAt', 'distance'] as const, 'visitedAt', farmVisitFilters).refine(
  fromBeforeTo,
  rangeIssue,
);
export type FarmVisitsQuery = z.infer<typeof farmVisitsQuery>;
export const farmVisitsExportQuery = listQuerySchema(['visitedAt', 'distance'] as const, 'visitedAt', {
  ...farmVisitFilters,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type FarmVisitsExportQuery = z.infer<typeof farmVisitsExportQuery>;

const farmerRequestFilters = {
  distributorId: optionalId(),
  tierId: optionalId(),
  locationId: optionalId(),
  farmerId: optionalId(),
  status: csvList(FARMER_VISIT_STATUSES).optional(),
  ...range,
};
export const farmerRequestsQuery = listQuerySchema(['visitDate', 'scheduledOn'] as const, 'scheduledOn', farmerRequestFilters).refine(
  fromBeforeTo,
  rangeIssue,
);
export type FarmerRequestsQuery = z.infer<typeof farmerRequestsQuery>;
export const farmerRequestsExportQuery = listQuerySchema(['visitDate', 'scheduledOn'] as const, 'scheduledOn', {
  ...farmerRequestFilters,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type FarmerRequestsExportQuery = z.infer<typeof farmerRequestsExportQuery>;

const seniorRequestFilters = {
  distributorId: optionalId(),
  requesterId: optionalId(),
  recipientId: optionalId(),
  purposeId: optionalId(),
  status: csvList(SENIOR_VISIT_STATUSES).optional(),
  locationId: optionalId(),
  ...range,
};
export const seniorRequestsQuery = listQuerySchema(['preferredDate', 'createdAt'] as const, 'createdAt', seniorRequestFilters).refine(
  fromBeforeTo,
  rangeIssue,
);
export type SeniorRequestsQuery = z.infer<typeof seniorRequestsQuery>;
export const seniorRequestsExportQuery = listQuerySchema(['preferredDate', 'createdAt'] as const, 'createdAt', {
  ...seniorRequestFilters,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type SeniorRequestsExportQuery = z.infer<typeof seniorRequestsExportQuery>;

// ── Apps ────────────────────────────────────────────────────────────────────
const appPaging = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

/** F11.1 */
export const farmerVisitsQuery = z.object({ tab: z.enum(['UPCOMING', 'PAST'], 'Use tab=UPCOMING or tab=PAST'), ...appPaging });
export type FarmerVisitsQuery = z.infer<typeof farmerVisitsQuery>;
/** F11.2 */
export const scheduleVisitSchema = z.strictObject({
  visitDate: z.iso.date('Choose a visit date.'),
  note: optionalText('Note', 200),
});
export type ScheduleVisitInput = z.infer<typeof scheduleVisitSchema>;
/** F11.4 */
export const cancelVisitSchema = z.strictObject({ reason: optionalText('Reason', 300) });
export type CancelVisitInput = z.infer<typeof cancelVisitSchema>;
/** F11.5 */
export const farmerDoneSchema = z.strictObject({
  photoFileKeys: z
    .array(z.string().trim().min(1).max(200), 'Add up to 3 photos.')
    .max(3, 'Add up to 3 photos.')
    .default([])
    .refine((v) => new Set(v).size === v.length, 'Each photo can be used once.'),
  remark: optionalText('Remark', 200),
});
export type FarmerDoneInput = z.infer<typeof farmerDoneSchema>;

/** D-app options. */
export const appLangQuery = z.object({ lang: langField });
/** D11.1 */
export const myFarmVisitsQuery = z
  .object({ ...range, farmerId: optionalId(), ...appPaging, lang: langField })
  .refine(fromBeforeTo, rangeIssue);
export type MyFarmVisitsQuery = z.infer<typeof myFarmVisitsQuery>;
/** D11.6 */
export const linkableQuery = z.object({ taskId: z.uuid('Choose a task.') });
/** D11.3 */
export const recordFarmVisitSchema = z.strictObject({
  farmerId: z.uuid('Choose a farmer.'),
  purposeId: z.uuid('Choose a visit purpose.'),
  remarks: optionalText('Remarks', 500).nullable(),
  photos: visitPhotosSchema,
  taskId: z
    .uuid('Choose one of your open tasks.')
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  farmerRequestId: z
    .uuid('Invalid request id')
    .nullable()
    .optional()
    .transform((v) => v ?? null),
});
export type RecordFarmVisitInput = z.infer<typeof recordFarmVisitSchema>;
/** D11.4 */
export const myFarmerRequestsQuery = z.object({
  status: z.enum(FARMER_VISIT_STATUSES, `Use one of ${FARMER_VISIT_STATUSES.join(', ')}`).optional(),
  ...appPaging,
});
export type MyFarmerRequestsQuery = z.infer<typeof myFarmerRequestsQuery>;

/** D12.2 */
export const raiseVisitRequestSchema = z.strictObject({
  recipientId: z.uuid('Choose a senior.'),
  purposeId: z.uuid('Choose a purpose.'),
  preferredDate: z.iso.date('Choose a preferred date.'),
  villageId: z.uuid('Choose a village.'),
  description: textOf('Description', 10, 500),
});
export type RaiseVisitRequestInput = z.infer<typeof raiseVisitRequestSchema>;
/** D12.3 */
export const myVisitRequestsQuery = z.object({
  box: z.enum(['RAISED', 'RECEIVED'], 'Use box=RAISED or box=RECEIVED'),
  status: z.enum(SENIOR_VISIT_STATUSES, `Use one of ${SENIOR_VISIT_STATUSES.join(', ')}`).optional(),
  ...appPaging,
  lang: langField,
});
export type MyVisitRequestsQuery = z.infer<typeof myVisitRequestsQuery>;
export const acceptVisitRequestSchema = z.strictObject({ plannedVisitDate: z.iso.date('Choose a planned visit date.') });
export const rejectVisitRequestSchema = z.strictObject({ reason: textOf('Reason', 10, 500) });
export const completeVisitRequestSchema = z.strictObject({ remarks: optionalText('Remarks', 500) });
export const emptyBody = z.object({}).optional();
