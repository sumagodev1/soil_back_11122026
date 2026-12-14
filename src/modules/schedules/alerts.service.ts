import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDayStart, nextDay, people } from '../farmers/farmers.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';
import { ALERT_ENTITY, alertInclude, dayOf, en, remarkDto, ScheduleAudit, toAlerts } from './schedules.shared';
import type { AlertsQuery } from './schedules.validator';

/**
 * The Missed & Late Registration queue (Admin Panel §6.4): Missed Activity, Late Registration and No Schedule
 * alerts → contact the farmer → follow-up remark (OPEN → FOLLOWED_UP) → close. OWN scope = farmers the caller
 * created. Never shown in any app.
 */
async function titleMatches(search: string) {
  const s = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM sct_schedule_activities WHERE title->>'en' ILIKE ${s}`;
  return rows.map((r) => r.id);
}

async function findAlert(access: AccessContext, id: string, key: string) {
  const a = await prisma.scheduleAlert.findUnique({ where: { id }, include: alertInclude });
  if (!a) throw new NotFoundError('Alert');
  const live = await prisma.plantation.findFirst({
    where: { id: a.plantationId, deletedAt: null, farmer: { deletedAt: null } },
    select: { id: true },
  });
  if (!live) throw new NotFoundError('Alert');
  assertOwnership(access, key, a.farmer.createdById);
  return a;
}

const one = async (id: string) =>
  (await toAlerts([await prisma.scheduleAlert.findUniqueOrThrow({ where: { id }, include: alertInclude })]))[0]!;

export const alertsService = {
  async list(access: AccessContext, q: AlertsQuery) {
    const own = ownershipFilter(access, 'schedule_alerts:list');
    const farmer: Prisma.FarmerProfileWhereInput = { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) };
    if (q.officerId) farmer.officerId = q.officerId === 'none' ? null : q.officerId;
    if (q.locationId) farmer.villageId = { in: await selfAndDescendants(q.locationId) };
    const where: Prisma.ScheduleAlertWhereInput = {
      status: { in: q.status ?? ['OPEN', 'FOLLOWED_UP'] },
      ...(q.type?.length ? { type: { in: q.type } } : {}),
      farmer,
      plantation: { deletedAt: null, ...(q.cropId ? { cropId: q.cropId } : {}) },
      ...(q.from || q.to
        ? { createdAt: { ...(q.from ? { gte: istDayStart(q.from) } : {}), ...(q.to ? { lt: istDayStart(nextDay(q.to)) } : {}) } }
        : {}),
    };
    if (q.search) {
      const s = q.search;
      where.OR = [
        { farmer: { firstName: { contains: s, mode: 'insensitive' } } },
        { farmer: { lastName: { contains: s, mode: 'insensitive' } } },
        { farmer: { mobile: { contains: s } } },
        { farmer: { code: { contains: s, mode: 'insensitive' } } },
        { activity: { scheduleActivityId: { in: await titleMatches(s) } } },
      ];
    }
    const [rows, total] = await Promise.all([
      prisma.scheduleAlert.findMany({
        where,
        include: alertInclude,
        orderBy: [{ [q.sortBy]: q.sortOrder }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.scheduleAlert.count({ where }),
    ]);
    return paginated(await toAlerts(rows), total, q.page, q.limit);
  },

  /** The alert with its remarks and, for a Late Registration alert, the activities missed before registration. */
  async get(access: AccessContext, id: string) {
    const a = await findAlert(access, id, 'schedule_alerts:view');
    const [[dto], remarks, missed] = await Promise.all([
      toAlerts([a]),
      prisma.activityRemark.findMany({ where: { alertId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      a.type === 'LATE_REGISTRATION'
        ? prisma.plantationActivity.findMany({
            where: { plantationId: a.plantationId, supersededAt: null, missedBeforeRegistration: true },
            orderBy: [{ dueDate: 'asc' }, { dayOffset: 'asc' }],
            select: { id: true, dueDate: true, scheduleActivity: { select: { title: true } } },
          })
        : [],
    ]);
    const authors = await people(remarks.map((r) => r.authorId));
    return {
      ...dto!,
      remarks: remarks.map((r) => remarkDto(r, authors)),
      missedActivities: missed.map((m) => ({ id: m.id, title: en(m.scheduleActivity.title), dueDate: dayOf(m.dueDate) })),
    };
  },

  /** Follow-up remark on the alert (and its activity for a Missed Activity alert). OPEN → FOLLOWED_UP; CLOSED → 409. */
  async addRemark(access: AccessContext, id: string, body: string, client: ClientInfo) {
    const a = await findAlert(access, id, 'schedule_alerts:create');
    const remark = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_schedule_alerts WHERE id = ${id}::uuid FOR UPDATE`;
      const cur = await tx.scheduleAlert.findUniqueOrThrow({ where: { id } });
      if (cur.status === 'CLOSED') throw new ConflictError('This alert is closed');
      const r = await tx.activityRemark.create({
        data: {
          plantationId: a.plantationId,
          activityId: a.type === 'MISSED_ACTIVITY' ? a.activityId : null,
          alertId: id,
          farmerId: a.farmerId,
          authorId: access.userId,
          authorKind: 'ADMIN',
          body,
        },
      });
      if (cur.status === 'OPEN')
        await tx.scheduleAlert.update({ where: { id }, data: { status: 'FOLLOWED_UP', followedUpAt: new Date() } });
      await auditService.log(
        {
          actorId: access.userId,
          action: ScheduleAudit.ACTIVITY_REMARK_ADDED,
          entityType: ALERT_ENTITY,
          entityId: id,
          newValues: { remarkId: r.id, farmerId: a.farmerId, plantationId: a.plantationId, activityId: r.activityId, alertType: a.type },
          client,
        },
        tx,
      );
      return r;
    });
    return remarkDto(remark, await people([remark.authorId]));
  },

  async close(access: AccessContext, id: string, reason: string | undefined, client: ClientInfo) {
    const a = await findAlert(access, id, 'schedule_alerts:edit');
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_schedule_alerts WHERE id = ${id}::uuid FOR UPDATE`;
      const cur = await tx.scheduleAlert.findUniqueOrThrow({ where: { id } });
      if (cur.status === 'CLOSED') throw new ConflictError('This alert is already closed');
      await tx.scheduleAlert.update({
        where: { id },
        data: { status: 'CLOSED', closedAt: new Date(), closedById: access.userId, closeReason: reason ?? null },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: ScheduleAudit.SCHEDULE_ALERT_CLOSED,
          entityType: ALERT_ENTITY,
          entityId: id,
          oldValues: { status: cur.status },
          newValues: { status: 'CLOSED', reason: reason ?? null, type: a.type, farmerId: a.farmerId, plantationId: a.plantationId },
          client,
        },
        tx,
      );
    });
    return one(id);
  },
};
