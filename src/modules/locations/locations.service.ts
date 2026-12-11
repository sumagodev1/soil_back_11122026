import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paging, paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { locationsRepository, toLocationDto } from './locations.repository';
import { childLevels, LEVEL_LABEL, PARENT_LEVELS } from './locations.rules';
import { isUuid } from './locations.validator';
import type {
  CreateLocationInput,
  ListLocationsQuery,
  LocationLevelName,
  LocationOptionsQuery,
  UpdateLocationInput,
} from './locations.validator';

const ENTITY = 'location';

/** SCT audit actions. The RBAC audit log accepts any action name, so none are added to the RBAC list. */
export const LocationAudit = {
  CREATED: 'LOCATION_CREATED',
  UPDATED: 'LOCATION_UPDATED',
  STATUS_CHANGED: 'LOCATION_STATUS_CHANGED',
  DELETED: 'LOCATION_DELETED',
  RESTORED: 'LOCATION_RESTORED',
} as const;

const OPTIONS_LIMIT = 2000;

async function assertUniqueName(parentId: string | null, name: string, exceptId?: string, db?: Prisma.TransactionClient) {
  if (await locationsRepository.siblingWithName(parentId, name, exceptId, db)) {
    throw new ConflictError(`"${name}" already exists here`);
  }
}

async function assertUniqueCode(
  level: LocationLevelName,
  code: string | null | undefined,
  exceptId?: string,
  db?: Prisma.TransactionClient,
) {
  if (!code) return;
  const other = await locationsRepository.levelWithCode(level, code, exceptId, db);
  if (other) throw new ConflictError(`LGD code ${code} is already used by ${LEVEL_LABEL[level]} "${other.name}"`);
}

/** Deepest chain below a State: Division → District → Taluka → Village. */
const MAX_DEPTH = 4;

/** Locations that have `ancestorId` as parent, grandparent … at any depth of the tree. */
function underAncestor(ancestorId: string): Prisma.LocationWhereInput {
  const levels: Prisma.LocationWhereInput[] = [{ parentId: ancestorId }];
  for (let d = 1; d < MAX_DEPTH; d++) levels.push({ parent: levels[d - 1]! });
  return { OR: levels };
}

/** The database's unique indexes are the last line of defence against two requests racing. */
function rethrowUnique(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw new ConflictError('A location with this name or LGD code already exists here');
  }
  throw err;
}

/**
 * Location master (SCT). Uses the RBAC system as it is: permission keys locations:*,
 * ALL/OWN scope through the shared helpers, and the shared audit log.
 */
export const locationsService = {
  async list(access: AccessContext, q: ListLocationsQuery) {
    if (q.deleted && !access.can('locations:delete')) {
      throw new ForbiddenError('Missing permission: locations:delete (required to list deleted locations)');
    }
    const where: Prisma.LocationWhereInput = {
      ...ownershipFilter(access, 'locations:list'),
      deletedAt: q.deleted ? { not: null } : null,
      ...(q.parentId === 'root' ? { parentId: null } : q.parentId ? { parentId: q.parentId } : {}),
      ...(q.level ? { level: q.level } : {}),
      ...(q.status ? { isActive: q.status === 'active' } : {}),
      ...(q.search ? { OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { code: { startsWith: q.search } }] } : {}),
      ...(q.ancestorId ? { AND: [underAncestor(q.ancestorId)] } : {}),
    };
    // A malformed ancestor id matches nothing (an unknown one simply finds no rows).
    if (q.ancestorId && !isUuid(q.ancestorId)) return paginated([], 0, q.page, q.limit);
    const { skip, take } = paging(q.page, q.limit);
    const { items, total } = await locationsRepository.list(where, { [q.sortBy]: q.sortOrder }, skip, take);
    const paths = await locationsRepository.paths(items.map((l) => l.id));
    return paginated(
      items.map((l) => ({ ...toLocationDto(l), path: paths.get(l.id) ?? [] })),
      total,
      q.page,
      q.limit,
    );
  },

  /** Active children of a location (or the States), for cascading pickers. */
  async options(q: LocationOptionsQuery) {
    const parentId = q.parentId === 'root' ? null : q.parentId;
    const rows = await prisma.location.findMany({
      where: { parentId, deletedAt: null, isActive: true, ...(q.level ? { level: q.level } : {}) },
      orderBy: { name: 'asc' },
      take: OPTIONS_LIMIT,
      select: { id: true, name: true, level: true, code: true },
    });
    return rows;
  },

  /** One location with its path (State … parent) and the levels a new child may have. */
  async get(access: AccessContext, id: string) {
    const row = await locationsRepository.findById(id);
    if (!row) throw new NotFoundError('Location');
    if (row.deletedAt && !access.can('locations:delete')) throw new NotFoundError('Location');
    assertOwnership(access, 'locations:view', null);
    return { ...toLocationDto(row), path: await locationsRepository.ancestors(id), childLevels: childLevels(row.level) };
  },

  async create(access: AccessContext, input: CreateLocationInput, client: ClientInfo) {
    const parentId = input.parentId ?? null;
    let parentLevel: LocationLevelName | null = null;
    if (parentId) {
      const parent = await locationsRepository.findById(parentId);
      if (!parent || parent.deletedAt) throw new BadRequestError('Parent location not found');
      if (!parent.isActive) throw new BadRequestError(`${LEVEL_LABEL[parent.level]} "${parent.name}" is inactive. Activate it first.`);
      parentLevel = parent.level;
    }
    if (!PARENT_LEVELS[input.level].includes(parentLevel)) {
      const allowed = childLevels(parentLevel).map((l) => LEVEL_LABEL[l]);
      throw new BadRequestError(
        parentLevel
          ? `A ${LEVEL_LABEL[input.level]} cannot be added under a ${LEVEL_LABEL[parentLevel]}. Allowed here: ${allowed.join(', ') || 'none'}.`
          : `A ${LEVEL_LABEL[input.level]} needs a parent. Only a State can be added at the top level.`,
      );
    }
    await assertUniqueName(parentId, input.name);
    await assertUniqueCode(input.level, input.code);
    if (input.latitude != null && input.level !== 'VILLAGE') throw new BadRequestError('Only villages have coordinates');

    try {
      const created = await prisma.$transaction(async (tx) => {
        const row = await tx.location.create({
          data: {
            parentId,
            level: input.level,
            name: input.name,
            code: input.code ?? null,
            latitude: input.latitude ?? null,
            longitude: input.longitude ?? null,
            isActive: input.isActive,
            createdById: access.userId,
            updatedById: access.userId,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: LocationAudit.CREATED,
            entityType: ENTITY,
            entityId: row.id,
            newValues: { parentId, level: input.level, name: input.name, code: input.code ?? null, isActive: input.isActive },
            client,
          },
          tx,
        );
        return locationsRepository.findById(row.id, tx);
      });
      return toLocationDto(created!);
    } catch (err) {
      rethrowUnique(err);
    }
  },

  async update(access: AccessContext, id: string, input: UpdateLocationInput, client: ClientInfo) {
    const row = await prisma.location.findUnique({ where: { id } });
    if (!row || row.deletedAt) throw new NotFoundError('Location');
    assertOwnership(access, 'locations:edit', row.createdById);
    if (input.name !== undefined) await assertUniqueName(row.parentId, input.name, id);
    if (input.code !== undefined) await assertUniqueCode(row.level, input.code, id);
    if (input.latitude != null && row.level !== 'VILLAGE') throw new BadRequestError('Only villages have coordinates');

    const before = {
      ...row,
      latitude: row.latitude === null ? null : Number(row.latitude),
      longitude: row.longitude === null ? null : Number(row.longitude),
    };
    const { oldValues, newValues, changed } = diff(before as unknown as Record<string, unknown>, input);
    if (!changed) return toLocationDto((await locationsRepository.findById(id))!);
    try {
      const updated = await prisma.$transaction(async (tx) => {
        await tx.location.update({ where: { id }, data: { ...newValues, updatedById: access.userId } });
        await auditService.log(
          { actorId: access.userId, action: LocationAudit.UPDATED, entityType: ENTITY, entityId: id, oldValues, newValues, client },
          tx,
        );
        return locationsRepository.findById(id, tx);
      });
      return toLocationDto(updated!);
    } catch (err) {
      rethrowUnique(err);
    }
  },

  /**
   * Deactivating also deactivates everything below it (a District takes its Talukas and Villages
   * with it). Activating affects only this location, and needs its parent to be active.
   */
  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const row = await prisma.location.findUnique({ where: { id } });
    if (!row || row.deletedAt) throw new NotFoundError('Location');
    assertOwnership(access, 'locations:edit', row.createdById);
    if (isActive && row.parentId) {
      const parent = await prisma.location.findUnique({ where: { id: row.parentId }, select: { isActive: true, name: true, level: true } });
      if (parent && !parent.isActive) {
        throw new BadRequestError(`${LEVEL_LABEL[parent.level]} "${parent.name}" is inactive. Activate it first.`);
      }
    }
    const result = await prisma.$transaction(async (tx) => {
      const below = isActive ? [] : await locationsRepository.descendantIds(id, tx);
      await tx.location.update({ where: { id }, data: { isActive, updatedById: access.userId } });
      const cascaded = below.length
        ? (
            await tx.location.updateMany({
              where: { id: { in: below }, isActive: true },
              data: { isActive: false, updatedById: access.userId },
            })
          ).count
        : 0;
      await auditService.log(
        {
          actorId: access.userId,
          action: LocationAudit.STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: row.isActive },
          newValues: { isActive, ...(cascaded ? { alsoDeactivated: cascaded } : {}) },
          client,
        },
        tx,
      );
      return { location: await locationsRepository.findById(id, tx), cascaded };
    });
    return { ...toLocationDto(result.location!), alsoDeactivated: result.cascaded };
  },

  /** Soft delete. Only a location with no live sub-locations can be deleted; it can be restored. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const row = await prisma.location.findUnique({ where: { id } });
    if (!row || row.deletedAt) throw new NotFoundError('Location');
    assertOwnership(access, 'locations:delete', row.createdById);
    const children = await prisma.location.count({ where: { parentId: id, deletedAt: null } });
    if (children > 0) {
      throw new ConflictError(
        `"${row.name}" has ${children} sub-location(s). Delete or deactivate them first, or deactivate this one instead.`,
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.location.update({ where: { id }, data: { deletedAt: new Date(), isActive: false, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: LocationAudit.DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { name: row.name, level: row.level },
          client,
        },
        tx,
      );
    });
  },

  /** Comes back inactive. Needs its parent to be live, and its name and code still free. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const row = await prisma.location.findUnique({ where: { id } });
    if (!row) throw new NotFoundError('Location');
    if (!row.deletedAt) throw new BadRequestError('Location is not deleted');
    if (row.parentId) {
      const parent = await prisma.location.findUnique({ where: { id: row.parentId }, select: { deletedAt: true, name: true } });
      if (parent?.deletedAt) throw new ConflictError(`Its parent "${parent.name}" is deleted. Restore the parent first.`);
    }
    await assertUniqueName(row.parentId, row.name, id);
    await assertUniqueCode(row.level, row.code, id);
    try {
      const restored = await prisma.$transaction(async (tx) => {
        await tx.location.update({ where: { id }, data: { deletedAt: null, isActive: false, updatedById: access.userId } });
        await auditService.log(
          {
            actorId: access.userId,
            action: LocationAudit.RESTORED,
            entityType: ENTITY,
            entityId: id,
            newValues: { name: row.name },
            client,
          },
          tx,
        );
        return locationsRepository.findById(id, tx);
      });
      return toLocationDto(restored!);
    } catch (err) {
      rethrowUnique(err);
    }
  },
};
