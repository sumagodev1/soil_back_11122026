import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { filesService } from '../files/files.service';
import {
  assertAreas,
  assertMobileFree,
  assertSamePersonLink,
  assertTransition,
  assertUserLinkable,
  endSessions,
  isWithin,
  linkableUsers,
  linkedUsers,
  nextCode,
  searchWhere,
  selfAndDescendants,
  todayIst,
  type StatusInput,
} from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import {
  assignmentChanges,
  ENTITY,
  FarmerAudit,
  findLive,
  fullName,
  istDayStart,
  isNewAt,
  lockAssignees,
  lockFarmer,
  newSince,
  nextDay,
  notifyNewFarmer,
  recordAssignments,
  villagePaths,
} from './farmers.shared';
import type { CreateFarmerInput, ExportFarmersQuery, ListFarmersQuery, UpdateFarmerInput } from './farmers.validator';

export { FarmerAudit } from './farmers.shared';

/** PUT /farmers/:id when the farmer changed after the form loaded it (expectedUpdatedAt). */
export const EDITED_BY_OTHERS = 'This farmer was changed by someone else. Reload and try again.';

export const include = {
  village: { select: { id: true, name: true, code: true, parentId: true } },
  officer: { select: { id: true, code: true, firstName: true, lastName: true } },
  distributor: { select: { id: true, code: true, businessName: true } },
} satisfies Prisma.FarmerProfileInclude;
export type Row = Prisma.FarmerProfileGetPayload<{ include: typeof include }>;

/** The list item (GET /farmers): every column, display names, the village path and the New flag. */
export function toDto(f: Row, users: Awaited<ReturnType<typeof linkedUsers>>, paths: Map<string, string>, since: Date | null) {
  const { officer, farmLatitude, farmLongitude, ...rest } = f;
  return {
    ...rest,
    name: fullName(f),
    farmLatitude: farmLatitude === null ? null : Number(farmLatitude),
    farmLongitude: farmLongitude === null ? null : Number(farmLongitude),
    villagePath: paths.get(f.villageId) ?? f.village.name,
    officer: officer ? { id: officer.id, code: officer.code, name: fullName(officer) } : null,
    user: f.userId ? (users.get(f.userId) ?? null) : null,
    isNew: isNewAt(f.createdAt, since),
  };
}

/** FarmerDetail (GET /farmers/:id): the list item plus the last sign-in of the linked user. */
export async function dto(id: string) {
  const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id }, include });
  const [users, paths, since, user] = await Promise.all([
    linkedUsers([f.userId]),
    villagePaths([f.villageId]),
    newSince(),
    f.userId ? prisma.user.findUnique({ where: { id: f.userId }, select: { lastLoginAt: true } }) : null,
  ]);
  return { ...toDto(f, users, paths, since), lastLoginAt: user?.lastLoginAt ?? null };
}

/**
 * The Officer must be active and, if they cover Districts, one of them must contain the village. Inside a
 * transaction pass `db` after lockAssignees, so the check holds until the commit.
 */
export async function assertOfficer(officerId: string | null | undefined, villageId: string, db: Prisma.TransactionClient = prisma) {
  if (!officerId) return;
  const o = await db.officerProfile.findUnique({ where: { id: officerId }, include: { areas: { select: { locationId: true } } } });
  if (!o || o.deletedAt) throw new BadRequestError('Officer not found');
  if (o.status !== 'ACTIVE') throw new BadRequestError(`Officer ${o.code} is not active`);
  if (
    o.areas.length &&
    !(await isWithin(
      villageId,
      o.areas.map((a) => a.locationId),
      db,
    ))
  ) {
    throw new BadRequestError(`The village is outside the Districts of Officer ${o.code}`);
  }
}

/** The Distributor must be active, at a tier that may add farmers, and cover the village (C-03). `db` as for assertOfficer. */
export async function assertDistributor(
  distributorId: string | null | undefined,
  villageId: string,
  db: Prisma.TransactionClient = prisma,
) {
  if (!distributorId) return;
  const d = await db.distributorProfile.findUnique({
    where: { id: distributorId },
    include: { tier: { select: { name: true, canAddFarmers: true } }, areas: { select: { locationId: true } } },
  });
  if (!d || d.deletedAt) throw new BadRequestError('Distributor not found');
  if (d.accountStatus !== 'ACTIVE') throw new BadRequestError(`Distributor ${d.code} is not active`);
  if (!d.tier.canAddFarmers) throw new BadRequestError(`${d.tier.name} Distributors cannot have farmers`);
  if (
    !(await isWithin(
      villageId,
      d.areas.map((a) => a.locationId),
      db,
    ))
  ) {
    throw new BadRequestError(`The village is outside the areas of Distributor ${d.code}`);
  }
}

/** Setting farmer.minAge (Farmer registration): the farmer must be at least that old today (IST). */
async function assertMinAge(dateOfBirth: Date | null | undefined) {
  if (!dateOfBirth) return;
  const min = await getSetting<number>('farmer.minAge');
  const today = todayIst();
  const latest = `${Number(today.slice(0, 4)) - min}${today.slice(4)}`;
  if (dateOfBirth.toISOString().slice(0, 10) > latest)
    throw new ValidationError([{ field: 'body.dateOfBirth', message: `The farmer must be at least ${min} years old` }]);
}

/**
 * Filters of GET /farmers and GET /farmers/export. `scopeKey` is the permission whose data scope applies
 * (OWN = farmers this user created).
 */
export async function listWhere(
  access: AccessContext,
  q: ListFarmersQuery | ExportFarmersQuery,
  scopeKey: string,
): Promise<Prisma.FarmerProfileWhereInput> {
  if (q.deleted && !access.can('farmers:delete'))
    throw new ForbiddenError('Missing permission: farmers:delete (required to list deleted farmers)');
  const villageIds = q.locationId ? await selfAndDescendants(q.locationId) : null;
  const created: Prisma.FarmerProfileWhereInput[] = [];
  if (q.registeredFrom) created.push({ createdAt: { gte: istDayStart(q.registeredFrom) } });
  if (q.registeredTo) created.push({ createdAt: { lt: istDayStart(nextDay(q.registeredTo)) } });
  if (q.isNew !== undefined) {
    const since = await newSince();
    if (q.isNew) created.push(since ? { createdAt: { gte: since } } : { id: { in: [] } });
    else if (since) created.push({ createdAt: { lt: since } });
  }
  return {
    deletedAt: q.deleted ? { not: null } : null,
    ...ownershipFilter(access, scopeKey),
    ...(q.status ? { status: q.status } : {}),
    ...(q.linked === undefined ? {} : { userId: q.linked ? { not: null } : null }),
    ...(villageIds ? { villageId: { in: villageIds } } : {}),
    ...(q.officerId ? { officerId: q.officerId === 'none' ? null : q.officerId } : {}),
    ...(q.distributorId ? { distributorId: q.distributorId === 'none' ? null : q.distributorId } : {}),
    ...(q.source ? { source: q.source } : {}),
    ...(created.length ? { AND: created } : {}),
    ...(searchWhere(q.search, ['firstName', 'lastName', 'mobile']) as Prisma.FarmerProfileWhereInput),
  };
}

/** whatsappConfirmed set or changed → the date is now; cleared → no date. */
function whatsappDate(value: boolean | null | undefined, before?: boolean | null) {
  if (value === undefined || value === before) return {};
  return { whatsappConfirmedAt: value === null ? null : new Date() };
}

/** SCT Farmer profiles. Protected by farmers:*; OWN scope = farmers this user added. */
export const farmersService = {
  async list(access: AccessContext, q: ListFarmersQuery) {
    const where = await listWhere(access, q, 'farmers:list');
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.farmerProfile.findMany({ where, include, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: 'desc' }], skip, take }),
      prisma.farmerProfile.count({ where }),
    ]);
    const [users, paths, since] = await Promise.all([
      linkedUsers(rows.map((r) => r.userId)),
      villagePaths(rows.map((r) => r.villageId)),
      newSince(),
    ]);
    return paginated(
      rows.map((r) => toDto(r, users, paths, since)),
      total,
      q.page,
      q.limit,
    );
  },

  async options(_access: AccessContext, q: { search?: string }) {
    const rows = await prisma.farmerProfile.findMany({
      where: {
        deletedAt: null,
        status: 'ACTIVE',
        ...(searchWhere(q.search, ['firstName', 'lastName', 'mobile']) as Prisma.FarmerProfileWhereInput),
      },
      select: { id: true, code: true, firstName: true, lastName: true, mobile: true },
      orderBy: { firstName: 'asc' },
      take: 200,
    });
    return rows.map((f) => ({ id: f.id, code: f.code, name: fullName(f), mobile: f.mobile }));
  },

  linkableUsers: (_access: AccessContext, search?: string) => linkableUsers('farmer', search),

  async get(access: AccessContext, id: string) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:view', f.createdById);
    return dto(id);
  },

  async create(access: AccessContext, input: CreateFarmerInput, client: ClientInfo) {
    await assertAreas([input.villageId], 'VILLAGE', 'Farmer');
    await assertMinAge(input.dateOfBirth);
    await assertOfficer(input.officerId, input.villageId);
    await assertDistributor(input.distributorId, input.villageId);
    await assertMobileFree('farmer', input.mobile);
    if (input.userId) {
      await assertUserLinkable('farmer', input.userId, input.mobile);
      await assertSamePersonLink('farmer', input.mobile, input.userId);
    }
    const id = await prisma.$transaction(async (tx) => {
      // Re-checked under a lock: a concurrent officer deactivation / distributor suspension cannot slip in.
      await lockAssignees(tx, { officerId: input.officerId, distributorId: input.distributorId });
      await assertOfficer(input.officerId, input.villageId, tx);
      await assertDistributor(input.distributorId, input.villageId, tx);
      const f = await tx.farmerProfile.create({
        data: {
          code: await nextCode('farmer', tx),
          firstName: input.firstName,
          lastName: input.lastName ?? null,
          mobile: input.mobile,
          dateOfBirth: input.dateOfBirth ?? null,
          villageId: input.villageId,
          officerId: input.officerId ?? null,
          distributorId: input.distributorId ?? null,
          farmLatitude: input.farmLatitude ?? null,
          farmLongitude: input.farmLongitude ?? null,
          userId: input.userId ?? null,
          photoKey: input.photoKey ?? null,
          whatsappConfirmed: input.whatsappConfirmed ?? null,
          ...whatsappDate(input.whatsappConfirmed ?? undefined, null),
          address: input.address ?? null,
          farmAddress: input.farmAddress ?? null,
          language: input.language ?? null,
          source: 'MANUAL',
          createdById: access.userId,
          updatedById: access.userId,
        },
      });
      if (input.photoKey) await filesService.attach(access, [input.photoKey], ['FARMER_PHOTO'], { type: ENTITY, id: f.id }, tx);
      const changes = assignmentChanges({ officerId: null, distributorId: null }, f);
      await recordAssignments(
        tx,
        changes.map((c) => ({ ...c, farmerId: f.id })),
        { source: 'CREATE', changedById: access.userId },
      );
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.CREATED,
          entityType: ENTITY,
          entityId: f.id,
          newValues: { code: f.code, mobile: f.mobile, villageId: f.villageId, officerId: f.officerId, distributorId: f.distributorId },
          client,
        },
        tx,
      );
      await notifyNewFarmer(tx, f, { officerId: f.officerId, distributorId: f.distributorId });
      return f.id;
    });
    return dto(id);
  },

  async update(access: AccessContext, id: string, body: UpdateFarmerInput, client: ClientInfo) {
    const { expectedUpdatedAt, ...input } = body;
    const f = await findLive(id);
    assertOwnership(access, 'farmers:edit', f.createdById);
    if (expectedUpdatedAt && f.updatedAt.getTime() !== new Date(expectedUpdatedAt).getTime()) throw new ConflictError(EDITED_BY_OTHERS);
    const villageId = input.villageId ?? f.villageId;
    if (input.villageId && input.villageId !== f.villageId) await assertAreas([input.villageId], 'VILLAGE', 'Farmer');
    if (input.dateOfBirth && input.dateOfBirth.getTime() !== f.dateOfBirth?.getTime()) await assertMinAge(input.dateOfBirth);
    const officerId = input.officerId !== undefined ? input.officerId : f.officerId;
    const distributorId = input.distributorId !== undefined ? input.distributorId : f.distributorId;
    const checkOfficer = villageId !== f.villageId || officerId !== f.officerId;
    const checkDistributor = villageId !== f.villageId || distributorId !== f.distributorId;
    if (checkOfficer) await assertOfficer(officerId, villageId);
    if (checkDistributor) await assertDistributor(distributorId, villageId);
    const mobileChanged = !!input.mobile && input.mobile !== f.mobile;
    if (mobileChanged) {
      await assertMobileFree('farmer', input.mobile!, id);
      if (f.userId) {
        await assertUserLinkable('farmer', f.userId, input.mobile!, id);
        await assertSamePersonLink('farmer', input.mobile!, f.userId);
      }
    }
    const before = {
      ...f,
      farmLatitude: f.farmLatitude === null ? null : Number(f.farmLatitude),
      farmLongitude: f.farmLongitude === null ? null : Number(f.farmLongitude),
    };
    const data = { ...input, ...whatsappDate(input.whatsappConfirmed, f.whatsappConfirmed) };
    const change = diff(before as unknown as Record<string, unknown>, data as Record<string, unknown>);
    if (!change.changed) return dto(id);
    const moves = assignmentChanges(f, { officerId: input.officerId, distributorId: input.distributorId });
    await prisma.$transaction(async (tx) => {
      // Lock order: Officer, Distributor, then the farmer (see farmers.shared). 409 when the farmer changed
      // since the form loaded it (expectedUpdatedAt) or since it was read above.
      await lockAssignees(tx, { officerId: checkOfficer ? officerId : null, distributorId: checkDistributor ? distributorId : null });
      await lockFarmer(tx, id, f.updatedAt, expectedUpdatedAt, EDITED_BY_OTHERS);
      if (checkOfficer) await assertOfficer(officerId, villageId, tx);
      if (checkDistributor) await assertDistributor(distributorId, villageId, tx);
      const updated = await tx.farmerProfile.update({ where: { id }, data: { ...data, updatedById: access.userId } });
      if (input.photoKey && input.photoKey !== f.photoKey)
        await filesService.attach(access, [input.photoKey], ['FARMER_PHOTO'], { type: ENTITY, id }, tx);
      await recordAssignments(
        tx,
        moves.map((c) => ({ ...c, farmerId: id })),
        { source: 'EDIT', changedById: access.userId },
      );
      // A new mobile number signs the farmer out everywhere.
      const sessionsEnded = mobileChanged ? await endSessions(f.userId, tx, 'MOBILE_CHANGED') : 0;
      // Q82 / Q158: the farmer-app login row of the old number goes too, so the old number (a recycled SIM) no longer
      // opens this farmer's account. The next login on the new number finds the farmer by mobile and records it again.
      if (mobileChanged && f.userId)
        await tx.appAccount.deleteMany({ where: { app: 'FARMER', userId: f.userId, NOT: { mobile: input.mobile! } } });
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.UPDATED,
          entityType: ENTITY,
          entityId: id,
          oldValues: change.oldValues,
          newValues: { ...change.newValues, ...(sessionsEnded ? { sessionsEnded } : {}) },
          client,
        },
        tx,
      );
      await notifyNewFarmer(tx, updated, {
        officerId: moves.find((m) => m.kind === 'OFFICER')?.toId,
        distributorId: moves.find((m) => m.kind === 'DISTRIBUTOR')?.toId,
      });
    });
    return dto(id);
  },

  async setStatus(access: AccessContext, id: string, input: StatusInput, client: ClientInfo) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:edit', f.createdById);
    const t = assertTransition(access, 'farmer', f.status, input);
    const data = {
      ...(t ? { status: t.to, statusReason: input.reason ?? null } : {}),
      ...(input.loginEnabled !== undefined ? { loginEnabled: input.loginEnabled } : {}),
    };
    const change = diff(f as unknown as Record<string, unknown>, data);
    if (!change.changed) return dto(id);
    await prisma.$transaction(async (tx) => {
      await tx.farmerProfile.update({ where: { id }, data: { ...data, updatedById: access.userId } });
      // Suspending or turning login off ends all sessions at once (as for Officers and Distributors).
      const ended =
        (change.newValues as { status?: string }).status === 'SUSPENDED' || change.newValues.loginEnabled === false
          ? await endSessions(f.userId, tx)
          : 0;
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: change.oldValues,
          newValues: { ...change.newValues, ...(ended ? { sessionsEnded: ended } : {}) },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  async linkUser(access: AccessContext, id: string, userId: string | null, client: ClientInfo) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:edit', f.createdById);
    if (userId === f.userId) return dto(id);
    if (userId) {
      await assertUserLinkable('farmer', userId, f.mobile, id);
      await assertSamePersonLink('farmer', f.mobile, userId);
    }
    await prisma.$transaction(async (tx) => {
      await tx.farmerProfile.update({ where: { id }, data: { userId, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.USER_LINKED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { userId: f.userId },
          newValues: { userId },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:delete', f.createdById);
    await prisma.$transaction(async (tx) => {
      await tx.farmerProfile.update({ where: { id }, data: { deletedAt: new Date(), updatedById: access.userId } });
      await auditService.log(
        { actorId: access.userId, action: FarmerAudit.DELETED, entityType: ENTITY, entityId: id, oldValues: { code: f.code }, client },
        tx,
      );
    });
  },

  /** Restores as SUSPENDED, keeping the Farmer ID. The mobile must still be free. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const f = await prisma.farmerProfile.findUnique({ where: { id } });
    if (!f) throw new NotFoundError('Farmer');
    if (!f.deletedAt) throw new BadRequestError('Farmer is not deleted');
    assertOwnership(access, 'farmers:delete', f.createdById);
    await assertMobileFree('farmer', f.mobile, id);
    let userId = f.userId;
    if (userId) {
      try {
        await assertUserLinkable('farmer', userId, f.mobile, id);
        await assertSamePersonLink('farmer', f.mobile, userId);
      } catch {
        userId = null;
      }
    }
    // A Distributor or Officer deleted meanwhile is dropped; the farmer keeps the village.
    const [distributor, officer] = await Promise.all([
      f.distributorId
        ? prisma.distributorProfile.findFirst({ where: { id: f.distributorId, deletedAt: null }, select: { id: true } })
        : null,
      f.officerId ? prisma.officerProfile.findFirst({ where: { id: f.officerId, deletedAt: null }, select: { id: true } }) : null,
    ]);
    const dropped = assignmentChanges(f, { officerId: officer?.id ?? null, distributorId: distributor?.id ?? null });
    await prisma.$transaction(async (tx) => {
      await tx.farmerProfile.update({
        where: { id },
        data: {
          deletedAt: null,
          status: 'SUSPENDED',
          userId,
          distributorId: distributor?.id ?? null,
          officerId: officer?.id ?? null,
          updatedById: access.userId,
        },
      });
      await recordAssignments(
        tx,
        dropped.map((c) => ({ ...c, farmerId: id })),
        { source: 'RESTORE', reason: 'Removed on restore: the profile was deleted', changedById: access.userId },
      );
      await auditService.log(
        {
          actorId: access.userId,
          action: FarmerAudit.RESTORED,
          entityType: ENTITY,
          entityId: id,
          newValues: { code: f.code, status: 'SUSPENDED', userId },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },
};
