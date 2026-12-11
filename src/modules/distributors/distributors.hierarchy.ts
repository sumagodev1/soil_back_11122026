import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ValidationError } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { assertAreas, searchWhere, selfAndAncestors, selfAndDescendants, todayIst } from '../profiles/profiles.shared';

const LEVEL_ORDER = ['STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'];
import { assertPlacement, DistributorAudit, findLive, liveTier, subtreeIds, tierAncestors } from './distributors.service';
import type { AddAreasInput, ChangeParentInput, HierarchyHistoryQuery } from './distributors.validator';

/**
 * Distributor hierarchy (Admin Panel §8.4) and area assignment (§8.5). The hierarchy and the areas are
 * independent: moving a Distributor never changes its areas, farmers, orders, invoices or payments.
 */
const ENTITY = 'distributor';
export const MAIN_COMPANY = 'SCT Vedic Main Company';

async function userNames(ids: (string | null)[]) {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  const users = await prisma.user.findMany({ where: { id: { in: list } }, select: { id: true, firstName: true, lastName: true } });
  return new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(' ')]));
}

/** Codes / names of every live Distributor, to build "Main Company › DSC-1 › BSC-4" paths. */
async function pathBuilder() {
  const all = await prisma.distributorProfile.findMany({
    where: { deletedAt: null },
    select: { id: true, parentId: true, code: true, businessName: true },
  });
  const byId = new Map(all.map((d) => [d.id, d]));
  return (id: string | null) => {
    const parts: string[] = [];
    let cur = id ? byId.get(id) : undefined;
    for (let guard = 0; cur && guard < 50; guard++) {
      parts.unshift(cur.businessName);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return [MAIN_COMPANY, ...parts].join(' › ');
  };
}

function assertNotFuture(date: string, what: string) {
  if (date > todayIst()) throw new BadRequestError(`${what} cannot be in the future`);
}

export const hierarchyService = {
  /** The whole tree as a flat list (parentId null = under the Main Company). */
  async tree() {
    const rows = await prisma.distributorProfile.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        code: true,
        businessName: true,
        ownerName: true,
        parentId: true,
        accountStatus: true,
        verificationStatus: true,
        tier: { select: { id: true, code: true, name: true, sortOrder: true } },
        _count: { select: { subordinates: { where: { deletedAt: null } }, farmers: { where: { deletedAt: null } } } },
      },
      orderBy: [{ businessName: 'asc' }],
    });
    return {
      root: MAIN_COMPANY,
      nodes: rows.map(({ _count, ...r }) => ({ ...r, subordinateCount: _count.subordinates, farmerCount: _count.farmers })),
    };
  },

  /** Parent selector: active Distributors of an allowed parent tier, with their hierarchy path. */
  async eligibleParents(q: { tierId: string; excludeId?: string; search?: string }) {
    const tier = await liveTier(q.tierId);
    if (!tier.parentId) return [];
    const exclude = q.excludeId ? await subtreeIds(q.excludeId) : [];
    const rows = await prisma.distributorProfile.findMany({
      where: {
        deletedAt: null,
        accountStatus: 'ACTIVE',
        tierId: { in: await tierAncestors(q.tierId) },
        tier: { canAddSubordinates: true },
        ...(exclude.length ? { id: { notIn: exclude } } : {}),
        ...(searchWhere(q.search, ['businessName', 'ownerName', 'mobile', 'code']) as Prisma.DistributorProfileWhereInput),
      },
      select: { id: true, code: true, businessName: true, tier: { select: { id: true, name: true } } },
      orderBy: { businessName: 'asc' },
      take: 200,
    });
    const path = await pathBuilder();
    return rows.map((r) => ({ ...r, path: path(r.id) }));
  },

  /** Step 1 of Change Parent: checks the new parent and lists the direct subordinates that need a new parent. */
  async previewChangeParent(access: AccessContext, id: string, newParentId: string) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    if (newParentId === d.parentId) throw new BadRequestError('This is already the parent');
    await assertPlacement(d.tierId, newParentId, await subtreeIds(id));
    const subs = await prisma.distributorProfile.findMany({
      where: { parentId: id, deletedAt: null },
      select: { id: true, code: true, businessName: true, accountStatus: true, tier: { select: { id: true, name: true } } },
      orderBy: { businessName: 'asc' },
    });
    const path = await pathBuilder();
    return {
      distributor: { id: d.id, code: d.code, businessName: d.businessName },
      currentPath: path(d.parentId),
      newPath: path(newParentId),
      notice: 'Only this Distributor will move. Their existing subordinates will not move automatically.',
      subordinates: subs,
    };
  },

  /** Step 2: moves the Distributor and gives each direct subordinate its replacement parent, in one transaction. */
  async changeParent(access: AccessContext, id: string, input: ChangeParentInput, client: ClientInfo) {
    const preview = await hierarchyService.previewChangeParent(access, id, input.newParentId);
    assertNotFuture(input.effectiveFrom, 'The effective date');
    const subs = preview.subordinates;
    const given = new Map(input.replacements.map((r) => [r.subordinateId, r.newParentId]));
    const missing = subs.filter((s) => !given.has(s.id));
    if (missing.length) throw new BadRequestError(`Choose a new parent for ${missing.map((s) => s.code).join(', ')}`);
    const extra = input.replacements.filter((r) => !subs.some((s) => s.id === r.subordinateId));
    if (extra.length) throw new BadRequestError('Replacements are only for direct subordinates');
    for (const s of subs) {
      const tierId = s.tier.id;
      try {
        // Not the moving Distributor (it leaves them) and not inside the subordinate's own branch.
        await assertPlacement(tierId, given.get(s.id)!, [id, ...(await subtreeIds(s.id))]);
      } catch (err) {
        throw new BadRequestError(`${s.code}: ${(err as Error).message}`);
      }
    }
    const d = await findLive(id);
    const batchId = randomUUID();
    const effectiveFrom = new Date(input.effectiveFrom);
    const moves = [
      { distributorId: id, fromParentId: d.parentId, toParentId: input.newParentId, isReplacement: false },
      ...subs.map((s) => ({ distributorId: s.id, fromParentId: id, toParentId: given.get(s.id)!, isReplacement: true })),
    ];
    await prisma.$transaction(async (tx) => {
      // Guard: nobody changed the tree meanwhile.
      const now = await tx.distributorProfile.findMany({
        where: { id: { in: moves.map((m) => m.distributorId) } },
        select: { id: true, parentId: true },
      });
      for (const m of moves)
        if (now.find((x) => x.id === m.distributorId)?.parentId !== m.fromParentId)
          throw new ConflictError('The hierarchy changed meanwhile. Start Change Parent again.');
      for (const m of moves) {
        await tx.distributorProfile.update({
          where: { id: m.distributorId },
          data: { parentId: m.toParentId, updatedById: access.userId },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: DistributorAudit.PARENT_CHANGED,
            entityType: ENTITY,
            entityId: m.distributorId,
            oldValues: { parentId: m.fromParentId },
            newValues: {
              parentId: m.toParentId,
              effectiveFrom: input.effectiveFrom,
              reason: input.reason,
              batchId,
              replacement: m.isReplacement,
            },
            client,
          },
          tx,
        );
      }
      await tx.distributorHierarchyChange.createMany({
        data: moves.map((m) => ({ ...m, batchId, effectiveFrom, reason: input.reason, changedById: access.userId })),
      });
    });
    return { batchId, moved: moves.length };
  },

  async history(q: HierarchyHistoryQuery) {
    const where: Prisma.DistributorHierarchyChangeWhereInput = q.distributorId
      ? { OR: [{ distributorId: q.distributorId }, { fromParentId: q.distributorId }, { toParentId: q.distributorId }] }
      : {};
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await Promise.all([
      prisma.distributorHierarchyChange.findMany({ where, orderBy: [{ createdAt: 'desc' }, { isReplacement: 'asc' }], skip, take }),
      prisma.distributorHierarchyChange.count({ where }),
    ]);
    const ids = rows.flatMap((r) => [r.distributorId, r.fromParentId, r.toParentId]).filter((x): x is string => !!x);
    const ds = await prisma.distributorProfile.findMany({
      where: { id: { in: ids } },
      select: { id: true, code: true, businessName: true },
    });
    const byId = new Map(ds.map((x) => [x.id, x]));
    const names = await userNames(rows.map((r) => r.changedById));
    const ref = (x: string | null) => (x ? (byId.get(x) ?? { id: x, code: '?', businessName: 'Deleted' }) : null);
    return paginated(
      rows.map((r) => ({
        id: r.id,
        batchId: r.batchId,
        distributor: ref(r.distributorId),
        from: ref(r.fromParentId),
        to: ref(r.toParentId),
        isReplacement: r.isReplacement,
        effectiveFrom: r.effectiveFrom,
        reason: r.reason,
        changedBy: r.changedById ? (names.get(r.changedById) ?? null) : null,
        createdAt: r.createdAt,
      })),
      total,
      q.page,
      q.limit,
    );
  },
};

export const areasService = {
  async list(access: AccessContext, id: string) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:view', d.createdById);
    const [current, history] = await Promise.all([
      prisma.distributorArea.findMany({
        where: { distributorId: id },
        include: { location: { select: { id: true, name: true, code: true, level: true, parent: { select: { name: true } } } } },
        orderBy: { location: { name: 'asc' } },
      }),
      prisma.distributorAreaHistory.findMany({ where: { distributorId: id }, orderBy: { createdAt: 'desc' }, take: 200 }),
    ]);
    const locs = await prisma.location.findMany({
      where: { id: { in: history.map((h) => h.locationId) } },
      select: { id: true, name: true, level: true },
    });
    const locById = new Map(locs.map((l) => [l.id, l]));
    const names = await userNames([...current.map((a) => a.assignedById), ...history.map((h) => h.changedById)]);
    return {
      areas: current.map((a) => ({
        location: {
          id: a.location.id,
          name: a.location.name,
          code: a.location.code,
          level: a.location.level,
          parentName: a.location.parent?.name ?? null,
        },
        assignedFrom: a.assignedFrom,
        assignedBy: a.assignedById ? (names.get(a.assignedById) ?? null) : null,
      })),
      history: history.map((h) => ({
        id: h.id,
        location: locById.get(h.locationId) ?? { id: h.locationId, name: '?', level: null },
        action: h.action,
        effectiveDate: h.effectiveDate,
        reason: h.reason,
        changedBy: h.changedById ? (names.get(h.changedById) ?? null) : null,
        createdAt: h.createdAt,
      })),
    };
  },

  /** Adds areas at the tier's area level. Shared areas (another Distributor already there) are allowed. */
  async add(access: AccessContext, id: string, input: AddAreasInput, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    const tier = await liveTier(d.tierId);
    await assertAreas(input.locationIds, tier.areaLevel, tier.name);
    const date = input.assignedFrom ?? todayIst();
    assertNotFuture(date, 'Assigned From');
    const dup = input.locationIds.filter((l) => d.areas.some((a) => a.locationId === l));
    if (dup.length) {
      const names = await prisma.location.findMany({ where: { id: { in: dup } }, select: { name: true } });
      throw new ConflictError(`Already assigned: ${names.map((n) => n.name).join(', ')}`);
    }
    await prisma.$transaction(async (tx) => {
      await tx.distributorArea.createMany({
        data: input.locationIds.map((locationId) => ({
          distributorId: id,
          locationId,
          assignedFrom: new Date(date),
          assignedById: access.userId,
        })),
      });
      await tx.distributorAreaHistory.createMany({
        data: input.locationIds.map((locationId) => ({
          distributorId: id,
          locationId,
          action: 'ADDED' as const,
          effectiveDate: new Date(date),
          changedById: access.userId,
        })),
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: DistributorAudit.AREA_ADDED,
          entityType: ENTITY,
          entityId: id,
          newValues: { locationIds: input.locationIds, assignedFrom: date },
          client,
        },
        tx,
      );
    });
    return areasService.list(access, id);
  },

  /** Removes one area with a reason. The last area stays: add the new one first (reassign). */
  async remove(access: AccessContext, id: string, locationId: string, reason: string, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'distributors:edit', d.createdById);
    if (!d.areas.some((a) => a.locationId === locationId)) throw new BadRequestError('This area is not assigned to the Distributor');
    if (d.areas.length === 1)
      throw new BadRequestError('A Distributor keeps at least one area. Add the new area first, then remove this one.');
    await prisma.$transaction(async (tx) => {
      await tx.distributorArea.delete({ where: { distributorId_locationId: { distributorId: id, locationId } } });
      await tx.distributorAreaHistory.create({
        data: { distributorId: id, locationId, action: 'REMOVED', effectiveDate: new Date(todayIst()), reason, changedById: access.userId },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: DistributorAudit.AREA_REMOVED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { locationId },
          newValues: { reason },
          client,
        },
        tx,
      );
    });
    return areasService.list(access, id);
  },

  /**
   * Distributor Location Map (DA12): pins of live Distributors with tier, farmer count and the popup fields. Step 19:
   * `locationId` (any level) keeps Distributors with a current area that is the location, lies under it or contains it
   * (unknown / deleted location → 422 query.locationId "Choose a location.").
   */
  async map(q: { tierId?: string; status?: string; locationId?: string }) {
    const where: Prisma.DistributorProfileWhereInput = {
      deletedAt: null,
      ...(q.tierId ? { tierId: q.tierId } : {}),
      ...(q.status ? { accountStatus: q.status as Prisma.EnumDistributorAccountStatusFilter['equals'] } : {}),
    };
    if (q.locationId) {
      const loc = await prisma.location.findFirst({ where: { id: q.locationId, deletedAt: null }, select: { id: true } });
      if (!loc) throw new ValidationError([{ field: 'query.locationId', message: 'Choose a location.' }]);
      const [down, up] = await Promise.all([selfAndDescendants(q.locationId), selfAndAncestors(q.locationId)]);
      where.areas = { some: { locationId: { in: [...new Set([...down, ...up])] } } };
    }
    const [rows, withoutPin] = await Promise.all([
      prisma.distributorProfile.findMany({
        where: { ...where, latitude: { not: null }, longitude: { not: null } },
        select: {
          id: true,
          code: true,
          businessName: true,
          ownerName: true,
          mobile: true,
          accountStatus: true,
          verificationStatus: true,
          latitude: true,
          longitude: true,
          tier: { select: { id: true, code: true, name: true } },
          areas: { select: { location: { select: { id: true, name: true, level: true } } } },
          _count: { select: { farmers: { where: { deletedAt: null } } } },
        },
        take: 5000,
      }),
      prisma.distributorProfile.count({ where: { ...where, OR: [{ latitude: null }, { longitude: null }] } }),
    ]);
    return {
      markers: rows.map(({ _count, latitude, longitude, areas, ...r }) => ({
        ...r,
        latitude: Number(latitude),
        longitude: Number(longitude),
        farmerCount: _count.farmers,
        areas: areas
          .map((a) => a.location)
          .sort((a, b) => LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level) || a.name.localeCompare(b.name)),
      })),
      withoutPin,
    };
  },
};
