import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import { exportFormat, fromBeforeTo, istDayField, rangeIssue } from '../field-work/field.shared';

/** Area Alerts (step 19, DA13): frontend/src/api/monitoring.api.ts `areaAlertsApi`. */
export const AREA_ALERT_TYPES = ['OUTSIDE_AREA', 'AREA_NOT_VERIFIED', 'CROSS_AREA'] as const;
export const REVIEW_STATUSES = ['NEW', 'REVIEWED'] as const;
export const REMARKS_MAX = 500;

const filters = {
  type: csvList(AREA_ALERT_TYPES).optional(),
  reviewStatus: z.enum(REVIEW_STATUSES, 'Use reviewStatus=NEW or REVIEWED').optional(),
  distributorId: z.uuid('Invalid distributor id').optional(),
  tierId: z.uuid('Invalid tier id').optional(),
  locationId: z.uuid('Invalid id').optional(),
  from: istDayField.optional(),
  to: istDayField.optional(),
};
const sorts = ['saleAt', 'createdAt'] as const;
export const areaAlertsQuery = listQuerySchema(sorts, 'saleAt', filters).refine(fromBeforeTo, rangeIssue);
export type AreaAlertsQuery = z.infer<typeof areaAlertsQuery>;
export const areaAlertsExportQuery = listQuerySchema(sorts, 'saleAt', { ...filters, format: exportFormat }).refine(
  fromBeforeTo,
  rangeIssue,
);
export type AreaAlertsExportQuery = z.infer<typeof areaAlertsExportQuery>;

export const reviewSchema = z.strictObject({
  reviewStatus: z.enum(REVIEW_STATUSES, 'Choose New or Reviewed.'),
  /** ≤ 500 (trimmed); '' clears the remarks; omitted keeps them. */
  remarks: z.string('Remarks must be text').trim().max(REMARKS_MAX, `Remarks: at most ${REMARKS_MAX} characters`).optional(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
});
export type ReviewInput = z.infer<typeof reviewSchema>;
