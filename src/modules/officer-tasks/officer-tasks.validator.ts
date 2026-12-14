import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import {
  exportFormat,
  fromBeforeTo,
  istDayField,
  langField,
  livePhotoSchema,
  optionalText,
  rangeIssue,
  searchField,
  textOf,
} from '../field-work/field.shared';

/**
 * Officer tasks (Admin Panel A08–A10; Officer App Module 4 / 12, O2.1–O2.6, O3.1). Admin shapes:
 * frontend/src/api/tasks.api.ts.
 */
export const OFFICER_TASK_STATUSES = ['PENDING', 'IN_PROGRESS', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE', 'CANCELLED'] as const;
export const OFFICER_TASK_SOURCES = ['ADMIN_ASSIGNED', 'OFFICER_CREATED'] as const;
/** Copies per admin "Create Task". */
export const MAX_OFFICER_COPIES = 500;
export const MAX_ATTACHMENTS = 5;

const ids = z.array(z.uuid('Invalid id')).max(200, 'At most 200 values').default([]);

/** Task fields (admin create / edit, app O2.3 / O2.4). Date rules that depend on now are checked by the service. */
export const officerTaskFields = {
  title: textOf('Title', 5, 120),
  description: textOf('Description', 1, 1000),
  startAt: z.iso.datetime({ offset: true, message: 'Choose the start date and time.' }),
  endAt: z.iso.datetime({ offset: true, message: 'Choose the end date and time.' }),
  /** An active task_priority value. */
  priorityId: z.uuid('Choose a priority.'),
  /** An active task_category value. */
  categoryId: z.uuid('Choose a category.'),
  /** ≤ 5 TASK_ATTACHMENT uploads (on edit: the full list). */
  attachmentFileKeys: z
    .array(z.string().trim().min(1).max(200))
    .max(MAX_ATTACHMENTS, 'Attach up to 5 files.')
    .default([])
    .refine((keys) => new Set(keys).size === keys.length, 'The same file is attached twice.'),
};
const endAfterStart = (v: { startAt: string; endAt: string }) => new Date(v.endAt).getTime() > new Date(v.startAt).getTime();
const endIssue = { message: 'End date and time must be later than start date and time.', path: ['endAt'] };
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();

/**
 * Who gets a copy (ACTIVE live officers). SELECTED: named officers (1–500). FILTERED: Position (designationIds) AND
 * District (districtIds: the officer covers one of them); at least one list non-empty.
 */
export const officerAudienceSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      mode: z.literal('SELECTED'),
      officerIds: z
        .array(z.uuid('Invalid officer id'))
        .min(1, 'Choose officers or at least one filter.')
        .max(MAX_OFFICER_COPIES, 'Narrow the audience to 500 or fewer officers.'),
    }),
    z.strictObject({ mode: z.literal('FILTERED'), designationIds: ids, districtIds: ids }),
  ],
  'Choose officers or at least one filter.',
);
export type OfficerAudienceInput = z.infer<typeof officerAudienceSchema>;

export const createOfficerTaskSchema = z
  .strictObject({ ...officerTaskFields, audience: officerAudienceSchema })
  .refine(endAfterStart, endIssue);
export type CreateOfficerTaskInput = z.infer<typeof createOfficerTaskSchema>;
export const updateOfficerTaskSchema = z.strictObject({ ...officerTaskFields, expectedUpdatedAt }).refine(endAfterStart, endIssue);
export type UpdateOfficerTaskInput = z.infer<typeof updateOfficerTaskSchema>;
export type OfficerTaskFieldsInput = Omit<UpdateOfficerTaskInput, 'expectedUpdatedAt'>;
export const officerAudiencePreviewSchema = z.strictObject({ audience: officerAudienceSchema });
export type OfficerAudiencePreviewInput = z.infer<typeof officerAudiencePreviewSchema>;
export const cancelOfficerTaskSchema = z.strictObject({ reason: optionalText('Reason', 300) });
export type CancelOfficerTaskInput = z.infer<typeof cancelOfficerTaskSchema>;

// ── Admin lists ─────────────────────────────────────────────────────────────
export const officerCandidatesQuery = z.object({
  search: searchField,
  designationId: z.uuid().optional(),
  districtId: z.uuid().optional(),
});
export type OfficerCandidatesQuery = z.infer<typeof officerCandidatesQuery>;

const taskFilters = {
  officerId: z.uuid().optional(),
  designationId: z.uuid().optional(),
  /** Comma list of statuses. */
  status: csvList(OFFICER_TASK_STATUSES).optional(),
  source: z.enum(OFFICER_TASK_SOURCES).optional(),
  priorityId: z.uuid().optional(),
  categoryId: z.uuid().optional(),
  late: booleanQuery.optional(),
  batchId: z.uuid().optional(),
  /** The task's start–end period overlaps from–to (IST dates). */
  from: istDayField.optional(),
  to: istDayField.optional(),
};
const taskSort = ['startAt', 'endAt', 'createdAt'] as const;
export const officerTasksQuery = listQuerySchema(taskSort, 'createdAt', taskFilters).refine(fromBeforeTo, rangeIssue);
export type OfficerTasksQuery = z.infer<typeof officerTasksQuery>;
export const exportOfficerTasksQuery = z
  .object({
    search: searchField,
    ...taskFilters,
    sortBy: z.enum(taskSort).default('createdAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: exportFormat,
  })
  .refine(fromBeforeTo, rangeIssue);
export type ExportOfficerTasksQuery = z.infer<typeof exportOfficerTasksQuery>;

const reportFilters = {
  officerId: z.uuid().optional(),
  designationId: z.uuid().optional(),
  source: z.enum(OFFICER_TASK_SOURCES).optional(),
  priorityId: z.uuid().optional(),
  categoryId: z.uuid().optional(),
  reviewStatus: z.enum(['NOT_REVIEWED', 'REVIEWED']).optional(),
  late: booleanQuery.optional(),
  /** Completed on or after / before these IST dates. */
  from: istDayField.optional(),
  to: istDayField.optional(),
};
const reportSort = ['completedAt', 'endAt'] as const;
export const taskReportsQuery = listQuerySchema(reportSort, 'completedAt', reportFilters).refine(fromBeforeTo, rangeIssue);
export type TaskReportsQuery = z.infer<typeof taskReportsQuery>;
export const exportTaskReportsQuery = z
  .object({
    search: searchField,
    ...reportFilters,
    sortBy: z.enum(reportSort).default('completedAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: exportFormat,
  })
  .refine(fromBeforeTo, rangeIssue);
export type ExportTaskReportsQuery = z.infer<typeof exportTaskReportsQuery>;
export const taskIdParam = z.object({ taskId: z.uuid('Invalid task id') });

const dailyFilters = {
  officerId: z.uuid().optional(),
  designationId: z.uuid().optional(),
  /** IST dates; default today. */
  from: istDayField.optional(),
  to: istDayField.optional(),
};
export const dailyReportsQuery = z
  .object({
    ...dailyFilters,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine(fromBeforeTo, rangeIssue);
export type DailyReportsQuery = z.infer<typeof dailyReportsQuery>;
export const dailySummaryQuery = z.object(dailyFilters).refine(fromBeforeTo, rangeIssue);
export type DailySummaryQuery = z.infer<typeof dailySummaryQuery>;
export const exportDailyReportsQuery = z.object({ ...dailyFilters, format: exportFormat }).refine(fromBeforeTo, rangeIssue);
export type ExportDailyReportsQuery = z.infer<typeof exportDailyReportsQuery>;

// ── Officer app ─────────────────────────────────────────────────────────────
export const OFFICER_APP_TABS = ['TODAY', 'PENDING', 'IN_PROGRESS', 'COMPLETED', 'OVERDUE'] as const;
export const appTasksQuery = z
  .object({
    tab: z.enum(OFFICER_APP_TABS, 'Use tab=TODAY, PENDING, IN_PROGRESS, COMPLETED or OVERDUE'),
    source: z.enum(OFFICER_TASK_SOURCES).optional(),
    priorityId: z.uuid().optional(),
    categoryId: z.uuid().optional(),
    from: istDayField.optional(),
    to: istDayField.optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    lang: langField,
  })
  .refine(fromBeforeTo, rangeIssue);
export type AppOfficerTasksQuery = z.infer<typeof appTasksQuery>;
export const appLangQuery = z.object({ lang: langField });
export const appCreateTaskSchema = z.strictObject(officerTaskFields).refine(endAfterStart, endIssue);
export const appUpdateTaskSchema = appCreateTaskSchema;
export const completeTaskSchema = z.strictObject({
  completionRemarks: textOf('Completion remarks', 10, 500),
  /** ≤ 3 live-camera TASK_REPORT_PHOTO uploads. */
  photos: z.array(livePhotoSchema).max(3, 'Add up to 3 photos.').default([]),
  /** ≤ 3 TASK_COMPLETION_DOC uploads. */
  documentFileKeys: z
    .array(z.string().trim().min(1).max(200))
    .max(3, 'Attach up to 3 documents.')
    .default([])
    .refine((keys) => new Set(keys).size === keys.length, 'The same file is attached twice.'),
  location: z
    .strictObject({
      latitude: z.number('Latitude is required').min(-90).max(90),
      longitude: z.number('Longitude is required').min(-180).max(180),
      address: optionalText('Address', 300),
    })
    .nullable()
    .optional(),
});
export type CompleteTaskInput = z.infer<typeof completeTaskSchema>;
export const dailyWorkQuery = z.object({ date: istDayField, lang: langField });
