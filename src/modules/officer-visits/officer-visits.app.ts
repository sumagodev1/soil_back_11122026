import { randomUUID } from 'node:crypto';
import type { FollowUpStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { villagePaths } from '../farmers/farmers.shared';
import { officerNewFarmerIds } from '../officer-app/officer-farmers.service';
import { filesService, signedDownloadUrl } from '../files/files.service';
import { addDays, fullName, istStart, nameIn, visitLocation } from '../field-work/field.shared';
import {
  activeMaster,
  assertSameSubmission,
  dateOnly,
  dayOf,
  farmPinOf,
  firstPhotoKey,
  isUniqueViolation,
  istDayOf,
  mismatchThreshold,
  ndayOf,
  notAssigned,
  PURPOSE_LISTS,
  storePhotos,
  visitPhotoIssues,
  visitPhotos,
} from '../field-work/visits.shared';
import { selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import { closeEnquiry } from './officer-visits.service';
import { OFFICER_VISIT_FILE_REF } from './officer-visits.shared';
import type {
  EnquiryInput,
  MyAssignedQuery,
  MyEnquiriesQuery,
  MyFarmersQuery,
  MyVisitsQuery,
  RecordVisitInput,
} from './officer-visits.validator';

/**
 * The Officer app's farmers list (O4.1), enquiries (O4.7–O4.10) and visits (O5.1–O5.5), step 18b. Own records only:
 * 404 for another officer's record, 403 NOT_ASSIGNED "This record is no longer assigned to you." for a farmer who
 * moved to another officer.
 */
export const CRITICAL_PURPOSE = 'Critical Farmer Follow-up';
const HIGH_OR_CRITICAL = ['HIGH', 'CRITICAL'] as const;
const villageOf = (paths: Map<string, string>, villageId: string) => (paths.get(villageId) ?? '').split(', ');

/** Last own visit per farmer (IST date). */
async function lastOwnVisits(officerId: string, farmerIds: string[]) {
  if (!farmerIds.length) return new Map<string, Date>();
  const rows = await prisma.officerVisit.groupBy({
    by: ['farmerId'],
    where: { officerId, farmerId: { in: farmerIds } },
    _max: { visitedAt: true },
  });
  return new Map(rows.filter((r) => r.farmerId && r._max.visitedAt).map((r) => [r.farmerId!, r._max.visitedAt!]));
}

async function ownEnquiry(officerId: string, id: string) {
  const e = await prisma.farmerEnquiry.findUnique({ where: { id }, select: { officerId: true } });
  if (!e || e.officerId !== officerId) throw new NotFoundError('Enquiry');
}

const visitSent = (input: RecordVisitInput) => ({
  visitType: input.visitType,
  farmerId: input.farmerId,
  enquiryId: input.enquiryId,
  assignedVisitId: input.assignedVisitId,
  criticalFollowUp: input.criticalFollowUp,
  purposeId: input.purposeId,
  activities: input.activitiesPerformed,
  outcome: input.visitOutcome,
  nextFollowUpDate: input.nextFollowUpDate ?? null,
  remarks: input.remarks ?? null,
  photoKeys: input.photos.map((p) => p.fileKey),
  address: input.visitAddress ?? null,
});

/** Fields a visit type does not use must be null; the ones it needs must be set (422). */
function typeIssues(input: RecordVisitInput) {
  const issues: ErrorDetail[] = [];
  const unused = (field: 'farmerId' | 'enquiryId' | 'assignedVisitId') =>
    input[field] && issues.push({ field: `body.${field}`, message: 'Leave this empty for the selected visit type.' });
  if (input.visitType === 'EXISTING_FARMER') {
    if (!input.farmerId) issues.push({ field: 'body.farmerId', message: 'Choose a farmer.' });
    unused('enquiryId');
    unused('assignedVisitId');
  } else if (input.visitType === 'NEW_FARMER_ENQUIRY') {
    if (!input.enquiryId) issues.push({ field: 'body.enquiryId', message: 'Choose an enquiry.' });
    unused('farmerId');
    unused('assignedVisitId');
  } else {
    if (!input.assignedVisitId) issues.push({ field: 'body.assignedVisitId', message: 'Choose an assigned visit.' });
    if (!!input.farmerId === !!input.enquiryId) issues.push({ field: 'body.farmerId', message: 'Does not match the assigned visit.' });
  }
  if (input.criticalFollowUp && !input.farmerId)
    issues.push({ field: 'body.criticalFollowUp', message: 'This farmer is not marked High Priority or Critical.' });
  return issues;
}

export const officerVisitsAppService = {
  async options(lang: string) {
    const rows = await prisma.masterValue.findMany({
      where: { type: PURPOSE_LISTS.officer, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, translations: true },
    });
    return {
      purposes: rows.map((v) => ({ id: v.id, name: nameIn(v, lang) })),
      criticalFollowUpPurposeId: rows.find((v) => v.name === CRITICAL_PURPOSE)?.id ?? null,
    };
  },

  /** O4.1: the officer's own live farmers. */
  async farmers(officerId: string, q: MyFarmersQuery) {
    const now = new Date();
    const and: Prisma.FarmerProfileWhereInput[] = [{ officerId, deletedAt: null }];
    if (q.search)
      and.push({
        OR: [
          { firstName: { contains: q.search, mode: 'insensitive' } },
          { lastName: { contains: q.search, mode: 'insensitive' } },
          { mobile: { contains: q.search } },
          { code: { contains: q.search, mode: 'insensitive' } },
          { village: { name: { contains: q.search, mode: 'insensitive' } } },
        ],
      });
    // New: registered within farmer.newBadgeDays and not opened (O4.2) by me since it was linked to me.
    if (q.isNew !== undefined) {
      const newIds = await officerNewFarmerIds(officerId, undefined, now);
      and.push(q.isNew ? { id: { in: newIds } } : { id: { notIn: newIds } });
    }
    if (q.priority === 'NORMAL') and.push({ OR: [{ priority: null }, { priority: { priority: 'NORMAL' } }] });
    else if (q.priority) and.push({ priority: { priority: q.priority } });
    if (q.talukaId) and.push({ villageId: { in: await selfAndDescendants(q.talukaId) } });
    if (q.lastVisit) {
      const today = todayIst(now);
      const d7 = istStart(addDays(today, -6));
      const d30 = istStart(addDays(today, -29));
      const own = { officerId };
      if (q.lastVisit === 'LAST_7_DAYS') and.push({ officerVisits: { some: { ...own, visitedAt: { gte: d7 } } } });
      else if (q.lastVisit === 'LAST_30_DAYS') and.push({ officerVisits: { some: { ...own, visitedAt: { gte: d30 } } } });
      else if (q.lastVisit === 'OVER_30_DAYS')
        and.push({ officerVisits: { some: own } }, { officerVisits: { none: { ...own, visitedAt: { gte: d30 } } } });
      else and.push({ officerVisits: { none: own } });
    }
    const where = { AND: and };
    const [rows, total] = await Promise.all([
      prisma.farmerProfile.findMany({
        where,
        select: {
          id: true,
          code: true,
          firstName: true,
          lastName: true,
          mobile: true,
          villageId: true,
          createdAt: true,
          distributor: { select: { id: true, businessName: true, deletedAt: true } },
          priority: { select: { priority: true } },
        },
        orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmerProfile.count({ where }),
    ]);
    const [paths, last, fresh] = await Promise.all([
      villagePaths(rows.map((r) => r.villageId)),
      lastOwnVisits(
        officerId,
        rows.map((r) => r.id),
      ),
      officerNewFarmerIds(
        officerId,
        rows.map((r) => r.id),
        now,
      ),
    ]);
    const items = rows.map((f) => {
      const [village = '', taluka = ''] = villageOf(paths, f.villageId);
      const lastAt = last.get(f.id);
      return {
        farmerId: f.id,
        farmerCode: f.code,
        name: fullName(f),
        mobile: f.mobile,
        village,
        taluka,
        selectedDistributor:
          f.distributor && !f.distributor.deletedAt ? { id: f.distributor.id, firmName: f.distributor.businessName } : null,
        isNew: fresh.includes(f.id),
        priority: f.priority?.priority ?? 'NORMAL',
        lastVisitDate: lastAt ? istDayOf(lastAt) : null,
      };
    });
    return paginated(items, total, q.page, q.limit);
  },

  // ── Enquiries (O4.7–O4.10) ──
  async enquiries(officerId: string, q: MyEnquiriesQuery) {
    const where: Prisma.FarmerEnquiryWhereInput = {
      officerId,
      ...(q.status ? { status: { in: q.status } } : {}),
      ...(q.search
        ? {
            OR: [
              { personName: { contains: q.search, mode: 'insensitive' } },
              { mobile: { contains: q.search } },
              { villageText: { contains: q.search, mode: 'insensitive' } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.farmerEnquiry.findMany({
        where,
        include: { taluka: { select: { name: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmerEnquiry.count({ where }),
    ]);
    const items = rows.map((e) => ({
      enquiryId: e.id,
      personName: e.personName,
      mobile: e.mobile,
      village: e.villageText,
      taluka: e.taluka.name,
      status: e.status,
      createdAt: e.createdAt,
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** O4.8: no duplicate check, never linked to a farmer. A repeat with the same Idempotency-Key returns the first result. */
  async createEnquiry(access: AccessContext, officerId: string, input: EnquiryInput, key: string | undefined) {
    const sent = {
      personName: input.personName,
      mobile: input.mobile,
      districtId: input.districtId,
      talukaId: input.talukaId,
      village: input.village ?? null,
      addressLandmark: input.addressLandmark ?? null,
      cropsOfInterest: input.cropsOfInterest ?? null,
      enquiryDetails: input.enquiryDetails,
    };
    const repeat = async () => {
      if (!key) return null;
      const e = await prisma.farmerEnquiry.findUnique({ where: { officerId_idempotencyKey: { officerId, idempotencyKey: key } } });
      if (!e) return null;
      assertSameSubmission(
        {
          personName: e.personName,
          mobile: e.mobile,
          districtId: e.districtId,
          talukaId: e.talukaId,
          village: e.villageText,
          addressLandmark: e.addressLandmark,
          cropsOfInterest: e.cropsOfInterest,
          enquiryDetails: e.details,
        },
        sent,
      );
      return { enquiryId: e.id, status: e.status };
    };
    const before = await repeat();
    if (before) return before;
    const [district, taluka] = await Promise.all([
      prisma.location.findUnique({ where: { id: input.districtId }, select: { level: true, deletedAt: true, isActive: true } }),
      prisma.location.findUnique({
        where: { id: input.talukaId },
        select: { level: true, deletedAt: true, isActive: true, parentId: true },
      }),
    ]);
    const issues: ErrorDetail[] = [];
    if (!district || district.level !== 'DISTRICT' || district.deletedAt || !district.isActive)
      issues.push({ field: 'body.districtId', message: 'Choose a district.' });
    if (!taluka || taluka.level !== 'TALUKA' || taluka.deletedAt || !taluka.isActive || taluka.parentId !== input.districtId)
      issues.push({ field: 'body.talukaId', message: 'Choose a taluka of the selected district.' });
    if (issues.length) throw new ValidationError(issues);
    try {
      const e = await prisma.farmerEnquiry.create({
        data: {
          officerId,
          personName: input.personName,
          mobile: input.mobile,
          districtId: input.districtId,
          talukaId: input.talukaId,
          villageText: input.village ?? null,
          addressLandmark: input.addressLandmark ?? null,
          cropsOfInterest: input.cropsOfInterest ?? null,
          details: input.enquiryDetails,
          idempotencyKey: key ?? null,
          createdById: access.userId,
        },
      });
      return { enquiryId: e.id, status: e.status };
    } catch (err) {
      if (isUniqueViolation(err)) {
        const again = await repeat();
        if (again) return again;
      }
      throw err;
    }
  },

  /** O4.9 */
  async enquiry(officerId: string, id: string, lang = 'en') {
    await ownEnquiry(officerId, id);
    const e = await prisma.farmerEnquiry.findUniqueOrThrow({
      where: { id },
      include: {
        district: { select: { id: true, name: true } },
        taluka: { select: { id: true, name: true } },
        officer: { select: { firstName: true, lastName: true } },
        visits: {
          where: { officerId },
          select: { id: true, visitedAt: true, locationFlag: true, purpose: { select: { name: true, translations: true } } },
          orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
        },
      },
    });
    return {
      enquiryId: e.id,
      personName: e.personName,
      mobile: e.mobile,
      district: e.district,
      taluka: e.taluka,
      village: e.villageText,
      addressLandmark: e.addressLandmark,
      cropsOfInterest: e.cropsOfInterest,
      enquiryDetails: e.details,
      status: e.status,
      createdAt: e.createdAt,
      closingRemarks: e.closingRemarks,
      closedAt: e.closedAt,
      closedBy: e.closedByKind ? (e.closedByKind === 'OFFICER' ? fullName(e.officer) : 'SCT Admin') : null,
      visits: e.visits.map((v) => ({
        visitId: v.id,
        visitedAt: v.visitedAt,
        purpose: nameIn(v.purpose, lang),
        locationFlag: v.locationFlag,
      })),
    };
  },

  /** O4.10 */
  async closeEnquiry(officerId: string, userId: string, id: string, closingRemarks: string) {
    await ownEnquiry(officerId, id);
    const { after } = await prisma.$transaction((tx) => closeEnquiry(tx, id, closingRemarks, { kind: 'OFFICER', userId }));
    return { enquiryId: after.id, status: after.status, closedAt: after.closedAt };
  },

  // ── Visits (O5.1–O5.5) ──
  /** O5.1: own visits; visits to a farmer who moved to another officer are hidden (enquiry visits stay). */
  async visits(officerId: string, q: MyVisitsQuery, baseUrl: string) {
    const where: Prisma.OfficerVisitWhereInput = {
      officerId,
      OR: [{ enquiryId: { not: null } }, { farmer: { officerId } }],
      ...(q.visitType ? { visitType: q.visitType } : {}),
      ...(q.purposeId ? { purposeId: q.purposeId } : {}),
      ...(q.from || q.to
        ? { visitedAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.officerVisit.findMany({
        where,
        include: {
          farmer: { select: { id: true, firstName: true, lastName: true, village: { select: { name: true } } } },
          enquiry: { select: { id: true, personName: true, villageText: true } },
          purpose: { select: { id: true, name: true, translations: true } },
        },
        orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.officerVisit.count({ where }),
    ]);
    const items = rows.map((v) => {
      const thumb = firstPhotoKey(v.photos);
      return {
        visitId: v.id,
        visitedAt: v.visitedAt,
        visitType: v.visitType,
        farmer: v.farmer ? { id: v.farmer.id, name: fullName(v.farmer) } : null,
        enquiry: v.enquiry ? { id: v.enquiry.id, name: v.enquiry.personName } : null,
        village: v.farmer ? v.farmer.village.name : (v.enquiry?.villageText ?? null),
        purpose: { id: v.purpose.id, name: nameIn(v.purpose, q.lang) },
        thumbnailKey: thumb,
        thumbnailUrl: thumb ? signedDownloadUrl(thumb, baseUrl) : null,
        locationFlag: v.locationFlag,
        criticalFollowUp: v.criticalFollowUp,
      };
    });
    return paginated(items, total, q.page, q.limit);
  },

  /** O5.2 */
  async visit(officerId: string, id: string, baseUrl: string, lang = 'en') {
    const v = await prisma.officerVisit.findUnique({
      where: { id },
      include: {
        farmer: {
          select: { id: true, firstName: true, lastName: true, mobile: true, officerId: true, village: { select: { name: true } } },
        },
        enquiry: { select: { id: true, personName: true, mobile: true, villageText: true } },
        purpose: { select: { id: true, name: true, translations: true } },
      },
    });
    if (!v || v.officerId !== officerId) throw new NotFoundError('Visit');
    if (v.farmer && v.farmer.officerId !== officerId) throw notAssigned();
    return {
      visitId: v.id,
      visitType: v.visitType,
      farmer: v.farmer ? { id: v.farmer.id, name: fullName(v.farmer), mobile: v.farmer.mobile, village: v.farmer.village.name } : null,
      enquiry: v.enquiry
        ? { id: v.enquiry.id, name: v.enquiry.personName, mobile: v.enquiry.mobile, village: v.enquiry.villageText }
        : null,
      assignedVisitId: v.assignedVisitId,
      criticalFollowUp: v.criticalFollowUp,
      purpose: { id: v.purpose.id, name: nameIn(v.purpose, lang) },
      activitiesPerformed: v.activities,
      visitOutcome: v.outcome,
      nextFollowUpDate: ndayOf(v.nextFollowUpDate),
      remarks: v.remarks,
      visitedAt: v.visitedAt,
      photos: visitPhotos(v.photos).map((p) => ({
        fileKey: p.fileKey,
        url: signedDownloadUrl(p.fileKey, baseUrl),
        latitude: p.latitude,
        longitude: p.longitude,
        accuracyM: p.accuracyM,
        capturedAt: p.capturedAt,
      })),
      location: { latitude: Number(v.latitude), longitude: Number(v.longitude), accuracyM: Number(v.accuracyM), address: v.address },
      distanceFromFarmM: v.distanceFromFarmM,
      locationFlag: v.locationFlag,
      adminRemarks: v.adminRemarks,
    };
  },

  /** O5.3 */
  async assignedVisits(officerId: string, q: MyAssignedQuery) {
    const where: Prisma.AssignedVisitWhereInput = { officerId, ...(q.status ? { status: { in: q.status } } : {}) };
    const [rows, total] = await Promise.all([
      prisma.assignedVisit.findMany({
        where,
        include: {
          farmer: { select: { id: true, firstName: true, lastName: true, village: { select: { name: true } } } },
          enquiry: { select: { id: true, personName: true, villageText: true } },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.assignedVisit.count({ where }),
    ]);
    const items = rows.map((a) => ({
      assignedVisitId: a.id,
      targetType: a.targetType,
      farmer: a.farmer ? { id: a.farmer.id, name: fullName(a.farmer), village: a.farmer.village.name } : null,
      enquiry: a.enquiry ? { id: a.enquiry.id, name: a.enquiry.personName, village: a.enquiry.villageText } : null,
      dueDate: dayOf(a.dueDate),
      instructions: a.instructions,
      status: a.status,
      assignedBy: 'SCT Admin',
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** O5.4 (own; CANCELLED shown read-only). */
  async assignedVisit(officerId: string, id: string) {
    const a = await prisma.assignedVisit.findUnique({
      where: { id },
      include: {
        farmer: { select: { id: true, firstName: true, lastName: true, mobile: true, village: { select: { name: true } } } },
        enquiry: { select: { id: true, personName: true, mobile: true, villageText: true } },
      },
    });
    if (!a || a.officerId !== officerId) throw new NotFoundError('Assigned visit');
    return {
      assignedVisitId: a.id,
      targetType: a.targetType,
      farmer: a.farmer ? { id: a.farmer.id, name: fullName(a.farmer), mobile: a.farmer.mobile, village: a.farmer.village.name } : null,
      enquiry: a.enquiry
        ? { id: a.enquiry.id, name: a.enquiry.personName, mobile: a.enquiry.mobile, village: a.enquiry.villageText }
        : null,
      dueDate: dayOf(a.dueDate),
      instructions: a.instructions,
      status: a.status,
      assignedBy: 'SCT Admin',
      assignedAt: a.createdAt,
      completedVisitId: a.completedVisitId,
      cancelledAt: a.cancelledAt,
      cancelReason: a.cancelReason,
    };
  },

  /**
   * O5.5: server time, per-photo proof and the distance from the farm pin. Side effects: enquiry OPEN → VISITED,
   * assigned visit → COMPLETED, Critical Farmer follow-up. A repeat with the same Idempotency-Key returns the first result.
   */
  async record(access: AccessContext, officerId: string, input: RecordVisitInput, key: string | undefined) {
    const sent = visitSent(input);
    const result = (v: { id: string; visitedAt: Date; distanceFromFarmM: number | null; locationFlag: string }) => ({
      visitId: v.id,
      visitedAt: v.visitedAt,
      distanceFromFarmM: v.distanceFromFarmM,
      locationFlag: v.locationFlag,
    });
    const repeat = async () => {
      if (!key) return null;
      const v = await prisma.officerVisit.findUnique({ where: { officerId_idempotencyKey: { officerId, idempotencyKey: key } } });
      if (!v) return null;
      assertSameSubmission(
        {
          visitType: v.visitType,
          farmerId: v.farmerId,
          enquiryId: v.enquiryId,
          assignedVisitId: v.assignedVisitId,
          criticalFollowUp: v.criticalFollowUp,
          purposeId: v.purposeId,
          activities: v.activities,
          outcome: v.outcome,
          nextFollowUpDate: ndayOf(v.nextFollowUpDate),
          remarks: v.remarks,
          photoKeys: visitPhotos(v.photos).map((p) => p.fileKey),
          address: v.address,
        },
        sent,
      );
      return result(v);
    };
    const before = await repeat();
    if (before) return before;
    const structural = typeIssues(input);
    if (structural.length) throw new ValidationError(structural);
    const now = new Date();
    try {
      return await prisma.$transaction(async (tx) => {
        // Lock order: farmer, assigned visit, enquiry, priority.
        if (input.farmerId) await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${input.farmerId}::uuid FOR UPDATE`;
        if (input.assignedVisitId)
          await tx.$queryRaw`SELECT id FROM sct_assigned_visits WHERE id = ${input.assignedVisitId}::uuid FOR UPDATE`;
        if (input.enquiryId) await tx.$queryRaw`SELECT id FROM sct_farmer_enquiries WHERE id = ${input.enquiryId}::uuid FOR UPDATE`;
        if (input.farmerId && input.criticalFollowUp)
          await tx.$queryRaw`SELECT farmer_id FROM sct_farmer_priorities WHERE farmer_id = ${input.farmerId}::uuid FOR UPDATE`;
        const issues: ErrorDetail[] = [];
        if (input.assignedVisitId) {
          const a = await tx.assignedVisit.findUnique({ where: { id: input.assignedVisitId } });
          if (!a || a.officerId !== officerId) throw notAssigned();
          if (a.status === 'CANCELLED') throw new ConflictError('This assigned visit was cancelled.');
          if (a.status === 'COMPLETED') throw new ConflictError('This assigned visit is already completed.');
          if (a.farmerId !== input.farmerId) issues.push({ field: 'body.farmerId', message: 'Does not match the assigned visit.' });
          if (a.enquiryId !== input.enquiryId) issues.push({ field: 'body.enquiryId', message: 'Does not match the assigned visit.' });
          if (issues.length) throw new ValidationError(issues);
        }
        let farmer: { id: string; farmLatitude: Prisma.Decimal | null; farmLongitude: Prisma.Decimal | null } | null = null;
        if (input.farmerId) {
          const f = await tx.farmerProfile.findUnique({
            where: { id: input.farmerId },
            select: { id: true, officerId: true, deletedAt: true, farmLatitude: true, farmLongitude: true },
          });
          if (!f || f.deletedAt || f.officerId !== officerId) throw notAssigned();
          farmer = f;
        }
        let enquiryStatus: string | null = null;
        if (input.enquiryId) {
          const e = await tx.farmerEnquiry.findUnique({ where: { id: input.enquiryId }, select: { officerId: true, status: true } });
          if (!e || e.officerId !== officerId) throw notAssigned();
          if (e.status === 'CLOSED') throw new ConflictError('This enquiry is closed.');
          enquiryStatus = e.status;
        }
        if (!(await activeMaster(tx, input.purposeId, PURPOSE_LISTS.officer)))
          issues.push({ field: 'body.purposeId', message: 'Choose a visit purpose.' });
        if (input.nextFollowUpDate && input.nextFollowUpDate < todayIst(now))
          issues.push({ field: 'body.nextFollowUpDate', message: 'Next follow-up date cannot be in the past.' });
        issues.push(...(await visitPhotoIssues(input.photos, now, tx)));
        let priority: { followUpStatus: FollowUpStatus } | null = null;
        if (input.criticalFollowUp && farmer) {
          const p = await tx.farmerPriorityRecord.findUnique({
            where: { farmerId: farmer.id },
            select: { priority: true, followUpStatus: true },
          });
          if (!p || !(HIGH_OR_CRITICAL as readonly string[]).includes(p.priority))
            issues.push({ field: 'body.criticalFollowUp', message: 'This farmer is not marked High Priority or Critical.' });
          else priority = p;
        }
        if (issues.length) throw new ValidationError(issues);
        if (priority?.followUpStatus === 'RESOLVED') throw new ConflictError("This farmer's follow-up is resolved.");
        const threshold = await mismatchThreshold(tx);
        const pin = farmer ? farmPinOf(farmer) : null;
        const loc = visitLocation(input.photos, pin, threshold);
        const id = randomUUID();
        await filesService.attach(
          access,
          input.photos.map((p) => p.fileKey),
          ['FARM_VISIT_PHOTO'],
          { type: OFFICER_VISIT_FILE_REF, id },
          tx,
        );
        const first = input.photos[0]!;
        const v = await tx.officerVisit.create({
          data: {
            id,
            officerId,
            visitType: input.visitType,
            farmerId: input.farmerId,
            enquiryId: input.enquiryId,
            assignedVisitId: input.assignedVisitId,
            purposeId: input.purposeId,
            activities: input.activitiesPerformed,
            outcome: input.visitOutcome,
            nextFollowUpDate: input.nextFollowUpDate ? dateOnly(input.nextFollowUpDate) : null,
            remarks: input.remarks ?? null,
            criticalFollowUp: input.criticalFollowUp,
            photos: storePhotos(input.photos, loc.perPhotoDistances) as unknown as Prisma.InputJsonValue,
            latitude: first.latitude,
            longitude: first.longitude,
            accuracyM: first.accuracyM,
            address: input.visitAddress ?? null,
            distanceFromFarmM: loc.distanceFromFarmM,
            locationFlag: loc.locationFlag,
            farmLatitude: pin?.latitude ?? null,
            farmLongitude: pin?.longitude ?? null,
            mismatchThresholdM: threshold,
            idempotencyKey: key ?? null,
            visitedAt: now,
          },
        });
        if (enquiryStatus === 'OPEN') await tx.farmerEnquiry.update({ where: { id: input.enquiryId! }, data: { status: 'VISITED' } });
        if (input.assignedVisitId)
          await tx.assignedVisit.update({
            where: { id: input.assignedVisitId },
            data: { status: 'COMPLETED', completedAt: now, completedVisitId: v.id },
          });
        if (priority && farmer) {
          const to: FollowUpStatus = 'FOLLOW_UP_DONE';
          await tx.priorityFollowUp.create({ data: { farmerId: farmer.id, officerId, type: 'VISIT', visitId: v.id, at: now } });
          await tx.farmerPriorityRecord.update({ where: { farmerId: farmer.id }, data: { followUpStatus: to, lastActivityAt: now } });
          await tx.priorityEvent.create({
            data: {
              farmerId: farmer.id,
              event: 'FOLLOW_UP',
              fromStatus: priority.followUpStatus,
              toStatus: to,
              note: `Visit: ${input.visitOutcome}`.slice(0, 500),
              actorKind: 'OFFICER',
              actorId: officerId,
              at: now,
            },
          });
        }
        return result(v);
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
