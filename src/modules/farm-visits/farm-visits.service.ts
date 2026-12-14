import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { addDays, fullName, istStart } from '../field-work/field.shared';
import {
  assertFieldExportSize,
  dateOnly,
  dayOf,
  FLAG_LABEL,
  masterOptions,
  ndayOf,
  photoCount,
  PURPOSE_LISTS,
} from '../field-work/visits.shared';
import { villagePaths } from '../farmers/farmers.shared';
import { selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import {
  distributorScope,
  farmerRequestDetail,
  farmerRequestDtos,
  farmVisitDetail,
  farmVisitDtos,
  requestInclude,
  seniorInclude,
  seniorRequestDetail,
  seniorRequestDtos,
  visitInclude,
} from './farm-visits.shared';
import type {
  FarmerRequestsExportQuery,
  FarmerRequestsQuery,
  FarmVisitsExportQuery,
  FarmVisitsQuery,
  SeniorRequestsExportQuery,
  SeniorRequestsQuery,
} from './farm-visits.validator';

/**
 * Admin Panel DA24 / §6.6 (view-only): Distributor farm visits, farmer visit requests and Distributor visit requests
 * to seniors. OWN scope of `farm_visits` = the Distributor (of the visit / request; requester or recipient) was created
 * by the caller.
 */
const dayRange = (from?: string, to?: string): Prisma.DateTimeFilter | undefined =>
  from || to ? { ...(from ? { gte: istStart(from) } : {}), ...(to ? { lt: istStart(addDays(to, 1)) } : {}) } : undefined;
const dateRange = (from?: string, to?: string): Prisma.DateTimeFilter | undefined =>
  from || to ? { ...(from ? { gte: dateOnly(from) } : {}), ...(to ? { lte: dateOnly(to) } : {}) } : undefined;
const contains = (search: string) => ({ contains: search, mode: 'insensitive' as const });
const farmerSearch = (s: string): Prisma.FarmerProfileWhereInput[] => [
  { firstName: contains(s) },
  { lastName: contains(s) },
  { code: contains(s) },
  { mobile: { contains: s } },
];
const distributorSearch = (s: string): Prisma.DistributorProfileWhereInput[] => [
  { businessName: contains(s) },
  { ownerName: contains(s) },
  { code: contains(s) },
];
async function villagesIn(locationId: string | undefined) {
  return locationId ? { villageId: { in: await selfAndDescendants(locationId) } } : undefined;
}

// ── Distributor farm visits ─────────────────────────────────────────────────
async function visitWhere(access: AccessContext, key: string, q: FarmVisitsQuery | FarmVisitsExportQuery) {
  const and: Prisma.DistributorFarmVisitWhereInput[] = [];
  const scope = distributorScope(access, key);
  if (scope) and.push({ distributor: scope });
  if (q.distributorId) and.push({ distributorId: q.distributorId });
  if (q.tierId) and.push({ distributor: { tierId: q.tierId } });
  if (q.farmerId) and.push({ farmerId: q.farmerId });
  if (q.purposeId) and.push({ purposeId: q.purposeId });
  if (q.locationFlag) and.push({ locationFlag: q.locationFlag });
  const villages = await villagesIn(q.locationId);
  if (villages) and.push({ farmer: villages });
  const visited = dayRange(q.from, q.to);
  if (visited) and.push({ visitedAt: visited });
  if (q.search)
    and.push({
      OR: [...farmerSearch(q.search).map((f) => ({ farmer: f })), ...distributorSearch(q.search).map((d) => ({ distributor: d }))],
    });
  return { AND: and };
}
const visitOrder = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.DistributorFarmVisitOrderByWithRelationInput[] =>
  q.sortBy === 'distance'
    ? [{ distanceFromFarmM: { sort: q.sortOrder, nulls: 'last' } }, { visitedAt: 'desc' }, { id: 'desc' }]
    : [{ visitedAt: q.sortOrder }, { id: 'desc' }];

// ── Farmer visit requests ───────────────────────────────────────────────────
async function requestWhere(access: AccessContext, key: string, q: FarmerRequestsQuery | FarmerRequestsExportQuery) {
  const and: Prisma.FarmVisitRequestWhereInput[] = [];
  const scope = distributorScope(access, key);
  if (scope) and.push({ distributor: scope });
  if (q.distributorId) and.push({ distributorId: q.distributorId });
  if (q.tierId) and.push({ distributor: { tierId: q.tierId } });
  if (q.farmerId) and.push({ farmerId: q.farmerId });
  if (q.status) and.push({ status: { in: q.status } });
  const villages = await villagesIn(q.locationId);
  if (villages) and.push({ farmer: villages });
  const dates = dateRange(q.from, q.to);
  if (dates) and.push({ visitDate: dates });
  if (q.search)
    and.push({
      OR: [...farmerSearch(q.search).map((f) => ({ farmer: f })), ...distributorSearch(q.search).map((d) => ({ distributor: d }))],
    });
  return { AND: and };
}
const requestOrder = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.FarmVisitRequestOrderByWithRelationInput[] =>
  q.sortBy === 'scheduledOn'
    ? [{ createdAt: q.sortOrder }, { id: 'desc' }]
    : [{ visitDate: q.sortOrder }, { createdAt: 'desc' }, { id: 'desc' }];

// ── Distributor visit requests ──────────────────────────────────────────────
async function seniorWhere(access: AccessContext, key: string, q: SeniorRequestsQuery | SeniorRequestsExportQuery) {
  const and: Prisma.SeniorVisitRequestWhereInput[] = [];
  const scope = distributorScope(access, key);
  if (scope) and.push({ OR: [{ requester: scope }, { recipient: scope }] });
  if (q.distributorId) and.push({ OR: [{ requesterId: q.distributorId }, { recipientId: q.distributorId }] });
  if (q.requesterId) and.push({ requesterId: q.requesterId });
  if (q.recipientId) and.push({ recipientId: q.recipientId });
  if (q.purposeId) and.push({ purposeId: q.purposeId });
  if (q.status) and.push({ status: { in: q.status } });
  const villages = await villagesIn(q.locationId);
  if (villages) and.push(villages);
  const dates = dateRange(q.from, q.to);
  if (dates) and.push({ preferredDate: dates });
  if (q.search)
    and.push({
      OR: [...distributorSearch(q.search).map((d) => ({ requester: d })), ...distributorSearch(q.search).map((d) => ({ recipient: d }))],
    });
  return { AND: and };
}
const seniorOrder = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.SeniorVisitRequestOrderByWithRelationInput[] =>
  q.sortBy === 'preferredDate'
    ? [{ preferredDate: q.sortOrder }, { createdAt: 'desc' }, { id: 'desc' }]
    : [{ createdAt: q.sortOrder }, { id: 'desc' }];

const STATUS_TEXT: Record<string, string> = {
  SCHEDULED: 'Scheduled',
  VISIT_DONE: 'Visit Done',
  NOT_COMPLETED: 'Not Completed',
  CANCELLED: 'Cancelled',
  PENDING: 'Pending',
  ACCEPTED: 'Accepted',
  REJECTED: 'Rejected',
  COMPLETED: 'Completed',
};

export const farmVisitsService = {
  async options() {
    const [purposes, requestPurposes, tiers] = await Promise.all([
      masterOptions(PURPOSE_LISTS.distributor),
      masterOptions(PURPOSE_LISTS.request),
      prisma.tier.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
    ]);
    return { purposes, requestPurposes, tiers };
  },

  async counts(access: AccessContext) {
    const scope = distributorScope(access, 'farm_visits:list');
    const today = todayIst();
    const todayRange = { gte: istStart(today), lt: istStart(addDays(today, 1)) };
    const own = scope ? { distributor: scope } : {};
    const [visitsToday, mismatchesToday, mismatchesLast7Days, scheduledRequests, notCompletedRequests, pendingDistributorRequests] =
      await Promise.all([
        prisma.distributorFarmVisit.count({ where: { ...own, visitedAt: todayRange } }),
        prisma.distributorFarmVisit.count({ where: { ...own, visitedAt: todayRange, locationFlag: 'LOCATION_MISMATCH' } }),
        prisma.distributorFarmVisit.count({
          where: {
            ...own,
            visitedAt: { gte: istStart(addDays(today, -6)), lt: istStart(addDays(today, 1)) },
            locationFlag: 'LOCATION_MISMATCH',
          },
        }),
        prisma.farmVisitRequest.count({ where: { ...own, status: 'SCHEDULED' } }),
        prisma.farmVisitRequest.count({ where: { ...own, status: 'NOT_COMPLETED' } }),
        prisma.seniorVisitRequest.count({
          where: { status: 'PENDING', ...(scope ? { OR: [{ requester: scope }, { recipient: scope }] } : {}) },
        }),
      ]);
    return { visitsToday, mismatchesToday, mismatchesLast7Days, scheduledRequests, notCompletedRequests, pendingDistributorRequests };
  },

  async list(access: AccessContext, q: FarmVisitsQuery) {
    const where = await visitWhere(access, 'farm_visits:list', q);
    const [rows, total] = await Promise.all([
      prisma.distributorFarmVisit.findMany({
        where,
        include: visitInclude,
        orderBy: visitOrder(q),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.distributorFarmVisit.count({ where }),
    ]);
    return paginated(await farmVisitDtos(rows), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: FarmVisitsExportQuery, res: Response) {
    const where = await visitWhere(access, 'farm_visits:export', q);
    assertFieldExportSize(await prisma.distributorFarmVisit.count({ where }));
    const rows = await prisma.distributorFarmVisit.findMany({ where, include: visitInclude, orderBy: visitOrder(q) });
    const paths = await villagePaths(rows.map((r) => r.farmer.villageId));
    await sendExport(
      res,
      q.format,
      'farm-visits',
      [
        'Visited At',
        'Distributor Code',
        'Distributor',
        'Role',
        'Farmer Code',
        'Farmer',
        'Village',
        'Purpose',
        'Photos',
        'Distance From Farm (m)',
        'Location Flag',
        'Farmer Request',
        'Task',
      ],
      rows.map((v) => [
        istDateTime(v.visitedAt),
        v.distributor.code,
        v.distributor.businessName,
        v.distributor.tier?.name ?? '',
        v.farmer.code,
        fullName(v.farmer),
        paths.get(v.farmer.villageId) ?? '',
        v.purpose.name,
        photoCount(v.photos),
        v.distanceFromFarmM,
        FLAG_LABEL[v.locationFlag],
        v.farmerRequestId ? 'Yes' : 'No',
        v.task?.title ?? v.taskReport?.task.title ?? '',
      ]),
    );
  },

  async get(access: AccessContext, id: string) {
    const scope = distributorScope(access, 'farm_visits:view');
    const v = await prisma.distributorFarmVisit.findFirst({
      where: { id, ...(scope ? { distributor: scope } : {}) },
      include: visitInclude,
    });
    if (!v) throw new NotFoundError('Farm visit');
    return farmVisitDetail(v);
  },

  // ── Farmer visit requests ──
  async requests(access: AccessContext, q: FarmerRequestsQuery) {
    const where = await requestWhere(access, 'farm_visits:list', q);
    const [rows, total] = await Promise.all([
      prisma.farmVisitRequest.findMany({
        where,
        include: requestInclude,
        orderBy: requestOrder(q),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmVisitRequest.count({ where }),
    ]);
    return paginated(await farmerRequestDtos(rows), total, q.page, q.limit);
  },

  async exportRequests(access: AccessContext, q: FarmerRequestsExportQuery, res: Response) {
    const where = await requestWhere(access, 'farm_visits:export', q);
    assertFieldExportSize(await prisma.farmVisitRequest.count({ where }));
    const rows = await prisma.farmVisitRequest.findMany({ where, include: requestInclude, orderBy: requestOrder(q) });
    const paths = await villagePaths(rows.map((r) => r.farmer.villageId));
    await sendExport(
      res,
      q.format,
      'farmer-visit-requests',
      [
        'Visit Date',
        'Scheduled On',
        'Farmer Code',
        'Farmer',
        'Village',
        'Distributor Code',
        'Distributor',
        'Note',
        'Status',
        'Farmer Visit Done',
        'Distributor Visit Done',
        'Cancelled At',
        'Cancelled By',
        'Cancel Reason',
      ],
      rows.map((r) => [
        dayOf(r.visitDate),
        istDateTime(r.createdAt),
        r.farmer.code,
        fullName(r.farmer),
        paths.get(r.farmer.villageId) ?? '',
        r.distributor.code,
        r.distributor.businessName,
        r.note ?? '',
        STATUS_TEXT[r.status] ?? r.status,
        istDateTime(r.farmerDoneAt),
        istDateTime(r.distributorDoneAt),
        istDateTime(r.cancelledAt),
        r.cancelSource ? (r.cancelSource === 'FARMER' ? 'Farmer' : 'System') : '',
        r.cancelReason ?? '',
      ]),
    );
  },

  async request(access: AccessContext, id: string) {
    const scope = distributorScope(access, 'farm_visits:view');
    const r = await prisma.farmVisitRequest.findFirst({ where: { id, ...(scope ? { distributor: scope } : {}) }, include: requestInclude });
    if (!r) throw new NotFoundError('Farmer visit request');
    return farmerRequestDetail(r);
  },

  // ── Distributor visit requests ──
  async seniorRequests(access: AccessContext, q: SeniorRequestsQuery) {
    const where = await seniorWhere(access, 'farm_visits:list', q);
    const [rows, total] = await Promise.all([
      prisma.seniorVisitRequest.findMany({
        where,
        include: seniorInclude,
        orderBy: seniorOrder(q),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.seniorVisitRequest.count({ where }),
    ]);
    return paginated(await seniorRequestDtos(rows), total, q.page, q.limit);
  },

  async exportSeniorRequests(access: AccessContext, q: SeniorRequestsExportQuery, res: Response) {
    const where = await seniorWhere(access, 'farm_visits:export', q);
    assertFieldExportSize(await prisma.seniorVisitRequest.count({ where }));
    const rows = await prisma.seniorVisitRequest.findMany({ where, include: seniorInclude, orderBy: seniorOrder(q) });
    const paths = await villagePaths(rows.map((r) => r.villageId));
    await sendExport(
      res,
      q.format,
      'distributor-visit-requests',
      [
        'Raised At',
        'Requester Code',
        'Requester',
        'Recipient Code',
        'Recipient',
        'Purpose',
        'Preferred Date',
        'Village',
        'Status',
        'Planned Visit Date',
        'Reject Reason',
        'Completion Remarks',
      ],
      rows.map((r) => [
        istDateTime(r.createdAt),
        r.requester.code,
        r.requester.businessName,
        r.recipient.code,
        r.recipient.businessName,
        r.purpose.name,
        dayOf(r.preferredDate),
        paths.get(r.villageId) ?? '',
        STATUS_TEXT[r.status] ?? r.status,
        ndayOf(r.plannedVisitDate) ?? '',
        r.rejectReason ?? '',
        r.completionRemarks ?? '',
      ]),
    );
  },

  async seniorRequest(access: AccessContext, id: string) {
    const scope = distributorScope(access, 'farm_visits:view');
    const r = await prisma.seniorVisitRequest.findFirst({
      where: { id, ...(scope ? { OR: [{ requester: scope }, { recipient: scope }] } : {}) },
      include: seniorInclude,
    });
    if (!r) throw new NotFoundError('Distributor visit request');
    return seniorRequestDetail(r);
  },
};
