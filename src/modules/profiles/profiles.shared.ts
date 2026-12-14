import { z } from 'zod';
import type { Prisma, ProfileStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import type { EndReason } from '../app-auth/app-auth.sessions';
import { BadRequestError, ConflictError, ForbiddenError } from '../../shared/errors/AppError';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

/**
 * Rules shared by the Officer, Distributor and Farmer profiles (SCT). They read the RBAC users and
 * roles but never write to them: linking a profile needs the user to hold the matching role already.
 */

export type ProfileKind = 'officer' | 'distributor' | 'farmer';

/** RBAC role code a linked user must hold, per profile kind. Created as data by the SCT seeder. */
export const PROFILE_ROLE: Record<ProfileKind, string> = { officer: 'OFFICER', distributor: 'DISTRIBUTOR', farmer: 'FARMER' };
const KIND_LABEL: Record<ProfileKind, string> = { officer: 'Officer', distributor: 'Distributor', farmer: 'Farmer' };

// ── Validation pieces ────────────────────────────────────────────────────────
export const mobileSchema = z
  .string()
  .trim()
  .transform((v) => v.replace(/^(\+91|0)/, '').replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number'));
export const personName = z.string().trim().min(2).max(100);
export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable()
    .optional();
export const optionalEmail = z
  .union([z.literal(''), z.email().max(255)])
  .transform((v) => (v ? v.toLowerCase() : null))
  .nullable()
  .optional();
export const statusSchema = z
  .strictObject({
    status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
    reason: z.string().trim().max(500).optional(),
    loginEnabled: z.boolean().optional(),
  })
  .refine((v) => v.status !== undefined || v.loginEnabled !== undefined, { message: 'Provide status or loginEnabled' });
export const linkUserSchema = z.strictObject({ userId: z.uuid('Invalid user id').nullable() });
export const areaIdsSchema = z
  .array(z.uuid('Invalid location id'))
  .min(1, 'Choose at least one area')
  .max(200)
  .transform((ids) => [...new Set(ids)]);

/** List query shared by the three kinds; each adds its own filters. */
export function profileListQuery<E extends z.ZodRawShape>(sortFields: readonly [string, ...string[]], extra: E) {
  const base = {
    status: z.enum(['PENDING', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'DEACTIVATED']).optional(),
    linked: booleanQuery.optional(),
    deleted: booleanQuery.optional(),
  };
  // `extra` may replace a base filter (distributors have their own status list).
  return listQuerySchema(sortFields as [string, ...string[]], 'createdAt', { ...base, ...extra } as Omit<typeof base, keyof E> & E);
}

export type StatusInput = z.infer<typeof statusSchema>;

// ── Codes ────────────────────────────────────────────────────────────────────
const SEQ: Record<ProfileKind, { seq: string; prefix: string }> = {
  officer: { seq: 'sct_officer_code_seq', prefix: 'OFF' },
  distributor: { seq: 'sct_distributor_code_seq', prefix: 'DST' },
  farmer: { seq: 'sct_farmer_code_seq', prefix: 'FRM' },
};

/** Next profile code (OFF-000001…). Sequences never repeat, even after a rollback. */
export async function nextCode(kind: ProfileKind, tx: Prisma.TransactionClient): Promise<string> {
  const { seq, prefix } = SEQ[kind];
  const [row] = await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT nextval('${seq}') AS n`);
  return `${prefix}-${String(row!.n).padStart(6, '0')}`;
}

// ── Mobile numbers (C-12, C-34) ──────────────────────────────────────────────
/**
 * One live profile of a kind per mobile. Officers are staff: their number may not be used by any
 * Farmer or Distributor, and the other way round. A Farmer and a Distributor may share a number:
 * that is one person holding both roles (D-05).
 */
export async function assertMobileFree(kind: ProfileKind, mobile: string, exceptId?: string) {
  const live = { mobile, deletedAt: null };
  const not = exceptId ? { NOT: { id: exceptId } } : {};
  const [officer, distributor, farmer] = await Promise.all([
    prisma.officerProfile.findFirst({ where: { ...live, ...(kind === 'officer' ? not : {}) }, select: { code: true } }),
    prisma.distributorProfile.findFirst({ where: { ...live, ...(kind === 'distributor' ? not : {}) }, select: { code: true } }),
    prisma.farmerProfile.findFirst({ where: { ...live, ...(kind === 'farmer' ? not : {}) }, select: { code: true } }),
  ]);
  const same = { officer, distributor, farmer }[kind];
  if (same) throw new ConflictError(`Mobile ${mobile} already belongs to ${KIND_LABEL[kind]} ${same.code}`);
  if (kind === 'officer' && (distributor || farmer)) {
    const other = distributor ? `Distributor ${distributor.code}` : `Farmer ${farmer!.code}`;
    throw new ConflictError(`Mobile ${mobile} already belongs to ${other}. An Officer needs a number of their own.`);
  }
  if (kind !== 'officer' && officer) {
    throw new ConflictError(`Mobile ${mobile} belongs to a staff account (Officer ${officer.code})`);
  }
}

// ── Link to an RBAC user ─────────────────────────────────────────────────────
/**
 * A profile may be linked to an existing RBAC user who already holds the matching role (assign it
 * in Users first). One live profile of a kind per user. An Officer's user holds no other profile;
 * a Farmer and a Distributor with the same mobile are one person, so they link to the same user.
 */
export async function assertUserLinkable(kind: ProfileKind, userId: string, mobile: string, exceptId?: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { deletedAt: true, username: true, roles: { select: { role: { select: { code: true, deletedAt: true } } } } },
  });
  if (!user || user.deletedAt) throw new BadRequestError('User not found');
  const roleCode = PROFILE_ROLE[kind];
  if (!user.roles.some((r) => r.role.code === roleCode && !r.role.deletedAt)) {
    throw new BadRequestError(`User ${user.username} does not hold the ${roleCode} role. Assign it in Users first.`);
  }
  const not = exceptId ? { NOT: { id: exceptId } } : {};
  const live = { userId, deletedAt: null };
  const [officer, distributor, farmer] = await Promise.all([
    prisma.officerProfile.findFirst({ where: { ...live, ...(kind === 'officer' ? not : {}) }, select: { code: true, mobile: true } }),
    prisma.distributorProfile.findFirst({
      where: { ...live, ...(kind === 'distributor' ? not : {}) },
      select: { code: true, mobile: true },
    }),
    prisma.farmerProfile.findFirst({ where: { ...live, ...(kind === 'farmer' ? not : {}) }, select: { code: true, mobile: true } }),
  ]);
  const same = { officer, distributor, farmer }[kind];
  if (same) throw new ConflictError(`User ${user.username} is already linked to ${KIND_LABEL[kind]} ${same.code}`);
  if (kind === 'officer' && (distributor || farmer)) {
    throw new ConflictError(
      `User ${user.username} is linked to a ${distributor ? 'Distributor' : 'Farmer'} profile. Officers are staff accounts.`,
    );
  }
  if (kind !== 'officer' && officer) throw new ConflictError(`User ${user.username} is an Officer (${officer.code})`);
  const partner = kind === 'farmer' ? distributor : kind === 'distributor' ? farmer : null;
  if (partner && partner.mobile !== mobile) {
    throw new ConflictError(
      `User ${user.username} is linked to ${partner.code} with another mobile. One person keeps one mobile for both roles.`,
    );
  }
}

/** Farmer and Distributor with one mobile are one person: if the other one is linked, it must be to the same user. */
export async function assertSamePersonLink(kind: 'farmer' | 'distributor', mobile: string, userId: string | null) {
  if (!userId) return;
  const where = { mobile, deletedAt: null, userId: { not: null }, NOT: { userId } };
  const other =
    kind === 'farmer'
      ? await prisma.distributorProfile.findFirst({ where, select: { code: true } })
      : await prisma.farmerProfile.findFirst({ where, select: { code: true } });
  if (other) throw new ConflictError(`Mobile ${mobile} is also ${other.code}, linked to a different user. Link both to the same user.`);
}

/** Users holding the role of `kind` with no live profile of that kind yet: candidates for linking. */
export async function linkableUsers(kind: ProfileKind, search?: string) {
  const taken = await (kind === 'officer'
    ? prisma.officerProfile.findMany({ where: { deletedAt: null, userId: { not: null } }, select: { userId: true } })
    : kind === 'distributor'
      ? prisma.distributorProfile.findMany({ where: { deletedAt: null, userId: { not: null } }, select: { userId: true } })
      : prisma.farmerProfile.findMany({ where: { deletedAt: null, userId: { not: null } }, select: { userId: true } }));
  const users = await prisma.user.findMany({
    where: {
      deletedAt: null,
      id: { notIn: taken.map((t) => t.userId!) },
      roles: { some: { role: { code: PROFILE_ROLE[kind], deletedAt: null } } },
      ...(search
        ? {
            OR: ['username', 'email', 'firstName', 'lastName'].map((f) => ({ [f]: { contains: search, mode: 'insensitive' as const } })),
          }
        : {}),
    },
    select: { id: true, username: true, email: true, firstName: true, lastName: true },
    orderBy: { username: 'asc' },
    take: 50,
  });
  return users.map((u) => ({ id: u.id, username: u.username, email: u.email, name: [u.firstName, u.lastName].filter(Boolean).join(' ') }));
}

// ── Locations ────────────────────────────────────────────────────────────────
/** The location and all its ancestors (village → taluka → district → …). */
export async function selfAndAncestors(locationId: string, db: Prisma.TransactionClient = prisma): Promise<string[]> {
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id FROM sct_locations WHERE id = ${locationId}::uuid
      UNION ALL
      SELECT l.id, l.parent_id FROM sct_locations l JOIN up ON l.id = up.parent_id
    )
    SELECT id FROM up`;
  return rows.map((r) => r.id);
}

/** The location and everything below it. */
export async function selfAndDescendants(locationId: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE down AS (
      SELECT id FROM sct_locations WHERE id = ${locationId}::uuid
      UNION ALL
      SELECT l.id FROM sct_locations l JOIN down ON l.parent_id = down.id WHERE l.deleted_at IS NULL
    )
    SELECT id FROM down`;
  return rows.map((r) => r.id);
}

/** Every id must be a live, active location of `level`. */
export async function assertAreas(ids: string[], level: string, label: string) {
  const rows = await prisma.location.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, level: true, isActive: true, deletedAt: true },
  });
  for (const id of ids) {
    const l = rows.find((r) => r.id === id);
    if (!l || l.deletedAt) throw new BadRequestError('Area not found');
    if (!l.isActive) throw new BadRequestError(`${l.name} is inactive`);
    if (l.level !== level)
      throw new BadRequestError(`${label} areas must be ${level.toLowerCase()}s; ${l.name} is a ${l.level.toLowerCase()}`);
  }
}

// ── Status lifecycle ─────────────────────────────────────────────────────────
type Transition = { to: ProfileStatus; permission: string; reason?: boolean };

/**
 * Allowed status changes. Farmers and Officers: ACTIVE ↔ SUSPENDED. Distributors also go
 * PENDING → ACTIVE (approve) or REJECTED (reject, with reason), and REJECTED → PENDING (resubmit).
 */
export function transition(kind: ProfileKind, from: ProfileStatus, to: ProfileStatus): Transition {
  const edit = `${kind}s:edit`;
  // Distributors have their own Account Status (distributors.service). Officers leave DEACTIVATED only by reactivation.
  const table: Partial<Record<ProfileStatus, Transition[]>> = {
    ACTIVE: [{ to: 'SUSPENDED', permission: edit, reason: true }],
    SUSPENDED: [{ to: 'ACTIVE', permission: edit }],
    ...(kind === 'officer' ? { DEACTIVATED: [{ to: 'ACTIVE' as ProfileStatus, permission: edit, reason: true }] } : {}),
  };
  const t = table[from]?.find((x) => x.to === to);
  if (!t) throw new BadRequestError(`A ${KIND_LABEL[kind]} cannot go from ${from} to ${to}`);
  return t;
}

export function assertTransition(access: AccessContext, kind: ProfileKind, from: ProfileStatus, input: StatusInput) {
  if (!input.status || input.status === from) return null;
  const t = transition(kind, from, input.status);
  if (!access.can(t.permission)) throw new ForbiddenError(`Missing permission: ${t.permission}`);
  if (t.reason && !input.reason) throw new BadRequestError('Give a reason');
  return t;
}

// ── Display helpers ──────────────────────────────────────────────────────────
/** Username and name of linked RBAC users, for lists (read only). */
export async function linkedUsers(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Map<string, { id: string; username: string; name: string }>();
  const users = await prisma.user.findMany({
    where: { id: { in: wanted } },
    select: { id: true, username: true, firstName: true, lastName: true },
  });
  return new Map(users.map((u) => [u.id, { id: u.id, username: u.username, name: [u.firstName, u.lastName].filter(Boolean).join(' ') }]));
}

export const searchWhere = (search: string | undefined, fields: string[]) =>
  search
    ? {
        OR: [
          ...fields.map((f) => ({ [f]: { contains: search, mode: 'insensitive' } })),
          { code: { contains: search, mode: 'insensitive' } },
        ],
      }
    : {};

/** Is the location one of `areaIds`, or inside one of them? */
export async function isWithin(locationId: string, areaIds: string[], db: Prisma.TransactionClient = prisma) {
  if (!areaIds.length) return false;
  const up = await selfAndAncestors(locationId, db);
  return up.some((id) => areaIds.includes(id));
}

/** Names of the locations that are not inside any of `areaIds`. */
export async function outside(locationIds: string[], areaIds: string[]) {
  const out: string[] = [];
  for (const id of locationIds) if (!(await isWithin(id, areaIds))) out.push(id);
  if (!out.length) return [];
  const rows = await prisma.location.findMany({ where: { id: { in: out } }, select: { name: true } });
  return rows.map((r) => r.name);
}

/**
 * Ends every session of a profile's user at once (suspend, deactivate, login off, mobile change): revokes the
 * refresh tokens, which the RBAC authenticate check requires for every request. Their next sign-in is not
 * blocked here (that needs the RBAC change listed as route C).
 * Mobile-app sessions also get their end reason (the A4 refresh message) and every push token of the user is
 * removed, so a phone whose session SCT ended stops receiving the user's notifications. The app registers its
 * token again after the next login.
 */
export async function endSessions(
  userId: string | null | undefined,
  tx: Prisma.TransactionClient = prisma,
  reason: Extract<EndReason, 'INACTIVE' | 'MOBILE_CHANGED'> = 'INACTIVE',
) {
  if (!userId) return 0;
  const now = new Date();
  const r = await tx.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });
  await tx.appSession.updateMany({ where: { userId, endedAt: null }, data: { endedAt: now, endReason: reason } });
  await tx.deviceToken.deleteMany({ where: { userId } });
  return r.count;
}

/** Today's date in India (YYYY-MM-DD), for "effective from" dates. */
export function todayIst(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}
