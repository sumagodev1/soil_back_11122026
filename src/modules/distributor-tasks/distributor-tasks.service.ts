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
import { people } from '../farmers/farmers.shared';
import {
  addDays,
  distributorUsers,
  istStart,
  notifyCopies,
  REMIND_GAP_MS,
  REMINDED_RECENTLY,
  STALE_TASK,
} from '../field-work/field.shared';
import { resolveAudienceProfiles } from '../notifications/notifications.audience';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { selfAndDescendants } from '../profiles/profiles.shared';
import {
  assigneeDetail,
  batchInclude,
  BATCH_ENTITY,
  copyInclude,
  DistributorTaskAudit,
  findBatch,
  lockBatch,
  lockCopy,
  lockOpenCopies,
  OPEN,
  STATUS_LABEL,
  TASK_TYPE_LIST,
  taskDetail,
  toAssignee,
  toTasks,
} from './distributor-tasks.shared';
import {
  MAX_DISTRIBUTOR_COPIES,
  type AssigneesQuery,
  type CancelDistributorTaskInput,
  type CreateDistributorTaskInput,
  type DistributorAudienceInput,
  type DistributorTasksQuery,
  type ExportAssigneesQuery,
  type ExportDistributorTasksQuery,
  type ReviewInput,
  type UpdateDistributorTaskInput,
} from './distributor-tasks.validator';

/**
 * Distributor Tasks (Admin Panel §8.7 DA22–DA23): an admin task goes to an audience of Active distributors as one
 * copy each (snapshot), with edit / cancel / Send Reminder on the open copies, the completion reports and their
 * review. OWN scope = admin tasks the caller created. Never a farmer on a task.
 */
const TOO_MANY = (n: number) => `This audience has ${n} distributors. Narrow it to 2,000 or fewer.`;

// ── Audience ────────────────────────────────────────────────────────────────
function normalise(a: DistributorAudienceInput): DistributorAudienceInput {
  return a.mode === 'SELECTED'
    ? { mode: 'SELECTED', distributorIds: [...new Set(a.distributorIds)] }
    : { mode: 'FILTERED', tierIds: [...new Set(a.tierIds)], locationIds: [...new Set(a.locationIds)] };
}

function assertFilters(a: DistributorAudienceInput) {
  if (a.mode === 'FILTERED' && !a.tierIds.length && !a.locationIds.length)
    throw new ValidationError([{ field: 'body.audience', message: 'Choose distributors or at least one filter.' }]);
}

/**
 * The distributors of an audience (live, account ACTIVE; `resolveAudienceProfiles`), within the caller's scope of
 * `key` (OWN: distributors the caller created). `strict` (create): SELECTED ids that are not active → 422 per index,
 * others' distributors → 403. Lenient (preview): only the matching ones are counted.
 */
async function resolveAudience(access: AccessContext, input: DistributorAudienceInput, db: Prisma.TransactionClient, strict: boolean) {
  const a = normalise(input);
  assertFilters(a);
  const own = ownershipFilter(access, 'distributor_tasks:create').createdById;
  if (a.mode === 'SELECTED' && strict) {
    if (a.distributorIds.length > MAX_DISTRIBUTOR_COPIES)
      throw new ValidationError([{ field: 'body.audience', message: TOO_MANY(a.distributorIds.length) }]);
    const rows = await db.distributorProfile.findMany({
      where: { id: { in: a.distributorIds } },
      select: { id: true, code: true, accountStatus: true, deletedAt: true, createdById: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const issues: ErrorDetail[] = [];
    const seen = new Set<string>();
    (input as { distributorIds: string[] }).distributorIds.forEach((id, i) => {
      if (seen.has(id)) return;
      seen.add(id);
      const d = byId.get(id);
      if (!d || d.deletedAt) issues.push({ field: `body.audience.distributorIds.${i}`, message: 'Distributor not found.' });
      else if (d.accountStatus !== 'ACTIVE')
        issues.push({ field: `body.audience.distributorIds.${i}`, message: `${d.code} is not an active distributor.` });
    });
    if (issues.length) throw new ValidationError(issues);
    if (own && rows.some((r) => r.createdById !== own)) throw new ForbiddenError('You can only assign tasks to distributors you created.');
  }
  const resolved = await resolveAudienceProfiles(
    'DISTRIBUTOR',
    a.mode === 'SELECTED'
      ? { mode: 'SELECTED', profileIds: a.distributorIds }
      : { mode: 'FILTERED', tierIds: a.tierIds, locationIds: a.locationIds, cropIds: [] },
    db,
  );
  let profileIds = resolved.profileIds;
  if (own && profileIds.length) {
    const mine = await db.distributorProfile.findMany({ where: { id: { in: profileIds }, createdById: own }, select: { id: true } });
    profileIds = mine.map((m) => m.id);
  }
  const users = await distributorUsers(db, profileIds);
  return { audience: a, profileIds, matched: profileIds.length, reachable: users.size, withoutLogin: profileIds.length - users.size };
}

/** "Selected: 12 distributors", "Selected: Green Agro (DST-000001)", "Roles: Sr. FSC · Areas: Pune Division". */
async function audienceLabel(a: DistributorAudienceInput, db: Prisma.TransactionClient) {
  if (a.mode === 'SELECTED') {
    if (a.distributorIds.length === 1) {
      const d = await db.distributorProfile.findUnique({ where: { id: a.distributorIds[0] }, select: { code: true, businessName: true } });
      if (d) return `Selected: ${d.businessName} (${d.code})`.slice(0, 300);
    }
    return `Selected: ${a.distributorIds.length} distributors`;
  }
  const [tiers, locations] = await Promise.all([
    db.tier.findMany({ where: { id: { in: a.tierIds } }, select: { id: true, name: true } }),
    db.location.findMany({ where: { id: { in: a.locationIds } }, select: { id: true, name: true } }),
  ]);
  const names = <T extends { id: string; name: string }>(rows: T[], ids: string[]) =>
    ids.map((id) => rows.find((r) => r.id === id)?.name).filter((x): x is string => !!x);
  const t = names(tiers, a.tierIds);
  const l = names(locations, a.locationIds);
  const parts = [
    t.length ? `Roles: ${t.join(', ')}` : '',
    l.length ? `Areas: ${l.slice(0, 3).join(', ')}${l.length > 3 ? ` +${l.length - 3}` : ''}` : '',
  ].filter(Boolean);
  return (parts.join(' · ') || 'Filtered distributors').slice(0, 300);
}

// ── Fields ──────────────────────────────────────────────────────────────────
type Fields = Pick<CreateDistributorTaskInput, 'title' | 'taskTypeId' | 'instructions' | 'villageId' | 'dueAt' | 'photoRequired'>;
type Stored = { taskTypeId: string; villageId: string | null; dueAt: Date };

/** Task type, village and due time rules; on edit (`prev`) each only when it changed. */
async function fieldIssues(input: Fields, now: Date, db: Prisma.TransactionClient, prev?: Stored) {
  const issues: ErrorDetail[] = [];
  if (!prev || prev.taskTypeId !== input.taskTypeId) {
    const t = await db.masterValue.findUnique({ where: { id: input.taskTypeId }, select: { type: true, isActive: true } });
    if (!t || t.type !== TASK_TYPE_LIST || !t.isActive) issues.push({ field: 'body.taskTypeId', message: 'Choose a task type.' });
  }
  if (input.villageId && (!prev || prev.villageId !== input.villageId)) {
    const v = await db.location.findUnique({ where: { id: input.villageId }, select: { level: true, isActive: true, deletedAt: true } });
    if (!v || v.level !== 'VILLAGE' || !v.isActive || v.deletedAt) issues.push({ field: 'body.villageId', message: 'Choose a village.' });
  }
  const due = new Date(input.dueAt);
  if ((!prev || prev.dueAt.getTime() !== due.getTime()) && due.getTime() <= now.getTime())
    issues.push({ field: 'body.dueAt', message: 'Due date and time must be later than now.' });
  return issues;
}

// ── Lists ───────────────────────────────────────────────────────────────────
async function batchWhere(access: AccessContext, q: DistributorTasksQuery | ExportDistributorTasksQuery, key: string) {
  const own = ownershipFilter(access, key);
  const and: Prisma.DistributorTaskBatchWhereInput[] = [];
  if (own.createdById) and.push({ createdById: own.createdById });
  if (q.search) and.push({ title: { contains: q.search, mode: 'insensitive' } });
  if (q.taskTypeId) and.push({ taskTypeId: q.taskTypeId });
  if (q.state === 'OPEN') and.push({ copies: { some: { status: { in: OPEN } } } });
  if (q.state === 'CANCELLED') and.push({ copies: { every: { status: 'CANCELLED' } } });
  if (q.state === 'CLOSED')
    and.push({ copies: { none: { status: { in: OPEN } } } }, { copies: { some: { status: { in: ['COMPLETED', 'COMPLETED_LATE'] } } } });
  if (q.hasOverdue !== undefined) and.push({ copies: { [q.hasOverdue ? 'some' : 'none']: { status: 'OVERDUE' } } });
  if (q.toReview !== undefined) and.push({ copies: { [q.toReview ? 'some' : 'none']: { reviewStatus: 'NOT_REVIEWED' } } });
  if (q.distributorId) and.push({ copies: { some: { distributorId: q.distributorId } } });
  if (q.villageId) and.push({ villageId: { in: await selfAndDescendants(q.villageId) } });
  if (q.from) and.push({ dueAt: { gte: istStart(q.from) } });
  if (q.to) and.push({ dueAt: { lt: istStart(addDays(q.to, 1)) } });
  return { AND: and } satisfies Prisma.DistributorTaskBatchWhereInput;
}
const batchOrder = (q: { sortBy: 'dueAt' | 'createdAt'; sortOrder: 'asc' | 'desc' }) => [
  { [q.sortBy]: q.sortOrder },
  { id: 'desc' as const },
];

function copyWhere(batchId: string, q: AssigneesQuery | ExportAssigneesQuery): Prisma.DistributorTaskWhereInput {
  return {
    batchId,
    ...(q.status?.length ? { status: { in: q.status } } : {}),
    ...(q.reviewStatus ? { reviewStatus: q.reviewStatus } : {}),
    ...(q.search
      ? {
          OR: [
            { distributor: { businessName: { contains: q.search, mode: 'insensitive' } } },
            { distributor: { ownerName: { contains: q.search, mode: 'insensitive' } } },
            { distributor: { code: { contains: q.search, mode: 'insensitive' } } },
            { distributor: { mobile: { contains: q.search } } },
          ],
        }
      : {}),
  };
}
function copyOrder(q: {
  sortBy: 'distributor' | 'completedAt';
  sortOrder?: 'asc' | 'desc';
}): Prisma.DistributorTaskOrderByWithRelationInput[] {
  if (q.sortBy === 'completedAt') return [{ completedAt: { sort: q.sortOrder ?? 'desc', nulls: 'last' } }, { id: 'asc' }];
  return [{ distributor: { businessName: q.sortOrder ?? 'asc' } }, { id: 'asc' }];
}

const yesNo = (b: boolean) => (b ? 'Yes' : 'No');

export const distributorTasksService = {
  /** Task types (active distributor_task_type) and active roles (tiers). */
  async options() {
    const [taskTypes, tiers] = await Promise.all([
      prisma.masterValue.findMany({
        where: { type: TASK_TYPE_LIST, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
      prisma.tier.findMany({
        where: { isActive: true, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
    ]);
    return { taskTypes, tiers };
  },

  async list(access: AccessContext, q: DistributorTasksQuery) {
    const where = await batchWhere(access, q, 'distributor_tasks:list');
    const [rows, total] = await Promise.all([
      prisma.distributorTaskBatch.findMany({
        where,
        include: batchInclude,
        orderBy: batchOrder(q),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.distributorTaskBatch.count({ where }),
    ]);
    return paginated(await toTasks(rows), total, q.page, q.limit);
  },

  /** Count chips over the caller's scope. */
  async counts(access: AccessContext) {
    const own = ownershipFilter(access, 'distributor_tasks:list');
    const batch: Prisma.DistributorTaskBatchWhereInput = own.createdById ? { createdById: own.createdById } : {};
    const [openTasks, overdueCopies, reportsToReview] = await Promise.all([
      prisma.distributorTaskBatch.count({ where: { ...batch, copies: { some: { status: { in: OPEN } } } } }),
      prisma.distributorTask.count({ where: { status: 'OVERDUE', batch } }),
      prisma.distributorTask.count({ where: { reviewStatus: 'NOT_REVIEWED', batch } }),
    ]);
    return { openTasks, overdueCopies, reportsToReview };
  },

  async export(access: AccessContext, q: ExportDistributorTasksQuery, res: Response, client: ClientInfo) {
    const where = await batchWhere(access, q, 'distributor_tasks:export');
    assertExportSize(await prisma.distributorTaskBatch.count({ where }));
    const rows = await prisma.distributorTaskBatch.findMany({
      where,
      include: batchInclude,
      orderBy: batchOrder(q),
      take: MAX_EXPORT_ROWS,
    });
    const items = await toTasks(rows);
    await sendExport(
      res,
      q.format,
      'distributor-tasks',
      [
        'Title',
        'Type',
        'Village',
        'Due',
        'Photo required',
        'Distributors',
        'Pending',
        'Overdue',
        'Completed',
        'Completed Late',
        'Cancelled',
        'To review',
        'Created by',
        'Created',
      ],
      items.map((t) => [
        t.title,
        t.taskType.name,
        t.village?.path ?? '',
        istDateTime(t.dueAt),
        yesNo(t.photoRequired),
        t.counts.total,
        t.counts.pending,
        t.counts.overdue,
        t.counts.completed,
        t.counts.completedLate,
        t.counts.cancelled,
        t.counts.toReview,
        t.createdBy?.name ?? '',
        istDateTime(t.createdAt),
      ]),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: DistributorTaskAudit.EXPORTED,
      entityType: BATCH_ENTITY,
      newValues: { format, rows: items.length, filters },
      client,
    });
  },

  /** Audience size before creating (lenient: never 422 on counts; 0 or > max blocks Save in the UI). */
  async preview(access: AccessContext, audience: DistributorAudienceInput) {
    const r = await resolveAudience(access, audience, prisma, false);
    return { matched: r.matched, reachable: r.reachable, withoutLogin: r.withoutLogin, max: MAX_DISTRIBUTOR_COPIES };
  },

  /** One transaction: the admin task, one copy per distributor (fields copied), audit, notifications. */
  async create(access: AccessContext, input: CreateDistributorTaskInput, client: ClientInfo) {
    const now = new Date();
    const issues = await fieldIssues(input, now, prisma);
    if (issues.length) throw new ValidationError(issues);
    // The audience is resolved first (location trees are read outside the transaction), then re-checked under it.
    const r = await resolveAudience(access, input.audience, prisma, true);
    if (r.matched > MAX_DISTRIBUTOR_COPIES) throw new ValidationError([{ field: 'body.audience', message: TOO_MANY(r.matched) }]);
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const live = await tx.distributorProfile.findMany({
            where: { id: { in: r.profileIds }, deletedAt: null, accountStatus: 'ACTIVE' },
            select: { id: true },
            orderBy: { id: 'asc' },
          });
          if (!live.length) throw new ValidationError([{ field: 'body.audience', message: 'No active distributors match this audience.' }]);
          const batchId = randomUUID();
          const fields = {
            title: input.title,
            taskTypeId: input.taskTypeId,
            instructions: input.instructions,
            villageId: input.villageId,
            dueAt: new Date(input.dueAt),
            photoRequired: input.photoRequired,
          };
          await tx.distributorTaskBatch.create({
            data: {
              id: batchId,
              ...fields,
              audience: r.audience as unknown as Prisma.InputJsonValue,
              audienceLabel: await audienceLabel(r.audience, tx),
              createdById: access.userId,
              updatedById: access.userId,
              createdAt: now,
            },
          });
          const copies = live.map(({ id: distributorId }) => ({ id: randomUUID(), batchId, distributorId, ...fields, createdAt: now }));
          await tx.distributorTask.createMany({ data: copies });
          await auditService.log(
            {
              actorId: access.userId,
              action: DistributorTaskAudit.CREATED,
              entityType: BATCH_ENTITY,
              entityId: batchId,
              newValues: { ...fields, audience: r.audience, copies: copies.length },
              client,
            },
            tx,
          );
          const notified = await notifyCopies(tx, 'DISTRIBUTOR_TASK_ASSIGNED', copies);
          return { taskId: batchId, created: copies.length, notified };
        },
        { timeout: 120_000 },
      ),
    );
  },

  async get(access: AccessContext, id: string) {
    await findBatch(access, id, 'distributor_tasks:view');
    return taskDetail(id);
  },

  /**
   * Edits the task and its open copies (completed / cancelled copies keep their values). An OVERDUE copy whose new due
   * time is later than now goes back to PENDING. The open copies' distributors are told.
   */
  async update(access: AccessContext, id: string, input: UpdateDistributorTaskInput, client: ClientInfo) {
    await findBatch(access, id, 'distributor_tasks:edit');
    await afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const b = await lockBatch(tx, id);
          const open = await lockOpenCopies(tx, id);
          if (input.expectedUpdatedAt && b.updatedAt.getTime() !== new Date(input.expectedUpdatedAt).getTime())
            throw new ConflictError(STALE_TASK);
          if (!open.length) throw new ConflictError('This task has no open copies to edit.');
          const now = new Date();
          const issues = await fieldIssues(input, now, tx, b);
          if (issues.length) throw new ValidationError(issues);
          const dueAt = new Date(input.dueAt);
          const next = {
            title: input.title,
            taskTypeId: input.taskTypeId,
            instructions: input.instructions,
            villageId: input.villageId,
            dueAt,
            photoRequired: input.photoRequired,
          };
          const oldValues: Record<string, unknown> = {};
          const newValues: Record<string, unknown> = {};
          for (const k of Object.keys(next) as (keyof typeof next)[]) {
            const before = b[k] instanceof Date ? (b[k] as Date).getTime() : b[k];
            const after = next[k] instanceof Date ? (next[k] as Date).getTime() : next[k];
            if (before !== after) {
              oldValues[k] = b[k];
              newValues[k] = next[k];
            }
          }
          if (!Object.keys(newValues).length) return;
          const dueChanged = 'dueAt' in newValues;
          const ids = open.map((c) => c.id);
          await tx.distributorTaskBatch.update({ where: { id }, data: { ...next, updatedById: access.userId } });
          await tx.distributorTask.updateMany({
            where: { id: { in: ids } },
            data: { ...next, ...(dueChanged ? { dueReminderOn: null } : {}) },
          });
          let reopened = 0;
          if (dueChanged && dueAt.getTime() > now.getTime()) {
            const r = await tx.distributorTask.updateMany({
              where: { id: { in: ids }, status: 'OVERDUE' },
              data: { status: 'PENDING', overdueAt: null },
            });
            reopened = r.count;
          }
          await auditService.log(
            {
              actorId: access.userId,
              action: DistributorTaskAudit.UPDATED,
              entityType: BATCH_ENTITY,
              entityId: id,
              oldValues,
              newValues: { ...newValues, openCopies: ids.length, backToPending: reopened },
              client,
            },
            tx,
          );
          await notifyCopies(
            tx,
            'DISTRIBUTOR_TASK_UPDATED',
            open.map((c) => ({ id: c.id, distributorId: c.distributorId, title: input.title, dueAt })),
          );
        },
        { timeout: 60_000 },
      ),
    );
    return taskDetail(id);
  },

  /** Cancels the open copies (all, or of `distributorIds`); their distributors are told. */
  async cancel(access: AccessContext, id: string, input: CancelDistributorTaskInput, client: ClientInfo) {
    await findBatch(access, id, 'distributor_tasks:edit');
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          await lockBatch(tx, id);
          if (input.distributorIds) {
            const inBatch = new Set(
              (
                await tx.distributorTask.findMany({
                  where: { batchId: id, distributorId: { in: input.distributorIds } },
                  select: { distributorId: true },
                })
              ).map((c) => c.distributorId),
            );
            const issues: ErrorDetail[] = input.distributorIds.flatMap((d, i) =>
              inBatch.has(d) ? [] : [{ field: `body.distributorIds.${i}`, message: 'This distributor has no copy of this task.' }],
            );
            if (issues.length) throw new ValidationError(issues);
          }
          const open = await lockOpenCopies(tx, id, input.distributorIds ? [...new Set(input.distributorIds)] : undefined);
          if (!open.length) throw new ConflictError('This task has no open copies to cancel.');
          const now = new Date();
          await tx.distributorTask.updateMany({
            where: { id: { in: open.map((c) => c.id) } },
            data: { status: 'CANCELLED', cancelledAt: now, cancelledById: access.userId, cancelReason: input.reason ?? null },
          });
          await tx.distributorTaskBatch.update({ where: { id }, data: { updatedById: access.userId } });
          await auditService.log(
            {
              actorId: access.userId,
              action: DistributorTaskAudit.CANCELLED,
              entityType: BATCH_ENTITY,
              entityId: id,
              newValues: { distributorIds: open.map((c) => c.distributorId), reason: input.reason ?? null, cancelled: open.length },
              client,
            },
            tx,
          );
          await notifyCopies(tx, 'DISTRIBUTOR_TASK_CANCELLED', open);
          return { affected: open.length };
        },
        { timeout: 60_000 },
      ),
    );
  },

  /** Send Reminder to the PENDING / OVERDUE copies, at most once per 10 minutes. */
  async remind(access: AccessContext, id: string, client: ClientInfo) {
    await findBatch(access, id, 'distributor_tasks:edit');
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const b = await lockBatch(tx, id);
          const now = new Date();
          if (b.lastRemindedAt && now.getTime() - b.lastRemindedAt.getTime() < REMIND_GAP_MS) throw new ConflictError(REMINDED_RECENTLY);
          const open = await tx.distributorTask.findMany({ where: { batchId: id, status: { in: OPEN } } });
          if (!open.length) throw new ConflictError('No distributor has a pending task to remind.');
          // Not an edit of the task: updated_at (the edit form's version) stays.
          await tx.$executeRaw`UPDATE sct_distributor_task_batches SET last_reminded_at = ${now} WHERE id = ${id}::uuid`;
          await auditService.log(
            {
              actorId: access.userId,
              action: DistributorTaskAudit.REMINDED,
              entityType: BATCH_ENTITY,
              entityId: id,
              newValues: { reminded: open.length },
              client,
            },
            tx,
          );
          await notifyCopies(tx, 'DISTRIBUTOR_TASK_REMINDER', open);
          return { affected: open.length };
        },
        { timeout: 60_000 },
      ),
    );
  },

  async assignees(access: AccessContext, id: string, q: AssigneesQuery) {
    await findBatch(access, id, 'distributor_tasks:view');
    const where = copyWhere(id, q);
    const [rows, total] = await Promise.all([
      prisma.distributorTask.findMany({ where, include: copyInclude, orderBy: copyOrder(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.distributorTask.count({ where }),
    ]);
    return paginated(rows.map(toAssignee), total, q.page, q.limit);
  },

  async exportAssignees(access: AccessContext, id: string, q: ExportAssigneesQuery, res: Response, client: ClientInfo) {
    await findBatch(access, id, ['distributor_tasks:export', 'distributor_tasks:view']);
    const where = copyWhere(id, q);
    assertExportSize(await prisma.distributorTask.count({ where }));
    const rows = await prisma.distributorTask.findMany({
      where,
      include: { ...copyInclude, report: true },
      orderBy: copyOrder(q),
      take: MAX_EXPORT_ROWS,
    });
    await sendExport(
      res,
      q.format,
      'distributor-task-reports',
      [
        'Distributor code',
        'Business name',
        'Owner',
        'Role',
        'Status',
        'Due',
        'Completed at',
        'Late',
        'Remarks',
        'Photo',
        'Photo location',
        'Photo time',
        'Review status',
        'Review remarks',
        'Reviewed at',
      ],
      rows.map((c) => [
        c.distributor.code,
        c.distributor.businessName,
        c.distributor.ownerName,
        c.distributor.tier?.name ?? '',
        STATUS_LABEL[c.status],
        istDateTime(c.dueAt),
        istDateTime(c.completedAt),
        c.report ? yesNo(c.report.isLate) : '',
        c.report?.completionRemarks ?? '',
        c.report ? yesNo(!!c.report.photoKey) : '',
        c.report?.photoKey ? `${Number(c.report.photoLatitude)}, ${Number(c.report.photoLongitude)}` : '',
        istDateTime(c.report?.photoCapturedAt),
        c.reviewStatus === 'REVIEWED' ? 'Reviewed' : c.reviewStatus === 'NOT_REVIEWED' ? 'Not Reviewed' : '',
        c.reviewRemarks ?? '',
        istDateTime(c.reviewedAt),
      ]),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: DistributorTaskAudit.REPORTS_EXPORTED,
      entityType: BATCH_ENTITY,
      entityId: id,
      newValues: { format, rows: rows.length, filters },
      client,
    });
  },

  async assignee(access: AccessContext, id: string, distributorId: string) {
    await findBatch(access, id, 'distributor_tasks:view');
    return assigneeDetail(id, distributorId);
  },

  /** Mark Reviewed (optional remarks ≤ 500). Never changes the report or the copy status. The distributor is told. */
  async review(access: AccessContext, id: string, distributorId: string, input: ReviewInput, client: ClientInfo) {
    await findBatch(access, id, ['distributor_tasks:approve', 'distributor_tasks:view']);
    const copy = await prisma.distributorTask.findUnique({
      where: { batchId_distributorId: { batchId: id, distributorId } },
      select: { id: true },
    });
    if (!copy) return assigneeDetail(id, distributorId); // 404
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const c = await lockCopy(tx, copy.id);
        if (!c.report) throw new ConflictError('This task has no report to review yet.');
        if (c.reviewStatus === 'REVIEWED') throw new ConflictError('This report is already reviewed.');
        await tx.distributorTask.update({
          where: { id: c.id },
          data: { reviewStatus: 'REVIEWED', reviewRemarks: input.remarks ?? null, reviewedById: access.userId, reviewedAt: new Date() },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: DistributorTaskAudit.REVIEWED,
            entityType: BATCH_ENTITY,
            entityId: id,
            oldValues: { reviewStatus: c.reviewStatus },
            newValues: { reviewStatus: 'REVIEWED', distributorId, copyId: c.id, remarks: input.remarks ?? null },
            client,
          },
          tx,
        );
        await notifyCopies(tx, 'DISTRIBUTOR_TASK_REVIEWED', [c]);
      }),
    );
    return assigneeDetail(id, distributorId);
  },
};

/** Who created the admin task (for the report-submitted alert), and the users' names. */
export { people };
