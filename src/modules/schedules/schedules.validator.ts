import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';
import { ACTIVITY_STATUSES, ALERT_STATUSES, ALERT_TYPES } from './schedules.shared';

/** Schedule monitoring, the Missed & Late Registration queue, remarks and corrections (Admin Panel §6.4, step 14). */
const day = z.iso.date('Use YYYY-MM-DD');
const idOrNone = z.union([z.uuid(), z.literal('none')]);

/** A comma-separated list of values, e.g. "UPCOMING,DUE_TODAY". */
function csvList<const T extends readonly [string, ...string[]]>(values: T) {
  return z
    .string()
    .trim()
    .max(200)
    .transform((v) =>
      v
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.enum(values), `Use one or more of ${values.join(', ')}`).min(1, `Use one or more of ${values.join(', ')}`));
}
const fromBeforeTo = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;
const fromBeforeToIssue = { message: 'From must be on or before to', path: ['to'] };

const monitoringFilters = {
  /** Comma list of UPCOMING, DUE_TODAY, COMPLETED, MISSED (UPCOMING / DUE_TODAY are worked out from today's IST date). */
  status: csvList(ACTIVITY_STATUSES).optional(),
  missedBeforeRegistration: booleanQuery.optional(),
  completedLate: booleanQuery.optional(),
  cropId: z.uuid().optional(),
  /** An Officer's farmers, or 'none' for farmers without an Officer. */
  officerId: idOrNone.optional(),
  /** A Distributor's farmers, or 'none' for farmers without a Distributor. */
  distributorId: idOrNone.optional(),
  farmerId: z.uuid().optional(),
  plantationId: z.uuid().optional(),
  /** Farmers in this location or anywhere inside it (any level). */
  locationId: z.uuid().optional(),
  /** Due on or after this IST date. */
  from: day.optional(),
  /** Due on or before this IST date. */
  to: day.optional(),
};
const monitoringSort = ['dueDate', 'completedAt', 'createdAt'] as const;

export const monitoringQuery = listQuerySchema(monitoringSort, 'dueDate', {
  ...monitoringFilters,
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
}).refine(fromBeforeTo, fromBeforeToIssue);
export type MonitoringQuery = z.infer<typeof monitoringQuery>;

export const exportMonitoringQuery = z
  .object({
    search: z
      .string()
      .trim()
      .max(100)
      .optional()
      .transform((v) => v || undefined),
    ...monitoringFilters,
    sortBy: z.enum(monitoringSort).default('dueDate'),
    sortOrder: z.enum(['asc', 'desc']).default('asc'),
    format: z.enum(['csv'], 'Only format=csv is available'),
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type ExportMonitoringQuery = z.infer<typeof exportMonitoringQuery>;

export const alertsQuery = listQuerySchema(['createdAt', 'missedCount'], 'createdAt', {
  type: csvList(ALERT_TYPES).optional(),
  /** Comma list of OPEN, FOLLOWED_UP, CLOSED; default OPEN,FOLLOWED_UP. */
  status: csvList(ALERT_STATUSES).optional(),
  officerId: idOrNone.optional(),
  cropId: z.uuid().optional(),
  locationId: z.uuid().optional(),
  /** Created on or after this IST date. */
  from: day.optional(),
  /** Created on or before this IST date. */
  to: day.optional(),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
}).refine(fromBeforeTo, fromBeforeToIssue);
export type AlertsQuery = z.infer<typeof alertsQuery>;

const remarkBody = z.string().trim().min(10, 'Remark: 10–500 characters').max(500, 'Remark: 10–500 characters');
export const remarkSchema = z.strictObject({ body: remarkBody });
/** A remark on an activity; `alertId` links it to that alert (e.g. the activity was opened from a Late Registration alert). */
export const activityRemarkSchema = z.strictObject({
  body: remarkBody,
  /** An alert of the same plantation that is not closed (422 / 409 otherwise); it becomes FOLLOWED_UP. */
  alertId: z.uuid('Invalid alert id').optional(),
});
export type ActivityRemarkInput = z.infer<typeof activityRemarkSchema>;
export const closeAlertSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(500, 'Reason: at most 500 characters')
    .optional()
    .transform((v) => v || undefined),
});

export const correctionSchema = z
  .strictObject({
    plantationDate: day.optional(),
    cropId: z.uuid().optional(),
    varietyId: z.uuid().nullable().optional(),
    varietyText: z
      .string()
      .trim()
      .max(60, 'Variety: at most 60 characters')
      .nullable()
      .optional()
      .transform((v) => (v === undefined ? undefined : v || null)),
    reason: z.string().trim().min(10, 'Reason: 10–500 characters').max(500, 'Reason: 10–500 characters'),
    /** The plantation's updatedAt when the form was opened: 409 when it changed since. */
    expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((v) => v.plantationDate !== undefined || v.cropId !== undefined || v.varietyId !== undefined || v.varietyText !== undefined, {
    message: 'Change the plantation date, the crop or the variety',
    path: ['plantationDate'],
  })
  .refine((v) => !v.varietyId || !v.varietyText, {
    message: 'Choose a variety from the list or type one, not both',
    path: ['varietyText'],
  });
export type CorrectionInput = z.infer<typeof correctionSchema>;

/** Farmer record Schedules tab. */
export const farmerScheduleQuery = z.object({
  plantationId: z.uuid().optional(),
  status: csvList(ACTIVITY_STATUSES).optional(),
  /** Include rows replaced by a crop correction (shown greyed). */
  includeSuperseded: booleanQuery.default(false),
});
export type FarmerScheduleQuery = z.infer<typeof farmerScheduleQuery>;

export const farmerActivityParams = z.object({ id: z.uuid('Invalid id'), activityId: z.uuid('Invalid activity id') });
