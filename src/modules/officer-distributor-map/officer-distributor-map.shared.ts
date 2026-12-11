import type { OfficerMappingSource, Prisma } from '@prisma/client';
import { auditService } from '../../shared/audit/audit.service';
import type { ClientInfo } from '../../utils/requestContext';
import { namesLabel, officerUsers, notifyEach } from '../field-work/field.shared';

/**
 * The one writer of the Officer–Distributor mapping's side effects (step 18a). The mapping itself is
 * `sct_distributor_profiles.officer_id`, written by the caller (mapping screen, distributor form, officer
 * deactivation); this records every change: a history row, an audit entry per distributor, and one "assigned" /
 * one "removed" notification per Officer per call (counts and names, never one per distributor).
 */
export const MappingAudit = { MAPPED: 'OFFICER_DISTRIBUTOR_MAPPED', UNMAPPED: 'OFFICER_DISTRIBUTOR_UNMAPPED' } as const;

export interface MappingChange {
  distributorId: string;
  fromOfficerId: string | null;
  toOfficerId: string | null;
}
export interface MappingContext {
  source: OfficerMappingSource;
  /** The admin user who made the change. */
  actorId: string | null;
  reason?: string | null;
  client?: ClientInfo;
}

/** Records the changes (no-ops skipped). Returns the number recorded. */
export async function applyMappingChanges(tx: Prisma.TransactionClient, changes: MappingChange[], ctx: MappingContext) {
  const real = changes.filter((c) => c.fromOfficerId !== c.toOfficerId);
  if (!real.length) return 0;
  const now = new Date();
  await tx.officerDistributorMapHistory.createMany({
    data: real.map((c) => ({
      distributorId: c.distributorId,
      action: c.fromOfficerId === null ? ('ASSIGNED' as const) : c.toOfficerId === null ? ('REMOVED' as const) : ('MOVED' as const),
      fromOfficerId: c.fromOfficerId,
      toOfficerId: c.toOfficerId,
      source: ctx.source,
      changedById: ctx.actorId,
      reason: ctx.reason?.slice(0, 300) ?? null,
      createdAt: now,
    })),
  });
  for (const c of real)
    await auditService.log(
      {
        actorId: ctx.actorId,
        action: c.toOfficerId ? MappingAudit.MAPPED : MappingAudit.UNMAPPED,
        entityType: 'distributor',
        entityId: c.distributorId,
        oldValues: { officerId: c.fromOfficerId },
        newValues: { officerId: c.toOfficerId, source: ctx.source, ...(ctx.reason ? { reason: ctx.reason } : {}) },
        client: ctx.client,
      },
      tx,
    );

  // Notifications: one per Officer per call.
  const distributors = await tx.distributorProfile.findMany({
    where: { id: { in: real.map((c) => c.distributorId) } },
    select: { id: true, businessName: true },
  });
  const nameOf = new Map(distributors.map((d) => [d.id, d.businessName]));
  const gained = new Map<string, string[]>();
  const lost = new Map<string, string[]>();
  for (const c of real) {
    if (c.toOfficerId) gained.set(c.toOfficerId, [...(gained.get(c.toOfficerId) ?? []), c.distributorId]);
    if (c.fromOfficerId) lost.set(c.fromOfficerId, [...(lost.get(c.fromOfficerId) ?? []), c.distributorId]);
  }
  const users = await officerUsers(tx, [...gained.keys(), ...lost.keys()]);
  const items = (m: Map<string, string[]>, linkOne: boolean) =>
    [...m.entries()]
      .filter(([officerId]) => users.has(officerId))
      .map(([officerId, ids]) => ({
        userId: users.get(officerId)!,
        vars: { count: String(ids.length), distributorNames: namesLabel(ids.map((id) => nameOf.get(id) ?? '')) },
        deepLink: linkOne && ids.length === 1 ? { screen: 'DISTRIBUTOR_ACTIVITY', params: { distributorId: ids[0]! } } : null,
      }));
  await notifyEach(tx, 'DISTRIBUTOR_ASSIGNED_OFFICER', items(gained, true));
  await notifyEach(tx, 'DISTRIBUTOR_REMOVED_OFFICER', items(lost, false));
  return real.length;
}

/** One change (distributor form). */
export const applyMappingChange = (tx: Prisma.TransactionClient, change: MappingChange, ctx: MappingContext) =>
  applyMappingChanges(tx, [change], ctx);
