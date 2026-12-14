import { Prisma, type Designation } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import type { CreateDesignationInput, ListDesignationsQuery, UpdateDesignationInput } from './designations.validator';

const ENTITY = 'designation';

/** SCT audit actions (the RBAC audit log accepts any name). */
export const DesignationAudit = {
  CREATED: 'DESIGNATION_CREATED',
  UPDATED: 'DESIGNATION_UPDATED',
  STATUS_CHANGED: 'DESIGNATION_STATUS_CHANGED',
  DELETED: 'DESIGNATION_DELETED',
  RESTORED: 'DESIGNATION_RESTORED',
} as const;

function rethrowUnique(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw new ConflictError('A designation with this code or name already exists');
  }
  throw err;
}

async function findLive(id: string): Promise<Designation> {
  const d = await prisma.designation.findUnique({ where: { id } });
  if (!d || d.deletedAt) throw new NotFoundError('Designation');
  return d;
}

async function assertUnique(code: string | null, name: string | null, exceptId?: string) {
  const not = exceptId ? { NOT: { id: exceptId } } : {};
  if (code && (await prisma.designation.findFirst({ where: { code, deletedAt: null, ...not }, select: { id: true } }))) {
    throw new ConflictError(`Designation code ${code} already exists`);
  }
  if (
    name &&
    (await prisma.designation.findFirst({
      where: { name: { equals: name, mode: 'insensitive' }, deletedAt: null, ...not },
      select: { id: true },
    }))
  ) {
    throw new ConflictError(`Designation "${name}" already exists`);
  }
}

async function write(
  access: AccessContext,
  id: string,
  data: Prisma.DesignationUpdateInput,
  audit: { action: string; oldValues?: Record<string, unknown>; newValues?: Record<string, unknown> },
  client: ClientInfo,
) {
  try {
    return await prisma.$transaction(async (tx) => {
      const row = await tx.designation.update({ where: { id }, data: { ...data, updatedById: access.userId } });
      await auditService.log({ actorId: access.userId, entityType: ENTITY, entityId: id, client, ...audit }, tx);
      return row;
    });
  } catch (err) {
    rethrowUnique(err);
  }
}

/** Officer Designations (SCT). A label only: it grants no access. Protected by designations:*. */
export const designationsService = {
  async list(access: AccessContext, q: ListDesignationsQuery) {
    if (q.deleted && !access.can('designations:delete')) {
      throw new ForbiddenError('Missing permission: designations:delete (required to list deleted designations)');
    }
    return prisma.designation.findMany({
      where: {
        deletedAt: q.deleted ? { not: null } : null,
        ...(q.status ? { isActive: q.status === 'active' } : {}),
        ...(q.search
          ? { OR: [{ code: { contains: q.search, mode: 'insensitive' } }, { name: { contains: q.search, mode: 'insensitive' } }] }
          : {}),
      },
      orderBy: q.sort === 'newest' ? [{ createdAt: 'desc' }, { id: 'desc' }] : [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
  },

  async get(access: AccessContext, id: string) {
    const d = await prisma.designation.findUnique({ where: { id } });
    if (!d || (d.deletedAt && !access.can('designations:delete'))) throw new NotFoundError('Designation');
    return d;
  },

  async create(access: AccessContext, input: CreateDesignationInput, client: ClientInfo) {
    await assertUnique(input.code, input.name);
    try {
      return await prisma.$transaction(async (tx) => {
        const row = await tx.designation.create({ data: { ...input, createdById: access.userId, updatedById: access.userId } });
        await auditService.log(
          { actorId: access.userId, action: DesignationAudit.CREATED, entityType: ENTITY, entityId: row.id, newValues: input, client },
          tx,
        );
        return row;
      });
    } catch (err) {
      rethrowUnique(err);
    }
  },

  async update(access: AccessContext, id: string, input: UpdateDesignationInput, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'designations:edit', d.createdById);
    if (input.name !== undefined) await assertUnique(null, input.name, id);
    const { oldValues, newValues, changed } = diff(d as unknown as Record<string, unknown>, input);
    if (!changed) return d;
    return write(access, id, newValues, { action: DesignationAudit.UPDATED, oldValues, newValues }, client);
  },

  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'designations:edit', d.createdById);
    return write(
      access,
      id,
      { isActive },
      { action: DesignationAudit.STATUS_CHANGED, oldValues: { isActive: d.isActive }, newValues: { isActive } },
      client,
    );
  },

  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const d = await findLive(id);
    assertOwnership(access, 'designations:delete', d.createdById);
    await write(
      access,
      id,
      { deletedAt: new Date(), isActive: false },
      { action: DesignationAudit.DELETED, oldValues: { code: d.code, name: d.name } },
      client,
    );
  },

  /** Comes back inactive; needs its code and name still free. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const d = await prisma.designation.findUnique({ where: { id } });
    if (!d) throw new NotFoundError('Designation');
    if (!d.deletedAt) throw new BadRequestError('Designation is not deleted');
    await assertUnique(d.code, d.name, id);
    return write(
      access,
      id,
      { deletedAt: null, isActive: false },
      { action: DesignationAudit.RESTORED, newValues: { code: d.code } },
      client,
    );
  },
};
