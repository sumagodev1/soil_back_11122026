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
 * Distributor tasks (Admin Panel §8.7 DA22–DA23; Distributor App Module 12, D10.1–D10.3). Admin shapes:
 * frontend/src/api/tasks.api.ts.
 */
export const DISTRIBUTOR_TASK_STATUSES = ['PENDING', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE', 'CANCELLED'] as const;
export const TASK_STATES = ['OPEN', 'CLOSED', 'CANCELLED'] as const;
export const REVIEW_STATUSES = ['NOT_REVIEWED', 'REVIEWED'] as const;
/** Copies per admin task. */
export const MAX_DISTRIBUTOR_COPIES = 2000;

const ids = z.array(z.uuid('Invalid id')).max(200, 'At most 200 values').default([]);
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();

/**
 * Who gets a copy (live distributors whose account is ACTIVE). SELECTED: named distributors (1–2000).
 * FILTERED: Role (tierIds) AND areas overlapping a location (locationIds); at least one list non-empty.
 */
export const distributorAudienceSchema = z.discriminatedUnion(
  'mode',
  [
    z.strictObject({
      mode: z.literal('SELECTED'),
      distributorIds: z
        .array(z.uuid('Invalid distributor id'))
        .min(1, 'Choose distributors or at least one filter.')
        .max(5000, 'Narrow the audience to 2,000 or fewer distributors.'),
    }),
    z.strictObject({ mode: z.literal('FILTERED'), tierIds: ids, locationIds: ids }),
  ],
  'Choose distributors or at least one filter.',
);
export type DistributorAudienceInput = z.infer<typeof distributorAudienceSchema>;

const taskFields = {
  title: textOf('Title', 5, 120),
  /** An active distributor_task_type value. */
  taskTypeId: z.uuid('Choose a task type.'),
  instructions: textOf('Instructions', 1, 1000),
  /** An active VILLAGE, or null. */
  villageId: z
    .uuid('Choose a village.')
    .nullable()
    .optional()
    .transform((v) => v ?? null),
  /** Later than now (server time); on edit only when changed. */
  dueAt: z.iso.datetime({ offset: true, message: 'Choose the due date and time.' }),
  photoRequired: z.boolean('Choose whether a photo is required.'),
};

export const createDistributorTaskSchema = z.strictObject({ ...taskFields, audience: distributorAudienceSchema });
export type CreateDistributorTaskInput = z.infer<typeof createDistributorTaskSchema>;

export const updateDistributorTaskSchema = z.strictObject({ ...taskFields, expectedUpdatedAt });
export type UpdateDistributorTaskInput = z.infer<typeof updateDistributorTaskSchema>;

export const distributorAudiencePreviewSchema = z.strictObject({ audience: distributorAudienceSchema });
export type DistributorAudiencePreviewInput = z.infer<typeof distributorAudiencePreviewSchema>;

export const cancelDistributorTaskSchema = z.strictObject({
  /** Only these distributors' open copies (all open copies when omitted). */
  distributorIds: z
    .array(z.uuid('Invalid distributor id'))
    .min(1, 'Choose at least one distributor.')
    .max(MAX_DISTRIBUTOR_COPIES)
    .optional(),
  reason: optionalText('Reason', 300),
});
export type CancelDistributorTaskInput = z.infer<typeof cancelDistributorTaskSchema>;

/** Mark Reviewed (Distributor and Officer task reports). */
export const reviewSchema = z.strictObject({ remarks: optionalText('Remarks', 500) });
export type ReviewInput = z.infer<typeof reviewSchema>;

// ── Admin lists ─────────────────────────────────────────────────────────────
const taskFilters = {
  taskTypeId: z.uuid().optional(),
  state: z.enum(TASK_STATES).optional(),
  /** At least one copy OVERDUE (true) / none (false). */
  hasOverdue: booleanQuery.optional(),
  /** At least one report NOT_REVIEWED (true) / none (false). */
  toReview: booleanQuery.optional(),
  /** Has a copy for this distributor. */
  distributorId: z.uuid().optional(),
  /** The task's village is this location or inside it. */
  villageId: z.uuid().optional(),
  /** Due on or after this IST date. */
  from: istDayField.optional(),
  /** Due on or before this IST date. */
  to: istDayField.optional(),
};
const taskSort = ['dueAt', 'createdAt'] as const;
export const distributorTasksQuery = listQuerySchema(taskSort, 'createdAt', taskFilters).refine(fromBeforeTo, rangeIssue);
export type DistributorTasksQuery = z.infer<typeof distributorTasksQuery>;
export const exportDistributorTasksQuery = z
  .object({
    search: searchField,
    ...taskFilters,
    sortBy: z.enum(taskSort).default('createdAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: exportFormat,
  })
  .refine(fromBeforeTo, rangeIssue);
export type ExportDistributorTasksQuery = z.infer<typeof exportDistributorTasksQuery>;

const assigneeFilters = {
  /** Comma list of copy statuses. */
  status: csvList(DISTRIBUTOR_TASK_STATUSES).optional(),
  reviewStatus: z.enum(REVIEW_STATUSES).optional(),
};
const assigneeSort = ['distributor', 'completedAt'] as const;
/** sortOrder: default asc for distributor, desc for completedAt. */
export const assigneesQuery = listQuerySchema(assigneeSort, 'distributor', {
  ...assigneeFilters,
  sortOrder: z.enum(['asc', 'desc']).optional(),
});
export type AssigneesQuery = z.infer<typeof assigneesQuery>;
export const exportAssigneesQuery = z.object({
  search: searchField,
  ...assigneeFilters,
  sortBy: z.enum(assigneeSort).default('distributor'),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  format: exportFormat,
});
export type ExportAssigneesQuery = z.infer<typeof exportAssigneesQuery>;

export const assigneeParams = z.object({ id: z.uuid('Invalid id'), distributorId: z.uuid('Invalid distributor id') });

// ── Distributor app ─────────────────────────────────────────────────────────
export const APP_TABS = ['TODAY', 'PENDING', 'COMPLETED', 'OVERDUE'] as const;
export const appTasksQuery = z.object({
  tab: z.enum(APP_TABS, 'Use tab=TODAY, PENDING, COMPLETED or OVERDUE').default('TODAY'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  lang: langField,
});
export type AppTasksQuery = z.infer<typeof appTasksQuery>;
export const appLangQuery = z.object({ lang: langField });
export const taskIdParam = z.object({ taskId: z.uuid('Invalid task id') });

export const taskReportSchema = z.strictObject({
  completionRemarks: textOf('Completion remarks', 10, 500),
  /** Live-camera TASK_REPORT_PHOTO (required when the task needs a photo). */
  photo: livePhotoSchema.nullable().optional(),
  /** One of your farm visits for this task (farm visits come with step 18b). */
  farmVisitId: z.uuid('Choose one of your farm visits for this task.').nullable().optional(),
});
export type TaskReportInput = z.infer<typeof taskReportSchema>;
