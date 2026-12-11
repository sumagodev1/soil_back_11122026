import type { DistributorTaskStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { NotFoundError } from '../../shared/errors/AppError';
import { people, personOf } from '../farmers/farmers.shared';
import { registerFileAccess } from '../files/files.service';
import { villageRefs } from '../field-work/field.shared';
import type { DistributorAudienceInput } from './distributor-tasks.validator';

/**
 * Pieces shared by the Admin Panel's Distributor Tasks and the Distributor app's tasks (step 18a): constants, the
 * admin response shapes (frontend/src/api/tasks.api.ts), locks and the report photo access rule.
 */
export const BATCH_ENTITY = 'distributor_task';
/** StoredFile refType of the report photo (refId = the copy id). */
export const REPORT_FILE_REF = 'distributor_task';
export const DistributorTaskAudit = {
  CREATED: 'DISTRIBUTOR_TASK_CREATED',
  UPDATED: 'DISTRIBUTOR_TASK_UPDATED',
  CANCELLED: 'DISTRIBUTOR_TASK_CANCELLED',
  REMINDED: 'DISTRIBUTOR_TASK_REMINDED',
  REPORT_SUBMITTED: 'DISTRIBUTOR_TASK_REPORT_SUBMITTED',
  REVIEWED: 'DISTRIBUTOR_TASK_REVIEWED',
  EXPORTED: 'DISTRIBUTOR_TASKS_EXPORTED',
  REPORTS_EXPORTED: 'DISTRIBUTOR_TASK_REPORTS_EXPORTED',
} as const;

export const OPEN: DistributorTaskStatus[] = ['PENDING', 'OVERDUE'];
export const DONE: DistributorTaskStatus[] = ['COMPLETED', 'COMPLETED_LATE'];
export const STATUS_LABEL: Record<DistributorTaskStatus, string> = {
  PENDING: 'Pending',
  OVERDUE: 'Overdue',
  COMPLETED: 'Completed',
  COMPLETED_LATE: 'Completed Late',
  CANCELLED: 'Cancelled',
};
export const TASK_TYPE_LIST = 'distributor_task_type';

/**
 * The report photo opens for the copy's distributor's linked user, Super Admin, the uploader (filesService.canOpen)
 * and distributor_tasks:view with scope ALL, or OWN when the caller created the admin task.
 */
registerFileAccess(REPORT_FILE_REF, async (access, refId) => {
  const c = await prisma.distributorTask.findUnique({
    where: { id: refId },
    select: { distributor: { select: { userId: true } }, batch: { select: { createdById: true } } },
  });
  if (!c) return false;
  if (c.distributor.userId && c.distributor.userId === access.userId) return true;
  const scope = access.scopeOf('distributor_tasks:view');
  return scope === 'ALL' || (scope === 'OWN' && c.batch.createdById === access.userId);
});

/** The admin task for a view or action: 404 when missing; OWN scope checked on every key. */
export async function findBatch(access: AccessContext, id: string, keys: string | string[]) {
  const b = await prisma.distributorTaskBatch.findUnique({ where: { id }, select: { id: true, createdById: true } });
  if (!b) throw new NotFoundError('Task');
  for (const key of ([] as string[]).concat(keys)) assertOwnership(access, key, b.createdById);
  return b;
}

/** Locks the admin task row for the rest of the transaction and returns it. */
export async function lockBatch(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_distributor_task_batches WHERE id = ${id}::uuid FOR UPDATE`;
  const b = await tx.distributorTaskBatch.findUnique({ where: { id } });
  if (!b) throw new NotFoundError('Task');
  return b;
}

/** Locks the batch's open copies (all, or of these distributors) in id order and returns them. */
export async function lockOpenCopies(tx: Prisma.TransactionClient, batchId: string, distributorIds?: string[]) {
  const rows = distributorIds
    ? await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM sct_distributor_tasks
         WHERE batch_id = ${batchId}::uuid AND status IN ('PENDING', 'OVERDUE') AND distributor_id = ANY(${distributorIds}::uuid[])
         ORDER BY id FOR UPDATE`
    : await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM sct_distributor_tasks
         WHERE batch_id = ${batchId}::uuid AND status IN ('PENDING', 'OVERDUE') ORDER BY id FOR UPDATE`;
  if (!rows.length) return [];
  return tx.distributorTask.findMany({ where: { id: { in: rows.map((r) => r.id) } }, orderBy: { id: 'asc' } });
}

/** Locks one copy and returns it with its report. */
export async function lockCopy(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_distributor_tasks WHERE id = ${id}::uuid FOR UPDATE`;
  const c = await tx.distributorTask.findUnique({ where: { id }, include: { report: true, batch: { select: { createdById: true } } } });
  if (!c) throw new NotFoundError('Task');
  return c;
}

// ── Admin response shapes ───────────────────────────────────────────────────
export const batchInclude = { taskType: { select: { id: true, name: true } } } satisfies Prisma.DistributorTaskBatchInclude;
export type BatchRow = Prisma.DistributorTaskBatchGetPayload<{ include: typeof batchInclude }>;

const zeroCounts = () => ({ total: 0, pending: 0, overdue: 0, completed: 0, completedLate: 0, cancelled: 0, toReview: 0 });
export type CopyCounts = ReturnType<typeof zeroCounts>;

/** Copy counts per admin task. */
export async function copyCounts(batchIds: string[]) {
  const out = new Map<string, CopyCounts>();
  if (!batchIds.length) return out;
  const [byStatus, toReview] = await Promise.all([
    prisma.distributorTask.groupBy({ by: ['batchId', 'status'], where: { batchId: { in: batchIds } }, _count: { _all: true } }),
    prisma.distributorTask.groupBy({
      by: ['batchId'],
      where: { batchId: { in: batchIds }, reviewStatus: 'NOT_REVIEWED' },
      _count: { _all: true },
    }),
  ]);
  for (const id of batchIds) out.set(id, zeroCounts());
  const key: Record<DistributorTaskStatus, keyof CopyCounts> = {
    PENDING: 'pending',
    OVERDUE: 'overdue',
    COMPLETED: 'completed',
    COMPLETED_LATE: 'completedLate',
    CANCELLED: 'cancelled',
  };
  for (const r of byStatus) {
    const c = out.get(r.batchId)!;
    c[key[r.status]] += r._count._all;
    c.total += r._count._all;
  }
  for (const r of toReview) out.get(r.batchId)!.toReview = r._count._all;
  return out;
}

/** OPEN = at least one PENDING / OVERDUE copy; CANCELLED = every copy cancelled; else CLOSED. */
export const stateOf = (c: CopyCounts) =>
  c.pending + c.overdue > 0 ? 'OPEN' : c.total > 0 && c.cancelled === c.total ? 'CANCELLED' : 'CLOSED';

/** AdminDistributorTask rows. */
export async function toTasks(rows: BatchRow[]) {
  const [counts, villages, users] = await Promise.all([
    copyCounts(rows.map((r) => r.id)),
    villageRefs(rows.map((r) => r.villageId)),
    people(rows.map((r) => r.createdById)),
  ]);
  return rows.map((b) => {
    const c = counts.get(b.id)!;
    const v = b.villageId ? villages.get(b.villageId) : undefined;
    return {
      id: b.id,
      title: b.title,
      taskType: b.taskType,
      village: v ? { id: v.id, name: v.name, path: v.path } : null,
      dueAt: b.dueAt,
      photoRequired: b.photoRequired,
      state: stateOf(c),
      counts: c,
      createdBy: personOf(users, b.createdById),
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
      lastRemindedAt: b.lastRemindedAt,
    };
  });
}

/** AdminDistributorTaskDetail. */
export async function taskDetail(id: string) {
  const b = await prisma.distributorTaskBatch.findUnique({ where: { id }, include: batchInclude });
  if (!b) throw new NotFoundError('Task');
  const [[row], users] = await Promise.all([toTasks([b]), people([b.updatedById])]);
  return {
    ...row!,
    instructions: b.instructions,
    audience: b.audience as DistributorAudienceInput,
    audienceLabel: b.audienceLabel,
    updatedBy: personOf(users, b.updatedById),
  };
}

export const copyInclude = {
  distributor: {
    select: {
      id: true,
      code: true,
      businessName: true,
      ownerName: true,
      mobile: true,
      accountStatus: true,
      tier: { select: { id: true, name: true } },
    },
  },
  report: { select: { photoKey: true, completionRemarks: true } },
} satisfies Prisma.DistributorTaskInclude;
export type CopyRow = Prisma.DistributorTaskGetPayload<{ include: typeof copyInclude }>;

/** DistributorTaskAssignee. */
export function toAssignee(c: CopyRow) {
  return {
    taskId: c.id,
    distributor: c.distributor,
    status: c.status,
    dueAt: c.dueAt,
    completedAt: c.completedAt,
    reviewStatus: c.reviewStatus,
    reviewedAt: c.reviewedAt,
    hasPhoto: !!c.report?.photoKey,
    remarksPreview: c.report ? c.report.completionRemarks.slice(0, 120) : null,
    cancelledAt: c.cancelledAt,
    cancelReason: c.cancelReason,
  };
}

/** DistributorTaskAssigneeDetail of a batch's copy (404 when the distributor has no copy of it). */
export async function assigneeDetail(batchId: string, distributorId: string) {
  const c = await prisma.distributorTask.findUnique({
    where: { batchId_distributorId: { batchId, distributorId } },
    include: { ...copyInclude, report: true, taskType: { select: { id: true, name: true } } },
  });
  if (!c) throw new NotFoundError('Task copy');
  const [villages, users] = await Promise.all([villageRefs([c.villageId]), people([c.reviewedById])]);
  const v = c.villageId ? villages.get(c.villageId) : undefined;
  const r = c.report;
  return {
    ...toAssignee(c),
    title: c.title,
    taskType: c.taskType,
    instructions: c.instructions,
    village: v ? { id: v.id, name: v.name, path: v.path } : null,
    photoRequired: c.photoRequired,
    report: r
      ? {
          completionRemarks: r.completionRemarks,
          photo: r.photoKey
            ? {
                fileKey: r.photoKey,
                latitude: Number(r.photoLatitude),
                longitude: Number(r.photoLongitude),
                accuracyM: Number(r.photoAccuracyM),
                capturedAt: r.photoCapturedAt,
              }
            : null,
          farmVisitId: r.farmVisitId,
          submittedAt: r.submittedAt,
          isLate: r.isLate,
        }
      : null,
    review: c.reviewStatus
      ? { status: c.reviewStatus, remarks: c.reviewRemarks, by: personOf(users, c.reviewedById), at: c.reviewedAt }
      : null,
    parentTaskId: c.batchId,
  };
}
