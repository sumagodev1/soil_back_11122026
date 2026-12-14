import type { DistributorAccountStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { notify } from '../notifications/notifications.engine';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { afterCommitPushes } from '../notifications/notifications.engine';
import { applyMappingChange } from '../officer-distributor-map/officer-distributor-map.shared';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import {
  assertAreas,
  assertMobileFree,
  assertSamePersonLink,
  assertUserLinkable,
  endSessions,
  linkableUsers,
  linkedUsers,
  nextCode,
  searchWhere,
  selfAndAncestors,
  selfAndDescendants,
  todayIst,
} from '../profiles/profiles.shared';
import type { AccountStatusInput, CreateDistributorInput, ListDistributorsQuery, UpdateDistributorInput } from './distributors.validator';

export const LABEL: Record<DistributorAccountStatus, string> = {
  PENDING_ACTIVATION: 'Pending Activation',
  ACTIVE: 'Active',
  SUSPENDED: 'Suspended',
  DEACTIVATED: 'Deactivated',
};

const ENTITY = 'distributor';

export const DistributorAudit = {
  CREATED: 'DISTRIBUTOR_CREATED',
  UPDATED: 'DISTRIBUTOR_UPDATED',
  ACTIVATED: 'DISTRIBUTOR_ACTIVATED',
  STATUS_CHANGED: 'DISTRIBUTOR_STATUS_CHANGED',
  LOGIN_CHANGED: 'DISTRIBUTOR_LOGIN_CHANGED',
  PARENT_CHANGED: 'DISTRIBUTOR_PARENT_CHANGED',
  AREA_ADDED: 'DISTRIBUTOR_AREA_ADDED',
  AREA_REMOVED: 'DISTRIBUTOR_AREA_REMOVED',
  USER_LINKED: 'DISTRIBUTOR_USER_LINKED',
  DELETED: 'DISTRIBUTOR_DELETED',
  RESTORED: 'DISTRIBUTOR_RESTORED',
} as const;

const brief = { select: { id: true, code: true, businessName: true, accountStatus: true } } as const;
const include = {
  tier: {
    select: { id: true, code: true, name: true, areaLevel: true, canAddSubordinates: true, canAddFarmers: true, canSellToFarmers: true },
  },
  parent: brief,
  officer: { select: { id: true, code: true, firstName: true, lastName: true } },
  areas: {
    select: { assignedFrom: true, location: { select: { id: true, name: true, code: true, level: true } } },
    orderBy: { location: { name: 'asc' } },
  },
  _count: { select: { subordinates: { where: { deletedAt: null } }, farmers: { where: { deletedAt: null } } } },
} satisfies Prisma.DistributorProfileInclude;
type Row = Prisma.DistributorProfileGetPayload<{ include: typeof include }>;

function toDto(d: Row, users: Awaited<ReturnType<typeof linkedUsers>>) {
  const { areas, _count, officer, latitude, longitude, landArea, ...rest } = d;
  return {
    ...rest,
    latitude: latitude === null ? null : Number(latitude),
    longitude: longitude === null ? null : Number(longitude),
    landArea: landArea === null ? null : Number(landArea),
    officer: officer ? { id: officer.id, code: officer.code, name: [officer.firstName, officer.lastName].filter(Boolean).join(' ') } : null,
    areas: areas.map((a) => ({ ...a.location, assignedFrom: a.assignedFrom })),
    subordinateCount: _count.subordinates,
    farmerCount: _count.farmers,
    user: d.userId ? (users.get(d.userId) ?? null) : null,
  };
}

/**
 * GET /distributors (distributors:list) row: the account without the step-12 business-profile details (date of
 * birth, family mobile, license, address, files, land, crops). Those are read through distributors:view
 * (GET /distributors/:id, GET /profile-verifications/:id).
 */
function toListDto(d: Row, users: Awaited<ReturnType<typeof linkedUsers>>) {
  const {
    dateOfBirth: _dateOfBirth,
    familyMobile: _familyMobile,
    licenseNumber: _licenseNumber,
    licenseDocKey: _licenseDocKey,
    selfPhotoKey: _selfPhotoKey,
    shopPhotoKey: _shopPhotoKey,
    additionalPhotoKeys: _additionalPhotoKeys,
    addressLine: _addressLine,
    villageId: _villageId,
    pinCode: _pinCode,
    mapAddress: _mapAddress,
    cropIds: _cropIds,
    landUnitId: _landUnitId,
    landArea: _landArea,
    isSctVedicUser: _isSctVedicUser,
    fieldOfficerAppointed: _fieldOfficerAppointed,
    submittedAt: _submittedAt,
    ...account
  } = toDto(d, users);
  return account;
}

async function dto(id: string) {
  const d = await prisma.distributorProfile.findUniqueOrThrow({ where: { id }, include });
  return toDto(d, await linkedUsers([d.userId]));
}

export async function findLive(id: string) {
  const d = await prisma.distributorProfile.findUnique({ where: { id }, include: { areas: true } });
  if (!d || d.deletedAt) throw new NotFoundError('Distributor');
  return d;
}

export async function liveTier(id: string) {
  const t = await prisma.tier.findUnique({ where: { id } });
  if (!t || t.deletedAt) throw new BadRequestError('Tier not found');
  return t;
}

/** Tier ids above `tierId` (parent first). */
async function tierAncestors(tierId: string) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, 0 AS depth FROM sct_tiers WHERE id = ${tierId}::uuid
      UNION ALL
      SELECT t.id, t.parent_id, up.depth + 1 FROM sct_tiers t JOIN up ON t.id = up.parent_id
    )
    SELECT id FROM up WHERE depth > 0 ORDER BY depth`;
  return rows.map((r) => r.id);
}

/**
 * Where a Distributor sits. A top tier (no parent tier) is directly under the SCT Main Company. Any other
 * tier needs an active parent Distributor at a higher tier (an ancestor of its tier) that may add
 * subordinates. Areas are separate from the hierarchy (Admin Panel §8.5), so the parent's areas are not checked.
 * `exclude`: ids that may not be the parent (the Distributor itself and its subordinates when moving).
 */
export async function assertPlacement(tierId: string, parentId: string | null, exclude: string[] = []) {
  const tier = await liveTier(tierId);
  if (!tier.parentId) {
    if (parentId) throw new BadRequestError(`${tier.name} is a top tier: it sits directly under the SCT Main Company`);
    return;
  }
  if (!parentId) throw new BadRequestError(`Choose the parent Distributor for a ${tier.name}`);
  if (exclude.includes(parentId)) throw new BadRequestError('The parent cannot be the Distributor itself or one of its subordinates');
  const parent = await prisma.distributorProfile.findUnique({ where: { id: parentId }, include: { tier: true } });
  if (!parent || parent.deletedAt) throw new BadRequestError('Parent Distributor not found');
  if (parent.accountStatus !== 'ACTIVE') throw new BadRequestError(`Parent ${parent.code} is not active`);
  if (!(await tierAncestors(tierId)).includes(parent.tierId)) {
    throw new BadRequestError(`A ${tier.name} can only be under a higher tier; ${parent.code} is a ${parent.tier.name}`);
  }
  if (!parent.tier.canAddSubordinates) throw new BadRequestError(`${parent.tier.name} Distributors cannot have subordinates`);
}

export { tierAncestors };

export async function subtreeIds(id: string) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE down AS (
      SELECT id FROM sct_distributor_profiles WHERE id = ${id}::uuid
      UNION ALL
      SELECT d.id FROM sct_distributor_profiles d JOIN down ON d.parent_id = down.id WHERE d.deleted_at IS NULL
    )
    SELECT id FROM down`;
  return rows.map((r) => r.id);
}

async function assertOfficer(id: string | null | undefined) {
  if (!id) return;
  const o = await prisma.officerProfile.findUnique({ where: { id }, select: { status: true, deletedAt: true, code: true } });
  if (!o || o.deletedAt) throw new BadRequestError('Officer not found');
  if (o.status !== 'ACTIVE') throw new BadRequestError(`Officer ${o.code} is not active`);
}

/** DISTRIBUTOR_SUBORDINATE_ACTIVATED to the parent's linked user (live, ACTIVE, login on, user active). Deep link MY_NETWORK. */
async function notifyParentOfActivation(
  tx: Prisma.TransactionClient,
  d: { parentId: string | null; ownerName: string; code: string; tierId: string },
) {
  if (!d.parentId) return;
  const parent = await tx.distributorProfile.findFirst({
    where: { id: d.parentId, deletedAt: null, accountStatus: 'ACTIVE', loginEnabled: true, userId: { not: null } },
    select: { userId: true },
  });
  if (!parent?.userId) return;
  const user = await tx.user.findFirst({ where: { id: parent.userId, isActive: true, deletedAt: null }, select: { id: true } });
  if (!user) return;
  const tier = await tx.tier.findUnique({ where: { id: d.tierId }, select: { name: true } });
  await notify(
    {
      template: 'DISTRIBUTOR_SUBORDINATE_ACTIVATED',
      userIds: [user.id],
      vars: { name: d.ownerName, code: d.code, role: tier?.name ?? '' },
      deepLink: { screen: 'MY_NETWORK' },
    },
    tx,
  );
}

/** SCT Distributor profiles. Protected by distributors:* (+ approve / reject); OWN scope = created by this user. */
export const distributorsService = {
  async list(access: AccessContext, q: ListDistributorsQuery) {
    if (q.deleted && !access.can('distributors:delete')) {
      throw new ForbiddenError('Missing permission: distributors:delete (required to list deleted distributors)');
    }
    const areaIds = q.areaId ? [...(await selfAndDescendants(q.areaId)), ...(await selfAndAncestors(q.areaId))] : null;
    const where: Prisma.DistributorProfileWhereInput = {
      deletedAt: q.deleted ? { not: null } : null,
      ...ownershipFilter(access, 'distributors:list'),
      ...(q.status ? { accountStatus: q.status } : {}),
      ...(q.verification ? { verificationStatus: q.verification } : {}),
      ...(q.linked === undefined ? {} : { userId: q.linked ? { not: null } : null }),
      ...(q.tierId ? { tierId: q.tierId } : {}),
      ...(q.parentId ? { parentId: q.parentId === 'root' ? null : q.parentId } : {}),
      ...(q.officerId ? { officerId: q.officerId } : {}),
      ...(areaIds ? { areas: { some: { locationId: { in: areaIds } } } } : {}),
      ...(searchWhere(q.search, ['businessName', 'ownerName', 'mobile', 'email', 'gstin']) as Prisma.DistributorProfileWhereInput),
    };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.distributorProfile.findMany({ where, include, orderBy: [{ [q.sortBy]: q.sortOrder }, { id: 'desc' }], skip, take }),
      prisma.distributorProfile.count({ where }),
    ]);
    const users = await linkedUsers(rows.map((r) => r.userId));
    return paginated(
      rows.map((r) => toListDto(r, users)),
      total,
      q.page,
      q.limit,
    );
  },

  /** Active Distributors for pickers, with their tier and areas. */
  async options(_access: AccessContext, q: { search?: string }) {
    const rows = await prisma.distributorProfile.findMany({
      where: {
        deletedAt: null,
        accountStatus: 'ACTIVE',
        ...(searchWhere(q.search, ['businessName', 'ownerName', 'mobile']) as Prisma.DistributorProfileWhereInput),
      },
      select: {
        id: true,
        code: true,
        businessName: true,
        tierId: true,
        tier: { select: { code: true, name: true, canAddSubordinates: true, canAddFarmers: true } },
        areas: { select: { locationId: true } },
      },
      orderBy: { businessName: 'asc' },
      take: 500,
    });
    return rows.map(({ areas, ...d }) => ({ ...d, areaIds: areas.map((a) => a.locationId) }));
  },

  linkableUsers: (_access: AccessContext, search?: string) => linkableUsers('distributor', search),

  async get(access: AccessContext, id: string) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:view', d.createdById);
    return dto(id);
  },

  async create(access: AccessContext, input: CreateDistributorInput, client: ClientInfo) {
    const tier = await liveTier(input.tierId);
    if (!tier.isActive) throw new BadRequestError(`Tier ${tier.name} is inactive`);
    await assertAreas(input.areaIds, tier.areaLevel, tier.name);
    await assertPlacement(input.tierId, input.parentId ?? null);
    await assertOfficer(input.officerId);
    await assertMobileFree('distributor', input.mobile);
    if (input.userId) {
      await assertUserLinkable('distributor', input.userId, input.mobile);
      await assertSamePersonLink('distributor', input.mobile, input.userId);
    }
    const id = await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const d = await tx.distributorProfile.create({
          data: {
            code: await nextCode('distributor', tx),
            businessName: input.businessName,
            ownerName: input.ownerName,
            mobile: input.mobile,
            email: input.email ?? null,
            gstin: input.gstin ?? null,
            tierId: input.tierId,
            parentId: input.parentId ?? null,
            officerId: input.officerId ?? null,
            userId: input.userId ?? null,
            latitude: input.latitude ?? null,
            longitude: input.longitude ?? null,
            createdById: access.userId,
            updatedById: access.userId,
            areas: { create: input.areaIds.map((locationId) => ({ locationId, assignedById: access.userId })) },
          },
        });
        await tx.distributorAreaHistory.createMany({
          data: input.areaIds.map((locationId) => ({
            distributorId: d.id,
            locationId,
            action: 'ADDED' as const,
            effectiveDate: new Date(todayIst()),
            reason: 'Assigned when the account was created',
            changedById: access.userId,
          })),
        });
        // Step 18a: the Officer chosen on the form is a mapping (history, audit, the Officer is notified).
        if (d.officerId)
          await applyMappingChange(
            tx,
            { distributorId: d.id, fromOfficerId: null, toOfficerId: d.officerId },
            { source: 'DISTRIBUTOR_FORM', actorId: access.userId, client },
          );
        await auditService.log(
          {
            actorId: access.userId,
            action: DistributorAudit.CREATED,
            entityType: ENTITY,
            entityId: d.id,
            newValues: { code: d.code, tier: tier.code, parentId: d.parentId, accountStatus: d.accountStatus },
            client,
          },
          tx,
        );
        return d.id;
      }),
    );
    return dto(id);
  },

  /** Edit account fields. The parent changes through Change Parent, areas through the area endpoints. */
  async update(access: AccessContext, id: string, input: UpdateDistributorInput, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    if (input.officerId && input.officerId !== d.officerId) await assertOfficer(input.officerId);
    const mobileChanged = !!input.mobile && input.mobile !== d.mobile;
    // Business-profile rules (step 12) this account edit must not break: the registered mobile differs from the
    // family mobile and from the distributor's own field officers; a submitted / approved profile keeps its map pin.
    if (mobileChanged) {
      const ownOfficer = await prisma.distributorFieldOfficer.findFirst({ where: { distributorId: id, mobile: input.mobile! } });
      if (input.mobile === d.familyMobile)
        throw new ValidationError([{ field: 'body.mobile', message: 'The registered mobile must differ from the family mobile' }]);
      if (ownOfficer)
        throw new ValidationError([
          {
            field: 'body.mobile',
            message: `This mobile belongs to field officer ${ownOfficer.name}. Use a mobile of the distributor's own.`,
          },
        ]);
    }
    if (
      (d.verificationStatus === 'APPROVED' || d.verificationStatus === 'PENDING_VERIFICATION') &&
      (input.latitude === null || input.longitude === null)
    ) {
      throw new ValidationError([
        {
          field: 'body.latitude',
          message: 'A submitted or approved profile needs its map pin. Use the business-profile correction to change it.',
        },
      ]);
    }
    if (mobileChanged) {
      await assertMobileFree('distributor', input.mobile!, id);
      if (d.userId) {
        await assertUserLinkable('distributor', d.userId, input.mobile!, id);
        await assertSamePersonLink('distributor', input.mobile!, d.userId);
      }
    }
    const before = {
      ...d,
      latitude: d.latitude === null ? null : Number(d.latitude),
      longitude: d.longitude === null ? null : Number(d.longitude),
    };
    const change = diff(before as unknown as Record<string, unknown>, input as Record<string, unknown>);
    if (!change.changed) return dto(id);
    const officerChanged = input.officerId !== undefined && (input.officerId ?? null) !== d.officerId;
    await afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        // Step 18a: the Officer as it is now (locked), for the mapping history.
        const [locked] = officerChanged
          ? await tx.$queryRaw<
              { officer_id: string | null }[]
            >`SELECT officer_id::text AS officer_id FROM sct_distributor_profiles WHERE id = ${id}::uuid FOR UPDATE`
          : [];
        await tx.distributorProfile.update({ where: { id }, data: { ...input, updatedById: access.userId } });
        if (officerChanged)
          await applyMappingChange(
            tx,
            { distributorId: id, fromOfficerId: locked?.officer_id ?? null, toOfficerId: input.officerId ?? null },
            { source: 'DISTRIBUTOR_FORM', actorId: access.userId, client },
          );
        // A new mobile number ends the sessions of the old one (Admin Panel §8.2).
        if (mobileChanged) await endSessions(d.userId, tx, 'MOBILE_CHANGED');
        await auditService.log(
          {
            actorId: access.userId,
            action: DistributorAudit.UPDATED,
            entityType: ENTITY,
            entityId: id,
            oldValues: change.oldValues,
            newValues: change.newValues,
            client,
          },
          tx,
        );
      }),
    );
    return dto(id);
  },

  /**
   * Account Status (Admin Panel §8.2): Activate (needs distributors:approve), Suspend / Deactivate (reason),
   * Reactivate. Suspending or deactivating ends all sessions.
   */
  async setAccountStatus(access: AccessContext, id: string, input: AccountStatusInput, client: ClientInfo) {
    const d = await findLive(id);
    const from = d.accountStatus;
    const to = input.status;
    if (from === to) return dto(id);
    const allowed: Record<DistributorAccountStatus, DistributorAccountStatus[]> = {
      PENDING_ACTIVATION: ['ACTIVE', 'DEACTIVATED'],
      ACTIVE: ['SUSPENDED', 'DEACTIVATED'],
      SUSPENDED: ['ACTIVE', 'DEACTIVATED'],
      DEACTIVATED: ['ACTIVE'],
    };
    if (!allowed[from].includes(to)) throw new BadRequestError(`An account cannot go from ${LABEL[from]} to ${LABEL[to]}`);
    const permission = from === 'PENDING_ACTIVATION' && to === 'ACTIVE' ? 'distributors:approve' : 'distributors:edit';
    if (!access.can(permission)) throw new ForbiddenError(`Missing permission: ${permission}`);
    assertOwnership(access, permission, d.createdById);
    if ((to === 'SUSPENDED' || to === 'DEACTIVATED' || from === 'DEACTIVATED') && !input.reason) throw new BadRequestError('Give a reason');
    if (to === 'ACTIVE') {
      const tier = await liveTier(d.tierId);
      if (!tier.isActive) throw new BadRequestError(`Tier ${tier.name} is inactive`);
      if (d.parentId) {
        const parent = await prisma.distributorProfile.findUnique({
          where: { id: d.parentId },
          select: { accountStatus: true, code: true },
        });
        if (parent?.accountStatus !== 'ACTIVE') throw new BadRequestError(`Parent ${parent?.code ?? ''} must be active first`);
      }
    }
    const action = from === 'PENDING_ACTIVATION' && to === 'ACTIVE' ? DistributorAudit.ACTIVATED : DistributorAudit.STATUS_CHANGED;
    await prisma.$transaction(async (tx) => {
      await tx.distributorProfile.update({
        where: { id },
        data: { accountStatus: to, statusReason: to === 'ACTIVE' ? null : (input.reason ?? null), updatedById: access.userId },
      });
      const ended = to === 'SUSPENDED' || to === 'DEACTIVATED' ? await endSessions(d.userId, tx) : 0;
      const template = to === 'ACTIVE' ? 'DISTRIBUTOR_ACTIVATED' : to === 'SUSPENDED' ? 'DISTRIBUTOR_SUSPENDED' : null;
      if (template && d.userId)
        await notify(
          {
            template,
            userIds: [d.userId],
            vars: { name: d.ownerName, code: d.code, reason: input.reason ?? '' },
            deepLink: { screen: 'PROFILE_STATUS' },
          },
          tx,
        );
      // Distributor App D2.4: the parent hears about the first activation of a subordinate ("New subordinate activated").
      if (from === 'PENDING_ACTIVATION' && to === 'ACTIVE' && d.parentId) await notifyParentOfActivation(tx, d);
      await auditService.log(
        {
          actorId: access.userId,
          action,
          entityType: ENTITY,
          entityId: id,
          oldValues: { accountStatus: from, statusReason: d.statusReason },
          newValues: { accountStatus: to, reason: input.reason ?? null, sessionsEnded: ended },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  /** Login Permission ON / OFF. Turning it off ends all sessions. */
  async setLogin(access: AccessContext, id: string, loginEnabled: boolean, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    if (d.loginEnabled === loginEnabled) return dto(id);
    await prisma.$transaction(async (tx) => {
      await tx.distributorProfile.update({ where: { id }, data: { loginEnabled, updatedById: access.userId } });
      const ended = loginEnabled ? 0 : await endSessions(d.userId, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: DistributorAudit.LOGIN_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { loginEnabled: d.loginEnabled },
          newValues: { loginEnabled, sessionsEnded: ended },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  async linkUser(access: AccessContext, id: string, userId: string | null, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    if (userId === d.userId) return dto(id);
    if (userId) {
      await assertUserLinkable('distributor', userId, d.mobile, id);
      await assertSamePersonLink('distributor', d.mobile, userId);
    }
    await prisma.$transaction(async (tx) => {
      await tx.distributorProfile.update({ where: { id }, data: { userId, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: DistributorAudit.USER_LINKED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { userId: d.userId },
          newValues: { userId },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },

  /** Soft delete, only with no live subordinates and no farmers. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:delete', d.createdById);
    const [subs, farmers] = await Promise.all([
      prisma.distributorProfile.count({ where: { parentId: id, deletedAt: null } }),
      prisma.farmerProfile.count({ where: { distributorId: id, deletedAt: null } }),
    ]);
    if (subs || farmers) throw new ConflictError(`${d.code} still has ${subs} subordinate(s) and ${farmers} farmer(s). Move them first.`);
    await prisma.$transaction(async (tx) => {
      await tx.distributorProfile.update({ where: { id }, data: { deletedAt: new Date(), updatedById: access.userId } });
      await auditService.log(
        { actorId: access.userId, action: DistributorAudit.DELETED, entityType: ENTITY, entityId: id, oldValues: { code: d.code }, client },
        tx,
      );
    });
  },

  /** Restore: an active account comes back SUSPENDED; other account statuses are kept. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const d = await prisma.distributorProfile.findUnique({ where: { id } });
    if (!d) throw new NotFoundError('Distributor');
    if (!d.deletedAt) throw new BadRequestError('Distributor is not deleted');
    assertOwnership(access, 'distributors:delete', d.createdById);
    if (d.parentId) {
      const parent = await prisma.distributorProfile.findUnique({ where: { id: d.parentId }, select: { deletedAt: true, code: true } });
      if (!parent || parent.deletedAt) throw new BadRequestError(`Restore the parent ${parent?.code ?? ''} first`);
    }
    await assertMobileFree('distributor', d.mobile, id);
    let userId = d.userId;
    if (userId) {
      try {
        await assertUserLinkable('distributor', userId, d.mobile, id);
        await assertSamePersonLink('distributor', d.mobile, userId);
      } catch {
        userId = null;
      }
    }
    const accountStatus = d.accountStatus === 'ACTIVE' ? 'SUSPENDED' : d.accountStatus;
    await prisma.$transaction(async (tx) => {
      await tx.distributorProfile.update({ where: { id }, data: { deletedAt: null, accountStatus, userId, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: DistributorAudit.RESTORED,
          entityType: ENTITY,
          entityId: id,
          newValues: { code: d.code, accountStatus, userId },
          client,
        },
        tx,
      );
    });
    return dto(id);
  },
};
