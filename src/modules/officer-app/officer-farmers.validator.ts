import { z } from 'zod';
import { ACTIVITY_STATUSES } from '../schedules/schedules.shared';
import { csvList } from '../support/support.validator';

/** Officer App O4.2–O4.6 (Officer App API §8.4). Field paths: body.<field>, body.fields.<fieldKey>. */
export const officerFarmerParam = z.object({ farmerId: z.uuid('Invalid id') });
export const officerFarmerActivityParam = z.object({ farmerId: z.uuid('Invalid id'), activityId: z.uuid('Invalid id') });

/** O4.3 */
export const officerFarmerScheduleQuery = z.object({
  /** UPCOMING | DUE_TODAY | COMPLETED | MISSED (comma for many). */
  status: csvList(ACTIVITY_STATUSES).optional(),
  plantationId: z.uuid('Invalid id').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type OfficerFarmerScheduleQuery = z.infer<typeof officerFarmerScheduleQuery>;

/** O4.4 (length proposed by the API doc: 10–500). */
export const officerActivityRemarkSchema = z.strictObject({
  remarks: z.string('Remarks are required.').trim().min(10, 'Remarks: 10–500 characters').max(500, 'Remarks: 10–500 characters'),
});

/** O4.6: keys = fieldKeys of O4.5 (checked by the service: 403 for a field that is not enabled). */
export const officerFarmerUpdateSchema = z.strictObject({
  fields: z
    .record(z.string().regex(/^[A-Za-z]{1,40}$/, 'Unknown field'), z.unknown(), 'Send the fields to change.')
    .refine((v) => Object.keys(v).length > 0, 'At least one field must change.'),
  updateRemarks: z
    .string('Update Remarks are required.')
    .trim()
    .min(10, 'Update Remarks: 10–300 characters')
    .max(300, 'Update Remarks: 10–300 characters'),
});
export type OfficerFarmerUpdateInput = z.infer<typeof officerFarmerUpdateSchema>;
