import { randomUUID } from 'node:crypto';
import type { FarmerAssignmentKind, FarmerAssignmentSource, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { registerFileAccess } from '../files/files.service';
import { notify } from '../notifications/notifications.engine';
import { getSetting } from '../settings/settings.service';
import { todayIst } from '../profiles/profiles.shared';
import { onAssignmentsChanged } from '../field-work/assignment-hooks';

/** Pieces shared by the farmer record, the Farmer Management endpoints (step 13) and officer deactivation. */
export const ENTITY = 'farmer';
/** Private notes are audited under their own entity type, so they never appear in the farmer's timeline. */
export const NOTE_ENTITY = 'farmer_note';
/** Files attached to a farmer document: refType farmer_document, refId = the farmer id. */
export const DOCUMENT_FILE_REF = 'farmer_document';

export const FarmerAudit = {
  CREATED: 'FARMER_CREATED',
  UPDATED: 'FARMER_UPDATED',
  STATUS_CHANGED: 'FARMER_STATUS_CHANGED',
  USER_LINKED: 'FARMER_USER_LINKED',
  DELETED: 'FARMER_DELETED',
  RESTORED: 'FARMER_RESTORED',
  REASSIGNED: 'FARMER_REASSIGNED',
  EXPORTED: 'FARMER_EXPORTED',
  VIDEO_ADDED: 'FARMER_VIDEO_ADDED',
  VIDEO_UPDATED: 'FARMER_VIDEO_UPDATED',
  VIDEO_REMOVED: 'FARMER_VIDEO_REMOVED',
  DOCUMENTS_ADDED: 'FARMER_DOCUMENTS_ADDED',
  NOTE_ADDED: 'FARMER_NOTE_ADDED',
  NOTE_EDITED: 'FARMER_NOTE_EDITED',
} as const;

export type Person = { id: string; name: string };

export const fullName = (p: { firstName: string; lastName: string | null }) => [p.firstName, p.lastName].filter(Boolean).join(' ');

/**
 * The Farmer App sends one `farmerName` (F1.3 registration, F2.2 Edit Profile): the first word is the first name,
 * the rest (if any) the last name. Whitespace is trimmed and collapsed, so fullName() gives the typed name back.
 */
export function splitFarmerName(name: string): { firstName: string; lastName: string | null } {
  const clean = name.trim().replace(/\s+/g, ' ');
  const cut = clean.indexOf(' ');
  return cut < 0 ? { firstName: clean, lastName: null } : { firstName: clean.slice(0, cut), lastName: clean.slice(cut + 1) };
}

/** The live (not deleted) farmer, or 404. */
export async function findLive(id: string) {
  const f = await prisma.farmerProfile.findUnique({ where: { id } });
  if (!f || f.deletedAt) throw new NotFoundError('Farmer');
  return f;
}

/** Names of RBAC users (actors, authors), read only. */
export async function people(ids: (string | null | undefined)[]): Promise<Map<string, Person>> {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: wanted } },
    select: { id: true, username: true, firstName: true, lastName: true },
  });
  return new Map(users.map((u) => [u.id, { id: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username }]));
}
export const personOf = (map: Map<string, Person>, id: string | null | undefined) => (id ? (map.get(id) ?? null) : null);

// ── Dates (India) ────────────────────────────────────────────────────────────
/** Start of a calendar day in India (YYYY-MM-DD) as an instant. */
export const istDayStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
/** The calendar day in India of an instant. */
export const istDay = (at: Date) => todayIst(at);
/** The day after `day` (YYYY-MM-DD). */
export function nextDay(day: string) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Farmers registered at or after this instant are "New" (setting farmer.newBadgeDays); null when the setting is 0 (never). */
export async function newSince(now = new Date()): Promise<Date | null> {
  const days = await getSetting<number>('farmer.newBadgeDays');
  return days > 0 ? new Date(now.getTime() - days * 86_400_000) : null;
}
export const isNewAt = (createdAt: Date, since: Date | null) => !!since && createdAt.getTime() >= since.getTime();

// ── Locations ────────────────────────────────────────────────────────────────
/** "Village, Taluka, District, State" for many villages in one query. */
export async function villagePaths(villageIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(villageIds)];
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = await prisma.$queryRaw<{ start: string; name: string; depth: number }[]>`
    WITH RECURSIVE up AS (
      SELECT id AS start, id, parent_id, name, 0 AS depth FROM sct_locations WHERE id = ANY(${ids}::uuid[])
      UNION ALL
      SELECT up.start, l.id, l.parent_id, l.name, up.depth + 1 FROM sct_locations l JOIN up ON l.id = up.parent_id
    )
    SELECT start::text AS start, name, depth FROM up ORDER BY start, depth`;
  for (const r of rows) out.set(r.start, out.has(r.start) ? `${out.get(r.start)}, ${r.name}` : r.name);
  return out;
}

// ── Locking ─────────────────────────────────────────────────────────────────
// Lock order everywhere (farmer create / edit / reassign / bulk assign, officer deactivation): Officer rows,
// then Distributor rows, then farmer rows (several of one kind in id order). One order means no deadlock.

/**
 * Locks the farmer row for the rest of the transaction. 409 when the caller's copy (`expectedUpdatedAt`) is
 * older, or when the row changed since it was read (`seen`). `message` replaces both 409 messages.
 */
export async function lockFarmer(tx: Prisma.TransactionClient, id: string, seen: Date, expectedUpdatedAt?: string, message?: string) {
  await tx.$queryRaw`SELECT id FROM sct_farmer_profiles WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.farmerProfile.findUniqueOrThrow({ where: { id } });
  if (row.deletedAt) throw new NotFoundError('Farmer');
  if (expectedUpdatedAt && row.updatedAt.getTime() !== new Date(expectedUpdatedAt).getTime())
    throw new ConflictError(message ?? 'This farmer changed since you opened it. Reload it and check the changes first.');
  if (row.updatedAt.getTime() !== seen.getTime())
    throw new ConflictError(message ?? 'This farmer changed while the action ran. Reload it and try again.');
  return row;
}

/**
 * Locks the Officer / Distributor a farmer is being given (FOR SHARE) until the transaction ends, so an officer
 * deactivation or a distributor status change either finished before (and the re-check inside the transaction
 * sees it) or waits until this assignment is committed (and then moves / sees the farmer).
 */
export async function lockAssignees(tx: Prisma.TransactionClient, to: { officerId?: string | null; distributorId?: string | null }) {
  if (to.officerId) await tx.$queryRaw`SELECT id FROM sct_officer_profiles WHERE id = ${to.officerId}::uuid FOR SHARE`;
  if (to.distributorId) await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ${to.distributorId}::uuid FOR SHARE`;
}

// ── Assignment history ───────────────────────────────────────────────────────
export interface AssignmentChange {
  kind: FarmerAssignmentKind;
  fromId: string | null;
  toId: string | null;
}

/** Officer / Distributor changes between two states of a farmer (only the ones that differ). */
export function assignmentChanges(
  before: { officerId: string | null; distributorId: string | null },
  after: { officerId?: string | null; distributorId?: string | null },
): AssignmentChange[] {
  const out: AssignmentChange[] = [];
  if (after.officerId !== undefined && after.officerId !== before.officerId)
    out.push({ kind: 'OFFICER', fromId: before.officerId, toId: after.officerId });
  if (after.distributorId !== undefined && after.distributorId !== before.distributorId)
    out.push({ kind: 'DISTRIBUTOR', fromId: before.distributorId, toId: after.distributorId });
  return out;
}

/** Writes immutable history rows (sct_farmer_assignments), one per change. */
export async function recordAssignments(
  tx: Prisma.TransactionClient,
  rows: (AssignmentChange & { farmerId: string })[],
  meta: { source: FarmerAssignmentSource; reason?: string | null; batchId?: string | null; changedById: string | null },
) {
  if (!rows.length) return 0;
  const r = await tx.farmerAssignment.createMany({
    data: rows.map((c) => ({
      farmerId: c.farmerId,
      kind: c.kind,
      fromId: c.fromId,
      toId: c.toId,
      source: meta.source,
      reason: meta.reason ?? null,
      batchId: meta.batchId ?? null,
      changedById: meta.changedById,
    })),
  });
  // Step 18b: a Distributor change cancels the farmer's Scheduled visit; an Officer change cancels open assigned visits.
  await onAssignmentsChanged(tx, rows, meta);
  return r.count;
}

/**
 * Officer deactivation (A05): locks the live farmers of the officer (FOR UPDATE, id order) and returns their
 * ids. Call inside the deactivation transaction after locking the officer rows; then move exactly these ids.
 */
export async function lockOfficerFarmers(tx: Prisma.TransactionClient, officerId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id::text AS id FROM sct_farmer_profiles WHERE officer_id = ${officerId}::uuid AND deleted_at IS NULL ORDER BY id FOR UPDATE`;
  return rows.map((r) => r.id);
}

/**
 * Officer deactivation (A05): one OFFICER_DEACTIVATION history row per moved farmer (the ids from
 * lockOfficerFarmers), sharing one batch id.
 */
export async function recordOfficerDeactivation(
  tx: Prisma.TransactionClient,
  farmerIds: string[],
  officerId: string,
  replacementId: string,
  reason: string,
  changedById: string,
) {
  return recordAssignments(
    tx,
    farmerIds.map((farmerId) => ({ farmerId, kind: 'OFFICER' as const, fromId: officerId, toId: replacementId })),
    { source: 'OFFICER_DEACTIVATION', reason, batchId: randomUUID(), changedById },
  );
}

/**
 * "New farmer" notification to the Officer / Distributor a farmer was just assigned to, when that profile has
 * a linked user (Admin Panel §6.2). Deep link FARMER_DETAILS { farmerId }.
 */
export async function notifyNewFarmer(
  tx: Prisma.TransactionClient,
  farmer: { id: string; code: string; firstName: string; lastName: string | null; villageId: string },
  to: { officerId?: string | null; distributorId?: string | null },
) {
  if (!to.officerId && !to.distributorId) return 0;
  const [officer, distributor, village] = await Promise.all([
    to.officerId ? tx.officerProfile.findUnique({ where: { id: to.officerId }, select: { userId: true } }) : null,
    to.distributorId ? tx.distributorProfile.findUnique({ where: { id: to.distributorId }, select: { userId: true } }) : null,
    tx.location.findUnique({ where: { id: farmer.villageId }, select: { name: true } }),
  ]);
  const vars = { farmerName: fullName(farmer), farmerCode: farmer.code, village: village?.name ?? '' };
  const deepLink = { screen: 'FARMER_DETAILS', params: { farmerId: farmer.id } };
  let sent = 0;
  if (officer?.userId) sent += await notify({ template: 'NEW_FARMER_OFFICER', userIds: [officer.userId], vars, deepLink }, tx);
  if (distributor?.userId) sent += await notify({ template: 'NEW_FARMER_DISTRIBUTOR', userIds: [distributor.userId], vars, deepLink }, tx);
  return sent;
}

// ── File access ─────────────────────────────────────────────────────────────
/**
 * The farmer's photo (refType farmer) and documents (refType farmer_document, refId = farmer id) open for the
 * farmer's own user, Super Admin and the uploader (filesService.canOpen), and farmers:view within its data
 * scope (ALL, or OWN = farmers this user created). Never for a deleted farmer.
 */
async function mayOpenFarmerFile(access: AccessContext, farmerId: string) {
  const f = await prisma.farmerProfile.findFirst({ where: { id: farmerId, deletedAt: null }, select: { userId: true, createdById: true } });
  if (!f) return false;
  if (f.userId && f.userId === access.userId) return true;
  const scope = access.scopeOf('farmers:view');
  return scope === 'ALL' || (scope === 'OWN' && f.createdById === access.userId);
}
registerFileAccess(ENTITY, mayOpenFarmerFile);
registerFileAccess(DOCUMENT_FILE_REF, mayOpenFarmerFile);
