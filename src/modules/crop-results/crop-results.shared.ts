import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { registerFileAccess } from '../files/files.service';
import { fullName } from '../field-work/field.shared';

/**
 * Pieces shared by the step 19 monitoring modules (crop results, dealer enquiries, ranking): the farmer's current
 * Officer / Distributor references (MonitoringOfficerRef / MonitoringDistributorRef), the plantation label and the
 * crop result file rule.
 */
export const CROP_RESULT_FILE_REF = 'crop_result';
export const CROP_RESULT_NOT_FOUND = 'Crop result not found.';

export const monitoringOfficerSelect = { id: true, code: true, firstName: true, lastName: true } satisfies Prisma.OfficerProfileSelect;
export const monitoringDistributorSelect = {
  id: true,
  code: true,
  businessName: true,
  ownerName: true,
  tier: { select: { id: true, name: true } },
} satisfies Prisma.DistributorProfileSelect;
type OfficerRow = Prisma.OfficerProfileGetPayload<{ select: typeof monitoringOfficerSelect }>;
type DistributorRow = Prisma.DistributorProfileGetPayload<{ select: typeof monitoringDistributorSelect }>;
/** MonitoringOfficerRef. */
export const monitoringOfficer = (o: OfficerRow | null | undefined) => (o ? { id: o.id, code: o.code, name: fullName(o) } : null);
/** MonitoringDistributorRef. */
export const monitoringDistributor = (d: DistributorRow | null | undefined) =>
  d ? { id: d.id, code: d.code, businessName: d.businessName, ownerName: d.ownerName, tier: d.tier } : null;

/** dd/mm/yyyy of a DATE column. */
export const ddmmyyyy = (d: Date) => {
  const iso = d.toISOString().slice(0, 10);
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
};
/** "Crop · Farm (dd/mm/yyyy)". */
export const plantationLabel = (cropName: string, farmName: string, plantationDate: Date) =>
  `${cropName} · ${farmName} (${ddmmyyyy(plantationDate)})`;

/** A crop result's photos: the farmer's linked user while not deleted by the farmer, Super Admin, crop_results:view (+OWN). */
export async function mayOpenCropResult(access: AccessContext, refId: string) {
  const r = await prisma.cropResult.findUnique({
    where: { id: refId },
    select: { deletedByFarmerAt: true, farmer: { select: { userId: true, createdById: true } } },
  });
  if (!r) return false;
  if (!r.deletedByFarmerAt && r.farmer.userId === access.userId) return true;
  const scope = access.scopeOf('crop_results:view');
  return scope === 'ALL' || (scope === 'OWN' && r.farmer.createdById === access.userId);
}
registerFileAccess(CROP_RESULT_FILE_REF, mayOpenCropResult);
