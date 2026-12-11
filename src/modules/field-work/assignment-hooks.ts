import type { FarmerAssignmentKind, FarmerAssignmentSource, Prisma, TaskActorKind } from '@prisma/client';
import { distributorUsers, fullName, notifyEach, officerUsers } from './field.shared';
import { dayLabel, dayOf, farmerUsers } from './visits.shared';

/**
 * Step 18b side effects of farmer assignment changes (called by farmers.shared `recordAssignments`, inside the
 * caller's transaction) and of officer deactivation / enquiry closing:
 *  - Distributor changed (Open Point C5, Farmer PRD): the farmer's Scheduled visit request is cancelled; the farmer and
 *    the old Distributor (no deep link: it loses access) are notified. The farmer schedules again.
 *  - Officer changed: the farmer's open assigned visits are cancelled (SYSTEM); the old officer is notified, except
 *    when the officer is being deactivated.
 */
export const DISTRIBUTOR_CHANGED = 'Distributor changed';
export const FARMER_MOVED = 'Farmer moved to another Officer';
export const OFFICER_DEACTIVATED = 'Officer deactivated';
export const ENQUIRY_CLOSED = 'Enquiry closed';

type Change = { farmerId: string; kind: FarmerAssignmentKind; fromId: string | null; toId: string | null };

export async function onAssignmentsChanged(tx: Prisma.TransactionClient, rows: Change[], meta: { source: FarmerAssignmentSource }) {
  const distributorMoves = rows.filter((r) => r.kind === 'DISTRIBUTOR' && r.fromId !== r.toId && r.fromId);
  const officerMoves = rows.filter((r) => r.kind === 'OFFICER' && r.fromId !== r.toId && r.fromId);
  if (distributorMoves.length) await cancelScheduledVisits(tx, distributorMoves);
  for (const r of officerMoves) {
    const open = await tx.assignedVisit.findMany({
      where: { farmerId: r.farmerId, officerId: r.fromId!, status: { in: ['ASSIGNED', 'NOT_COMPLETED'] } },
      select: { id: true },
    });
    await cancelAssignedVisits(
      tx,
      open.map((v) => v.id),
      { kind: 'SYSTEM', id: null, reason: FARMER_MOVED },
      meta.source !== 'OFFICER_DEACTIVATION',
    );
  }
}

async function cancelScheduledVisits(tx: Prisma.TransactionClient, moves: Change[]) {
  const farmerIds = [...new Set(moves.map((m) => m.farmerId))];
  const requests = await tx.farmVisitRequest.findMany({
    where: { farmerId: { in: farmerIds }, status: 'SCHEDULED' },
    select: {
      id: true,
      farmerId: true,
      distributorId: true,
      visitDate: true,
      farmer: { select: { firstName: true, lastName: true, village: { select: { name: true } } } },
    },
  });
  if (!requests.length) return;
  const now = new Date();
  await tx.farmVisitRequest.updateMany({
    where: { id: { in: requests.map((r) => r.id) }, status: 'SCHEDULED' },
    data: { status: 'CANCELLED', cancelledAt: now, cancelSource: 'DISTRIBUTOR_CHANGE', cancelReason: DISTRIBUTOR_CHANGED },
  });
  const [farmers, distributors] = await Promise.all([
    farmerUsers(
      tx,
      requests.map((r) => r.farmerId),
    ),
    distributorUsers(
      tx,
      requests.map((r) => r.distributorId),
    ),
  ]);
  await notifyEach(
    tx,
    'FARM_VISIT_CANCELLED_DISTRIBUTOR_CHANGE',
    requests
      .filter((r) => farmers.has(r.farmerId))
      .map((r) => ({
        userId: farmers.get(r.farmerId)!,
        vars: { visitDate: dayLabel(dayOf(r.visitDate)) },
        deepLink: { screen: 'FARM_VISIT_DETAILS', params: { visitId: r.id } },
      })),
  );
  await notifyEach(
    tx,
    'FARMER_VISIT_CANCELLED',
    requests
      .filter((r) => distributors.has(r.distributorId))
      .map((r) => ({
        userId: distributors.get(r.distributorId)!,
        vars: { farmerName: fullName(r.farmer), village: r.farmer.village.name, date: dayLabel(dayOf(r.visitDate)) },
        deepLink: null,
      })),
  );
}

/**
 * Cancels open (ASSIGNED / NOT_COMPLETED) assigned visits by id; notifies their officers when `notifyOfficer`.
 * Returns the ids that were cancelled.
 */
export async function cancelAssignedVisits(
  tx: Prisma.TransactionClient,
  ids: string[],
  by: { kind: TaskActorKind; id: string | null; reason: string | null },
  notifyOfficer: boolean,
) {
  if (!ids.length) return [];
  const rows = await tx.assignedVisit.findMany({
    where: { id: { in: ids }, status: { in: ['ASSIGNED', 'NOT_COMPLETED'] } },
    select: {
      id: true,
      officerId: true,
      dueDate: true,
      farmer: { select: { firstName: true, lastName: true } },
      enquiry: { select: { personName: true } },
    },
  });
  if (!rows.length) return [];
  await tx.assignedVisit.updateMany({
    where: { id: { in: rows.map((r) => r.id) }, status: { in: ['ASSIGNED', 'NOT_COMPLETED'] } },
    data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledByKind: by.kind, cancelledById: by.id, cancelReason: by.reason },
  });
  if (notifyOfficer) {
    const users = await officerUsers(
      tx,
      rows.map((r) => r.officerId),
    );
    await notifyEach(
      tx,
      'ASSIGNED_VISIT_CANCELLED',
      rows
        .filter((r) => users.has(r.officerId))
        .map((r) => ({
          userId: users.get(r.officerId)!,
          vars: {
            targetName: r.farmer ? fullName(r.farmer) : (r.enquiry?.personName ?? ''),
            dueDate: dayLabel(dayOf(r.dueDate)),
            reason: by.reason ?? '',
          },
          deepLink: { screen: 'ASSIGNED_VISIT_DETAILS', params: { assignedVisitId: r.id } },
        })),
    );
  }
  return rows.map((r) => r.id);
}

/** Officer deactivation: open assigned visits to the officer's enquiries are cancelled (no notification). */
export async function cancelEnquiryVisitsOfOfficer(tx: Prisma.TransactionClient, officerId: string) {
  const open = await tx.assignedVisit.findMany({
    where: { officerId, targetType: 'ENQUIRY', status: { in: ['ASSIGNED', 'NOT_COMPLETED'] } },
    select: { id: true },
  });
  return cancelAssignedVisits(
    tx,
    open.map((v) => v.id),
    { kind: 'SYSTEM', id: null, reason: OFFICER_DEACTIVATED },
    false,
  );
}
