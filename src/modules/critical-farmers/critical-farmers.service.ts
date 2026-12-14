import type { FarmerPriority, FollowUpStatus, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { fullName, people, personOf } from '../farmers/farmers.shared';
import { addDays, istStart, officerUsers } from '../field-work/field.shared';
import {
  assertFieldExportSize,
  farmerRefs,
  farmerRefSelect,
  isUniqueViolation,
  notAssigned,
  assertSameSubmission,
} from '../field-work/visits.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { eventActors, officerRef, officerRefSelect } from '../officer-tasks/officer-tasks.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';
import type {
  ChangePriorityInput,
  CriticalFarmersExportQuery,
  CriticalFarmersQuery,
  FollowUpInput,
  MarkPriorityInput,
  MyCriticalQuery,
  ResolveInput,
  ReturnInput,
} from './critical-farmers.validator';
import { REASON_MESSAGE } from './critical-farmers.validator';

/**
 * Critical Farmer Management (step 18b): Admin Panel A13 and Officer App O6. The responsible Officer is always the
 * farmer's current Officer. OWN scope of `critical_farmers` = the farmer was created by the caller.
 */
const ENTITY = 'farmer_priority';
export const CriticalFarmerAudit = {
  MARKED: 'FARMER_PRIORITY_MARKED',
  UPDATED: 'FARMER_PRIORITY_UPDATED',
  RESOLVED: 'FARMER_FOLLOW_UP_RESOLVED',
  RETURNED: 'FARMER_FOLLOW_UP_RETURNED',
} as const;
const HIGH_OR_CRITICAL: FarmerPriority[] = ['HIGH', 'CRITICAL'];
const isRaised = (p: FarmerPriority) => p === 'HIGH' || p === 'CRITICAL';
const PRIORITY_LABEL: Record<FarmerPriority, string> = { NORMAL: 'Normal', HIGH: 'High Priority', CRITICAL: 'Critical' };
const STATUS_LABEL: Record<FollowUpStatus, string> = { PENDING: 'Pending', FOLLOW_UP_DONE: 'Follow-up Done', RESOLVED: 'Resolved' };
const STALE = 'This record was changed by someone else. Reload it and try again.';
const NOT_MARKED = 'This farmer is no longer marked High Priority or Critical.';
const contains = (s: string) => ({ contains: s, mode: 'insensitive' as const });

const farmerScope = (access: AccessContext, key: string): Prisma.FarmerProfileWhereInput | undefined =>
  access.scopeOf(key) === 'ALL' ? undefined : { createdById: access.userId };
function assertOwn(access: AccessContext, key: string, createdById: string | null) {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  if (scope === 'OWN' && createdById !== access.userId) throw new ForbiddenError(`Your "${key}" permission only covers records you own`);
}

const ticketSelect = {
  id: true,
  ticketNo: true,
  requestType: true,
  subject: true,
  status: true,
  type: { select: { id: true, name: true } },
} satisfies Prisma.SupportTicketSelect;
const include = {
  farmer: { select: { ...farmerRefSelect, createdById: true, officer: { select: officerRefSelect } } },
  ticket: { select: ticketSelect },
} satisfies Prisma.FarmerPriorityRecordInclude;
type Row = Prisma.FarmerPriorityRecordGetPayload<{ include: typeof include }>;

async function dtos(rows: Row[]) {
  const ids = rows.map((r) => r.farmerId);
  const [ref, by, counts] = await Promise.all([
    farmerRefs(rows.map((r) => r.farmer)),
    people(rows.map((r) => r.markedById)),
    ids.length
      ? prisma.priorityFollowUp.groupBy({ by: ['farmerId'], where: { farmerId: { in: ids } }, _count: { _all: true } })
      : Promise.resolve([]),
  ]);
  const countOf = new Map(counts.map((c) => [c.farmerId, c._count._all]));
  return rows.map((r) => ({
    farmerId: r.farmerId,
    farmer: ref(r.farmer),
    officer: r.farmer.officer ? officerRef(r.farmer.officer) : null,
    priority: r.priority,
    reason: r.reason,
    ticket: r.ticket,
    followUpStatus: r.followUpStatus,
    lastActivityAt: r.lastActivityAt,
    markedAt: r.markedAt,
    markedBy: personOf(by, r.markedById),
    adminRemarks: r.adminRemarks,
    followUpCount: countOf.get(r.farmerId) ?? 0,
    updatedAt: r.updatedAt,
  }));
}

async function detailOf(farmerId: string) {
  const r = await prisma.farmerPriorityRecord.findUnique({ where: { farmerId }, include });
  if (!r) throw new NotFoundError('Critical farmer');
  const [base] = await dtos([r]);
  const [followUps, events] = await Promise.all([
    prisma.priorityFollowUp.findMany({
      where: { farmerId },
      include: { officer: { select: officerRefSelect } },
      orderBy: [{ at: 'desc' }, { id: 'asc' }],
    }),
    prisma.priorityEvent.findMany({ where: { farmerId }, orderBy: [{ at: 'asc' }, { id: 'asc' }] }),
  ]);
  const actorOf = await eventActors(events);
  return {
    ...base!,
    followUps: followUps.map((f) => ({
      id: f.id,
      type: f.type,
      details: f.details,
      officer: officerRef(f.officer),
      visitId: f.visitId,
      adminRemarks: f.adminRemarks,
      at: f.at,
    })),
    history: events.map((e) => ({
      id: e.id,
      event: e.event,
      fromPriority: e.fromPriority,
      toPriority: e.toPriority,
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      note: e.note,
      by: actorOf(e),
      at: e.at,
    })),
  };
}

async function listWhere(access: AccessContext, key: string, q: CriticalFarmersQuery | CriticalFarmersExportQuery) {
  const and: Prisma.FarmerPriorityRecordWhereInput[] = [{ farmer: { deletedAt: null } }];
  const scope = farmerScope(access, key);
  if (scope) and.push({ farmer: scope });
  and.push({ priority: { in: q.priority ?? HIGH_OR_CRITICAL } });
  if (q.followUpStatus) and.push({ followUpStatus: { in: q.followUpStatus } });
  if (q.officerId === 'none') and.push({ farmer: { officerId: null } });
  else if (q.officerId) and.push({ farmer: { officerId: q.officerId } });
  if (q.locationId) and.push({ farmer: { villageId: { in: await selfAndDescendants(q.locationId) } } });
  if (q.from || q.to)
    and.push({ markedAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } });
  if (q.search)
    and.push({
      farmer: {
        OR: [
          { firstName: contains(q.search) },
          { lastName: contains(q.search) },
          { code: contains(q.search) },
          { mobile: { contains: q.search } },
        ],
      },
    });
  return { AND: and };
}
const order = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.FarmerPriorityRecordOrderByWithRelationInput[] =>
  q.sortBy === 'priority'
    ? [{ priority: q.sortOrder }, { lastActivityAt: 'desc' }, { farmerId: 'desc' }]
    : q.sortBy === 'markedAt'
      ? [{ markedAt: q.sortOrder }, { farmerId: 'desc' }]
      : [{ lastActivityAt: q.sortOrder }, { farmerId: 'desc' }];

async function lockFarmerPriority(tx: Prisma.TransactionClient, farmerId: string) {
  await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${farmerId}::uuid FOR UPDATE`;
  await tx.$queryRaw`SELECT farmer_id FROM sct_farmer_priorities WHERE farmer_id = ${farmerId}::uuid FOR UPDATE`;
  return tx.farmerPriorityRecord.findUnique({ where: { farmerId } });
}

async function notifyOfficer(
  tx: Prisma.TransactionClient,
  farmerId: string,
  template: string,
  vars: (name: string) => Record<string, string>,
) {
  const f = await tx.farmerProfile.findUniqueOrThrow({
    where: { id: farmerId },
    select: { firstName: true, lastName: true, officerId: true },
  });
  if (!f.officerId) return;
  const users = await officerUsers(tx, [f.officerId]);
  const userId = users.get(f.officerId);
  if (userId)
    await notify(
      { template, userIds: [userId], vars: vars(fullName(f)), deepLink: { screen: 'CRITICAL_FARMER_DETAILS', params: { farmerId } } },
      tx,
    );
}

async function ticketIssue(db: Prisma.TransactionClient, farmerId: string, ticketId: string | null | undefined) {
  if (!ticketId) return null;
  const t = await db.supportTicket.findUnique({ where: { id: ticketId }, select: { farmerId: true } });
  return !t || t.farmerId !== farmerId ? { field: 'body.ticketId', message: 'Choose a complaint or query of this farmer.' } : null;
}
const isStale = (updatedAt: Date, expected?: string) => !!expected && updatedAt.toISOString() !== new Date(expected).toISOString();

/** The latest follow-up without admin remarks gets the remarks of a Resolve / Return to Pending. */
async function remarkLatestFollowUp(tx: Prisma.TransactionClient, farmerId: string, remarks: string | undefined) {
  if (!remarks) return;
  const f = await tx.priorityFollowUp.findFirst({ where: { farmerId, adminRemarks: null }, orderBy: [{ at: 'desc' }, { id: 'asc' }] });
  if (f) await tx.priorityFollowUp.update({ where: { id: f.id }, data: { adminRemarks: remarks } });
}

export const criticalFarmersService = {
  async counts(access: AccessContext) {
    const scope = farmerScope(access, 'critical_farmers:list');
    const farmer = { deletedAt: null, ...(scope ?? {}) };
    const raised = { farmer, priority: { in: HIGH_OR_CRITICAL } };
    const [critical, high, pending, followUpDone, resolved, noOfficer] = await Promise.all([
      prisma.farmerPriorityRecord.count({ where: { farmer, priority: 'CRITICAL' } }),
      prisma.farmerPriorityRecord.count({ where: { farmer, priority: 'HIGH' } }),
      prisma.farmerPriorityRecord.count({ where: { ...raised, followUpStatus: 'PENDING' } }),
      prisma.farmerPriorityRecord.count({ where: { ...raised, followUpStatus: 'FOLLOW_UP_DONE' } }),
      prisma.farmerPriorityRecord.count({ where: { ...raised, followUpStatus: 'RESOLVED' } }),
      prisma.farmerPriorityRecord.count({ where: { priority: { in: HIGH_OR_CRITICAL }, farmer: { ...farmer, officerId: null } } }),
    ]);
    return { critical, high, pending, followUpDone, resolved, noOfficer };
  },

  async list(access: AccessContext, q: CriticalFarmersQuery) {
    const where = await listWhere(access, 'critical_farmers:list', q);
    const [rows, total] = await Promise.all([
      prisma.farmerPriorityRecord.findMany({ where, include, orderBy: order(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.farmerPriorityRecord.count({ where }),
    ]);
    return paginated(await dtos(rows), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: CriticalFarmersExportQuery, res: Response) {
    const where = await listWhere(access, 'critical_farmers:export', q);
    assertFieldExportSize(await prisma.farmerPriorityRecord.count({ where }));
    const rows = await dtos(await prisma.farmerPriorityRecord.findMany({ where, include, orderBy: order(q) }));
    await sendExport(
      res,
      q.format,
      'critical-farmers',
      [
        'Farmer Code',
        'Farmer',
        'Village',
        'Officer',
        'Priority',
        'Reason',
        'Ticket',
        'Follow-up Status',
        'Follow-ups',
        'Marked At',
        'Marked By',
        'Last Activity',
      ],
      rows.map((r) => [
        r.farmer.code,
        r.farmer.name,
        r.farmer.villagePath,
        r.officer ? `${r.officer.name} (${r.officer.code})` : 'No Officer assigned',
        PRIORITY_LABEL[r.priority],
        r.reason ?? '',
        r.ticket?.ticketNo ?? '',
        STATUS_LABEL[r.followUpStatus],
        r.followUpCount,
        istDateTime(r.markedAt),
        r.markedBy?.name ?? '',
        istDateTime(r.lastActivityAt),
      ]),
    );
  },

  /** Mark Priority lookup: live farmers (scope applied), ≤ 20; search ≥ 2 characters. */
  async farmerOptions(access: AccessContext, search: string | undefined) {
    if (!search || search.length < 2) return [];
    const scope = farmerScope(access, 'critical_farmers:create');
    const rows = await prisma.farmerProfile.findMany({
      where: {
        deletedAt: null,
        ...(scope ?? {}),
        OR: [{ firstName: contains(search) }, { lastName: contains(search) }, { code: contains(search) }, { mobile: { contains: search } }],
      },
      select: {
        ...farmerRefSelect,
        officer: { select: { id: true, code: true, firstName: true, lastName: true } },
        priority: { select: { priority: true } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
      take: 20,
    });
    const ref = await farmerRefs(rows);
    return rows.map((f) => ({
      ...ref(f),
      officer: f.officer ? { id: f.officer.id, code: f.officer.code, name: fullName(f.officer) } : null,
      priority: f.priority?.priority ?? 'NORMAL',
    }));
  },

  async ticketOptions(access: AccessContext, farmerId: string) {
    const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, deletedAt: null }, select: { createdById: true } });
    if (!f) throw new NotFoundError('Farmer');
    assertOwn(access, 'critical_farmers:list', f.createdById);
    return prisma.supportTicket.findMany({
      where: { farmerId },
      select: ticketSelect,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 50,
    });
  },

  async get(access: AccessContext, farmerId: string) {
    const scope = farmerScope(access, 'critical_farmers:view');
    const found = await prisma.farmerPriorityRecord.findFirst({
      where: { farmerId, ...(scope ? { farmer: scope } : {}) },
      select: { farmerId: true },
    });
    if (!found) throw new NotFoundError('Critical farmer');
    return detailOf(farmerId);
  },

  /** Mark Priority (HIGH / CRITICAL). A NORMAL row is reused; the farmer's Officer is notified. */
  async mark(access: AccessContext, input: MarkPriorityInput, client: ClientInfo) {
    const f = await prisma.farmerProfile.findFirst({ where: { id: input.farmerId, deletedAt: null }, select: { createdById: true } });
    if (!f) throw new ValidationError([{ field: 'body.farmerId', message: 'Choose a farmer.' }]);
    assertOwn(access, 'critical_farmers:create', f.createdById);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const current = await lockFarmerPriority(tx, input.farmerId);
        if (current && isRaised(current.priority)) throw new ConflictError('This farmer already has a priority. Change it instead.');
        const ticket = await ticketIssue(tx, input.farmerId, input.ticketId);
        if (ticket) throw new ValidationError([ticket]);
        const now = new Date();
        const data = {
          priority: input.priority,
          reason: input.reason,
          ticketId: input.ticketId ?? null,
          followUpStatus: 'PENDING' as const,
          adminRemarks: input.adminRemarks ?? null,
          markedById: access.userId,
          markedAt: now,
          lastActivityAt: now,
        };
        await tx.farmerPriorityRecord.upsert({
          where: { farmerId: input.farmerId },
          create: { farmerId: input.farmerId, ...data },
          update: data,
        });
        await tx.priorityEvent.create({
          data: {
            farmerId: input.farmerId,
            event: 'MARKED',
            fromPriority: current?.priority ?? null,
            toPriority: input.priority,
            fromStatus: current?.followUpStatus ?? null,
            toStatus: 'PENDING',
            note: input.reason,
            actorKind: 'ADMIN',
            actorId: access.userId,
            at: now,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: CriticalFarmerAudit.MARKED,
            entityType: ENTITY,
            entityId: input.farmerId,
            oldValues: current ? { priority: current.priority, followUpStatus: current.followUpStatus } : undefined,
            newValues: { priority: input.priority, reason: input.reason, ticketId: data.ticketId, adminRemarks: data.adminRemarks },
            client,
          },
          tx,
        );
        await notifyOfficer(tx, input.farmerId, 'FARMER_PRIORITY_MARKED', (farmerName) => ({
          farmerName,
          priority: PRIORITY_LABEL[input.priority],
        }));
      }),
    );
    return detailOf(input.farmerId);
  },

  /** Change Priority / reason / linked ticket / Admin Remarks. */
  async update(access: AccessContext, farmerId: string, input: ChangePriorityInput, client: ClientInfo) {
    const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, deletedAt: null }, select: { createdById: true } });
    if (!f) throw new NotFoundError('Farmer');
    assertOwn(access, 'critical_farmers:edit', f.createdById);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const c = await lockFarmerPriority(tx, farmerId);
        if (!c) throw new AppError(404, 'NOT_FOUND', 'This farmer has no priority record.');
        if (isStale(c.updatedAt, input.expectedUpdatedAt)) throw new ConflictError(STALE);
        const reason = input.reason === undefined ? c.reason : input.reason;
        const issues = [];
        if (isRaised(input.priority) && (!reason || reason.length < 10)) issues.push({ field: 'body.reason', message: REASON_MESSAGE });
        const ticket = await ticketIssue(tx, farmerId, input.ticketId);
        if (ticket) issues.push(ticket);
        if (issues.length) throw new ValidationError(issues);
        const now = new Date();
        const priorityChanged = input.priority !== c.priority;
        let followUpStatus = c.followUpStatus;
        let marked = {};
        if (input.priority === 'NORMAL') followUpStatus = 'RESOLVED';
        else if (priorityChanged && (!isRaised(c.priority) || c.followUpStatus === 'RESOLVED')) {
          // Into HIGH / CRITICAL from NORMAL or from a resolved follow-up: a new follow-up round (HIGH ↔ CRITICAL keeps it).
          followUpStatus = 'PENDING';
          marked = { markedById: access.userId, markedAt: now };
        }
        const next = {
          priority: input.priority,
          reason,
          ticketId: input.ticketId === undefined ? c.ticketId : input.ticketId,
          adminRemarks: input.adminRemarks === undefined ? c.adminRemarks : input.adminRemarks,
          followUpStatus,
        };
        const changed =
          priorityChanged ||
          next.reason !== c.reason ||
          next.ticketId !== c.ticketId ||
          next.adminRemarks !== c.adminRemarks ||
          next.followUpStatus !== c.followUpStatus;
        if (!changed) return;
        await tx.farmerPriorityRecord.update({
          where: { farmerId },
          data: { ...next, ...marked, ...(priorityChanged || next.followUpStatus !== c.followUpStatus ? { lastActivityAt: now } : {}) },
        });
        await tx.priorityEvent.create({
          data: {
            farmerId,
            event: priorityChanged ? 'PRIORITY_CHANGED' : 'DETAILS_UPDATED',
            fromPriority: c.priority,
            toPriority: next.priority,
            fromStatus: c.followUpStatus,
            toStatus: next.followUpStatus,
            note: next.reason,
            actorKind: 'ADMIN',
            actorId: access.userId,
            at: now,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: CriticalFarmerAudit.UPDATED,
            entityType: ENTITY,
            entityId: farmerId,
            oldValues: {
              priority: c.priority,
              reason: c.reason,
              ticketId: c.ticketId,
              adminRemarks: c.adminRemarks,
              followUpStatus: c.followUpStatus,
            },
            newValues: next,
            client,
          },
          tx,
        );
        if (priorityChanged && isRaised(next.priority))
          await notifyOfficer(tx, farmerId, 'FARMER_PRIORITY_MARKED', (farmerName) => ({
            farmerName,
            priority: PRIORITY_LABEL[next.priority],
          }));
      }),
    );
    return detailOf(farmerId);
  },

  async resolve(access: AccessContext, farmerId: string, input: ResolveInput, client: ClientInfo) {
    return criticalFarmersService.review(access, farmerId, 'RESOLVED', input.remarks, input.expectedUpdatedAt, client);
  },
  async returnToPending(access: AccessContext, farmerId: string, input: ReturnInput, client: ClientInfo) {
    return criticalFarmersService.review(access, farmerId, 'PENDING', input.remarks, input.expectedUpdatedAt, client);
  },

  /** Mark Resolved / Return to Pending (critical_farmers:approve; OWN on view). */
  async review(
    access: AccessContext,
    farmerId: string,
    to: 'RESOLVED' | 'PENDING',
    remarks: string | undefined,
    expectedUpdatedAt: string | undefined,
    client: ClientInfo,
  ) {
    await criticalFarmersService.get(access, farmerId);
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const c = (await lockFarmerPriority(tx, farmerId))!;
        if (isStale(c.updatedAt, expectedUpdatedAt)) throw new ConflictError(STALE);
        const allowed: FollowUpStatus[] = to === 'RESOLVED' ? ['PENDING', 'FOLLOW_UP_DONE'] : ['FOLLOW_UP_DONE', 'RESOLVED'];
        if (!isRaised(c.priority) || !allowed.includes(c.followUpStatus))
          throw new ConflictError(to === 'RESOLVED' ? 'This follow-up is already resolved.' : 'This follow-up is already pending.');
        const now = new Date();
        await tx.farmerPriorityRecord.update({ where: { farmerId }, data: { followUpStatus: to, lastActivityAt: now } });
        await remarkLatestFollowUp(tx, farmerId, remarks);
        await tx.priorityEvent.create({
          data: {
            farmerId,
            event: to === 'RESOLVED' ? 'RESOLVED' : 'RETURNED_TO_PENDING',
            fromStatus: c.followUpStatus,
            toStatus: to,
            note: remarks ?? null,
            actorKind: 'ADMIN',
            actorId: access.userId,
            at: now,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: to === 'RESOLVED' ? CriticalFarmerAudit.RESOLVED : CriticalFarmerAudit.RETURNED,
            entityType: ENTITY,
            entityId: farmerId,
            oldValues: { followUpStatus: c.followUpStatus },
            newValues: { followUpStatus: to, remarks: remarks ?? null },
            client,
          },
          tx,
        );
        if (to === 'PENDING') await notifyOfficer(tx, farmerId, 'FARMER_FOLLOW_UP_RETURNED', (farmerName) => ({ farmerName }));
      }),
    );
    return detailOf(farmerId);
  },
};

// ── Officer App (O6) ────────────────────────────────────────────────────────
const complaintText = (t: { ticketNo: string; requestType: string } | null) =>
  t ? `${t.requestType === 'COMPLAINT' ? 'Complaint' : 'Query'}: #${t.ticketNo}` : null;

async function ownPriority(officerId: string, farmerId: string) {
  const f = await prisma.farmerProfile.findUnique({ where: { id: farmerId }, select: { officerId: true, deletedAt: true } });
  if (!f || f.deletedAt) throw new NotFoundError('Farmer');
  if (f.officerId !== officerId) throw notAssigned();
  const p = await prisma.farmerPriorityRecord.findUnique({ where: { farmerId } });
  if (!p || !isRaised(p.priority)) throw new AppError(404, 'NOT_FOUND', NOT_MARKED);
  return p;
}

export const criticalFarmersAppService = {
  /** O6.1 */
  async list(officerId: string, q: MyCriticalQuery) {
    const where: Prisma.FarmerPriorityRecordWhereInput = {
      farmer: { officerId, deletedAt: null },
      priority: q.priority ? q.priority : { in: HIGH_OR_CRITICAL },
      ...(q.followUpStatus ? { followUpStatus: q.followUpStatus } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.farmerPriorityRecord.findMany({
        where,
        include: {
          farmer: { select: { id: true, firstName: true, lastName: true, village: { select: { name: true } } } },
          ticket: { select: { ticketNo: true, requestType: true } },
        },
        orderBy: [{ lastActivityAt: 'desc' }, { farmerId: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmerPriorityRecord.count({ where }),
    ]);
    const items = rows.map((r) => ({
      farmerId: r.farmerId,
      name: fullName(r.farmer),
      village: r.farmer.village.name,
      priority: r.priority,
      reason: r.reason,
      complaintReference: complaintText(r.ticket),
      followUpStatus: r.followUpStatus,
      lastActivityAt: r.lastActivityAt,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** O6.2: permitted ticket details only; admin private notes are never returned. */
  async get(officerId: string, farmerId: string) {
    await ownPriority(officerId, farmerId);
    const r = await prisma.farmerPriorityRecord.findUniqueOrThrow({
      where: { farmerId },
      include: {
        farmer: { select: { id: true, firstName: true, lastName: true, mobile: true, village: { select: { name: true } } } },
        ticket: { select: { ticketNo: true, requestType: true, subject: true, type: { select: { name: true } } } },
      },
    });
    const followUps = await prisma.priorityFollowUp.findMany({
      where: { farmerId },
      include: { officer: { select: { firstName: true, lastName: true } } },
      orderBy: [{ at: 'desc' }, { id: 'asc' }],
    });
    return {
      farmer: { id: r.farmer.id, name: fullName(r.farmer), mobile: r.farmer.mobile, village: r.farmer.village.name },
      priority: r.priority,
      reason: r.reason,
      complaintReference: r.ticket
        ? { ticketNo: r.ticket.ticketNo, requestType: r.ticket.requestType, type: r.ticket.type.name, subject: r.ticket.subject }
        : null,
      dateMarked: r.markedAt,
      markedBy: 'SCT Admin',
      adminRemarks: r.adminRemarks,
      followUpStatus: r.followUpStatus,
      lastActivityAt: r.lastActivityAt,
      followUps: followUps.map((f) => ({
        id: f.id,
        type: f.type,
        details: f.details,
        at: f.at,
        by: fullName(f.officer),
        visitId: f.visitId,
        adminRemarks: f.adminRemarks,
      })),
    };
  },

  /** O6.3: CALL / OTHER follow-up → FOLLOW_UP_DONE. A repeat with the same Idempotency-Key returns the first result. */
  async followUp(officerId: string, farmerId: string, input: FollowUpInput, key: string | undefined) {
    const repeat = async () => {
      if (!key) return null;
      const f = await prisma.priorityFollowUp.findUnique({ where: { officerId_idempotencyKey: { officerId, idempotencyKey: key } } });
      if (!f) return null;
      assertSameSubmission(
        { farmerId: f.farmerId, type: f.type, details: f.details },
        { farmerId, type: input.type, details: input.details },
      );
      const p = await prisma.farmerPriorityRecord.findUnique({ where: { farmerId }, select: { followUpStatus: true } });
      return { followUpId: f.id, followUpStatus: p?.followUpStatus ?? 'FOLLOW_UP_DONE', at: f.at };
    };
    const before = await repeat();
    if (before) return before;
    await ownPriority(officerId, farmerId);
    try {
      return await prisma.$transaction(async (tx) => {
        const p = await lockFarmerPriority(tx, farmerId);
        const f = await tx.farmerProfile.findUniqueOrThrow({ where: { id: farmerId }, select: { officerId: true } });
        if (f.officerId !== officerId) throw notAssigned();
        if (!p || !isRaised(p.priority)) throw new AppError(404, 'NOT_FOUND', NOT_MARKED);
        if (p.followUpStatus === 'RESOLVED') throw new ConflictError("This farmer's follow-up is resolved.");
        const now = new Date();
        const fu = await tx.priorityFollowUp.create({
          data: { farmerId, officerId, type: input.type, details: input.details, idempotencyKey: key ?? null, at: now },
        });
        await tx.farmerPriorityRecord.update({ where: { farmerId }, data: { followUpStatus: 'FOLLOW_UP_DONE', lastActivityAt: now } });
        await tx.priorityEvent.create({
          data: {
            farmerId,
            event: 'FOLLOW_UP',
            fromStatus: p.followUpStatus,
            toStatus: 'FOLLOW_UP_DONE',
            note: `${input.type === 'CALL' ? 'Call' : 'Other'}: ${input.details}`.slice(0, 500),
            actorKind: 'OFFICER',
            actorId: officerId,
            at: now,
          },
        });
        return { followUpId: fu.id, followUpStatus: 'FOLLOW_UP_DONE' as const, at: now };
      });
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
      }
      throw e;
    }
  },
};
