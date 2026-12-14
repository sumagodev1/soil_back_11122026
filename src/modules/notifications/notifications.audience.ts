import type { NotificationApp, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { selfAndAncestors, selfAndDescendants } from '../profiles/profiles.shared';
import type { Audience } from './notifications.validator';

/**
 * Turns an audience into recipients. Only active profiles count, and only those with an app login
 * (a linked, active user with login allowed) can receive a message: the rest are reported as "without login".
 */

async function within(locationIds: string[]) {
  const sets = await Promise.all(locationIds.map(selfAndDescendants));
  return [...new Set(sets.flat())];
}
async function overlapping(locationIds: string[]) {
  const sets = await Promise.all(locationIds.flatMap((id) => [selfAndDescendants(id), selfAndAncestors(id)]));
  return [...new Set(sets.flat())];
}

/** The profile filter of an audience (live, ACTIVE profiles only). */
export async function profileWhere(app: 'FARMER' | 'DISTRIBUTOR' | 'OFFICER', a: Audience) {
  const selected = a.mode === 'SELECTED' ? { id: { in: a.profileIds } } : {};
  const loc = a.mode === 'FILTERED' && a.locationIds.length ? a.locationIds : null;
  if (app === 'FARMER') {
    const crops = a.mode === 'FILTERED' && a.cropIds?.length ? a.cropIds : null;
    return {
      deletedAt: null,
      status: 'ACTIVE',
      ...selected,
      ...(loc ? { villageId: { in: await within(loc) } } : {}),
      // Step 16: farmers growing one of the crops (an ACTIVE live plantation).
      ...(crops ? { plantations: { some: { cropId: { in: crops }, status: 'ACTIVE', deletedAt: null } } } : {}),
    } satisfies Prisma.FarmerProfileWhereInput;
  }
  if (app === 'DISTRIBUTOR') {
    // Only distributors whose account is active (Profile Verification is checked once step 12 lets them submit it).
    return {
      deletedAt: null,
      accountStatus: 'ACTIVE',
      ...selected,
      ...(a.mode === 'FILTERED' && a.tierIds.length ? { tierId: { in: a.tierIds } } : {}),
      ...(loc ? { areas: { some: { locationId: { in: await overlapping(loc) } } } } : {}),
    } satisfies Prisma.DistributorProfileWhereInput;
  }
  return { deletedAt: null, status: 'ACTIVE', ...selected } satisfies Prisma.OfficerProfileWhereInput;
}

/** Profiles hold a user id (the user table belongs to RBAC): keep active, undeleted users only. */
async function liveUsers(candidates: string[], db: Prisma.TransactionClient) {
  const userIds: string[] = [];
  for (let i = 0; i < candidates.length; i += 5000) {
    const live = await db.user.findMany({
      where: { id: { in: candidates.slice(i, i + 5000) }, isActive: true, deletedAt: null },
      select: { id: true },
    });
    userIds.push(...live.map((u) => u.id));
  }
  return userIds;
}

/**
 * The profiles an audience matches (meetings snapshot their audience, step 16): every live ACTIVE profile
 * (`profileIds`, `matched`), and the users of those with an app login (`userIds`, `reachable`).
 */
export async function resolveAudienceProfiles(
  app: 'FARMER' | 'DISTRIBUTOR' | 'OFFICER',
  a: Audience,
  db: Prisma.TransactionClient = prisma,
) {
  const where = await profileWhere(app, a);
  const select = { id: true, userId: true, loginEnabled: true } as const;
  const rows: { id: string; userId: string | null; loginEnabled: boolean }[] =
    app === 'FARMER'
      ? await db.farmerProfile.findMany({ where: where as Prisma.FarmerProfileWhereInput, select })
      : app === 'DISTRIBUTOR'
        ? await db.distributorProfile.findMany({ where: where as Prisma.DistributorProfileWhereInput, select })
        : await db.officerProfile.findMany({ where: where as Prisma.OfficerProfileWhereInput, select });
  const candidates = [...new Set(rows.filter((r) => r.loginEnabled && r.userId).map((r) => r.userId!))];
  const userIds = await liveUsers(candidates, db);
  return {
    profileIds: rows.map((r) => r.id),
    matched: rows.length,
    reachable: userIds.length,
    withoutLogin: rows.length - userIds.length,
    userIds,
  };
}

export async function resolveAudience(app: NotificationApp, a: Audience) {
  // The Admin Panel inbox has no campaign audience (the validators refuse app ADMIN).
  if (app === 'ADMIN') return { userIds: [] as string[], matched: 0, reachable: 0, withoutLogin: 0 };
  const where = await profileWhere(app, a);
  let total: number;
  let rows: { userId: string | null }[];
  if (app === 'FARMER') {
    const w = where as Prisma.FarmerProfileWhereInput;
    total = await prisma.farmerProfile.count({ where: w });
    rows = await prisma.farmerProfile.findMany({ where: { ...w, loginEnabled: true, userId: { not: null } }, select: { userId: true } });
  } else if (app === 'DISTRIBUTOR') {
    const w = where as Prisma.DistributorProfileWhereInput;
    total = await prisma.distributorProfile.count({ where: w });
    rows = await prisma.distributorProfile.findMany({
      where: { ...w, loginEnabled: true, userId: { not: null } },
      select: { userId: true },
    });
  } else {
    const w = where as Prisma.OfficerProfileWhereInput;
    total = await prisma.officerProfile.count({ where: w });
    rows = await prisma.officerProfile.findMany({ where: { ...w, loginEnabled: true, userId: { not: null } }, select: { userId: true } });
  }
  const userIds = await liveUsers([...new Set(rows.map((r) => r.userId!))], prisma);
  return { userIds, matched: total, reachable: userIds.length, withoutLogin: total - userIds.length };
}
