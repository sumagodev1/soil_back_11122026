import { Prisma, type Tier } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import { wouldCreateCycle } from '../../utils/tree';
import type { CreateTierInput, ListTiersQuery, UpdateTierInput } from './tiers.validator';

const ENTITY = 'tier';

/** SCT audit actions (the RBAC audit log accepts any name). */
export const TierAudit = {
  CREATED: 'TIER_CREATED',
  UPDATED: 'TIER_UPDATED',
  STATUS_CHANGED: 'TIER_STATUS_CHANGED',
  DELETED: 'TIER_DELETED',
  RESTORED: 'TIER_RESTORED',
} as const;

/** Top to bottom; a tier's areas may not be at a higher level than its parent's. */
const LEVEL_ORDER = ['STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'] as const;
const LEVEL_LABEL: Record<string, string> = { DIVISION: 'Division', DISTRICT: 'District', TALUKA: 'Taluka (Block)', VILLAGE: 'Village' };

type TierWithParent = Tier & { parent: { id: string; code: string; name: string } | null };

function toDto(t: TierWithParent, childCount = 0, depth = 0) {
  return { ...t, marginPercent: t.marginPercent === null ? null : Number(t.marginPercent), childCount, depth };
}

function rethrowUnique(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw new ConflictError('A tier with this code or name already exists');
  }
  throw err;
}

async function findLive(id: string) {
  const t = await prisma.tier.findUnique({ where: { id } });
  if (!t || t.deletedAt) throw new NotFoundError('Tier');
  return t;
}

async function assertUnique(code: string | null, name: string | null, exceptId?: string) {
  const not = exceptId ? { NOT: { id: exceptId } } : {};
  if (code && (await prisma.tier.findFirst({ where: { code, deletedAt: null, ...not }, select: { id: true } }))) {
    throw new ConflictError(`Tier code ${code} already exists`);
  }
  if (
    name &&
    (await prisma.tier.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, deletedAt: null, ...not }, select: { id: true } }))
  ) {
    throw new ConflictError(`Tier "${name}" already exists`);
  }
}

/** The parent must be live and active, and its areas at the same or a higher level. */
async function assertParent(parentId: string | null, areaLevel: string, selfId?: string) {
  if (!parentId) return;
  const parent = await prisma.tier.findUnique({ where: { id: parentId } });
  if (!parent || parent.deletedAt) throw new BadRequestError('Parent tier not found');
  if (!parent.isActive) throw new BadRequestError(`Parent tier ${parent.name} is inactive. Activate it first.`);
  if (selfId) {
    const all = await prisma.tier.findMany({ where: { deletedAt: null }, select: { id: true, parentId: true } });
    if (wouldCreateCycle(new Map(all.map((t) => [t.id, t.parentId])), selfId, parentId)) {
      throw new BadRequestError('A tier cannot sit under itself or under one of its own sub-tiers');
    }
  }
  if (LEVEL_ORDER.indexOf(areaLevel as never) < LEVEL_ORDER.indexOf(parent.areaLevel as never)) {
    throw new BadRequestError(
      `A sub-tier of ${parent.name} covers ${LEVEL_LABEL[parent.areaLevel]} areas or smaller, not ${LEVEL_LABEL[areaLevel]}.`,
    );
  }
}

/**
 * Distributor Tiers (SCT). Protected by the RBAC permissions tiers:*. The tier tree and its
 * capability flags are data, so a new tier needs no code.
 */
export const tiersService = {
  /** Every tier in tree order (parent, then its sub-tiers), with depth for indentation. */
  async list(access: AccessContext, q: ListTiersQuery) {
    if (q.deleted && !access.can('tiers:delete'))
      throw new ForbiddenError('Missing permission: tiers:delete (required to list deleted tiers)');
    const rows = await prisma.tier.findMany({
      where: { deletedAt: q.deleted ? { not: null } : null },
      include: { parent: { select: { id: true, code: true, name: true } } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    const childCount = new Map<string, number>();
    for (const r of rows) if (r.parentId && !q.deleted) childCount.set(r.parentId, (childCount.get(r.parentId) ?? 0) + 1);

    const match = (t: Tier) =>
      (!q.status || t.isActive === (q.status === 'active')) &&
      (!q.search || `${t.code} ${t.name}`.toLowerCase().includes(q.search.toLowerCase()));

    if (q.deleted) return rows.filter(match).map((t) => toDto(t));
    // Depth-first walk from the top tiers (no parent, or a parent that is not live).
    const ids = new Set(rows.map((r) => r.id));
    const out: ReturnType<typeof toDto>[] = [];
    const walk = (parentId: string | null, depth: number) => {
      for (const t of rows.filter((r) => (parentId === null ? !r.parentId || !ids.has(r.parentId) : r.parentId === parentId))) {
        if (match(t)) out.push(toDto(t, childCount.get(t.id) ?? 0, depth));
        walk(t.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  },

  async get(access: AccessContext, id: string) {
    const t = await prisma.tier.findUnique({ where: { id }, include: { parent: { select: { id: true, code: true, name: true } } } });
    if (!t || (t.deletedAt && !access.can('tiers:delete'))) throw new NotFoundError('Tier');
    const children = await prisma.tier.count({ where: { parentId: id, deletedAt: null } });
    return toDto(t, children);
  },

  async create(access: AccessContext, input: CreateTierInput, client: ClientInfo) {
    await assertUnique(input.code, input.name);
    await assertParent(input.parentId, input.areaLevel);
    try {
      const created = await prisma.$transaction(async (tx) => {
        const row = await tx.tier.create({ data: { ...input, createdById: access.userId, updatedById: access.userId } });
        await auditService.log(
          { actorId: access.userId, action: TierAudit.CREATED, entityType: ENTITY, entityId: row.id, newValues: input, client },
          tx,
        );
        return row;
      });
      return this.get(access, created.id);
    } catch (err) {
      rethrowUnique(err);
    }
  },

  async update(access: AccessContext, id: string, input: UpdateTierInput, client: ClientInfo) {
    const tier = await findLive(id);
    assertOwnership(access, 'tiers:edit', tier.createdById);
    if (input.name !== undefined) await assertUnique(null, input.name, id);
    const parentId = input.parentId !== undefined ? input.parentId : tier.parentId;
    const areaLevel = input.areaLevel ?? tier.areaLevel;
    if (input.parentId !== undefined || input.areaLevel !== undefined) {
      await assertParent(parentId, areaLevel, id);
      // Sub-tiers must still cover the same or smaller areas.
      if (input.areaLevel !== undefined) {
        const below = await prisma.tier.findFirst({
          where: { parentId: id, deletedAt: null, areaLevel: { in: LEVEL_ORDER.slice(0, LEVEL_ORDER.indexOf(areaLevel)) as never } },
          select: { name: true, areaLevel: true },
        });
        if (below)
          throw new BadRequestError(
            `Sub-tier ${below.name} covers ${LEVEL_LABEL[below.areaLevel]} areas, larger than ${LEVEL_LABEL[areaLevel]}.`,
          );
      }
    }
    const current = { ...tier, marginPercent: tier.marginPercent === null ? null : Number(tier.marginPercent) };
    const { oldValues, newValues, changed } = diff(current as unknown as Record<string, unknown>, input);
    if (!changed) return this.get(access, id);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.tier.update({ where: { id }, data: { ...newValues, updatedById: access.userId } });
        await auditService.log(
          { actorId: access.userId, action: TierAudit.UPDATED, entityType: ENTITY, entityId: id, oldValues, newValues, client },
          tx,
        );
      });
    } catch (err) {
      rethrowUnique(err);
    }
    return this.get(access, id);
  },

  /** Deactivate only with no active sub-tiers; activate only under an active parent. */
  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const tier = await findLive(id);
    assertOwnership(access, 'tiers:edit', tier.createdById);
    if (!isActive) {
      const active = await prisma.tier.findMany({ where: { parentId: id, deletedAt: null, isActive: true }, select: { name: true } });
      if (active.length) throw new ConflictError(`Deactivate its sub-tier(s) first: ${active.map((t) => t.name).join(', ')}`);
    } else if (tier.parentId) {
      const parent = await prisma.tier.findUnique({ where: { id: tier.parentId }, select: { isActive: true, name: true } });
      if (parent && !parent.isActive) throw new BadRequestError(`Parent tier ${parent.name} is inactive. Activate it first.`);
    }
    await prisma.$transaction(async (tx) => {
      await tx.tier.update({ where: { id }, data: { isActive, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: TierAudit.STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: tier.isActive },
          newValues: { isActive },
          client,
        },
        tx,
      );
    });
    return this.get(access, id);
  },

  /** Soft delete, only with no live sub-tiers. Restorable. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const tier = await findLive(id);
    assertOwnership(access, 'tiers:delete', tier.createdById);
    const children = await prisma.tier.count({ where: { parentId: id, deletedAt: null } });
    if (children) throw new ConflictError(`${tier.name} has ${children} sub-tier(s). Move or delete them first.`);
    await prisma.$transaction(async (tx) => {
      await tx.tier.update({ where: { id }, data: { deletedAt: new Date(), isActive: false, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: TierAudit.DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { code: tier.code, name: tier.name },
          client,
        },
        tx,
      );
    });
  },

  /** Comes back inactive; needs a live parent and a free code and name. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const tier = await prisma.tier.findUnique({ where: { id } });
    if (!tier) throw new NotFoundError('Tier');
    if (!tier.deletedAt) throw new BadRequestError('Tier is not deleted');
    if (tier.parentId) {
      const parent = await prisma.tier.findUnique({ where: { id: tier.parentId }, select: { deletedAt: true, name: true } });
      if (parent?.deletedAt) throw new ConflictError(`Its parent tier ${parent.name} is deleted. Restore the parent first.`);
    }
    await assertUnique(tier.code, tier.name, id);
    try {
      await prisma.$transaction(async (tx) => {
        await tx.tier.update({ where: { id }, data: { deletedAt: null, isActive: false, updatedById: access.userId } });
        await auditService.log(
          { actorId: access.userId, action: TierAudit.RESTORED, entityType: ENTITY, entityId: id, newValues: { code: tier.code }, client },
          tx,
        );
      });
    } catch (err) {
      rethrowUnique(err);
    }
    return this.get(access, id);
  },
};
