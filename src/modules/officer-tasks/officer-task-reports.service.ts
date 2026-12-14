import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { assertExportSize, istDateTime, MAX_EXPORT_ROWS, sendExport } from '../commerce/commerce.export';
import { people, personOf } from '../farmers/farmers.shared';
import { filesService } from '../files/files.service';
import { addDays, istStart } from '../field-work/field.shared';
import {
  addEvent,
  adminDetail,
  findTask,
  noReport,
  OfficerTaskAudit,
  officerRef,
  officerRefSelect,
  photosOf,
  SOURCE_LABEL,
  TASK_ENTITY,
} from './officer-tasks.shared';
import type { ExportTaskReportsQuery, TaskReportsQuery } from './officer-tasks.validator';
import type { ReviewInput } from '../distributor-tasks/distributor-tasks.validator';

/**
 * Officer Task Reports (Admin Panel A09, "Tasks Review"): completed tasks with their immutable completion report and
 * its review. OWN scope = officers the caller created. Review never changes the report or the task status.
 */
function reportWhere(access: AccessContext, q: TaskReportsQuery | ExportTaskReportsQuery, key: string): Prisma.OfficerTaskWhereInput {
  const own = ownershipFilter(access, key).createdById;
  const and: Prisma.OfficerTaskWhereInput[] = [
    { status: { in: ['COMPLETED', 'COMPLETED_LATE'] }, completion: { isNot: null } },
    { officer: { deletedAt: null, ...(own ? { createdById: own } : {}) } },
  ];
  if (q.search)
    and.push({
      OR: [
        { title: { contains: q.search, mode: 'insensitive' } },
        { officer: { firstName: { contains: q.search, mode: 'insensitive' } } },
        { officer: { lastName: { contains: q.search, mode: 'insensitive' } } },
        { officer: { code: { contains: q.search, mode: 'insensitive' } } },
      ],
    });
  if (q.officerId) and.push({ officerId: q.officerId });
  if (q.designationId) and.push({ officer: { designationId: q.designationId } });
  if (q.source) and.push({ source: q.source });
  if (q.priorityId) and.push({ priorityId: q.priorityId });
  if (q.categoryId) and.push({ categoryId: q.categoryId });
  if (q.reviewStatus) and.push({ completion: { reviewStatus: q.reviewStatus } });
  if (q.late !== undefined) and.push({ isLate: q.late });
  if (q.from) and.push({ completedAt: { gte: istStart(q.from) } });
  if (q.to) and.push({ completedAt: { lt: istStart(addDays(q.to, 1)) } });
  return { AND: and };
}
const reportOrder = (q: { sortBy: 'completedAt' | 'endAt'; sortOrder: 'asc' | 'desc' }) => [
  { [q.sortBy]: q.sortOrder },
  { id: 'desc' as const },
];
const reportInclude = {
  officer: { select: officerRefSelect },
  priority: { select: { id: true, name: true } },
  category: { select: { id: true, name: true } },
  completion: true,
} satisfies Prisma.OfficerTaskInclude;
type ReportRow = Prisma.OfficerTaskGetPayload<{ include: typeof reportInclude }>;

const toReport = (t: ReportRow) => ({
  taskId: t.id,
  title: t.title,
  officer: officerRef(t.officer),
  source: t.source,
  priority: t.priority,
  category: t.category,
  endAt: t.endAt,
  completedAt: t.completedAt,
  status: t.status,
  isLate: t.isLate,
  reviewStatus: t.completion!.reviewStatus,
  reviewedAt: t.completion!.reviewedAt,
  photoCount: photosOf(t.completion!.photos).length,
  documentCount: t.completion!.documentKeys.length,
});

async function withReport(access: AccessContext, taskId: string, keys: string[]) {
  await findTask(access, taskId, keys);
  const c = await prisma.officerTaskCompletion.findUnique({
    where: { taskId },
    select: { taskId: true, photos: true, documentKeys: true },
  });
  if (!c) throw noReport();
  return c;
}

export const officerTaskReportsService = {
  async list(access: AccessContext, q: TaskReportsQuery) {
    const where = reportWhere(access, q, 'officer_task_reports:list');
    const [rows, total] = await Promise.all([
      prisma.officerTask.findMany({ where, include: reportInclude, orderBy: reportOrder(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.officerTask.count({ where }),
    ]);
    return paginated(rows.map(toReport), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: ExportTaskReportsQuery, res: Response, client: ClientInfo) {
    const where = reportWhere(access, q, 'officer_task_reports:export');
    assertExportSize(await prisma.officerTask.count({ where }));
    const rows = await prisma.officerTask.findMany({ where, include: reportInclude, orderBy: reportOrder(q), take: MAX_EXPORT_ROWS });
    const reviewers = await people(rows.map((r) => r.completion?.reviewedById));
    await sendExport(
      res,
      q.format,
      'officer-task-reports',
      [
        'Task',
        'Officer',
        'Source',
        'Priority',
        'Category',
        'End',
        'Completed',
        'Late',
        'Remarks',
        'Photos',
        'Documents',
        'Location',
        'Review status',
        'Review remarks',
        'Reviewed by',
        'Reviewed at',
      ],
      rows.map((t) => {
        const c = t.completion!;
        const where = c.latitude !== null && c.longitude !== null ? `${Number(c.latitude)}, ${Number(c.longitude)}` : '';
        return [
          t.title,
          `${officerRef(t.officer).name} (${t.officer.code})`,
          SOURCE_LABEL[t.source],
          t.priority.name,
          t.category.name,
          istDateTime(t.endAt),
          istDateTime(t.completedAt),
          t.status === 'COMPLETED_LATE' ? 'Yes' : 'No',
          c.completionRemarks,
          photosOf(c.photos).length,
          c.documentKeys.length,
          [c.address, where].filter(Boolean).join(' · '),
          c.reviewStatus === 'REVIEWED' ? 'Reviewed' : 'Not Reviewed',
          c.reviewRemarks ?? '',
          personOf(reviewers, c.reviewedById)?.name ?? '',
          istDateTime(c.reviewedAt),
        ];
      }),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: OfficerTaskAudit.REPORTS_EXPORTED,
      entityType: TASK_ENTITY,
      newValues: { format, rows: rows.length, filters },
      client,
    });
  },

  async get(access: AccessContext, taskId: string) {
    await withReport(access, taskId, ['officer_task_reports:view']);
    return adminDetail(taskId);
  },

  /** Mark Reviewed (remarks ≤ 500). Status and report unchanged; event REVIEWED; no notification. */
  async review(access: AccessContext, taskId: string, input: ReviewInput, client: ClientInfo) {
    await withReport(access, taskId, ['officer_task_reports:approve', 'officer_task_reports:view']);
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT task_id FROM sct_officer_task_completions WHERE task_id = ${taskId}::uuid FOR UPDATE`;
      const c = await tx.officerTaskCompletion.findUnique({ where: { taskId }, include: { task: { select: { status: true } } } });
      if (!c) throw noReport();
      if (c.reviewStatus === 'REVIEWED') throw new ConflictError('This report is already reviewed.');
      const now = new Date();
      await tx.officerTaskCompletion.update({
        where: { taskId },
        data: { reviewStatus: 'REVIEWED', reviewRemarks: input.remarks ?? null, reviewedById: access.userId, reviewedAt: now },
      });
      await addEvent(tx, taskId, 'REVIEWED', c.task.status, { kind: 'ADMIN', id: access.userId }, input.remarks ?? null, now);
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerTaskAudit.REVIEWED,
          entityType: TASK_ENTITY,
          entityId: taskId,
          oldValues: { reviewStatus: c.reviewStatus },
          newValues: { reviewStatus: 'REVIEWED', remarks: input.remarks ?? null },
          client,
        },
        tx,
      );
    });
    return adminDetail(taskId);
  },

  /** Download Evidence: short-lived links to the report's photos and documents (no ZIP). */
  async evidence(access: AccessContext, taskId: string, baseUrl: string) {
    const c = await withReport(access, taskId, ['officer_task_reports:view']);
    const photos = photosOf(c.photos);
    const keys = [...photos.map((p) => p.fileKey), ...c.documentKeys];
    const stored = await prisma.storedFile.findMany({
      where: { key: { in: keys } },
      select: { key: true, originalName: true, mimeType: true, sizeBytes: true },
    });
    const byKey = new Map(stored.map((f) => [f.key, f]));
    const files = [];
    for (const [kind, key, photo] of [
      ...photos.map((p) => ['PHOTO', p.fileKey, p] as const),
      ...c.documentKeys.map((k) => ['DOCUMENT', k, null] as const),
    ]) {
      const f = byKey.get(key);
      if (!f) continue;
      const { url } = await filesService.url(access, key, baseUrl);
      files.push({
        fileKey: key,
        fileName: f.originalName,
        kind,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        url,
        latitude: photo ? photo.latitude : null,
        longitude: photo ? photo.longitude : null,
        capturedAt: photo ? photo.capturedAt : null,
      });
    }
    return { files };
  },
};
