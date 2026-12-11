import type { DistributorTaskStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import { addDays, istStart, livePhotoIssues, nameIn, villageRefs } from '../field-work/field.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { todayIst } from '../profiles/profiles.shared';
import { recipients } from '../support/support.recipients';
import { BATCH_ENTITY, DistributorTaskAudit, lockCopy, REPORT_FILE_REF, STATUS_LABEL } from './distributor-tasks.shared';
import type { AppTasksQuery, TaskReportInput } from './distributor-tasks.validator';

/**
 * The Distributor app's tasks (D10.1–D10.3): the caller's own copies only (404 otherwise). Not limited to approved
 * profiles (tasks go to ACTIVE accounts). Never a farmer on a task.
 */
const taskType = { select: { id: true, name: true, translations: true } } as const;

function tabWhere(tab: AppTasksQuery['tab']): {
  where: Prisma.DistributorTaskWhereInput;
  orderBy: Prisma.DistributorTaskOrderByWithRelationInput[];
} {
  const today = todayIst();
  switch (tab) {
    case 'TODAY':
      return {
        where: { status: { not: 'CANCELLED' }, dueAt: { gte: istStart(today), lt: istStart(addDays(today, 1)) } },
        orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
      };
    case 'PENDING':
      return { where: { status: 'PENDING' }, orderBy: [{ dueAt: 'asc' }, { id: 'asc' }] };
    case 'OVERDUE':
      return { where: { status: 'OVERDUE' }, orderBy: [{ dueAt: 'asc' }, { id: 'asc' }] };
    case 'COMPLETED':
      // Newest first: completed or cancelled time.
      return {
        where: { status: { in: ['COMPLETED', 'COMPLETED_LATE', 'CANCELLED'] } },
        orderBy: [{ completedAt: { sort: 'desc', nulls: 'last' } }, { cancelledAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      };
  }
}

async function ownCopy(distributorId: string, taskId: string) {
  const c = await prisma.distributorTask.findUnique({ where: { id: taskId }, include: { report: true, taskType } });
  if (!c || c.distributorId !== distributorId) throw new NotFoundError('Task');
  return c;
}

async function detail(distributorId: string, taskId: string, lang: string) {
  const c = await ownCopy(distributorId, taskId);
  const villages = await villageRefs([c.villageId]);
  const r = c.report;
  return {
    taskId: c.id,
    title: c.title,
    taskType: { id: c.taskType.id, name: nameIn(c.taskType, lang) },
    instructions: c.instructions,
    village: (c.villageId && villages.get(c.villageId)) || null,
    dueAt: c.dueAt,
    photoRequired: c.photoRequired,
    status: c.status,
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
        }
      : null,
    reviewStatus: c.reviewStatus,
    reviewRemarks: c.reviewRemarks,
    cancelledAt: c.cancelledAt,
    canSubmitReport: c.status === 'PENDING' || c.status === 'OVERDUE',
  };
}

const FARM_VISIT_MESSAGE = 'Choose one of your farm visits for this task.';
/** The partial unique index on farm_visit_id guards two reports linking one visit at once (same 422). */
async function createReport(tx: Prisma.TransactionClient, args: { data: Prisma.DistributorTaskReportUncheckedCreateInput }) {
  try {
    await tx.distributorTaskReport.create(args);
  } catch (e) {
    if ((e as { code?: string }).code === 'P2002' && args.data.farmVisitId)
      throw new ValidationError([{ field: 'body.farmVisitId', message: FARM_VISIT_MESSAGE }]);
    throw e;
  }
}

const submitResult = (c: { id: string; status: DistributorTaskStatus; completedAt: Date | null }) => ({
  taskId: c.id,
  status: c.status,
  completedAt: c.completedAt,
});

export const distributorTasksAppService = {
  /** D10.1 */
  async list(distributorId: string, q: AppTasksQuery) {
    const { where, orderBy } = tabWhere(q.tab);
    const full = { ...where, distributorId };
    const [rows, total] = await Promise.all([
      prisma.distributorTask.findMany({ where: full, include: { taskType }, orderBy, skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.distributorTask.count({ where: full }),
    ]);
    const items = rows.map((c) => ({
      taskId: c.id,
      title: c.title,
      taskType: { id: c.taskType.id, name: nameIn(c.taskType, q.lang) },
      dueAt: c.dueAt,
      status: c.status,
      photoRequired: c.photoRequired,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** D10.2 */
  get: detail,

  /**
   * D10.3: the completion report (immutable). Status from the server time against the copy's due time. A repeat with
   * the same Idempotency-Key returns the stored result.
   */
  async submitReport(
    access: AccessContext,
    distributorId: string,
    taskId: string,
    input: TaskReportInput,
    key: string | undefined,
    client: ClientInfo,
  ) {
    await ownCopy(distributorId, taskId);
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const c = await lockCopy(tx, taskId);
        if (key && c.report?.idempotencyKey === key) return submitResult(c);
        if (c.status === 'CANCELLED') throw new ConflictError('This task was cancelled by Admin.');
        if (c.status === 'COMPLETED' || c.status === 'COMPLETED_LATE' || c.report)
          throw new ConflictError('This task is already completed.');
        const now = new Date();
        const issues: ErrorDetail[] = [];
        if (c.photoRequired && !input.photo)
          issues.push({ field: 'body.photo', message: 'Take a photo of the work to submit this report.' });
        if (input.photo) issues.push(...(await livePhotoIssues(input.photo, 'body.photo', c.createdAt, now, tx)));
        // Step 18b (D11.6): one of the caller's own visits since the copy was created, not linked to another report.
        if (input.farmVisitId) {
          const v = await tx.distributorFarmVisit.findUnique({
            where: { id: input.farmVisitId },
            select: { distributorId: true, visitedAt: true, taskReport: { select: { taskId: true } } },
          });
          if (!v || v.distributorId !== distributorId || v.visitedAt < c.createdAt || v.taskReport)
            issues.push({ field: 'body.farmVisitId', message: FARM_VISIT_MESSAGE });
        }
        if (issues.length) throw new ValidationError(issues);
        if (input.photo)
          await filesService.attach(access, [input.photo.fileKey], ['TASK_REPORT_PHOTO'], { type: REPORT_FILE_REF, id: c.id }, tx);
        const late = now.getTime() > c.dueAt.getTime();
        const status: DistributorTaskStatus = late ? 'COMPLETED_LATE' : 'COMPLETED';
        await createReport(tx, {
          data: {
            taskId: c.id,
            completionRemarks: input.completionRemarks,
            photoKey: input.photo?.fileKey ?? null,
            photoLatitude: input.photo?.latitude ?? null,
            photoLongitude: input.photo?.longitude ?? null,
            photoAccuracyM: input.photo?.accuracyM ?? null,
            photoCapturedAt: input.photo ? new Date(input.photo.capturedAt) : null,
            farmVisitId: input.farmVisitId ?? null,
            isLate: late,
            idempotencyKey: key ?? null,
            submittedAt: now,
            submittedById: access.userId,
          },
        });
        const updated = await tx.distributorTask.update({
          where: { id: c.id },
          data: { status, completedAt: now, reviewStatus: 'NOT_REVIEWED' },
          include: { distributor: { select: { businessName: true } } },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: DistributorTaskAudit.REPORT_SUBMITTED,
            entityType: BATCH_ENTITY,
            entityId: c.batchId,
            oldValues: { status: c.status },
            newValues: { copyId: c.id, distributorId, status, isLate: late, photo: !!input.photo },
            client,
          },
          tx,
        );
        const admins = await recipients(['distributor_tasks:list', 'distributor_tasks:view'], tx, { ownerId: c.batch.createdById });
        if (admins.length)
          await notify(
            {
              template: 'DISTRIBUTOR_TASK_REPORT_ADMIN',
              userIds: admins,
              vars: { distributorName: updated.distributor.businessName, title: c.title, status: STATUS_LABEL[status] },
              deepLink: { screen: 'DISTRIBUTOR_TASK', params: { taskId: c.batchId, distributorId } },
            },
            tx,
          );
        return submitResult(updated);
      }),
    );
  },
};
