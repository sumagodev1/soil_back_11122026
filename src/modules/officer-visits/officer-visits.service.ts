import type { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import { fullName, people, personOf, villagePaths } from '../farmers/farmers.shared';
import { cancelAssignedVisits, ENQUIRY_CLOSED } from '../field-work/assignment-hooks';
import { addDays, istStart, officerUsers } from '../field-work/field.shared';
import {
  assertFieldExportSize,
  dateOnly,
  dayLabel,
  dayOf,
  farmerRefs,
  farmerRefSelect,
  FLAG_LABEL,
  masterOptions,
  ndayOf,
  photoCount,
  PURPOSE_LISTS,
  yesNo,
} from '../field-work/visits.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import {
  ASSIGNED_ENTITY,
  assignedInclude,
  assignedVisitDtos,
  ENQUIRY_ENTITY,
  enquiryRef,
  enquiryRefSelect,
  officerScope,
  officerVisitDetail,
  officerVisitDtos,
  officerVisitInclude,
  OfficerVisitAudit,
  VISIT_ENTITY,
} from './officer-visits.shared';
import type {
  AssignedVisitsExportQuery,
  AssignedVisitsQuery,
  AssignVisitInput,
  CancelAssignedInput,
  CloseEnquiryInput,
  EnquiriesExportQuery,
  EnquiriesQuery,
  FieldOfficersQuery,
  OfficerVisitsExportQuery,
  OfficerVisitsQuery,
  RemarksInput,
  TargetsQuery,
} from './officer-visits.validator';

/**
 * Admin Panel A11–A12 (step 18b): Officer visits (proof is never editable; Admin Remarks only), admin-assigned visits
 * and Farmer Enquiries. OWN scope of `officer_visits` = the Officer was created by the caller.
 */
const contains = (s: string) => ({ contains: s, mode: 'insensitive' as const });
const dayRange = (from?: string, to?: string): Prisma.DateTimeFilter | undefined =>
  from || to ? { ...(from ? { gte: istStart(from) } : {}), ...(to ? { lt: istStart(addDays(to, 1)) } : {}) } : undefined;
const dateRange = (from?: string, to?: string): Prisma.DateTimeFilter | undefined =>
  from || to ? { ...(from ? { gte: dateOnly(from) } : {}), ...(to ? { lte: dateOnly(to) } : {}) } : undefined;
const officerSearch = (s: string): Prisma.OfficerProfileWhereInput[] => [
  { firstName: contains(s) },
  { lastName: contains(s) },
  { code: contains(s) },
];
const farmerSearch = (s: string): Prisma.FarmerProfileWhereInput[] => [
  { firstName: contains(s) },
  { lastName: contains(s) },
  { code: contains(s) },
  { mobile: { contains: s } },
];
const enquirySearch = (s: string): Prisma.FarmerEnquiryWhereInput[] => [{ personName: contains(s) }, { mobile: { contains: s } }];
const stale = (message: string) => new ConflictError(message);
const OPEN_ASSIGNED = ['ASSIGNED', 'NOT_COMPLETED'] as const;
const STATUS_TEXT: Record<string, string> = {
  ASSIGNED: 'Assigned',
  COMPLETED: 'Completed',
  NOT_COMPLETED: 'Not Completed',
  CANCELLED: 'Cancelled',
  OPEN: 'Open',
  VISITED: 'Visited',
  CLOSED: 'Closed',
  EXISTING_FARMER: 'Existing Farmer',
  NEW_FARMER_ENQUIRY: 'New Farmer Enquiry',
  ADMIN_ASSIGNED: 'Admin Assigned',
  FARMER: 'Farmer',
  ENQUIRY: 'Enquiry',
};

// ── Officer visits ──────────────────────────────────────────────────────────
function visitWhere(access: AccessContext, key: string, q: OfficerVisitsQuery | OfficerVisitsExportQuery) {
  const and: Prisma.OfficerVisitWhereInput[] = [];
  const scope = officerScope(access, key);
  if (scope) and.push({ officer: scope });
  if (q.officerId) and.push({ officerId: q.officerId });
  if (q.designationId) and.push({ officer: { designationId: q.designationId } });
  if (q.visitType) and.push({ visitType: q.visitType });
  if (q.purposeId) and.push({ purposeId: q.purposeId });
  if (q.locationFlag) and.push({ locationFlag: q.locationFlag });
  if (q.criticalFollowUp !== undefined) and.push({ criticalFollowUp: q.criticalFollowUp });
  if (q.farmerId) and.push({ farmerId: q.farmerId });
  if (q.enquiryId) and.push({ enquiryId: q.enquiryId });
  const visited = dayRange(q.from, q.to);
  if (visited) and.push({ visitedAt: visited });
  if (q.search)
    and.push({
      OR: [
        ...farmerSearch(q.search).map((f) => ({ farmer: f })),
        ...enquirySearch(q.search).map((e) => ({ enquiry: e })),
        ...officerSearch(q.search).map((o) => ({ officer: o })),
      ],
    });
  return { AND: and };
}
const visitOrder = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.OfficerVisitOrderByWithRelationInput[] =>
  q.sortBy === 'distance'
    ? [{ distanceFromFarmM: { sort: q.sortOrder, nulls: 'last' } }, { visitedAt: 'desc' }, { id: 'desc' }]
    : [{ visitedAt: q.sortOrder }, { id: 'desc' }];

// ── Assigned visits ─────────────────────────────────────────────────────────
function assignedWhere(access: AccessContext, key: string, q: AssignedVisitsQuery | AssignedVisitsExportQuery) {
  const and: Prisma.AssignedVisitWhereInput[] = [];
  const scope = officerScope(access, key);
  if (scope) and.push({ officer: scope });
  if (q.officerId) and.push({ officerId: q.officerId });
  if (q.status) and.push({ status: { in: q.status } });
  if (q.targetType) and.push({ targetType: q.targetType });
  const due = dateRange(q.from, q.to);
  if (due) and.push({ dueDate: due });
  if (q.search)
    and.push({
      OR: [
        ...farmerSearch(q.search).map((f) => ({ farmer: f })),
        ...enquirySearch(q.search).map((e) => ({ enquiry: e })),
        ...officerSearch(q.search).map((o) => ({ officer: o })),
      ],
    });
  return { AND: and };
}
const assignedOrder = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.AssignedVisitOrderByWithRelationInput[] =>
  q.sortBy === 'assignedAt'
    ? [{ createdAt: q.sortOrder }, { id: 'desc' }]
    : [{ dueDate: q.sortOrder }, { createdAt: 'desc' }, { id: 'desc' }];

// ── Enquiries ───────────────────────────────────────────────────────────────
const enquiryInclude = {
  officer: {
    select: {
      id: true,
      code: true,
      firstName: true,
      lastName: true,
      status: true,
      createdById: true,
      designation: { select: { id: true, name: true } },
    },
  },
  district: { select: { id: true, name: true } },
  taluka: { select: { id: true, name: true } },
  _count: { select: { visits: true, assignedVisits: { where: { status: { in: [...OPEN_ASSIGNED] } } } } },
} satisfies Prisma.FarmerEnquiryInclude;
type EnquiryRow = Prisma.FarmerEnquiryGetPayload<{ include: typeof enquiryInclude }>;

function enquiryWhere(access: AccessContext, key: string, q: EnquiriesQuery | EnquiriesExportQuery) {
  const and: Prisma.FarmerEnquiryWhereInput[] = [];
  const scope = officerScope(access, key);
  if (scope) and.push({ officer: scope });
  if (q.officerId) and.push({ officerId: q.officerId });
  if (q.status) and.push({ status: { in: q.status } });
  if (q.districtId) and.push({ districtId: q.districtId });
  if (q.talukaId) and.push({ talukaId: q.talukaId });
  const created = dayRange(q.from, q.to);
  if (created) and.push({ createdAt: created });
  if (q.search) and.push({ OR: [...enquirySearch(q.search), { villageText: contains(q.search) }] });
  return { AND: and };
}

async function lastVisits(enquiryIds: string[]) {
  if (!enquiryIds.length) return new Map<string, Date>();
  const rows = await prisma.officerVisit.groupBy({
    by: ['enquiryId'],
    where: { enquiryId: { in: enquiryIds } },
    _max: { visitedAt: true },
  });
  return new Map(rows.filter((r) => r.enquiryId && r._max.visitedAt).map((r) => [r.enquiryId!, r._max.visitedAt!]));
}

async function enquiryDtos(rows: EnquiryRow[]) {
  const last = await lastVisits(rows.map((r) => r.id));
  return rows.map((e) => ({
    id: e.id,
    officer: {
      id: e.officer.id,
      code: e.officer.code,
      name: fullName(e.officer),
      designation: e.officer.designation,
      status: e.officer.status,
    },
    personName: e.personName,
    mobile: e.mobile,
    district: e.district,
    taluka: e.taluka,
    village: e.villageText,
    status: e.status,
    createdAt: e.createdAt,
    visitCount: e._count.visits,
    lastVisitAt: last.get(e.id) ?? null,
    openAssignedVisits: e._count.assignedVisits,
  }));
}

/** Ids in the order of the last visit (enquiries without a visit last), then newest created. */
async function idsByLastVisit(where: Prisma.FarmerEnquiryWhereInput, order: 'asc' | 'desc', skip: number, take: number | undefined) {
  const ids = (await prisma.farmerEnquiry.findMany({ where, select: { id: true } })).map((r) => r.id);
  if (!ids.length) return [];
  const dir = order === 'asc' ? 'ASC' : 'DESC';
  const rows = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT e.id::text AS id FROM sct_farmer_enquiries e
      WHERE e.id = ANY($1::uuid[])
      ORDER BY (SELECT max(v.visited_at) FROM sct_officer_visits v WHERE v.enquiry_id = e.id) ${dir} NULLS LAST, e.created_at DESC, e.id DESC
      OFFSET $2 ${take === undefined ? '' : 'LIMIT $3'}`,
    ...(take === undefined ? [ids, skip] : [ids, skip, take]),
  );
  return rows.map((r) => r.id);
}
async function enquiryPage(
  where: Prisma.FarmerEnquiryWhereInput,
  q: { sortBy: string; sortOrder: 'asc' | 'desc' },
  skip: number,
  take?: number,
) {
  if (q.sortBy === 'lastVisitAt') {
    const ids = await idsByLastVisit(where, q.sortOrder, skip, take);
    const rows = await prisma.farmerEnquiry.findMany({ where: { id: { in: ids } }, include: enquiryInclude });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => byId.get(id)!).filter(Boolean);
  }
  return prisma.farmerEnquiry.findMany({
    where,
    include: enquiryInclude,
    orderBy: [{ createdAt: q.sortOrder }, { id: 'desc' }],
    skip,
    take,
  });
}

async function lockEnquiry(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_farmer_enquiries WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.farmerEnquiry.findUnique({ where: { id }, include: { officer: { select: { createdById: true } } } });
}

/**
 * Closes an enquiry (officer O4.10 or admin A11) under a row lock; its open assigned visits are cancelled
 * (SYSTEM, "Enquiry closed"); the officer is told only when an admin closed it.
 */
export async function closeEnquiry(
  tx: Prisma.TransactionClient,
  id: string,
  remarks: string,
  by: { kind: 'ADMIN' | 'OFFICER'; userId: string },
  expectedUpdatedAt?: string,
) {
  const e = await lockEnquiry(tx, id);
  if (!e) throw new NotFoundError('Enquiry');
  if (expectedUpdatedAt && e.updatedAt.toISOString() !== new Date(expectedUpdatedAt).toISOString())
    throw stale('This enquiry was changed by someone else. Reload it and try again.');
  if (e.status === 'CLOSED') throw new ConflictError('This enquiry is already closed.');
  const now = new Date();
  const u = await tx.farmerEnquiry.update({
    where: { id },
    data: { status: 'CLOSED', closingRemarks: remarks, closedAt: now, closedByKind: by.kind, closedById: by.userId },
  });
  const open = await tx.assignedVisit.findMany({ where: { enquiryId: id, status: { in: [...OPEN_ASSIGNED] } }, select: { id: true } });
  await cancelAssignedVisits(
    tx,
    open.map((a) => a.id),
    { kind: 'SYSTEM', id: null, reason: ENQUIRY_CLOSED },
    by.kind === 'ADMIN',
  );
  return { before: e, after: u };
}

async function closedByOf(e: {
  closedByKind: string | null;
  closedById: string | null;
  officer: { firstName: string; lastName: string | null };
}) {
  if (!e.closedByKind) return null;
  if (e.closedByKind === 'OFFICER') return { name: fullName(e.officer), kind: 'OFFICER' as const };
  const p = personOf(await people([e.closedById]), e.closedById);
  return { name: p?.name ?? 'SCT Admin', kind: 'ADMIN' as const };
}

/** IST Monday of the week of `day`. */
function mondayOf(day: string) {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
}

export const officerVisitsService = {
  async options() {
    const [purposes, designations, areas] = await Promise.all([
      masterOptions(PURPOSE_LISTS.officer),
      prisma.designation.findMany({
        where: { isActive: true, deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, name: true },
      }),
      prisma.officerArea.findMany({
        where: { officer: { deletedAt: null }, location: { level: 'DISTRICT', deletedAt: null } },
        distinct: ['locationId'],
        select: { location: { select: { id: true, name: true } } },
      }),
    ]);
    const paths = await villagePaths(areas.map((a) => a.location.id));
    const districts = areas
      .map((a) => ({ id: a.location.id, name: a.location.name, path: paths.get(a.location.id) ?? a.location.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { purposes, designations, districts };
  },

  /** Live officers (every status, or ACTIVE only), scope applied; ≤ 500. */
  async officers(access: AccessContext, q: FieldOfficersQuery, key = 'officer_visits:list') {
    const scope = officerScope(access, key);
    const rows = await prisma.officerProfile.findMany({
      where: {
        deletedAt: null,
        ...(scope ?? {}),
        ...(q.activeOnly ? { status: 'ACTIVE' as const } : {}),
        ...(q.designationId ? { designationId: q.designationId } : {}),
        ...(q.districtId ? { areas: { some: { locationId: q.districtId } } } : {}),
        ...(q.search ? { OR: officerSearch(q.search) } : {}),
      },
      select: {
        id: true,
        code: true,
        firstName: true,
        lastName: true,
        status: true,
        userId: true,
        loginEnabled: true,
        designation: { select: { id: true, name: true } },
        areas: { select: { location: { select: { id: true, name: true } } } },
      },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
      take: 500,
    });
    const users = await officerUsers(
      prisma,
      rows.map((r) => r.id),
    );
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      name: fullName(o),
      status: o.status,
      designation: o.designation,
      districts: o.areas.map((a) => a.location).sort((a, b) => a.name.localeCompare(b.name)),
      hasLogin: users.has(o.id),
    }));
  },

  async counts(access: AccessContext) {
    const scope = officerScope(access, 'officer_visits:list');
    const own = scope ? { officer: scope } : {};
    const today = todayIst();
    const tomorrow = istStart(addDays(today, 1));
    const week = { gte: istStart(mondayOf(today)), lt: tomorrow };
    const [visitsToday, visitsThisWeek, mismatchesThisWeek, assignedOpen, assignedNotCompleted, openEnquiries] = await Promise.all([
      prisma.officerVisit.count({ where: { ...own, visitedAt: { gte: istStart(today), lt: tomorrow } } }),
      prisma.officerVisit.count({ where: { ...own, visitedAt: week } }),
      prisma.officerVisit.count({ where: { ...own, visitedAt: week, locationFlag: 'LOCATION_MISMATCH' } }),
      prisma.assignedVisit.count({ where: { ...own, status: 'ASSIGNED' } }),
      prisma.assignedVisit.count({ where: { ...own, status: 'NOT_COMPLETED' } }),
      prisma.farmerEnquiry.count({ where: { ...own, status: 'OPEN' } }),
    ]);
    return { visitsToday, visitsThisWeek, mismatchesThisWeek, assignedOpen, assignedNotCompleted, openEnquiries };
  },

  async list(access: AccessContext, q: OfficerVisitsQuery) {
    const where = visitWhere(access, 'officer_visits:list', q);
    const [rows, total] = await Promise.all([
      prisma.officerVisit.findMany({
        where,
        include: officerVisitInclude,
        orderBy: visitOrder(q),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.officerVisit.count({ where }),
    ]);
    return paginated(await officerVisitDtos(rows), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: OfficerVisitsExportQuery, res: Response) {
    const where = visitWhere(access, 'officer_visits:export', q);
    assertFieldExportSize(await prisma.officerVisit.count({ where }));
    const rows = await prisma.officerVisit.findMany({ where, include: officerVisitInclude, orderBy: visitOrder(q) });
    const paths = await villagePaths(rows.flatMap((r) => (r.farmer ? [r.farmer.villageId] : [])));
    await sendExport(
      res,
      q.format,
      'officer-visits',
      [
        'Visited At',
        'Officer Code',
        'Officer',
        'Visit Type',
        'Farmer / Enquiry',
        'Code / Mobile',
        'Village / Area',
        'Purpose',
        'Critical Follow-up',
        'Next Follow-up',
        'Photos',
        'Distance From Farm (m)',
        'Location Flag',
        'Admin Remarks',
      ],
      rows.map((v) => [
        istDateTime(v.visitedAt),
        v.officer.code,
        fullName(v.officer),
        STATUS_TEXT[v.visitType] ?? v.visitType,
        v.farmer ? fullName(v.farmer) : (v.enquiry?.personName ?? ''),
        v.farmer ? v.farmer.code : (v.enquiry?.mobile ?? ''),
        v.farmer ? (paths.get(v.farmer.villageId) ?? '') : v.enquiry ? enquiryRef(v.enquiry).areaPath : '',
        v.purpose.name,
        yesNo(v.criticalFollowUp),
        ndayOf(v.nextFollowUpDate) ?? '',
        photoCount(v.photos),
        v.distanceFromFarmM,
        FLAG_LABEL[v.locationFlag],
        v.adminRemarks ?? '',
      ]),
    );
  },

  async get(access: AccessContext, id: string) {
    const scope = officerScope(access, 'officer_visits:view');
    const v = await prisma.officerVisit.findFirst({ where: { id, ...(scope ? { officer: scope } : {}) }, include: officerVisitInclude });
    if (!v) throw new NotFoundError('Officer visit');
    return officerVisitDetail(v);
  },

  /** Replaces the Admin Remarks ('' clears them); audited old → new. The visit proof never changes. */
  async saveRemarks(access: AccessContext, id: string, input: RemarksInput, client: ClientInfo) {
    const scope = officerScope(access, 'officer_visits:view');
    const found = await prisma.officerVisit.findFirst({
      where: { id, ...(scope ? { officer: scope } : {}) },
      select: { officer: { select: { createdById: true } } },
    });
    if (!found) throw new NotFoundError('Officer visit');
    if (access.scopeOf('officer_visits:edit') === 'OWN' && found.officer.createdById !== access.userId)
      throw new ForbiddenError('Your "officer_visits:edit" permission only covers records you own');
    const next = input.adminRemarks || null;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sct_officer_visits WHERE id = ${id}::uuid FOR UPDATE`;
      const v = await tx.officerVisit.findUniqueOrThrow({ where: { id } });
      if (input.expectedUpdatedAt && v.updatedAt.toISOString() !== new Date(input.expectedUpdatedAt).toISOString())
        throw stale('This visit was changed by someone else. Reload it and try again.');
      if (v.adminRemarks === next) return;
      await tx.officerVisit.update({
        where: { id },
        data: { adminRemarks: next, adminRemarksById: next ? access.userId : null, adminRemarksAt: next ? new Date() : null },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: OfficerVisitAudit.OFFICER_VISIT_REMARKS,
          entityType: VISIT_ENTITY,
          entityId: id,
          oldValues: { adminRemarks: v.adminRemarks },
          newValues: { adminRemarks: next },
          client,
        },
        tx,
      );
    });
    return officerVisitsService.get(access, id);
  },

  // ── Assigned visits ──
  async assigned(access: AccessContext, q: AssignedVisitsQuery) {
    const where = assignedWhere(access, 'officer_visits:list', q);
    const [rows, total] = await Promise.all([
      prisma.assignedVisit.findMany({
        where,
        include: assignedInclude,
        orderBy: assignedOrder(q),
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.assignedVisit.count({ where }),
    ]);
    return paginated(await assignedVisitDtos(rows), total, q.page, q.limit);
  },

  async exportAssigned(access: AccessContext, q: AssignedVisitsExportQuery, res: Response) {
    const where = assignedWhere(access, 'officer_visits:export', q);
    assertFieldExportSize(await prisma.assignedVisit.count({ where }));
    const rows = await prisma.assignedVisit.findMany({ where, include: assignedInclude, orderBy: assignedOrder(q) });
    const by = await people(rows.map((r) => r.assignedById));
    await sendExport(
      res,
      q.format,
      'assigned-visits',
      [
        'Due Date',
        'Officer Code',
        'Officer',
        'Target',
        'Farmer / Enquiry',
        'Instructions',
        'Status',
        'Assigned By',
        'Assigned At',
        'Completed At',
        'Cancelled At',
        'Cancel Reason',
      ],
      rows.map((a) => [
        dayOf(a.dueDate),
        a.officer.code,
        fullName(a.officer),
        STATUS_TEXT[a.targetType] ?? a.targetType,
        a.farmer ? `${fullName(a.farmer)} (${a.farmer.code})` : (a.enquiry?.personName ?? ''),
        a.instructions,
        STATUS_TEXT[a.status] ?? a.status,
        personOf(by, a.assignedById)?.name ?? '',
        istDateTime(a.createdAt),
        istDateTime(a.completedAt),
        istDateTime(a.cancelledAt),
        a.cancelReason ?? '',
      ]),
    );
  },

  /** The selected officer's own live farmers and OPEN / VISITED enquiries (≤ 20 each). */
  async targets(access: AccessContext, q: TargetsQuery) {
    const o = await prisma.officerProfile.findFirst({ where: { id: q.officerId, deletedAt: null }, select: { createdById: true } });
    if (!o) throw new NotFoundError('Officer');
    if (access.scopeOf('officer_visits:create') === 'OWN' && o.createdById !== access.userId)
      throw new ForbiddenError('You can only assign visits to officers you created.');
    const s = q.search;
    const [farmers, enquiries] = await Promise.all([
      prisma.farmerProfile.findMany({
        where: { officerId: q.officerId, deletedAt: null, ...(s ? { OR: farmerSearch(s) } : {}) },
        select: { ...farmerRefSelect, priority: { select: { priority: true } } },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
        take: 20,
      }),
      prisma.farmerEnquiry.findMany({
        where: {
          officerId: q.officerId,
          status: { in: ['OPEN', 'VISITED'] },
          ...(s ? { OR: [...enquirySearch(s), { villageText: contains(s) }] } : {}),
        },
        select: enquiryRefSelect,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: 20,
      }),
    ]);
    const ref = await farmerRefs(farmers);
    return {
      farmers: farmers.map((f) => ({ ...ref(f), priority: f.priority?.priority ?? 'NORMAL' })),
      enquiries: enquiries.map(enquiryRef),
    };
  },

  /** Assign Visit (A12). The officer is notified. */
  async assign(access: AccessContext, input: AssignVisitInput, client: ClientInfo) {
    const id = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id = ${input.officerId}::uuid FOR UPDATE`;
        const o = await tx.officerProfile.findUnique({
          where: { id: input.officerId },
          select: { status: true, deletedAt: true, createdById: true },
        });
        if (!o || o.deletedAt || o.status !== 'ACTIVE')
          throw new ValidationError([{ field: 'body.officerId', message: 'Choose an active officer.' }]);
        if (access.scopeOf('officer_visits:create') === 'OWN' && o.createdById !== access.userId)
          throw new ForbiddenError('You can only assign visits to officers you created.');
        const issues: ErrorDetail[] = [];
        let targetName = '';
        if (!!input.farmerId === !!input.enquiryId) issues.push({ field: 'body.farmerId', message: 'Choose a farmer or an enquiry.' });
        else if (input.farmerId) {
          await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${input.farmerId}::uuid FOR UPDATE`;
          const f = await tx.farmerProfile.findUnique({
            where: { id: input.farmerId },
            select: { officerId: true, deletedAt: true, firstName: true, lastName: true },
          });
          if (!f || f.deletedAt || f.officerId !== input.officerId)
            issues.push({ field: 'body.farmerId', message: 'This farmer is not assigned to the selected officer.' });
          else targetName = fullName(f);
        } else {
          const e = await tx.farmerEnquiry.findUnique({
            where: { id: input.enquiryId! },
            select: { officerId: true, status: true, personName: true },
          });
          if (!e || e.officerId !== input.officerId || e.status === 'CLOSED')
            issues.push({ field: 'body.enquiryId', message: 'Choose an open enquiry of the selected officer.' });
          else targetName = e.personName;
        }
        if (input.dueDate < todayIst()) issues.push({ field: 'body.dueDate', message: 'Due date cannot be in the past.' });
        if (issues.length) throw new ValidationError(issues);
        const a = await tx.assignedVisit.create({
          data: {
            officerId: input.officerId,
            targetType: input.farmerId ? 'FARMER' : 'ENQUIRY',
            farmerId: input.farmerId,
            enquiryId: input.enquiryId,
            dueDate: dateOnly(input.dueDate),
            instructions: input.instructions,
            assignedById: access.userId,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerVisitAudit.ASSIGNED_VISIT_CREATED,
            entityType: ASSIGNED_ENTITY,
            entityId: a.id,
            newValues: {
              officerId: a.officerId,
              targetType: a.targetType,
              farmerId: a.farmerId,
              enquiryId: a.enquiryId,
              dueDate: input.dueDate,
              instructions: a.instructions,
            },
            client,
          },
          tx,
        );
        const users = await officerUsers(tx, [input.officerId]);
        const userId = users.get(input.officerId);
        if (userId)
          await notify(
            {
              template: 'ASSIGNED_VISIT_CREATED',
              userIds: [userId],
              vars: { targetName, dueDate: dayLabel(input.dueDate) },
              deepLink: { screen: 'ASSIGNED_VISIT_DETAILS', params: { assignedVisitId: a.id } },
            },
            tx,
          );
        return a.id;
      }),
    );
    return officerVisitsService.getAssigned(access, id, 'officer_visits:create');
  },

  async getAssigned(access: AccessContext, id: string, key = 'officer_visits:view') {
    const scope = officerScope(access, key);
    const a = await prisma.assignedVisit.findFirst({ where: { id, ...(scope ? { officer: scope } : {}) }, include: assignedInclude });
    if (!a) throw new NotFoundError('Assigned visit');
    return (await assignedVisitDtos([a]))[0]!;
  },

  async cancelAssigned(access: AccessContext, id: string, input: CancelAssignedInput, client: ClientInfo) {
    const a = await officerVisitsService.getAssigned(access, id);
    const owner = await prisma.officerProfile.findUniqueOrThrow({ where: { id: a.officer.id }, select: { createdById: true } });
    if (access.scopeOf('officer_visits:edit') === 'OWN' && owner.createdById !== access.userId)
      throw new ForbiddenError('Your "officer_visits:edit" permission only covers records you own');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sct_assigned_visits WHERE id = ${id}::uuid FOR UPDATE`;
        const row = await tx.assignedVisit.findUniqueOrThrow({ where: { id } });
        if (row.status !== 'ASSIGNED' && row.status !== 'NOT_COMPLETED')
          throw new ConflictError('Only an open assigned visit can be cancelled.');
        await cancelAssignedVisits(tx, [id], { kind: 'ADMIN', id: access.userId, reason: input.reason ?? null }, true);
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerVisitAudit.ASSIGNED_VISIT_CANCELLED,
            entityType: ASSIGNED_ENTITY,
            entityId: id,
            oldValues: { status: row.status },
            newValues: { status: 'CANCELLED', reason: input.reason ?? null },
            client,
          },
          tx,
        );
      }),
    );
    return officerVisitsService.getAssigned(access, id);
  },

  // ── Enquiries ──
  async enquiryCounts(access: AccessContext) {
    const scope = officerScope(access, 'officer_visits:list');
    const own = scope ? { officer: scope } : {};
    const [open, visited, closed] = await Promise.all(
      (['OPEN', 'VISITED', 'CLOSED'] as const).map((status) => prisma.farmerEnquiry.count({ where: { ...own, status } })),
    );
    return { open: open!, visited: visited!, closed: closed! };
  },

  async enquiries(access: AccessContext, q: EnquiriesQuery) {
    const where = enquiryWhere(access, 'officer_visits:list', q);
    const [rows, total] = await Promise.all([
      enquiryPage(where, q, (q.page - 1) * q.limit, q.limit),
      prisma.farmerEnquiry.count({ where }),
    ]);
    return paginated(await enquiryDtos(rows), total, q.page, q.limit);
  },

  async exportEnquiries(access: AccessContext, q: EnquiriesExportQuery, res: Response) {
    const where = enquiryWhere(access, 'officer_visits:export', q);
    assertFieldExportSize(await prisma.farmerEnquiry.count({ where }));
    const rows = await enquiryDtos(await enquiryPage(where, q, 0));
    await sendExport(
      res,
      q.format,
      'farmer-enquiries',
      [
        'Created At',
        'Officer Code',
        'Officer',
        'Person Name',
        'Mobile',
        'District',
        'Taluka',
        'Village',
        'Status',
        'Visits',
        'Last Visit',
        'Open Assigned Visits',
      ],
      rows.map((e) => [
        istDateTime(e.createdAt),
        e.officer.code,
        e.officer.name,
        e.personName,
        e.mobile,
        e.district.name,
        e.taluka.name,
        e.village ?? '',
        STATUS_TEXT[e.status] ?? e.status,
        e.visitCount,
        istDateTime(e.lastVisitAt),
        e.openAssignedVisits,
      ]),
    );
  },

  async enquiry(access: AccessContext, id: string) {
    const scope = officerScope(access, 'officer_visits:view');
    const e = await prisma.farmerEnquiry.findFirst({ where: { id, ...(scope ? { officer: scope } : {}) }, include: enquiryInclude });
    if (!e) throw new NotFoundError('Enquiry');
    const [[base], visits, assigned, closedBy] = await Promise.all([
      enquiryDtos([e]),
      prisma.officerVisit.findMany({
        where: { enquiryId: id },
        include: officerVisitInclude,
        orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
      }),
      prisma.assignedVisit.findMany({
        where: { enquiryId: id },
        include: assignedInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      }),
      closedByOf(e),
    ]);
    return {
      ...base!,
      addressLandmark: e.addressLandmark,
      cropsOfInterest: e.cropsOfInterest,
      enquiryDetails: e.details,
      closingRemarks: e.closingRemarks,
      closedAt: e.closedAt,
      closedBy,
      visits: await officerVisitDtos(visits),
      assignedVisits: await assignedVisitDtos(assigned),
      updatedAt: e.updatedAt,
    };
  },

  async closeEnquiry(access: AccessContext, id: string, input: CloseEnquiryInput, client: ClientInfo) {
    const scope = officerScope(access, 'officer_visits:view');
    const found = await prisma.farmerEnquiry.findFirst({
      where: { id, ...(scope ? { officer: scope } : {}) },
      select: { officer: { select: { createdById: true } } },
    });
    if (!found) throw new NotFoundError('Enquiry');
    if (access.scopeOf('officer_visits:edit') === 'OWN' && found.officer.createdById !== access.userId)
      throw new ForbiddenError('Your "officer_visits:edit" permission only covers records you own');
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const { before } = await closeEnquiry(
          tx,
          id,
          input.closingRemarks,
          { kind: 'ADMIN', userId: access.userId },
          input.expectedUpdatedAt,
        );
        await auditService.log(
          {
            actorId: access.userId,
            action: OfficerVisitAudit.FARMER_ENQUIRY_CLOSED,
            entityType: ENQUIRY_ENTITY,
            entityId: id,
            oldValues: { status: before.status },
            newValues: { status: 'CLOSED', closingRemarks: input.closingRemarks },
            client,
          },
          tx,
        );
      }),
    );
    return officerVisitsService.enquiry(access, id);
  },
};
