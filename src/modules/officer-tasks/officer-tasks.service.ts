import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { assertExportSize, istDateTime, MAX_EXPORT_ROWS, sendExport } from '../commerce/commerce.export';
import { villagePaths } from '../farmers/farmers.shared';
import { filesService } from '../files/files.service';
import {
  addDays,
  fullName,
  istStart,
  notifyOfficerTasks,
  officerUsers,
  REMIND_GAP_MS,
  REMINDED_RECENTLY,
  STALE_TASK,
} from '../field-work/field.shared';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { todayIst } from '../profiles/profiles.shared';
import {
  addEvent,
  adminDetail,
  afterEndChange,
  CATEGORY_LIST,
  COMPLETED_OR_CANCELLED_EDIT,
  fieldIssues,
  FileRef,
  findTask,
  isOpen,
  lockTask,
  OFFICER_CREATED_VIEW_ONLY,
  OfficerTaskAudit,
  OPEN_STATUSES,
  PRIORITY_LIST,
  SOURCE_LABEL,
  STATUS_LABEL,
  TASK_ENTITY,
  taskInclude,
  toAdminTasks,
} from './officer-tasks.shared';
import {
  MAX_OFFICER_COPIES,
  type CancelOfficerTaskInput,
  type CreateOfficerTaskInput,
  type ExportOfficerTasksQuery,
  type OfficerAudienceInput,
  type OfficerCandidatesQuery,
  type OfficerTasksQuery,
  type UpdateOfficerTaskInput,
} from './officer-tasks.validator';

/**
 * Officer Tasks (Admin Panel A08): admin-assigned tasks (one copy per officer of the audience) and the officers' own
 * tasks (view-only here). OWN scope = officers the caller created. Tasks are never deleted.
 */
const TOO_MANY = (n: number) => `This audience has ${n} officers. Narrow it to 500 or fewer.`;
const yesNo = (b: boolean) => (b ? 'Yes' : 'No');

/** Officers the caller may assign tasks to / see (live; OWN scope = officers the caller created). */
function officerScope(access: AccessContext, key: string): Prisma.OfficerProfileWhereInput {
  const own = ownershipFilter(access, key).createdById;
  return { deletedAt: null, ...(own ? { createdById: own } : {}) };
}

/**
 * The ACTIVE live officers of an audience within the caller's create scope. `strict` (create): SELECTED ids that are not
 * ACTIVE → 422 per index, others' officers → 403. Lenient (preview): only the matching ones are counted.
 */
async function resolveAudience(access: AccessContext, input: OfficerAudienceInput, db: Prisma.TransactionClient, strict: boolean) {
  const own = ownershipFilter(access, 'officer_tasks:create').createdById;
  const base: Prisma.OfficerProfileWhereInput = { deletedAt: null, status: 'ACTIVE', ...(own ? { createdById: own } : {}) };
  if (input.mode === 'FILTERED' && !input.designationIds.length && !input.districtIds.length)
    throw new ValidationError([{ field: 'body.audience', message: 'Choose officers or at least one filter.' }]);
  if (input.mode === 'SELECTED') {
    const ids = [...new Set(input.officerIds)];
    if (strict) {
      const rows = await db.officerProfile.findMany({
        where: { id: { in: ids } },
        select: { id: true, code: true, status: true, deletedAt: true, createdById: true },
      });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const issues: ErrorDetail[] = [];
      const seen = new Set<string>();
      input.officerIds.forEach((id, i) => {
        if (seen.has(id)) return;
        seen.add(id);
        const o = byId.get(id);
        if (!o || o.deletedAt) issues.push({ field: `body.audience.officerIds.${i}`, message: 'Officer not found.' });
        else if (o.status !== 'ACTIVE')
          issues.push({ field: `body.audience.officerIds.${i}`, message: `${o.code} is not an active officer.` });
      });
      if (issues.length) throw new ValidationError(issues);
      if (own && rows.some((r) => r.createdById !== own)) throw new ForbiddenError('You can only assign tasks to officers you created.');
    }
    const rows = await db.officerProfile.findMany({ where: { ...base, id: { in: ids } }, select: { id: true }, orderBy: { id: 'asc' } });
    return rows.map((r) => r.id);
  }
  const rows = await db.officerProfile.findMany({
    where: {
      ...base,
      ...(input.designationIds.length ? { designationId: { in: input.designationIds } } : {}),
      ...(input.districtIds.length ? { areas: { some: { locationId: { in: input.districtIds } } } } : {}),
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  return rows.map((r) => r.id);
}

async function taskWhere(access: AccessContext, q: OfficerTasksQuery | ExportOfficerTasksQuery, key: string) {
  const and: Prisma.OfficerTaskWhereInput[] = [{ officer: officerScope(access, key) }];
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
  if (q.status?.length) and.push({ status: { in: q.status } });
  if (q.source) and.push({ source: q.source });
  if (q.priorityId) and.push({ priorityId: q.priorityId });
  if (q.categoryId) and.push({ categoryId: q.categoryId });
  if (q.late !== undefined) and.push({ isLate: q.late });
  if (q.batchId) and.push({ batchId: q.batchId });
  // Period overlap: starts before the end of `to`, ends on or after the start of `from`.
  if (q.to) and.push({ startAt: { lt: istStart(addDays(q.to, 1)) } });
  if (q.from) and.push({ endAt: { gte: istStart(q.from) } });
  return { AND: and } satisfies Prisma.OfficerTaskWhereInput;
}
const taskOrder = (q: { sortBy: 'startAt' | 'endAt' | 'createdAt'; sortOrder: 'asc' | 'desc' }) => [
  { [q.sortBy]: q.sortOrder },
  { id: 'desc' as const },
];

export const officerTasksService = {
  /** Priorities, categories, positions and districts covered by an ACTIVE officer (with their path). */
  async options() {
    const master = (type: string) =>
      prisma.masterValue.findMany({
        where: { type, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      });
    const [priorities, categories, designations, areas] = await Promise.all([
      master(PRIORITY_LIST),
      master(CATEGORY_LIST),
      prisma.designation.findMany({
        where: { isActive: true, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
      prisma.officerArea.findMany({
        where: { officer: { deletedAt: null, status: 'ACTIVE' } },
        distinct: ['locationId'],
        select: { location: { select: { id: true, name: true } } },
      }),
    ]);
    const paths = await villagePaths(areas.map((a) => a.location.id));
    const districts = areas
      .map((a) => ({ id: a.location.id, name: a.location.name, path: paths.get(a.location.id) ?? a.location.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { priorities, categories, designations, districts };
  },

  /** ACTIVE officers the caller can assign (≤ 500), with their open task counts. */
  async officers(access: AccessContext, q: OfficerCandidatesQuery) {
    const where: Prisma.OfficerProfileWhereInput = {
      ...officerScope(access, 'officer_tasks:list'),
      status: 'ACTIVE',
      ...(q.designationId ? { designationId: q.designationId } : {}),
      ...(q.districtId ? { areas: { some: { locationId: q.districtId } } } : {}),
      ...(q.search
        ? {
            OR: [
              { firstName: { contains: q.search, mode: 'insensitive' } },
              { lastName: { contains: q.search, mode: 'insensitive' } },
              { code: { contains: q.search, mode: 'insensitive' } },
              { mobile: { contains: q.search } },
            ],
          }
        : {}),
    };
    const rows = await prisma.officerProfile.findMany({
      where,
      select: {
        id: true,
        code: true,
        firstName: true,
        lastName: true,
        mobile: true,
        designation: { select: { id: true, name: true } },
        areas: { select: { location: { select: { id: true, name: true } } } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
      take: MAX_OFFICER_COPIES,
    });
    const open = await prisma.officerTask.groupBy({
      by: ['officerId'],
      where: { officerId: { in: rows.map((r) => r.id) }, status: { in: OPEN_STATUSES } },
      _count: { _all: true },
    });
    const openBy = new Map(open.map((o) => [o.officerId, o._count._all]));
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      name: fullName(o),
      mobile: o.mobile,
      designation: o.designation,
      districts: o.areas.map((a) => a.location).sort((a, b) => a.name.localeCompare(b.name)),
      openTasks: openBy.get(o.id) ?? 0,
    }));
  },

  async list(access: AccessContext, q: OfficerTasksQuery) {
    const where = await taskWhere(access, q, 'officer_tasks:list');
    const [rows, total] = await Promise.all([
      prisma.officerTask.findMany({ where, include: taskInclude, orderBy: taskOrder(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.officerTask.count({ where }),
    ]);
    return paginated(await toAdminTasks(rows), total, q.page, q.limit);
  },

  /** Count chips (IST today for the completed ones) over the caller's scope. */
  async counts(access: AccessContext) {
    const officer = officerScope(access, 'officer_tasks:list');
    const today = todayIst();
    const todayRange = { gte: istStart(today), lt: istStart(addDays(today, 1)) };
    const [pending, inProgress, overdue, completedToday, completedLateToday, notReviewed] = await Promise.all([
      prisma.officerTask.count({ where: { officer, status: 'PENDING' } }),
      prisma.officerTask.count({ where: { officer, status: 'IN_PROGRESS' } }),
      prisma.officerTask.count({ where: { officer, status: 'OVERDUE' } }),
      prisma.officerTask.count({ where: { officer, status: 'COMPLETED', completedAt: todayRange } }),
      prisma.officerTask.count({ where: { officer, status: 'COMPLETED_LATE', completedAt: todayRange } }),
      prisma.officerTask.count({ where: { officer, completion: { reviewStatus: 'NOT_REVIEWED' } } }),
    ]);
    return { pending, inProgress, overdue, completedToday, completedLateToday, notReviewed };
  },

  async export(access: AccessContext, q: ExportOfficerTasksQuery, res: Response, client: ClientInfo) {
    const where = await taskWhere(access, q, 'officer_tasks:export');
    assertExportSize(await prisma.officerTask.count({ where }));
    const rows = await prisma.officerTask.findMany({ where, include: taskInclude, orderBy: taskOrder(q), take: MAX_EXPORT_ROWS });
    const items = await toAdminTasks(rows);
    await sendExport(
      res,
      q.format,
      'officer-tasks',
      [
        'Title',
        'Officer code',
        'Officer',
        'Position',
        'Source',
        'Priority',
        'Category',
        'Start',
        'End',
        'Status',
        'Late',
        'Started',
        'Completed',
        'Review status',
      ],
      items.map((t) => [
        t.title,
        t.officer.code,
        t.officer.name,
        t.officer.designation?.name ?? '',
        SOURCE_LABEL[t.source],
        t.priority.name,
        t.category.name,
        istDateTime(t.startAt),
        istDateTime(t.endAt),
        STATUS_LABEL[t.status],
        yesNo(t.isLate),
        istDateTime(t.startedAt),
        istDateTime(t.completedAt),
        t.reviewStatus === 'REVIEWED' ? 'Reviewed' : t.reviewStatus === 'NOT_REVIEWED' ? 'Not Reviewed' : '',
      ]),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: OfficerTaskAudit.EXPORTED,
      entityType: TASK_ENTITY,
      newValues: { format, rows: items.length, filters },
      client,
    });
  },

  async preview(access: AccessContext, audience: OfficerAudienceInput) {
    const ids = await resolveAudience(access, audience, prisma, false);
    const users = await officerUsers(prisma, ids);
    return { matched: ids.length, reachable: users.size, withoutLogin: ids.length - users.size, max: MAX_OFFICER_COPIES };
  },

  /** One transaction: a new batch, one ADMIN_ASSIGNED task per officer (attachments shared), events, audit, notifications. */
  async create(access: AccessContext, input: CreateOfficerTaskInput, client: ClientInfo) {
    const now = new Date();
    const issues = await fieldIssues(input, now, prisma);
    if (issues.length) throw new ValidationError(issues);
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const first = await resolveAudience(access, input.audience, tx, true);
          if (first.length > MAX_OFFICER_COPIES) throw new ValidationError([{ field: 'body.audience', message: TOO_MANY(first.length) }]);
          // Officer rows first (FOR SHARE, id order): a deactivation running now waits for this task list, or this
          // request sees the officer deactivated.
          if (first.length) await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id = ANY(${first}::uuid[]) ORDER BY id FOR SHARE`;
          const locked = new Set(first);
          const ids = (await resolveAudience(access, input.audience, tx, true)).filter((id) => locked.has(id));
          if (!ids.length) throw new ValidationError([{ field: 'body.audience', message: 'No active officers match this audience.' }]);
          const batchId = randomUUID();
          const attachmentKeys = [...input.attachmentFileKeys];
          await filesService.attach(access, attachmentKeys, ['TASK_ATTACHMENT'], { type: FileRef.BATCH, id: batchId }, tx);
          const fields = {
            title: input.title,
            description: input.description,
            startAt: new Date(input.startAt),
            endAt: new Date(input.endAt),
            priorityId: input.priorityId,
            categoryId: input.categoryId,
          };
          const tasks = ids.map((officerId) => ({
            id: randomUUID(),
            batchId,
            officerId,
            source: 'ADMIN_ASSIGNED' as const,
            ...fields,
            attachmentKeys,
            createdById: access.userId,
            updatedById: access.userId,
            createdAt: now,
          }));
          await tx.officerTask.createMany({ data: tasks });
          await tx.officerTaskEvent.createMany({
            data: tasks.map((t) => ({
              taskId: t.id,
              event: 'CREATED',
              status: 'PENDING' as const,
              actorKind: 'ADMIN' as const,
              actorId: access.userId,
              at: now,
            })),
          });
          await auditService.log(
            {
              actorId: access.userId,
              action: OfficerTaskAudit.CREATED,
              entityType: TASK_ENTITY,
              entityId: batchId,
              newValues: { batchId, ...fields, attachmentKeys, audience: input.audience, count: tasks.length },
              client,
            },
            tx,
          );
          const notified = await notifyOfficerTasks(tx, 'OFFICER_TASK_ASSIGNED', tasks);
          return { batchId, created: tasks.length, notified, taskIds: tasks.map((t) => t.id) };
        },
        { timeout: 60_000 },
      ),
    );
  },

  async get(access: AccessContext, id: string) {
    await findTask(access, id, 'officer_tasks:view');
    return adminDetail(id);
  },

  /** This copy only. Admin tasks only; open only; the attachment list is a full replacement. */
  async update(access: AccessContext, id: string, input: UpdateOfficerTaskInput, client: ClientInfo) {
    await findTask(access, id, 'officer_tasks:edit');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTask(tx, id);
        if (t.source === 'OFFICER_CREATED') throw new ForbiddenError(OFFICER_CREATED_VIEW_ONLY);
        if (!isOpen(t.status)) throw new ConflictError(COMPLETED_OR_CANCELLED_EDIT);
        if (input.expectedUpdatedAt && t.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime())
          throw new ConflictError(STALE_TASK);
        const now = new Date();
        const issues = await fieldIssues(input, now, tx, t);
        if (issues.length) throw new ValidationError(issues);
        await applyEdit(tx, access, t, input, now, { kind: 'ADMIN', id: access.userId }, client, true);
      }),
    );
    return adminDetail(id);
  },

  async cancel(access: AccessContext, id: string, input: CancelOfficerTaskInput, client: ClientInfo) {
    await findTask(access, id, 'officer_tasks:edit');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTask(tx, id);
        if (t.source === 'OFFICER_CREATED') throw new ForbiddenError(OFFICER_CREATED_VIEW_ONLY);
        if (!isOpen(t.status)) throw new ConflictError('A completed or cancelled task cannot be cancelled.');
        const now = new Date();
        await tx.officerTask.update({
          where: { id },
          data: {
            status: 'CANCELLED',
            cancelledAt: now,
            cancelledById: access.userId,
            cancelReason: input.reason ?? null,
            updatedById: access.userId,
          },
        });
        await addEvent(tx, id, 'CANCELLED', 'CANCELLED', { kind: 'ADMIN', id: access.userId }, input.reason ?? null, now);
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerTaskAudit.CANCELLED,
            entityType: TASK_ENTITY,
            entityId: id,
            oldValues: { status: t.status },
            newValues: { status: 'CANCELLED', reason: input.reason ?? null },
            client,
          },
          tx,
        );
        await notifyOfficerTasks(tx, 'OFFICER_TASK_CANCELLED', [t]);
      }),
    );
    return adminDetail(id);
  },

  /** Send Reminder (either source, open only, at most once per 10 minutes). */
  async remind(access: AccessContext, id: string, client: ClientInfo) {
    await findTask(access, id, 'officer_tasks:edit');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const t = await lockTask(tx, id);
        if (!isOpen(t.status)) throw new ConflictError('Only open tasks can be reminded.');
        const now = new Date();
        if (t.lastRemindedAt && now.getTime() - t.lastRemindedAt.getTime() < REMIND_GAP_MS) throw new ConflictError(REMINDED_RECENTLY);
        // Not an edit: updated_at (the edit form's version) stays.
        await tx.$executeRaw`UPDATE sct_officer_tasks SET last_reminded_at = ${now} WHERE id = ${id}::uuid`;
        await addEvent(tx, id, 'REMINDED', t.status, { kind: 'ADMIN', id: access.userId }, null, now);
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerTaskAudit.REMINDED,
            entityType: TASK_ENTITY,
            entityId: id,
            newValues: { status: t.status },
            client,
          },
          tx,
        );
        await notifyOfficerTasks(tx, 'OFFICER_TASK_REMINDER', [t]);
      }),
    );
    return adminDetail(id);
  },
};

type LockedTask = Awaited<ReturnType<typeof lockTask>>;

/**
 * Writes an edit (admin or officer): fields, attachments (full list; new keys attached to the task), status after an
 * end-time change, event EDITED, audit. `notifyOfficer`: the officer is told (admin edits). No change → nothing written.
 */
export async function applyEdit(
  tx: Prisma.TransactionClient,
  access: AccessContext,
  t: LockedTask,
  input: Omit<UpdateOfficerTaskInput, 'expectedUpdatedAt'>,
  now: Date,
  actor: { kind: 'ADMIN' | 'OFFICER'; id: string },
  client: ClientInfo,
  notifyOfficer: boolean,
) {
  const next = {
    title: input.title,
    description: input.description,
    startAt: new Date(input.startAt),
    endAt: new Date(input.endAt),
    priorityId: input.priorityId,
    categoryId: input.categoryId,
    attachmentKeys: [...input.attachmentFileKeys],
  };
  const oldValues: Record<string, unknown> = {};
  const newValues: Record<string, unknown> = {};
  const same = (a: unknown, b: unknown) =>
    a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : JSON.stringify(a) === JSON.stringify(b);
  for (const k of Object.keys(next) as (keyof typeof next)[]) {
    if (!same(t[k], next[k])) {
      oldValues[k] = t[k];
      newValues[k] = next[k];
    }
  }
  if (!Object.keys(newValues).length) return false;
  const added = next.attachmentKeys.filter((k) => !t.attachmentKeys.includes(k));
  await filesService.attach(access, added, ['TASK_ATTACHMENT'], { type: FileRef.TASK, id: t.id }, tx);
  const endChanged = 'endAt' in newValues;
  const after = endChanged ? afterEndChange(t, next.endAt, now) : { status: t.status, isLate: t.isLate };
  if (after.status !== t.status) {
    oldValues.status = t.status;
    newValues.status = after.status;
  }
  await tx.officerTask.update({
    where: { id: t.id },
    data: {
      ...next,
      status: after.status,
      isLate: after.isLate,
      ...(endChanged ? { reminderSentAt: null } : {}),
      updatedById: access.userId,
    },
  });
  await addEvent(tx, t.id, 'EDITED', after.status, actor, null, now);
  await auditService.log(
    { actorId: access.userId, action: OfficerTaskAudit.UPDATED, entityType: TASK_ENTITY, entityId: t.id, oldValues, newValues, client },
    tx,
  );
  if (notifyOfficer)
    await notifyOfficerTasks(tx, 'OFFICER_TASK_UPDATED', [{ id: t.id, officerId: t.officerId, title: next.title, endAt: next.endAt }]);
  return true;
}
