import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { NotFoundError } from '../../shared/errors/AppError';
import { officerScope, officerVisitDtos, officerVisitInclude } from '../officer-visits/officer-visits.shared';
import { distributorScope, farmerRequestDtos, farmVisitDtos, requestInclude, visitInclude } from './farm-visits.shared';

/**
 * GET /farmers/:id/visits (farmers:view +OWN): the farmer record's Visits tab. A part is null when the caller lacks its
 * list permission; each part applies its own OWN scope and holds the newest 100.
 */
const PART_LIMIT = 100;

export async function farmerVisitsTab(access: AccessContext, farmerId: string) {
  const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, deletedAt: null }, select: { createdById: true } });
  if (!f) throw new NotFoundError('Farmer');
  assertOwnership(access, 'farmers:view', f.createdById);
  const canFarm = !!access.scopeOf('farm_visits:list');
  const canOfficer = !!access.scopeOf('officer_visits:list');
  const dScope = canFarm ? distributorScope(access, 'farm_visits:list') : undefined;
  const oScope = canOfficer ? officerScope(access, 'officer_visits:list') : undefined;
  const [requests, distributorVisits, officerVisits] = await Promise.all([
    canFarm
      ? prisma.farmVisitRequest.findMany({
          where: { farmerId, ...(dScope ? { distributor: dScope } : {}) },
          include: requestInclude,
          orderBy: [{ visitDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
          take: PART_LIMIT,
        })
      : null,
    canFarm
      ? prisma.distributorFarmVisit.findMany({
          where: { farmerId, ...(dScope ? { distributor: dScope } : {}) },
          include: visitInclude,
          orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
          take: PART_LIMIT,
        })
      : null,
    canOfficer
      ? prisma.officerVisit.findMany({
          where: { farmerId, ...(oScope ? { officer: oScope } : {}) },
          include: officerVisitInclude,
          orderBy: [{ visitedAt: 'desc' }, { id: 'asc' }],
          take: PART_LIMIT,
        })
      : null,
  ]);
  return {
    requests: requests ? await farmerRequestDtos(requests) : null,
    distributorVisits: distributorVisits ? await farmVisitDtos(distributorVisits) : null,
    officerVisits: officerVisits ? await officerVisitDtos(officerVisits) : null,
  };
}
