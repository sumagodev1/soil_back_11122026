import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { findLive, people } from '../farmers/farmers.shared';
import { selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import {
  ACTIVITY_ENTITY,
  activityDetail,
  farmsOf,
  itemInclude,
  remarkDto,
  ScheduleAudit,
  statusWhere,
  today,
  toItems,
  type ItemRow,
} from './schedules.shared';
import type { ActivityRemarkInput, ExportMonitoringQuery, FarmerScheduleQuery, MonitoringQuery } from './schedules.validator';

/**
 * Schedule Monitoring (Admin Panel §6.4): every generated plantation activity with filters, the activity
 * detail (form answers, proof photos, remarks), follow-up remarks, the CSV export and the farmer record's
 * Farms & Plantations / Schedules tabs. OWN scope = farmers the caller created.
 */
export const MAX_EXPORT_ROWS = 10_000;

type Filters = Omit<MonitoringQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>;

/** Schedule activities whose English title matches (for search). */
async function titleMatches(search: string) {
  const s = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM sct_schedule_activities WHERE title->>'en' ILIKE ${s}`;
  return rows.map((r) => r.id);
}

async function listWhere(access: AccessContext, q: Filters, key: string): Promise<Prisma.PlantationActivityWhereInput> {
  const own = ownershipFilter(access, key);
  const todayDay = today();
  const farmer: Prisma.FarmerProfileWhereInput = { deletedAt: null, ...(own.createdById ? { createdById: own.createdById } : {}) };
  if (q.officerId) farmer.officerId = q.officerId === 'none' ? null : q.officerId;
  if (q.distributorId) farmer.distributorId = q.distributorId === 'none' ? null : q.distributorId;
  if (q.locationId) farmer.villageId = { in: await selfAndDescendants(q.locationId) };
  const and: Prisma.PlantationActivityWhereInput[] = [];
  if (q.status?.length) and.push({ OR: statusWhere(q.status, todayDay) });
  if (q.search) {
    const s = q.search;
    and.push({
      OR: [
        { farmer: { firstName: { contains: s, mode: 'insensitive' } } },
        { farmer: { lastName: { contains: s, mode: 'insensitive' } } },
        { farmer: { mobile: { contains: s } } },
        { farmer: { code: { contains: s, mode: 'insensitive' } } },
        { scheduleActivityId: { in: await titleMatches(s) } },
      ],
    });
  }
  return {
    supersededAt: null,
    farmer,
    plantation: { deletedAt: null, ...(q.cropId ? { cropId: q.cropId } : {}) },
    ...(q.farmerId ? { farmerId: q.farmerId } : {}),
    ...(q.plantationId ? { plantationId: q.plantationId } : {}),
    ...(q.missedBeforeRegistration !== undefined ? { missedBeforeRegistration: q.missedBeforeRegistration } : {}),
    ...(q.completedLate !== undefined ? { completedLate: q.completedLate } : {}),
    ...(q.from || q.to
      ? {
          dueDate: { ...(q.from ? { gte: new Date(`${q.from}T00:00:00Z`) } : {}), ...(q.to ? { lte: new Date(`${q.to}T00:00:00Z`) } : {}) },
        }
      : {}),
    ...(and.length ? { AND: and } : {}),
  };
}

function orderBy(sortBy: MonitoringQuery['sortBy'], sortOrder: 'asc' | 'desc'): Prisma.PlantationActivityOrderByWithRelationInput[] {
  const first: Prisma.PlantationActivityOrderByWithRelationInput =
    sortBy === 'completedAt' ? { completedAt: { sort: sortOrder, nulls: 'last' } } : { [sortBy]: sortOrder };
  return [first, { dueDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }];
}

/** The activity for an admin view: 404 when missing, superseded rows included; OWN scope checked on `key`. */
async function findActivity(access: AccessContext, id: string, key: string, farmerId?: string) {
  const row = await prisma.plantationActivity.findUnique({ where: { id }, include: itemInclude });
  if (!row || (farmerId && row.farmerId !== farmerId)) throw new NotFoundError('Activity');
  const p = await prisma.plantation.findUnique({ where: { id: row.plantationId }, select: { deletedAt: true } });
  const f = await prisma.farmerProfile.findUnique({ where: { id: row.farmerId }, select: { deletedAt: true } });
  if (p?.deletedAt || f?.deletedAt) throw new NotFoundError('Activity');
  assertOwnership(access, key, row.farmer.createdById);
  return row;
}

/**
 * Writes a follow-up remark on an activity (immutable) and moves alerts to FOLLOWED_UP (step 14 rules, shared by the
 * Admin Panel and the Officer App O4.4). With `alertId` the remark is linked to that alert: one of the same plantation
 * (422 body.alertId otherwise) that is not closed (409); otherwise to the activity's own open alert, or — for an
 * activity missed before registration — to its plantation's open Late Registration alert. The linked alert and the
 * activity's own OPEN alerts move to FOLLOWED_UP.
 */
export async function recordActivityRemark(
  row: { id: string; plantationId: string; farmerId: string; missedBeforeRegistration: boolean },
  input: ActivityRemarkInput,
  author: { userId: string; kind: 'ADMIN' | 'OFFICER' },
  client: ClientInfo,
) {
  const { id } = row;
  const { body, alertId } = input;
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    let open: { id: string } | null;
    if (alertId) {
      await tx.$queryRaw`SELECT id FROM sct_schedule_alerts WHERE id = ${alertId}::uuid FOR UPDATE`;
      const a = await tx.scheduleAlert.findUnique({ where: { id: alertId }, select: { id: true, plantationId: true, status: true } });
      if (!a || a.plantationId !== row.plantationId)
        throw new ValidationError([{ field: 'body.alertId', message: 'Choose an alert of this plantation' }]);
      if (a.status === 'CLOSED') throw new ConflictError('This alert is closed');
      open = a;
    } else {
      open = await tx.scheduleAlert.findFirst({
        where: { activityId: id, status: { not: 'CLOSED' } },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      // An activity missed before registration belongs to its plantation's Late Registration alert.
      if (!open && row.missedBeforeRegistration)
        open = await tx.scheduleAlert.findFirst({
          where: { plantationId: row.plantationId, type: 'LATE_REGISTRATION', status: { not: 'CLOSED' } },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
    }
    const r = await tx.activityRemark.create({
      data: {
        plantationId: row.plantationId,
        activityId: id,
        alertId: open?.id ?? null,
        farmerId: row.farmerId,
        authorId: author.userId,
        authorKind: author.kind,
        body,
      },
    });
    await tx.scheduleAlert.updateMany({
      where: { OR: [{ activityId: id }, ...(open ? [{ id: open.id }] : [])], status: 'OPEN' },
      data: { status: 'FOLLOWED_UP', followedUpAt: now },
    });
    await auditService.log(
      {
        actorId: author.userId,
        action: ScheduleAudit.ACTIVITY_REMARK_ADDED,
        entityType: ACTIVITY_ENTITY,
        entityId: id,
        newValues: {
          remarkId: r.id,
          farmerId: row.farmerId,
          plantationId: row.plantationId,
          alertId: r.alertId,
          ...(author.kind === 'OFFICER' ? { authorKind: 'OFFICER' } : {}),
        },
        client,
      },
      tx,
    );
    return r;
  });
}

export const monitoringService = {
  async list(access: AccessContext, q: MonitoringQuery) {
    const where = await listWhere(access, q, 'schedule_monitoring:list');
    const [rows, total] = await Promise.all([
      prisma.plantationActivity.findMany({
        where,
        include: itemInclude,
        orderBy: orderBy(q.sortBy, q.sortOrder),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.plantationActivity.count({ where }),
    ]);
    return paginated(await toItems(rows), total, q.page, q.limit);
  },

  /** CSV with the list filters (≤ 10 000 rows), OWN scope of schedule_monitoring:export. */
  async exportCsv(access: AccessContext, q: ExportMonitoringQuery, res: Response, client: ClientInfo) {
    const where = await listWhere(access, q, 'schedule_monitoring:export');
    const rows = await prisma.plantationActivity.findMany({
      where,
      include: itemInclude,
      orderBy: orderBy(q.sortBy, q.sortOrder),
      take: MAX_EXPORT_ROWS,
    });
    const items = await toItems(rows);
    let out =
      '﻿' +
      csvRow([
        'Farmer ID',
        'Farmer',
        'Mobile',
        'Village',
        'Officer',
        'Distributor',
        'Crop',
        'Variety',
        'Farm',
        'Plantation date',
        'Activity',
        'Day',
        'Due date',
        'Window end',
        'Status',
        'Missed before registration',
        'Completed at',
        'Completed late',
        'Remarks',
      ]);
    for (const i of items) {
      out += csvRow([
        i.farmer.code,
        i.farmer.name,
        i.farmer.mobile,
        i.farmer.villagePath,
        i.officer ? `${i.officer.code} ${i.officer.name}` : '',
        i.distributor ? `${i.distributor.code} ${i.distributor.businessName}` : '',
        i.plantation.crop.name,
        i.plantation.variety ?? '',
        i.plantation.farm.name,
        i.plantation.plantationDate,
        i.title,
        i.dayOffset,
        i.dueDate,
        i.windowEndDate,
        i.status,
        i.missedBeforeRegistration ? 'Yes' : 'No',
        i.completedAt ? i.completedAt.toISOString() : '',
        i.completedLate ? 'Yes' : 'No',
        i.remarkCount,
      ]);
    }
    const { format: _format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: ScheduleAudit.SCHEDULE_ACTIVITIES_EXPORTED,
      entityType: ACTIVITY_ENTITY,
      newValues: { count: items.length, filters },
      client,
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="schedule-activities-${todayIst().replace(/-/g, '')}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(out);
  },

  async activity(access: AccessContext, id: string) {
    return activityDetail(await findActivity(access, id, 'schedule_monitoring:view'));
  },

  /**
   * Follow-up remark on an activity (immutable). Superseded rows: 409. With `alertId` (the activity was opened
   * from that alert) the remark is linked to it: an alert of the same plantation (422 body.alertId otherwise)
   * that is not closed (409); otherwise to the activity's own open alert, or — for an activity missed before
   * registration — to its plantation's open Late Registration alert. The linked alert and the activity's
   * own OPEN alerts move to FOLLOWED_UP. `farmerId` (the farmer-record alias) must own the activity.
   */
  async addRemark(access: AccessContext, id: string, input: ActivityRemarkInput, client: ClientInfo, farmerId?: string) {
    const row = await findActivity(access, id, 'schedule_monitoring:create', farmerId);
    if (row.supersededAt)
      throw new ConflictError('This activity was replaced (crop correction or a newer schedule version); remarks are closed');
    const remark = await recordActivityRemark(row, input, { userId: access.userId, kind: 'ADMIN' }, client);
    return remarkDto(remark, await people([remark.authorId]));
  },

  // ── Farmer record tabs (farmers:view + OWN) ───────────────────────────────
  async farmerFarms(access: AccessContext, farmerId: string) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    return farmsOf(farmerId);
  },

  async farmerSchedule(access: AccessContext, farmerId: string, q: FarmerScheduleQuery) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    const rows: ItemRow[] = await prisma.plantationActivity.findMany({
      where: {
        farmerId,
        plantation: { deletedAt: null },
        ...(q.plantationId ? { plantationId: q.plantationId } : {}),
        ...(q.includeSuperseded ? {} : { supersededAt: null }),
        ...(q.status?.length ? { OR: statusWhere(q.status, today()) } : {}),
      },
      include: itemInclude,
      orderBy: [{ dueDate: 'asc' }, { dayOffset: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });
    return toItems(rows);
  },

  async farmerActivity(access: AccessContext, farmerId: string, activityId: string) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    return activityDetail(await findActivity(access, activityId, 'farmers:view', farmerId));
  },
};
