import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import { exportFormat, fromBeforeTo, istDayField, optionalText, rangeIssue, textOf } from '../field-work/field.shared';

/** Weekly Distributor Reports (step 18b): Admin Panel A14 (frontend/src/api/officerOps.api.ts) and Officer App O8.1–O8.3. */
export const WEEKLY_REPORT_STATUSES = ['SUBMITTED', 'REVIEWED', 'CLARIFICATION_REQUIRED'] as const;
export const FILES_MESSAGE = 'Attach 1 to 5 documents.';

const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();
const filters = {
  officerId: z.uuid('Invalid id').optional(),
  status: csvList(WEEKLY_REPORT_STATUSES).optional(),
  distributorId: z.uuid('Invalid id').optional(),
  from: istDayField.optional(),
  to: istDayField.optional(),
};
export const weeklyReportsQuery = listQuerySchema(['submittedAt'] as const, 'submittedAt', filters).refine(fromBeforeTo, rangeIssue);
export type WeeklyReportsQuery = z.infer<typeof weeklyReportsQuery>;
export const weeklyReportsExportQuery = listQuerySchema(['submittedAt'] as const, 'submittedAt', {
  ...filters,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type WeeklyReportsExportQuery = z.infer<typeof weeklyReportsExportQuery>;

export const reviewSchema = z.strictObject({ remarks: optionalText('Remarks', 500), expectedUpdatedAt });
export type ReviewInput = z.infer<typeof reviewSchema>;
export const clarificationSchema = z.strictObject({ remarks: textOf('Remarks', 10, 500), expectedUpdatedAt });
export type ClarificationInput = z.infer<typeof clarificationSchema>;

// ── Officer App ─────────────────────────────────────────────────────────────
export const myReportsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type MyReportsQuery = z.infer<typeof myReportsQuery>;
export const submitReportSchema = z.strictObject({
  fileKeys: z
    .array(z.string().trim().min(1).max(200), FILES_MESSAGE)
    .min(1, FILES_MESSAGE)
    .max(5, FILES_MESSAGE)
    .refine((v) => new Set(v).size === v.length, 'Each document can be attached once.'),
  additionalInformation: optionalText('Additional Information', 2000),
});
export type SubmitReportInput = z.infer<typeof submitReportSchema>;
