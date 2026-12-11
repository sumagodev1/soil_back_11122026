import { randomUUID } from 'node:crypto';
import type { FarmVisitRequest, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { filesService, signedDownloadUrl } from '../files/files.service';
import { addDays, distributorUsers, fullName, istStart, nameIn, visitLocation } from '../field-work/field.shared';
import {
  activeMaster,
  assertSameSubmission,
  dateOnly,
  dayLabel,
  dayName,
  dayOf,
  farmerUsers,
  farmPinOf,
  firstPhotoKey,
  isUniqueViolation,
  mismatchThreshold,
  notAssigned,
  PURPOSE_LISTS,
  REQUEST_NOT_ASSIGNED,
  storePhotos,
  visitPhotoIssues,
  visitPhotos,
} from '../field-work/visits.shared';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { recipients } from '../support/support.recipients';
import { FileRef } from './farm-visits.shared';
import type {
  CancelVisitInput,
  FarmerDoneInput,
  FarmerVisitsQuery,
  MyFarmerRequestsQuery,
  MyFarmVisitsQuery,
  RecordFarmVisitInput,
  ScheduleVisitInput,
} from './farm-visits.validator';

/**
 * Farmer App Module 17 (F11.1–F11.5) and Distributor App farm visits / farmer requests (D11.1–D11.6), step 18b.
 * Visits are free of cost: no fee / charge / payment field anywhere.
 */
const NO_DISTRIBUTOR = 'No Distributor is assigned yet. Please contact SCT Support.';
const ALREADY_SCHEDULED = 'You already have a scheduled visit. Cancel it to schedule a new one.';
const VISIT_DONE_MESSAGE = 'Visit Done is already recorded.';
const ownDistributor = { select: { id: true, ownerName: true, businessName: true, mobile: true } } as const;
const distributorBrief = (d: { id: string; ownerName: string; businessName: string }) => ({
  id: d.id,
  name: d.ownerName,
  firmName: d.businessName,
});

async function lockRequest(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_farm_visit_requests WHERE id = ${id}::uuid FOR UPDATE`;
  return tx.farmVisitRequest.findUnique({ where: { id } });
}
const lockFarmerRow = (tx: Prisma.TransactionClient, id: string) =>
  tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${id}::uuid FOR UPDATE`;

// ── Farmer App (F11) ────────────────────────────────────────────────────────
function scheduleResult(r: FarmVisitRequest, d: { id: string; ownerName: string; businessName: string }) {
  const day = dayOf(r.visitDate);
  return {
    visitId: r.id,
    visitDate: day,
    visitDay: dayName(day),
    status: r.status,
    distributor: distributorBrief(d),
    scheduledOn: r.createdAt,
  };
}
export const scheduledMessage = (day: string, firm: string) =>
  `Your farm visit is scheduled for ${dayName(day)}, ${dayLabel(day)} with ${firm}. This visit is completely free of cost.`;

async function ownRequest(farmerId: string, id: string) {
  const r = await prisma.farmVisitRequest.findUnique({ where: { id } });
  if (!r || r.farmerId !== farmerId) throw new NotFoundError('Visit');
  return r;
}

export const farmerVisitsAppService = {
  /** F11.1 */
  async list(me: OwnFarmer, q: FarmerVisitsQuery) {
    const where: Prisma.FarmVisitRequestWhereInput =
      q.tab === 'UPCOMING' ? { farmerId: me.id, status: 'SCHEDULED' } : { farmerId: me.id, status: { not: 'SCHEDULED' } };
    const orderBy: Prisma.FarmVisitRequestOrderByWithRelationInput[] =
      q.tab === 'UPCOMING' ? [{ visitDate: 'asc' }, { id: 'asc' }] : [{ visitDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];
    const [rows, total] = await Promise.all([
      prisma.farmVisitRequest.findMany({
        where,
        include: { distributor: ownDistributor },
        orderBy,
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmVisitRequest.count({ where }),
    ]);
    const items = rows.map((r) => {
      const day = dayOf(r.visitDate);
      return { visitId: r.id, visitDate: day, visitDay: dayName(day), status: r.status, distributor: distributorBrief(r.distributor) };
    });
    return paginated(items, total, q.page, q.limit);
  },

  /** F11.2: always with the farmer's current Distributor. A repeat with the same Idempotency-Key returns the first result. */
  async schedule(me: OwnFarmer, input: ScheduleVisitInput, key: string | undefined) {
    const sent = { visitDate: input.visitDate, note: input.note ?? null };
    const repeat = async () => {
      if (!key) return null;
      const r = await prisma.farmVisitRequest.findUnique({
        where: { farmerId_idempotencyKey: { farmerId: me.id, idempotencyKey: key } },
        include: { distributor: ownDistributor },
      });
      if (!r) return null;
      assertSameSubmission({ visitDate: dayOf(r.visitDate), note: r.note }, sent);
      return { data: scheduleResult(r, r.distributor), message: scheduledMessage(dayOf(r.visitDate), r.distributor.businessName) };
    };
    const before = await repeat();
    if (before) return before;
    const today = todayIst();
    const maxDays = await getSetting<number>('visits.farmerMaxDaysAhead');
    if (input.visitDate < today || input.visitDate > addDays(today, maxDays))
      throw new ValidationError([{ field: 'body.visitDate', message: `Choose a date from today up to ${maxDays} days ahead.` }]);
    try {
      return await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          // Serialised with Distributor changes (they lock the farmer row too).
          await lockFarmerRow(tx, me.id);
          const f = await tx.farmerProfile.findUniqueOrThrow({
            where: { id: me.id },
            select: {
              firstName: true,
              lastName: true,
              village: { select: { name: true } },
              distributor: { select: { id: true, ownerName: true, businessName: true, deletedAt: true } },
            },
          });
          const d = f.distributor;
          if (!d || d.deletedAt) throw new ConflictError(NO_DISTRIBUTOR);
          if (await tx.farmVisitRequest.count({ where: { farmerId: me.id, status: 'SCHEDULED' } }))
            throw new ConflictError(ALREADY_SCHEDULED);
          const r = await tx.farmVisitRequest.create({
            data: {
              farmerId: me.id,
              distributorId: d.id,
              visitDate: dateOnly(input.visitDate),
              note: input.note ?? null,
              idempotencyKey: key ?? null,
            },
          });
          const users = await distributorUsers(tx, [d.id]);
          const userId = users.get(d.id);
          if (userId)
            await notify(
              {
                template: 'FARMER_VISIT_REQUEST',
                userIds: [userId],
                vars: {
                  farmerName: fullName(f),
                  village: f.village.name,
                  day: dayName(input.visitDate),
                  date: dayLabel(input.visitDate),
                },
                deepLink: { screen: 'FARMER_REQUEST_DETAILS', params: { requestId: r.id } },
              },
              tx,
            );
          return { data: scheduleResult(r, d), message: scheduledMessage(input.visitDate, d.businessName) };
        }),
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
        throw new ConflictError(ALREADY_SCHEDULED);
      }
      throw e;
    }
  },

  /** F11.3 */
  async get(me: OwnFarmer, id: string, baseUrl: string) {
    await ownRequest(me.id, id);
    const r = await prisma.farmVisitRequest.findUniqueOrThrow({
      where: { id },
      include: { distributor: ownDistributor, distributorVisit: { select: { remarks: true, photos: true } } },
    });
    const day = dayOf(r.visitDate);
    const today = todayIst();
    const v = r.distributorVisit;
    return {
      visitId: r.id,
      status: r.status,
      visitDate: day,
      visitDay: dayName(day),
      scheduledOn: r.createdAt,
      note: r.note,
      distributor: { ...distributorBrief(r.distributor), phone: r.distributor.mobile },
      farmerDone: r.farmerDoneAt
        ? {
            at: r.farmerDoneAt,
            remark: r.farmerDoneRemark,
            photos: r.farmerDonePhotoKeys.map((k) => ({ fileKey: k, url: signedDownloadUrl(k, baseUrl) })),
          }
        : null,
      distributorDone:
        r.distributorDoneAt && v
          ? {
              at: r.distributorDoneAt,
              remark: v.remarks,
              photos: visitPhotos(v.photos).map((p) => ({ fileKey: p.fileKey, url: signedDownloadUrl(p.fileKey, baseUrl) })),
            }
          : null,
      canCancel: r.status === 'SCHEDULED' && today < day,
      canMarkDone: r.status !== 'CANCELLED' && !r.farmerDoneAt && today >= day,
      cancelledAt: r.cancelledAt,
      cancelReason: r.cancelReason,
    };
  },

  /** F11.4: before the visit date only. The Distributor is told. */
  async cancel(me: OwnFarmer, id: string, input: CancelVisitInput) {
    await ownRequest(me.id, id);
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const r = (await lockRequest(tx, id))!;
        if (r.status !== 'SCHEDULED' || todayIst() >= dayOf(r.visitDate)) throw new ConflictError('This visit can no longer be cancelled.');
        await tx.farmVisitRequest.update({
          where: { id },
          data: { status: 'CANCELLED', cancelledAt: new Date(), cancelSource: 'FARMER', cancelReason: input.reason ?? null },
        });
        const [users, f] = await Promise.all([
          distributorUsers(tx, [r.distributorId]),
          tx.farmerProfile.findUniqueOrThrow({
            where: { id: me.id },
            select: { firstName: true, lastName: true, village: { select: { name: true } } },
          }),
        ]);
        const userId = users.get(r.distributorId);
        if (userId)
          await notify(
            {
              template: 'FARMER_VISIT_CANCELLED',
              userIds: [userId],
              vars: { farmerName: fullName(f), village: f.village.name, date: dayLabel(dayOf(r.visitDate)) },
              deepLink: { screen: 'FARMER_REQUEST_DETAILS', params: { requestId: r.id } },
            },
            tx,
          );
        return { visitId: r.id, status: 'CANCELLED' as const };
      }),
    );
  },

  /** F11.5: on or after the visit date; NOT_COMPLETED can still be marked Done. */
  async done(access: AccessContext, me: OwnFarmer, id: string, input: FarmerDoneInput) {
    await ownRequest(me.id, id);
    return prisma.$transaction(async (tx) => {
      const r = (await lockRequest(tx, id))!;
      if (r.status === 'CANCELLED' || r.farmerDoneAt) throw new ConflictError(VISIT_DONE_MESSAGE);
      if (todayIst() < dayOf(r.visitDate)) throw new ConflictError('You can mark the visit done on or after the visit date.');
      await filesService.attach(access, input.photoFileKeys, ['VISIT_DONE_PHOTO'], { type: FileRef.REQUEST, id }, tx);
      const at = new Date();
      const u = await tx.farmVisitRequest.update({
        where: { id },
        data: {
          status: 'VISIT_DONE',
          farmerDoneAt: at,
          farmerDoneRemark: input.remark ?? null,
          farmerDonePhotoKeys: input.photoFileKeys,
        },
      });
      return { status: u.status, farmerDone: { at }, distributorDone: u.distributorDoneAt ? { at: u.distributorDoneAt } : null };
    });
  },
};

// ── Distributor App (D11) ───────────────────────────────────────────────────
/** A request is the Distributor's while the farmer's current Distributor and the request's Distributor are both it. */
async function requestOfMine(db: Prisma.TransactionClient, distributorId: string, id: string) {
  const r = await db.farmVisitRequest.findUnique({
    where: { id },
    include: {
      farmer: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          mobile: true,
          distributorId: true,
          deletedAt: true,
          farmLatitude: true,
          farmLongitude: true,
          village: { select: { name: true } },
        },
      },
    },
  });
  if (!r) throw new NotFoundError('Farm visit request');
  if (r.distributorId !== distributorId || r.farmer.distributorId !== distributorId || r.farmer.deletedAt)
    throw notAssigned(REQUEST_NOT_ASSIGNED);
  return r;
}

const visitSent = (input: RecordFarmVisitInput) => ({
  farmerId: input.farmerId,
  purposeId: input.purposeId,
  remarks: input.remarks ?? null,
  photoKeys: input.photos.map((p) => p.fileKey),
  taskId: input.taskId,
  farmerRequestId: input.farmerRequestId,
});

export const distributorFarmVisitsAppService = {
  async options(lang: string) {
    const master = async (type: string) =>
      (
        await prisma.masterValue.findMany({
          where: { type, isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          select: { id: true, name: true, translations: true },
        })
      ).map((v) => ({ id: v.id, name: nameIn(v, lang) }));
    const [visitPurposes, requestPurposes] = await Promise.all([master(PURPOSE_LISTS.distributor), master(PURPOSE_LISTS.request)]);
    return { visitPurposes, requestPurposes };
  },

  /** D11.1 */
  async list(distributorId: string, q: MyFarmVisitsQuery) {
    const where: Prisma.DistributorFarmVisitWhereInput = {
      distributorId,
      ...(q.farmerId ? { farmerId: q.farmerId } : {}),
      ...(q.from || q.to
        ? { visitedAt: { ...(q.from ? { gte: istStart(q.from) } : {}), ...(q.to ? { lt: istStart(addDays(q.to, 1)) } : {}) } }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.distributorFarmVisit.findMany({
        where,
        include: {
          farmer: { select: { id: true, firstName: true, lastName: true, village: { select: { name: true } } } },
          purpose: { select: { name: true, translations: true } },
        },
        orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.distributorFarmVisit.count({ where }),
    ]);
    const items = rows.map((v) => ({
      visitId: v.id,
      visitedAt: v.visitedAt,
      farmerId: v.farmerId,
      farmerName: fullName(v.farmer),
      village: v.farmer.village.name,
      purpose: nameIn(v.purpose, q.lang),
      thumbnailKey: firstPhotoKey(v.photos),
    }));
    return paginated(items, total, q.page, q.limit);
  },

  /** D11.6: own visits since the copy was created that no report links yet (newest first, ≤ 50). */
  async linkable(distributorId: string, taskId: string) {
    const c = await prisma.distributorTask.findUnique({ where: { id: taskId }, select: { distributorId: true, createdAt: true } });
    if (!c || c.distributorId !== distributorId) throw new NotFoundError('Task');
    const rows = await prisma.distributorFarmVisit.findMany({
      where: { distributorId, visitedAt: { gte: c.createdAt }, taskReport: null },
      include: { farmer: { select: { firstName: true, lastName: true, village: { select: { name: true } } } } },
      orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
      take: 50,
    });
    return rows.map((v) => ({ visitId: v.id, visitedAt: v.visitedAt, farmerName: fullName(v.farmer), village: v.farmer.village.name }));
  },

  /** D11.2 (own only). No flag / distance. */
  async get(distributorId: string, id: string, baseUrl: string, lang = 'en') {
    const v = await prisma.distributorFarmVisit.findUnique({
      where: { id },
      include: {
        farmer: { select: { id: true, firstName: true, lastName: true, village: { select: { name: true } } } },
        purpose: { select: { name: true, translations: true } },
      },
    });
    if (!v || v.distributorId !== distributorId) throw new NotFoundError('Farm visit');
    return {
      visitId: v.id,
      visitedAt: v.visitedAt,
      farmer: { farmerId: v.farmer.id, name: fullName(v.farmer), village: v.farmer.village.name },
      purpose: nameIn(v.purpose, lang),
      remarks: v.remarks,
      photos: visitPhotos(v.photos).map((p) => ({
        fileKey: p.fileKey,
        url: signedDownloadUrl(p.fileKey, baseUrl),
        latitude: p.latitude,
        longitude: p.longitude,
        accuracyM: p.accuracyM,
        capturedAt: p.capturedAt,
      })),
      taskId: v.taskId,
      farmerRequestId: v.farmerRequestId,
    };
  },

  /**
   * D11.3: a verified farm visit (server time, distance from the farm pin, flag). Completes the farmer's request when
   * farmerRequestId is sent; a mismatch alerts the administrators. A repeat with the same Idempotency-Key returns the
   * first result.
   */
  async record(access: AccessContext, distributorId: string, input: RecordFarmVisitInput, key: string | undefined) {
    const sent = visitSent(input);
    const result = (v: { id: string; visitedAt: Date; distanceFromFarmM: number | null; locationFlag: string }, status: string | null) => ({
      visitId: v.id,
      visitedAt: v.visitedAt,
      distanceFromFarmM: v.distanceFromFarmM,
      locationFlag: v.locationFlag,
      farmerRequestStatus: status,
    });
    const repeat = async () => {
      if (!key) return null;
      const v = await prisma.distributorFarmVisit.findUnique({
        where: { distributorId_idempotencyKey: { distributorId, idempotencyKey: key } },
        include: { farmerRequest: { select: { status: true } } },
      });
      if (!v) return null;
      assertSameSubmission(
        {
          farmerId: v.farmerId,
          purposeId: v.purposeId,
          remarks: v.remarks,
          photoKeys: visitPhotos(v.photos).map((p) => p.fileKey),
          taskId: v.taskId,
          farmerRequestId: v.farmerRequestId,
        },
        sent,
      );
      return result(v, v.farmerRequest?.status ?? null);
    };
    const before = await repeat();
    if (before) return before;
    const now = new Date();
    try {
      return await afterCommitPushes(() =>
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${input.farmerId}::uuid FOR UPDATE`;
          const farmer = await tx.farmerProfile.findUnique({
            where: { id: input.farmerId },
            select: { id: true, code: true, distributorId: true, deletedAt: true, farmLatitude: true, farmLongitude: true, userId: true },
          });
          const assignedMessage = input.farmerRequestId ? REQUEST_NOT_ASSIGNED : undefined;
          if (!farmer || farmer.deletedAt || farmer.distributorId !== distributorId) throw notAssigned(assignedMessage);
          const issues: ErrorDetail[] = [];
          if (!(await activeMaster(tx, input.purposeId, PURPOSE_LISTS.distributor)))
            issues.push({ field: 'body.purposeId', message: 'Choose a visit purpose.' });
          issues.push(...(await visitPhotoIssues(input.photos, now, tx)));
          if (input.taskId) {
            const t = await tx.distributorTask.findUnique({ where: { id: input.taskId }, select: { distributorId: true, status: true } });
            if (!t || t.distributorId !== distributorId || (t.status !== 'PENDING' && t.status !== 'OVERDUE'))
              issues.push({ field: 'body.taskId', message: 'Choose one of your open tasks.' });
          }
          let request: FarmVisitRequest | null = null;
          if (input.farmerRequestId) {
            await tx.$queryRaw`SELECT id FROM sct_farm_visit_requests WHERE id = ${input.farmerRequestId}::uuid FOR UPDATE`;
            const r = await requestOfMine(tx, distributorId, input.farmerRequestId);
            if (r.farmerId !== input.farmerId)
              issues.push({ field: 'body.farmerRequestId', message: 'This request is for another farmer.' });
            else request = r;
          }
          if (issues.length) throw new ValidationError(issues);
          if (request) {
            if (request.status === 'CANCELLED') throw new ConflictError('This visit request was cancelled.');
            if (request.distributorDoneAt) throw new ConflictError('This visit request is already completed.');
            if (todayIst(now) < dayOf(request.visitDate))
              throw new ConflictError('You can complete this request on or after the visit date.');
          }
          const threshold = await mismatchThreshold(tx);
          const pin = farmPinOf(farmer);
          const loc = visitLocation(input.photos, pin, threshold);
          const id = randomUUID();
          await filesService.attach(
            access,
            input.photos.map((p) => p.fileKey),
            ['FARM_VISIT_PHOTO'],
            { type: FileRef.VISIT, id },
            tx,
          );
          const first = input.photos[0]!;
          const v = await tx.distributorFarmVisit.create({
            data: {
              id,
              distributorId,
              farmerId: farmer.id,
              purposeId: input.purposeId,
              remarks: input.remarks ?? null,
              photos: storePhotos(input.photos, loc.perPhotoDistances) as unknown as Prisma.InputJsonValue,
              latitude: first.latitude,
              longitude: first.longitude,
              accuracyM: first.accuracyM,
              distanceFromFarmM: loc.distanceFromFarmM,
              locationFlag: loc.locationFlag,
              farmLatitude: pin?.latitude ?? null,
              farmLongitude: pin?.longitude ?? null,
              mismatchThresholdM: threshold,
              taskId: input.taskId,
              farmerRequestId: request?.id ?? null,
              idempotencyKey: key ?? null,
              visitedAt: now,
              createdById: access.userId,
            },
          });
          let requestStatus: string | null = null;
          if (request) {
            const u = await tx.farmVisitRequest.update({
              where: { id: request.id },
              data: { status: 'VISIT_DONE', distributorVisitId: v.id, distributorDoneAt: now },
            });
            requestStatus = u.status;
            const users = await farmerUsers(tx, [farmer.id]);
            const d = await tx.distributorProfile.findUniqueOrThrow({ where: { id: distributorId }, select: { businessName: true } });
            const userId = users.get(farmer.id);
            if (userId)
              await notify(
                {
                  template: 'FARM_VISIT_DONE',
                  userIds: [userId],
                  vars: { distributorName: d.businessName, visitDate: dayLabel(dayOf(request.visitDate)) },
                  deepLink: { screen: 'FARM_VISIT_DETAILS', params: { visitId: request.id } },
                },
                tx,
              );
          }
          if (loc.locationFlag === 'LOCATION_MISMATCH') {
            const d = await tx.distributorProfile.findUniqueOrThrow({
              where: { id: distributorId },
              select: { businessName: true, createdById: true },
            });
            const admins = await recipients(['farm_visits:list', 'farm_visits:view'], tx, { ownerId: d.createdById });
            if (admins.length)
              await notify(
                {
                  template: 'FARM_VISIT_LOCATION_MISMATCH_ADMIN',
                  userIds: admins,
                  vars: { distributorName: d.businessName, farmerCode: farmer.code, distance: String(loc.distanceFromFarmM ?? '') },
                  deepLink: { screen: 'FARM_VISIT', params: { visitId: v.id } },
                },
                tx,
              );
          }
          return result(v, requestStatus);
        }),
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        const again = await repeat();
        if (again) return again;
      }
      throw e;
    }
  },

  /** D11.4: requests of farmers whose current Distributor is the caller (and the request's). */
  async requests(distributorId: string, q: MyFarmerRequestsQuery) {
    const where: Prisma.FarmVisitRequestWhereInput = {
      distributorId,
      farmer: { distributorId, deletedAt: null },
      ...(q.status ? { status: q.status } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.farmVisitRequest.findMany({
        where,
        include: { farmer: { select: { id: true, firstName: true, lastName: true, mobile: true, village: { select: { name: true } } } } },
        orderBy: [{ visitDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.farmVisitRequest.count({ where }),
    ]);
    const items = rows.map((r) => {
      const day = dayOf(r.visitDate);
      return {
        requestId: r.id,
        farmerId: r.farmerId,
        farmerName: fullName(r.farmer),
        village: r.farmer.village.name,
        mobile: r.farmer.mobile,
        scheduledDate: day,
        visitDay: dayName(day),
        note: r.note,
        status: r.status,
        freeOfCost: true,
      };
    });
    return paginated(items, total, q.page, q.limit);
  },

  /** D11.5 (mapping re-checked on every call). */
  async request(distributorId: string, id: string) {
    const r = await requestOfMine(prisma, distributorId, id);
    const day = dayOf(r.visitDate);
    const pin = farmPinOf(r.farmer);
    return {
      requestId: r.id,
      farmer: {
        farmerId: r.farmer.id,
        name: fullName(r.farmer),
        mobile: r.farmer.mobile,
        village: r.farmer.village.name,
        farmLocation: pin,
      },
      scheduledDate: day,
      visitDay: dayName(day),
      note: r.note,
      status: r.status,
      visitId: r.distributorVisitId,
      farmerDone: r.farmerDoneAt ? { at: r.farmerDoneAt, remark: r.farmerDoneRemark } : null,
      distributorDoneAt: r.distributorDoneAt,
      freeOfCost: true,
    };
  },
};
