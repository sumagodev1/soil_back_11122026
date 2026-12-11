import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { people, personOf } from '../farmers/farmers.shared';
import { registerFileAccess } from '../files/files.service';
import { officerRef, officerRefSelect } from '../officer-tasks/officer-tasks.shared';
import { dayOf, farmerRefs, farmerRefSelect, firstPhotoKey, ndayOf, photoCount, visitPhotos } from '../field-work/visits.shared';

/** Stored-file reference of Officer visit photos (StoredFile refType). */
export const OFFICER_VISIT_FILE_REF = 'officer_visit';
export const ENQUIRY_ENTITY = 'farmer_enquiry';
export const ASSIGNED_ENTITY = 'assigned_visit';
export const VISIT_ENTITY = 'officer_visit';
export const OfficerVisitAudit = {
  ASSIGNED_VISIT_CREATED: 'ASSIGNED_VISIT_CREATED',
  ASSIGNED_VISIT_CANCELLED: 'ASSIGNED_VISIT_CANCELLED',
  OFFICER_VISIT_REMARKS: 'OFFICER_VISIT_REMARKS',
  FARMER_ENQUIRY_CLOSED: 'FARMER_ENQUIRY_CLOSED',
} as const;

const scoped = (access: AccessContext, key: string, ownerId: string | null) => {
  const scope = access.scopeOf(key);
  return scope === 'ALL' || (scope === 'OWN' && ownerId === access.userId);
};
// The visit's officer, Super Admin, officer_visits:view (+OWN officer) or critical_farmers:view (+OWN farmer).
registerFileAccess(OFFICER_VISIT_FILE_REF, async (access, refId) => {
  const v = await prisma.officerVisit.findUnique({
    where: { id: refId },
    select: { officer: { select: { userId: true, createdById: true } }, farmer: { select: { createdById: true } } },
  });
  if (!v) return false;
  if (v.officer.userId === access.userId) return true;
  if (scoped(access, 'officer_visits:view', v.officer.createdById)) return true;
  return !!v.farmer && scoped(access, 'critical_farmers:view', v.farmer.createdById);
});

/** OWN filter of officer_visits on a relation to the officer. */
export function officerScope(access: AccessContext, key: string): Prisma.OfficerProfileWhereInput | undefined {
  return access.scopeOf(key) === 'ALL' ? undefined : { createdById: access.userId };
}

// ── Enquiry reference ───────────────────────────────────────────────────────
export const enquiryRefSelect = {
  id: true,
  personName: true,
  mobile: true,
  villageText: true,
  status: true,
  district: { select: { id: true, name: true } },
  taluka: { select: { id: true, name: true } },
} satisfies Prisma.FarmerEnquirySelect;
export type EnquiryRefRow = Prisma.FarmerEnquiryGetPayload<{ select: typeof enquiryRefSelect }>;
export const enquiryRef = (e: EnquiryRefRow) => ({
  id: e.id,
  personName: e.personName,
  mobile: e.mobile,
  village: e.villageText,
  areaPath: `${e.taluka.name}, ${e.district.name}`,
  status: e.status,
});

// ── Officer visits ──────────────────────────────────────────────────────────
export const officerVisitInclude = {
  officer: { select: { ...officerRefSelect, createdById: true } },
  farmer: { select: farmerRefSelect },
  enquiry: { select: enquiryRefSelect },
  purpose: { select: { id: true, name: true } },
} satisfies Prisma.OfficerVisitInclude;
export type OfficerVisitRow = Prisma.OfficerVisitGetPayload<{ include: typeof officerVisitInclude }>;

export async function officerVisitDtos(rows: OfficerVisitRow[]) {
  const ref = await farmerRefs(rows.map((r) => r.farmer));
  return rows.map((v) => ({
    id: v.id,
    visitedAt: v.visitedAt,
    officer: officerRef(v.officer),
    visitType: v.visitType,
    farmer: v.farmer ? ref(v.farmer) : null,
    enquiry: v.enquiry ? enquiryRef(v.enquiry) : null,
    assignedVisitId: v.assignedVisitId,
    purpose: v.purpose,
    criticalFollowUp: v.criticalFollowUp,
    locationFlag: v.locationFlag,
    distanceFromFarmM: v.distanceFromFarmM,
    photoCount: photoCount(v.photos),
    thumbnailKey: firstPhotoKey(v.photos),
    hasAdminRemarks: !!v.adminRemarks,
  }));
}

export async function officerVisitDetail(v: OfficerVisitRow) {
  const [[base], by] = await Promise.all([officerVisitDtos([v]), people([v.adminRemarksById])]);
  return {
    ...base!,
    activitiesPerformed: v.activities,
    visitOutcome: v.outcome,
    nextFollowUpDate: ndayOf(v.nextFollowUpDate),
    remarks: v.remarks,
    photos: visitPhotos(v.photos),
    location: { latitude: Number(v.latitude), longitude: Number(v.longitude), accuracyM: Number(v.accuracyM), address: v.address },
    farmLocation:
      v.farmLatitude !== null && v.farmLongitude !== null ? { latitude: Number(v.farmLatitude), longitude: Number(v.farmLongitude) } : null,
    mismatchThresholdM: v.mismatchThresholdM,
    adminRemarks: v.adminRemarks,
    adminRemarksBy: personOf(by, v.adminRemarksById),
    adminRemarksAt: v.adminRemarksAt,
    updatedAt: v.updatedAt,
  };
}

// ── Assigned visits ─────────────────────────────────────────────────────────
export const assignedInclude = {
  officer: { select: { ...officerRefSelect, createdById: true } },
  farmer: { select: farmerRefSelect },
  enquiry: { select: enquiryRefSelect },
} satisfies Prisma.AssignedVisitInclude;
export type AssignedRow = Prisma.AssignedVisitGetPayload<{ include: typeof assignedInclude }>;

export async function assignedVisitDtos(rows: AssignedRow[]) {
  const [ref, by] = await Promise.all([
    farmerRefs(rows.map((r) => r.farmer)),
    people(rows.flatMap((r) => [r.assignedById, r.cancelledByKind === 'ADMIN' ? r.cancelledById : null])),
  ]);
  return rows.map((a) => ({
    id: a.id,
    officer: officerRef(a.officer),
    targetType: a.targetType,
    farmer: a.farmer ? ref(a.farmer) : null,
    enquiry: a.enquiry ? enquiryRef(a.enquiry) : null,
    dueDate: dayOf(a.dueDate),
    instructions: a.instructions,
    status: a.status,
    assignedBy: personOf(by, a.assignedById),
    assignedAt: a.createdAt,
    completedAt: a.completedAt,
    completedVisitId: a.completedVisitId,
    notCompletedAt: a.notCompletedAt,
    cancelledAt: a.cancelledAt,
    cancelledBy: a.cancelledByKind === 'ADMIN' ? personOf(by, a.cancelledById) : null,
    cancelReason: a.cancelReason,
    updatedAt: a.updatedAt,
  }));
}
