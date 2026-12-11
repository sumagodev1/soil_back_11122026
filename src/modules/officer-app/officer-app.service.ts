import { randomUUID } from 'node:crypto';
import { Prisma, type OfficerTaskStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import { addDays, fullName, istStart, livePhotoIssues, nameIn } from '../field-work/field.shared';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { PROFILE_ROLE, todayIst } from '../profiles/profiles.shared';
import { dailyWorkLines, groupLines } from '../officer-tasks/daily-work.service';
import { applyEdit } from '../officer-tasks/officer-tasks.service';
import {
  addEvent,
  CATEGORY_LIST,
  COMPLETED_OR_CANCELLED_EDIT,
  eventActors,
  fieldIssues,
  FileRef,
  isOpen,
  lockTask,
  OfficerTaskAudit,
  photosOf,
  PRIORITY_LIST,
  STATUS_LABEL,
  TASK_ENTITY,
  taskFiles,
} from '../officer-tasks/officer-tasks.shared';
import type { AppOfficerTasksQuery, CompleteTaskInput, OfficerTaskFieldsInput } from '../officer-tasks/officer-tasks.validator';

/**
 * The Officer app (O2.1–O2.6 tasks, O3.1 Daily Work Report, step 18a). Role-based, no RBAC permission key: the caller
 * holds OFFICER and is linked to a live ACTIVE officer profile whose login is on. Own tasks only (404 otherwise).
 */
const named = { select: { id: true, name: true, translations: true } } as const;
const localName = (v: { id: string; name: string; translations: unknown }, lang: string) => ({ id: v.id, name: nameIn(v, lang) });

async function ownTask(officerId: string, taskId: string) {
  const t = await prisma.officerTask.findUnique({ where: { id: taskId }, select: { id: true, officerId: true } });
  if (!t || t.officerId !== officerId) throw new NotFoundError('Task');
  return t;
}

function tabWhere(tab: AppOfficerTasksQuery['tab']): {
  where: Prisma.OfficerTaskWhereInput;
  orderBy: Prisma.OfficerTaskOrderByWithRelationInput[];
} {
  const today = todayIst();
  const byEnd: Prisma.OfficerTaskOrderByWithRelationInput[] = [{ endAt: 'asc' }, { id: 'asc' }];
  switch (tab) {
    case 'TODAY':
      return {
        where: { status: { not: 'CANCELLED' }, startAt: { lt: istStart(addDays(today, 1)) }, endAt: { gte: istStart(today) } },
        orderBy: byEnd,
      };
    case 'PENDING':
    case 'IN_PROGRESS':
    case 'OVERDUE':
      return { where: { status: tab }, orderBy: byEnd };
    case 'COMPLETED':
      return {
        where: { status: { in: ['COMPLETED', 'COMPLETED_LATE', 'CANCELLED'] } },
        orderBy: [{ completedAt: { sort: 'desc', nulls: 'last' } }, { cancelledAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
      };
  }
}

const canStart = (t: { status: OfficerTaskStatus; startedAt: Date | null }) =>
  t.status === 'PENDING' || (t.status === 'OVERDUE' && !t.startedAt);

async function detail(officerId: string, taskId: string, lang: string) {
  await ownTask(officerId, taskId);
  const t = await prisma.officerTask.findUniqueOrThrow({
    where: { id: taskId },
    include: {
      priority: named,
      category: named,
      officer: { select: { id: true, firstName: true, lastName: true } },
      completion: true,
      events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] },
    },
  });
  const c = t.completion;
  const [attachments, documents, actorOf] = await Promise.all([
    taskFiles(t.attachmentKeys),
    taskFiles(c?.documentKeys ?? []),
    eventActors(t.events, 'SCT Admin'),
  ]);
  return {
    taskId: t.id,
    title: t.title,
    description: t.description,
    source: t.source,
    priority: localName(t.priority, lang),
    category: localName(t.category, lang),
    startAt: t.startAt,
    endAt: t.endAt,
    status: t.status,
    isLate: t.isLate,
    assignedTo: { id: t.officer.id, name: fullName(t.officer) },
    createdBy:
      t.source === 'OFFICER_CREATED'
        ? { id: t.officer.id, name: fullName(t.officer), role: 'OFFICER' as const }
        : { id: null, name: 'SCT Admin', role: 'ADMIN' as const },
    attachments,
    statusHistory: t.events.map((e) => {
      const by = actorOf(e);
      return { event: e.event, status: e.status, by: { name: by.name, role: by.kind }, note: e.note, at: e.at };
    }),
    completionReport: c
      ? {
          completionRemarks: c.completionRemarks,
          photos: photosOf(c.photos),
          documents: documents.map((d) => ({ fileKey: d.fileKey, fileName: d.fileName })),
          location:
            c.latitude !== null && c.longitude !== null
              ? { latitude: Number(c.latitude), longitude: Number(c.longitude), address: c.address }
              : null,
          completedAt: c.completedAt,
          reviewStatus: c.reviewStatus,
          reviewRemarks: c.reviewRemarks,
        }
      : null,
    cancelledAt: t.cancelledAt,
    canEdit: t.source === 'OFFICER_CREATED' && isOpen(t.status),
    canStart: canStart(t),
    canComplete: !!t.startedAt && isOpen(t.status),
  };
}

export const officerAppService = {
  /** Guard: OFFICER role, a live officer profile linked to the caller, ACTIVE, login on. */
  async resolve(access: AccessContext) {
    if (!access.roles.some((r) => r.code === PROFILE_ROLE.officer)) throw new ForbiddenError('This API is for officers only');
    const o = await prisma.officerProfile.findFirst({
      where: { userId: access.userId, deletedAt: null },
      select: { id: true, status: true, loginEnabled: true },
    });
    if (!o) throw new ForbiddenError('No officer profile is linked to your account');
    if (o.status !== 'ACTIVE') throw new ForbiddenError(`Your officer account is ${o.status.toLowerCase()}`);
    if (!o.loginEnabled) throw new ForbiddenError('Login is turned off for your officer account');
    return { id: o.id };
  },

  async taskOptions(lang: string) {
    const master = async (type: string) =>
      (
        await prisma.masterValue.findMany({
          where: { type, isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true, translations: true },
        })
      ).map((v) => localName(v, lang));
    const [priorities, categories] = await Promise.all([master(PRIORITY_LIST), master(CATEGORY_LIST)]);
    return { priorities, categories };
  },

  /** O2.1 */
  async list(officerId: string, q: AppOfficerTasksQuery) {
    const { where, orderBy } = tabWhere(q.tab);
    const and: Prisma.OfficerTaskWhereInput[] = [where, { officerId }];
    if (q.source) and.push({ source: q.source });
    if (q.priorityId) and.push({ priorityId: q.priorityId });
    if (q.categoryId) and.push({ categoryId: q.categoryId });
    if (q.to) and.push({ startAt: { lt: istStart(addDays(q.to, 1)) } });
    if (q.from) and.push({ endAt: { gte: istStart(q.from) } });
    const full = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.officerTask.findMany({
        where: full,
        include: { priority: named, category: named },
        orderBy,
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.officerTask.count({ where: full }),
    ]);
    const items = rows.map((t) => ({
      taskId: t.id,
      title: t.title,
      description: t.description,
      source: t.source,
      priority: localName(t.priority, q.lang),
      category: localName(t.category, q.lang),
      startAt: t.startAt,
      endAt: t.endAt,
      status: t.status,
      isLate: t.isLate,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** O2.2 */
  get: detail,

  /** O2.3: a task for oneself (OFFICER_CREATED). A repeat with the same Idempotency-Key returns the same task. */
  async create(access: AccessContext, officerId: string, input: OfficerTaskFieldsInput, key: string | undefined, client: ClientInfo) {
    const repeat = async () => {
      if (!key) return null;
      const t = await prisma.officerTask.findUnique({
        where: { officerId_idempotencyKey: { officerId, idempotencyKey: key } },
        select: { id: true, status: true, source: true },
      });
      return t ? { taskId: t.id, status: t.status, source: t.source } : null;
    };
    const before = await repeat();
    if (before) return before;
    const now = new Date();
    const issues = await fieldIssues(input, now, prisma);
    if (issues.length) throw new ValidationError(issues);
    try {
      return await prisma.$transaction(async (tx) => {
        const id = randomUUID();
        await filesService.attach(access, input.attachmentFileKeys, ['TASK_ATTACHMENT'], { type: FileRef.TASK, id }, tx);
        const fields = {
          title: input.title,
          description: input.description,
          startAt: new Date(input.startAt),
          endAt: new Date(input.endAt),
          priorityId: input.priorityId,
          categoryId: input.categoryId,
          attachmentKeys: [...input.attachmentFileKeys],
        };
        await tx.officerTask.create({
          data: {
            id,
            officerId,
            source: 'OFFICER_CREATED',
            ...fields,
            idempotencyKey: key ?? null,
            createdById: access.userId,
            updatedById: access.userId,
            createdAt: now,
          },
        });
        await addEvent(tx, id, 'CREATED', 'PENDING', { kind: 'OFFICER', id: officerId }, null, now);
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerTaskAudit.CREATED,
            entityType: TASK_ENTITY,
            entityId: id,
            newValues: { ...fields, source: 'OFFICER_CREATED', officerId },
            client,
          },
          tx,
        );
        return { taskId: id, status: 'PENDING' as OfficerTaskStatus, source: 'OFFICER_CREATED' as const };
      });
    } catch (e) {
      // Two requests with the same key at once: the loser returns the winner's task.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        const again = await repeat();
        if (again) return again;
      }
      throw e;
    }
  },

  /** O2.4: own officer-created open tasks; date rules only for changed values. */
  async update(access: AccessContext, officerId: string, taskId: string, input: OfficerTaskFieldsInput, client: ClientInfo) {
    await ownTask(officerId, taskId);
    return prisma.$transaction(async (tx) => {
      const t = await lockTask(tx, taskId);
      if (t.source === 'ADMIN_ASSIGNED') throw new ForbiddenError('Admin tasks cannot be edited in the app.');
      if (!isOpen(t.status)) throw new ConflictError(COMPLETED_OR_CANCELLED_EDIT);
      const now = new Date();
      const issues = await fieldIssues(input, now, tx, t);
      if (issues.length) throw new ValidationError(issues);
      await applyEdit(tx, access, t, input, now, { kind: 'OFFICER', id: officerId }, client, false);
      const after = await tx.officerTask.findUniqueOrThrow({ where: { id: taskId }, select: { status: true } });
      return { taskId, status: after.status };
    });
  },

  /** O2.5: PENDING, or OVERDUE and not started → IN_PROGRESS (late when the end time has passed). */
  async start(access: AccessContext, officerId: string, taskId: string, client: ClientInfo) {
    await ownTask(officerId, taskId);
    return prisma.$transaction(async (tx) => {
      const t = await lockTask(tx, taskId);
      if (!canStart(t)) throw new ConflictError(`This task cannot be started. It is ${STATUS_LABEL[t.status]}.`);
      const now = new Date();
      const isLate = t.isLate || t.endAt.getTime() < now.getTime();
      await tx.officerTask.update({
        where: { id: taskId },
        data: { status: 'IN_PROGRESS', startedAt: now, isLate, updatedById: access.userId },
      });
      await addEvent(tx, taskId, 'STARTED', 'IN_PROGRESS', { kind: 'OFFICER', id: officerId }, null, now);
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerTaskAudit.STARTED,
          entityType: TASK_ENTITY,
          entityId: taskId,
          oldValues: { status: t.status },
          newValues: { status: 'IN_PROGRESS', isLate },
          client,
        },
        tx,
      );
      return { taskId, status: 'IN_PROGRESS' as const, isLate, startedAt: now };
    });
  },

  /** O2.6: the completion report (immutable). A repeat with the same Idempotency-Key returns the stored result. */
  async complete(
    access: AccessContext,
    officerId: string,
    taskId: string,
    input: CompleteTaskInput,
    key: string | undefined,
    client: ClientInfo,
  ) {
    await ownTask(officerId, taskId);
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTask(tx, taskId);
        const done = await tx.officerTaskCompletion.findUnique({ where: { taskId }, select: { idempotencyKey: true } });
        if (key && done?.idempotencyKey === key) return { status: t.status, completedAt: t.completedAt };
        if (t.status === 'CANCELLED') throw new ConflictError('This task was cancelled by Admin.');
        if (t.status === 'COMPLETED' || t.status === 'COMPLETED_LATE' || done) throw new ConflictError('This task is already completed.');
        if (!t.startedAt) throw new ConflictError('Start the task before completing it.');
        const now = new Date();
        const issues: ErrorDetail[] = [];
        for (const [i, p] of input.photos.entries()) issues.push(...(await livePhotoIssues(p, `body.photos.${i}`, t.createdAt, now, tx)));
        if (issues.length) throw new ValidationError(issues);
        const ref = { type: FileRef.COMPLETION, id: taskId };
        await filesService.attach(
          access,
          input.photos.map((p) => p.fileKey),
          ['TASK_REPORT_PHOTO'],
          ref,
          tx,
        );
        await filesService.attach(access, input.documentFileKeys, ['TASK_COMPLETION_DOC'], ref, tx);
        const late = now.getTime() > t.endAt.getTime();
        const status: OfficerTaskStatus = late ? 'COMPLETED_LATE' : 'COMPLETED';
        await tx.officerTaskCompletion.create({
          data: {
            taskId,
            completionRemarks: input.completionRemarks,
            photos: input.photos.map((p) => ({
              fileKey: p.fileKey,
              latitude: p.latitude,
              longitude: p.longitude,
              accuracyM: p.accuracyM,
              capturedAt: new Date(p.capturedAt).toISOString(),
            })),
            documentKeys: input.documentFileKeys,
            latitude: input.location?.latitude ?? null,
            longitude: input.location?.longitude ?? null,
            address: input.location?.address ?? null,
            isLate: late,
            idempotencyKey: key ?? null,
            completedAt: now,
          },
        });
        await tx.officerTask.update({
          where: { id: taskId },
          data: { status, completedAt: now, isLate: late, updatedById: access.userId },
        });
        await addEvent(tx, taskId, 'COMPLETED', status, { kind: 'OFFICER', id: officerId }, null, now);
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerTaskAudit.COMPLETED,
            entityType: TASK_ENTITY,
            entityId: taskId,
            oldValues: { status: t.status },
            newValues: { status, isLate: late, photos: input.photos.length, documents: input.documentFileKeys.length },
            client,
          },
          tx,
        );
        return { status, completedAt: now };
      }),
    );
  },

  /** O3.1: the Daily Work Report of one date (today or earlier). */
  async dailyWork(officerId: string, date: string, lang: string) {
    if (date > todayIst()) throw new ValidationError([{ field: 'query.date', message: 'Choose today or an earlier date.' }]);
    const lines = await dailyWorkLines([officerId], date, date);
    const { counts, tasks } = await groupLines(lines, lang);
    return {
      date,
      counts,
      tasks: tasks.map((t) => ({ ...t, priority: t.priority.name, category: t.category.name })),
    };
  },
};
