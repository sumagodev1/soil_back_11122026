import type { Prisma, SeniorVisitStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { registerFileAccess } from '../files/files.service';
import { villageRefs } from '../field-work/field.shared';
import {
  dayName,
  dayOf,
  distributorRef,
  distributorRefSelect,
  farmerRefs,
  farmerRefSelect,
  firstPhotoKey,
  ndayOf,
  photoCount,
  visitPhotos,
} from '../field-work/visits.shared';

/** Stored-file references (StoredFile refType). */
export const FileRef = { REQUEST: 'farm_visit_request', VISIT: 'distributor_farm_visit' } as const;
export const FREE_OF_COST = 'This visit was free of cost.';

/** farm_visits:view, ALL or OWN (the Distributor was created by the caller). */
const mayViewAsAdmin = (access: AccessContext, distributorCreatedById: string | null) => {
  const scope = access.scopeOf('farm_visits:view');
  return scope === 'ALL' || (scope === 'OWN' && distributorCreatedById === access.userId);
};

// Farmer Visit Done photos: the farmer, the request's Distributor, Super Admin, farm_visits:view (+OWN).
registerFileAccess(FileRef.REQUEST, async (access, refId) => {
  const r = await prisma.farmVisitRequest.findUnique({
    where: { id: refId },
    select: { farmer: { select: { userId: true } }, distributor: { select: { userId: true, createdById: true } } },
  });
  if (!r) return false;
  if (r.farmer.userId === access.userId || r.distributor.userId === access.userId) return true;
  return mayViewAsAdmin(access, r.distributor.createdById);
});
// Distributor visit photos: the Distributor, the farmer whose request it completed, Super Admin, farm_visits:view (+OWN).
registerFileAccess(FileRef.VISIT, async (access, refId) => {
  const v = await prisma.distributorFarmVisit.findUnique({
    where: { id: refId },
    select: {
      distributor: { select: { userId: true, createdById: true } },
      farmer: { select: { userId: true } },
      completedRequest: { select: { id: true } },
    },
  });
  if (!v) return false;
  if (v.distributor.userId === access.userId) return true;
  if (v.completedRequest && v.farmer.userId === access.userId) return true;
  return mayViewAsAdmin(access, v.distributor.createdById);
});

/** OWN filter of the farm_visits module on a relation to the Distributor. */
export function distributorScope(access: AccessContext, key: string): Prisma.DistributorProfileWhereInput | undefined {
  const scope = access.scopeOf(key);
  return scope === 'ALL' ? undefined : { createdById: access.userId };
}

// ── Distributor farm visits ─────────────────────────────────────────────────
export const visitInclude = {
  distributor: { select: distributorRefSelect },
  farmer: { select: { ...farmerRefSelect, farmLatitude: true, farmLongitude: true } },
  purpose: { select: { id: true, name: true } },
  task: { select: { id: true, batchId: true, title: true } },
  taskReport: { select: { task: { select: { id: true, batchId: true, title: true } } } },
  farmerRequest: { select: { id: true, visitDate: true, status: true } },
} satisfies Prisma.DistributorFarmVisitInclude;
export type VisitRow = Prisma.DistributorFarmVisitGetPayload<{ include: typeof visitInclude }>;

/** FarmVisit[] builder. */
export async function farmVisitDtos(rows: VisitRow[]) {
  const ref = await farmerRefs(rows.map((r) => r.farmer));
  return rows.map((v) => ({
    id: v.id,
    visitedAt: v.visitedAt,
    distributor: distributorRef(v.distributor),
    farmer: ref(v.farmer),
    purpose: v.purpose,
    photoCount: photoCount(v.photos),
    thumbnailKey: firstPhotoKey(v.photos),
    distanceFromFarmM: v.distanceFromFarmM,
    locationFlag: v.locationFlag,
    farmerRequestId: v.farmerRequestId,
    taskId: v.taskId,
    linkedTaskId: v.taskReport?.task.id ?? null,
  }));
}

export async function farmVisitDetail(v: VisitRow) {
  const [base] = await farmVisitDtos([v]);
  return {
    ...base!,
    remarks: v.remarks,
    photos: visitPhotos(v.photos),
    location: { latitude: Number(v.latitude), longitude: Number(v.longitude), accuracyM: Number(v.accuracyM), address: null },
    farmLocation:
      v.farmLatitude !== null && v.farmLongitude !== null ? { latitude: Number(v.farmLatitude), longitude: Number(v.farmLongitude) } : null,
    mismatchThresholdM: v.mismatchThresholdM,
    task: v.task ?? v.taskReport?.task ?? null,
    farmerRequest: v.farmerRequest
      ? { id: v.farmerRequest.id, visitDate: dayOf(v.farmerRequest.visitDate), status: v.farmerRequest.status }
      : null,
  };
}

// ── Farmer visit requests ───────────────────────────────────────────────────
export const requestInclude = {
  farmer: { select: farmerRefSelect },
  distributor: { select: distributorRefSelect },
  distributorVisit: {
    select: {
      id: true,
      visitedAt: true,
      remarks: true,
      photos: true,
      locationFlag: true,
      distanceFromFarmM: true,
      purpose: { select: { id: true, name: true } },
    },
  },
} satisfies Prisma.FarmVisitRequestInclude;
export type RequestRow = Prisma.FarmVisitRequestGetPayload<{ include: typeof requestInclude }>;

export async function farmerRequestDtos(rows: RequestRow[]) {
  const ref = await farmerRefs(rows.map((r) => r.farmer));
  return rows.map((r) => ({
    id: r.id,
    farmer: ref(r.farmer),
    distributor: distributorRef(r.distributor),
    visitDate: dayOf(r.visitDate),
    visitDay: dayName(dayOf(r.visitDate)),
    note: r.note,
    status: r.status,
    scheduledOn: r.createdAt,
    farmerDoneAt: r.farmerDoneAt,
    distributorDoneAt: r.distributorDoneAt,
    notCompletedAt: r.notCompletedAt,
    cancelledAt: r.cancelledAt,
    cancelledBy: r.cancelSource ? (r.cancelSource === 'FARMER' ? ('FARMER' as const) : ('SYSTEM' as const)) : null,
    cancelReason: r.cancelReason,
  }));
}

export async function farmerRequestDetail(r: RequestRow) {
  const [base] = await farmerRequestDtos([r]);
  const v = r.distributorVisit;
  return {
    ...base!,
    farmerDone: r.farmerDoneAt ? { at: r.farmerDoneAt, remark: r.farmerDoneRemark, photoKeys: r.farmerDonePhotoKeys } : null,
    distributorDone:
      v && r.distributorDoneAt
        ? {
            at: r.distributorDoneAt,
            visitId: v.id,
            purpose: v.purpose,
            remarks: v.remarks,
            photos: visitPhotos(v.photos),
            locationFlag: v.locationFlag,
            distanceFromFarmM: v.distanceFromFarmM,
          }
        : null,
  };
}

// ── Distributor visit requests to seniors ───────────────────────────────────
export const seniorInclude = {
  requester: { select: distributorRefSelect },
  recipient: { select: distributorRefSelect },
  purpose: { select: { id: true, name: true } },
} satisfies Prisma.SeniorVisitRequestInclude;
export type SeniorRow = Prisma.SeniorVisitRequestGetPayload<{ include: typeof seniorInclude }>;

export async function seniorRequestDtos(rows: SeniorRow[]) {
  const villages = await villageRefs(rows.map((r) => r.villageId));
  return rows.map((r) => {
    const v = villages.get(r.villageId);
    return {
      id: r.id,
      requester: distributorRef(r.requester),
      recipient: distributorRef(r.recipient),
      purpose: r.purpose,
      preferredDate: dayOf(r.preferredDate),
      village: v ? { id: v.id, name: v.name, path: v.path } : { id: r.villageId, name: '', path: '' },
      status: r.status,
      plannedVisitDate: ndayOf(r.plannedVisitDate),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
}

/** Status changes from the stored timestamps, oldest first. */
export function seniorHistory(r: {
  createdAt: Date;
  acceptedAt: Date | null;
  rejectedAt: Date | null;
  completedAt: Date | null;
  cancelledAt: Date | null;
}) {
  const h: { status: SeniorVisitStatus; at: Date }[] = [{ status: 'PENDING', at: r.createdAt }];
  if (r.acceptedAt) h.push({ status: 'ACCEPTED', at: r.acceptedAt });
  if (r.rejectedAt) h.push({ status: 'REJECTED', at: r.rejectedAt });
  if (r.completedAt) h.push({ status: 'COMPLETED', at: r.completedAt });
  if (r.cancelledAt) h.push({ status: 'CANCELLED', at: r.cancelledAt });
  return h.sort((a, b) => a.at.getTime() - b.at.getTime());
}

export async function seniorRequestDetail(r: SeniorRow) {
  const [base] = await seniorRequestDtos([r]);
  return {
    ...base!,
    description: r.description,
    rejectReason: r.rejectReason,
    completionRemarks: r.completionRemarks,
    history: seniorHistory(r),
  };
}
