import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import { MASTER_TYPES } from './masters.catalog';
import type { CreateMasterValueInput, ListMasterValuesQuery, UpdateMasterValueInput } from './masters.validator';

const ENTITY = 'master_value';

export const MasterAudit = {
  CREATED: 'MASTER_VALUE_CREATED',
  UPDATED: 'MASTER_VALUE_UPDATED',
  STATUS_CHANGED: 'MASTER_VALUE_STATUS_CHANGED',
} as const;

async function assertNameFree(type: string, name: string, exceptId?: string) {
  const clash = await prisma.masterValue.findFirst({
    where: { type, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { NOT: { id: exceptId } } : {}) },
    select: { isActive: true },
  });
  if (clash) throw new ConflictError(`"${name}" is already in this list${clash.isActive ? '' : ' (inactive: activate it instead)'}`);
}

async function find(type: string, id: string) {
  const v = await prisma.masterValue.findFirst({ where: { id, type } });
  if (!v) throw new NotFoundError('Master value');
  return v;
}

function rethrowUnique(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')
    throw new ConflictError('This name is already in the list');
  throw err;
}

/** SCT master lists. Values are deactivated, never deleted (they may be used in records). Protected by masters:*. */
export const mastersService = {
  async types() {
    const counts = await prisma.masterValue.groupBy({ by: ['type', 'isActive'], _count: { _all: true } });
    return MASTER_TYPES.map(({ defaults: _d, ...t }) => ({
      ...t,
      active: counts.find((c) => c.type === t.code && c.isActive)?._count._all ?? 0,
      inactive: counts.find((c) => c.type === t.code && !c.isActive)?._count._all ?? 0,
    }));
  },

  list(type: string, q: ListMasterValuesQuery) {
    return prisma.masterValue.findMany({
      where: {
        type,
        ...(q.status ? { isActive: q.status === 'active' } : {}),
        ...(q.search ? { name: { contains: q.search, mode: 'insensitive' } } : {}),
      },
      orderBy: q.sort === 'newest' ? [{ createdAt: 'desc' }, { id: 'desc' }] : [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  },

  async create(access: AccessContext, type: string, input: CreateMasterValueInput, client: ClientInfo) {
    await assertNameFree(type, input.name);
    const sortOrder =
      input.sortOrder ?? ((await prisma.masterValue.aggregate({ where: { type }, _max: { sortOrder: true } }))._max.sortOrder ?? 0) + 1;
    try {
      return await prisma.$transaction(async (tx) => {
        const v = await tx.masterValue.create({
          data: {
            type,
            name: input.name,
            translations: input.translations,
            sortOrder,
            createdById: access.userId,
            updatedById: access.userId,
          },
        });
        await auditService.log(
          {
            actorId: access.userId,
            action: MasterAudit.CREATED,
            entityType: ENTITY,
            entityId: v.id,
            newValues: { type, name: v.name },
            client,
          },
          tx,
        );
        return v;
      });
    } catch (err) {
      rethrowUnique(err);
    }
  },

  async update(access: AccessContext, type: string, id: string, input: UpdateMasterValueInput, client: ClientInfo) {
    const v = await find(type, id);
    if (input.name && input.name.toLowerCase() !== v.name.toLowerCase()) await assertNameFree(type, input.name, id);
    const before = { ...v, translations: JSON.stringify(v.translations) };
    const patch = { ...input, ...(input.translations ? { translations: JSON.stringify(input.translations) } : {}) };
    const change = diff(before as unknown as Record<string, unknown>, patch as Record<string, unknown>);
    if (!change.changed) return v;
    try {
      return await prisma.$transaction(async (tx) => {
        const row = await tx.masterValue.update({ where: { id }, data: { ...input, updatedById: access.userId } });
        await auditService.log(
          {
            actorId: access.userId,
            action: MasterAudit.UPDATED,
            entityType: ENTITY,
            entityId: id,
            oldValues: { type, ...change.oldValues },
            newValues: { type, ...change.newValues },
            client,
          },
          tx,
        );
        return row;
      });
    } catch (err) {
      rethrowUnique(err);
    }
  },

  async setStatus(access: AccessContext, type: string, id: string, isActive: boolean, client: ClientInfo) {
    const v = await find(type, id);
    if (v.isActive === isActive) return v;
    return prisma.$transaction(async (tx) => {
      const row = await tx.masterValue.update({ where: { id }, data: { isActive, updatedById: access.userId } });
      await auditService.log(
        {
          actorId: access.userId,
          action: MasterAudit.STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { type, name: v.name, isActive: v.isActive },
          newValues: { isActive },
          client,
        },
        tx,
      );
      return row;
    });
  },
};
