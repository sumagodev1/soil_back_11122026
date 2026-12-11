import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import {
  exportFormat,
  fromBeforeTo,
  istDayField,
  langField,
  optionalText,
  rangeIssue,
  searchField,
  textOf,
} from '../field-work/field.shared';
import { visitPhotosSchema } from '../field-work/visits.shared';
import { LOCATION_FLAGS } from '../farm-visits/farm-visits.validator';

/**
 * Officer visits, admin-assigned visits and Farmer Enquiries (step 18b): Admin Panel A11–A12 (shapes in
 * frontend/src/api/visits.api.ts) and Officer App O4.1, O4.7–O4.10, O5.1–O5.5.
 */
export const VISIT_TYPES = ['EXISTING_FARMER', 'NEW_FARMER_ENQUIRY', 'ADMIN_ASSIGNED'] as const;
export const ASSIGNED_STATUSES = ['ASSIGNED', 'COMPLETED', 'NOT_COMPLETED', 'CANCELLED'] as const;
export const TARGET_TYPES = ['FARMER', 'ENQUIRY'] as const;
export const ENQUIRY_STATUSES = ['OPEN', 'VISITED', 'CLOSED'] as const;
export const MOBILE_MESSAGE = 'Enter a valid 10-digit mobile number.';

const optionalId = () => z.uuid('Invalid id').optional();
const range = { from: istDayField.optional(), to: istDayField.optional() };
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();

// ── Admin Panel ─────────────────────────────────────────────────────────────
const visitFilters = {
  officerId: optionalId(),
  designationId: optionalId(),
  visitType: z.enum(VISIT_TYPES, `Use one of ${VISIT_TYPES.join(', ')}`).optional(),
  purposeId: optionalId(),
  locationFlag: z.enum(LOCATION_FLAGS, `Use one of ${LOCATION_FLAGS.join(', ')}`).optional(),
  criticalFollowUp: booleanQuery.optional(),
  farmerId: optionalId(),
  enquiryId: optionalId(),
  ...range,
};
export const officerVisitsQuery = listQuerySchema(['visitedAt', 'distance'] as const, 'visitedAt', visitFilters).refine(
  fromBeforeTo,
  rangeIssue,
);
export type OfficerVisitsQuery = z.infer<typeof officerVisitsQuery>;
export const officerVisitsExportQuery = listQuerySchema(['visitedAt', 'distance'] as const, 'visitedAt', {
  ...visitFilters,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type OfficerVisitsExportQuery = z.infer<typeof officerVisitsExportQuery>;

export const fieldOfficersQuery = z.object({
  search: searchField,
  designationId: optionalId(),
  districtId: optionalId(),
  activeOnly: booleanQuery.optional(),
});
export type FieldOfficersQuery = z.infer<typeof fieldOfficersQuery>;

export const remarksSchema = z.strictObject({
  adminRemarks: z.string('Admin Remarks are required').trim().max(500, 'Admin Remarks: at most 500 characters'),
  expectedUpdatedAt,
});
export type RemarksInput = z.infer<typeof remarksSchema>;

const assignedFilters = {
  officerId: optionalId(),
  status: csvList(ASSIGNED_STATUSES).optional(),
  targetType: z.enum(TARGET_TYPES, 'Use targetType=FARMER or ENQUIRY').optional(),
  ...range,
};
const assignedSort = { sortOrder: z.enum(['asc', 'desc']).default('asc') };
export const assignedVisitsQuery = listQuerySchema(['dueDate', 'assignedAt'] as const, 'dueDate', {
  ...assignedFilters,
  ...assignedSort,
}).refine(fromBeforeTo, rangeIssue);
export type AssignedVisitsQuery = z.infer<typeof assignedVisitsQuery>;
export const assignedVisitsExportQuery = listQuerySchema(['dueDate', 'assignedAt'] as const, 'dueDate', {
  ...assignedFilters,
  ...assignedSort,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type AssignedVisitsExportQuery = z.infer<typeof assignedVisitsExportQuery>;

export const targetsQuery = z.object({ officerId: z.uuid('Choose an officer.'), search: searchField });
export type TargetsQuery = z.infer<typeof targetsQuery>;

export const assignVisitSchema = z.strictObject({
  officerId: z.uuid('Choose an active officer.'),
  farmerId: z
    .uuid('Choose a farmer or an enquiry.')
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  enquiryId: z
    .uuid('Choose an open enquiry of the selected officer.')
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  dueDate: z.iso.date('Choose a due date.'),
  instructions: textOf('Instructions', 10, 500),
});
export type AssignVisitInput = z.infer<typeof assignVisitSchema>;
export const cancelAssignedSchema = z.strictObject({ reason: optionalText('Reason', 300) });
export type CancelAssignedInput = z.infer<typeof cancelAssignedSchema>;

const enquiryFilters = {
  officerId: optionalId(),
  status: csvList(ENQUIRY_STATUSES).optional(),
  districtId: optionalId(),
  talukaId: optionalId(),
  ...range,
};
export const enquiriesQuery = listQuerySchema(['createdAt', 'lastVisitAt'] as const, 'createdAt', enquiryFilters).refine(
  fromBeforeTo,
  rangeIssue,
);
export type EnquiriesQuery = z.infer<typeof enquiriesQuery>;
export const enquiriesExportQuery = listQuerySchema(['createdAt', 'lastVisitAt'] as const, 'createdAt', {
  ...enquiryFilters,
  format: exportFormat,
}).refine(fromBeforeTo, rangeIssue);
export type EnquiriesExportQuery = z.infer<typeof enquiriesExportQuery>;

export const closeEnquirySchema = z.strictObject({ closingRemarks: textOf('Closing Remarks', 10, 300), expectedUpdatedAt });
export type CloseEnquiryInput = z.infer<typeof closeEnquirySchema>;

// ── Officer App ─────────────────────────────────────────────────────────────
const appPaging = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const appLangQuery = z.object({ lang: langField });

/** O4.1 */
export const myFarmersQuery = z.object({
  search: searchField,
  isNew: booleanQuery.optional(),
  priority: z.enum(['NORMAL', 'HIGH', 'CRITICAL'], 'Use priority=NORMAL, HIGH or CRITICAL').optional(),
  talukaId: optionalId(),
  lastVisit: z
    .enum(['LAST_7_DAYS', 'LAST_30_DAYS', 'OVER_30_DAYS', 'NEVER'], 'Use LAST_7_DAYS, LAST_30_DAYS, OVER_30_DAYS or NEVER')
    .optional(),
  ...appPaging,
});
export type MyFarmersQuery = z.infer<typeof myFarmersQuery>;

/** O4.7 */
export const myEnquiriesQuery = z.object({ status: csvList(ENQUIRY_STATUSES).optional(), search: searchField, ...appPaging });
export type MyEnquiriesQuery = z.infer<typeof myEnquiriesQuery>;
/** O4.8 */
export const enquirySchema = z.strictObject({
  personName: textOf('Name', 2, 100),
  mobile: z
    .string(MOBILE_MESSAGE)
    .trim()
    .regex(/^[6-9]\d{9}$/, MOBILE_MESSAGE),
  districtId: z.uuid('Choose a district.'),
  talukaId: z.uuid('Choose a taluka of the selected district.'),
  village: optionalText('Village', 100),
  addressLandmark: optionalText('Address / Landmark', 250),
  cropsOfInterest: optionalText('Crops of interest', 200),
  enquiryDetails: textOf('Enquiry details', 10, 500),
});
export type EnquiryInput = z.infer<typeof enquirySchema>;
/** O4.10 */
export const appCloseEnquirySchema = z.strictObject({ closingRemarks: textOf('Closing Remarks', 10, 300) });

/** O5.1 */
export const myVisitsQuery = z
  .object({
    ...range,
    visitType: z.enum(VISIT_TYPES, `Use one of ${VISIT_TYPES.join(', ')}`).optional(),
    purposeId: optionalId(),
    ...appPaging,
    lang: langField,
  })
  .refine(fromBeforeTo, rangeIssue);
export type MyVisitsQuery = z.infer<typeof myVisitsQuery>;
/** O5.3 */
export const myAssignedQuery = z.object({ status: csvList(ASSIGNED_STATUSES).optional(), ...appPaging });
export type MyAssignedQuery = z.infer<typeof myAssignedQuery>;

const nullableId = (message: string) =>
  z
    .uuid(message)
    .nullable()
    .optional()
    .transform((v) => v ?? null);
/** O5.5 */
export const recordVisitSchema = z.strictObject({
  visitType: z.enum(VISIT_TYPES, `Use one of ${VISIT_TYPES.join(', ')}`),
  farmerId: nullableId('Invalid farmer id'),
  enquiryId: nullableId('Invalid enquiry id'),
  assignedVisitId: nullableId('Invalid assigned visit id'),
  criticalFollowUp: z.boolean('criticalFollowUp is required').default(false),
  purposeId: z.uuid('Choose a visit purpose.'),
  activitiesPerformed: textOf('Activities performed', 10, 1000),
  visitOutcome: textOf('Visit outcome', 10, 500),
  nextFollowUpDate: istDayField.nullable().optional(),
  remarks: optionalText('Remarks', 500).nullable(),
  photos: visitPhotosSchema,
  visitAddress: optionalText('Visit address', 300).nullable(),
});
export type RecordVisitInput = z.infer<typeof recordVisitSchema>;
