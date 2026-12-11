import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { permissionVersion, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { toTree, wouldCreateCycle } from '../../utils/tree';
import { modulesRepository, toModuleDto, type ModuleRow } from './modules.repository';
import type { CreateModuleInput, ListModulesQuery, UpdateModuleInput } from './modules.validator';

const ENTITY = 'module';

async function getLiveModule(id: string): Promise<ModuleRow> {
  const m = await modulesRepository.findById(id);
  if (!m || m.deletedAt) throw new NotFoundError('Module');
  return m;
}

async function assertParent(parentId: string | null | undefined, selfId?: string): Promise<void> {
  if (!parentId) return;
  const parent = await modulesRepository.findById(parentId);
  if (!parent || parent.deletedAt) throw new NotFoundError('Parent module');
  if (selfId && wouldCreateCycle(await modulesRepository.parentMap(), selfId, parentId)) {
    throw new BadRequestError('A module cannot be moved under itself or one of its descendants');
  }
}

/**
 * Modules are the functional areas of the application. Creating a module also creates its
 * permissions ("<code>:<action>") for the chosen actions - this is how a new feature is plugged
 * into RBAC without code changes. The code is immutable because permission keys are built from it.
 */
export const modulesService = {
  async list(access: AccessContext, q: ListModulesQuery) {
    if (q.deleted && !access.can('modules:delete')) {
      throw new ForbiddenError('Missing permission: modules:delete (required to list deleted modules)');
    }
    const where: Prisma.ModuleWhereInput = {
      deletedAt: q.deleted ? { not: null } : null,
      ...(q.status && { isActive: q.status === 'active' }),
      ...(q.parentId && { parentId: q.parentId }),
      ...(q.search && {
        OR: [
          { name: { contains: q.search, mode: 'insensitive' } },
          { code: { contains: q.search, mode: 'insensitive' } },
        ],
      }),
    };
    const { skip, take } = paging(q.page, q.limit);
    const { rows, total } = await modulesRepository.list(where, { [q.sortBy]: q.sortOrder }, skip, take);
    return paginated(rows.map(toModuleDto), total, q.page, q.limit);
  },

  async tree() {
    return toTree((await modulesRepository.all()).map(toModuleDto));
  },

  async get(id: string) {
    return toModuleDto(await getLiveModule(id));
  },

  async create(access: AccessContext, input: CreateModuleInput, client: ClientInfo) {
    await assertParent(input.parentId);
    const actions = await modulesRepository.actionsByCodes(input.actions);
    const unknown = input.actions.filter((c) => !actions.some((a) => a.code === c));
    if (unknown.length) throw new NotFoundError(`Action(s) ${unknown.join(', ')}`);

    const created = await prisma.$transaction(async (tx) => {
      const { actions: _a, ...data } = input;
      const m = await tx.module.create({ data: { ...data, parentId: input.parentId ?? null, isSystem: false } });
      if (actions.length) {
        await tx.permission.createMany({
          data: actions.map((a) => ({
            moduleId: m.id,
            actionId: a.id,
            key: `${m.code}:${a.code}`,
            description: `${a.name} ${m.name}`,
          })),
        });
        await permissionVersion.bumpSuperAdmins(tx);
      }
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MODULE_CREATED,
          entityType: ENTITY,
          entityId: m.id,
          newValues: { ...data, permissions: actions.map((a) => `${m.code}:${a.code}`) },
          client,
        },
        tx,
      );
      return modulesRepository.findById(m.id, tx);
    });
    return toModuleDto(created!);
  },

  async update(access: AccessContext, id: string, input: UpdateModuleInput, client: ClientInfo) {
    const m = await getLiveModule(id);
    if (input.parentId !== undefined) await assertParent(input.parentId, id);
    const { oldValues, newValues, changed } = diff(m as unknown as Record<string, unknown>, input);
    if (!changed) return toModuleDto(m);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.module.update({ where: { id }, data: newValues });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.MODULE_UPDATED, entityType: ENTITY, entityId: id, oldValues, newValues, client },
        tx,
      );
      return modulesRepository.findById(id, tx);
    });
    return toModuleDto(updated!);
  },

  /** An inactive module switches off all of its permissions for everyone. */
  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const m = await getLiveModule(id);
    if (m.isSystem && !isActive) throw new BadRequestError('System modules cannot be deactivated');
    if (m.isActive === isActive) return toModuleDto(m);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.module.update({ where: { id }, data: { isActive } });
      await permissionVersion.bumpAllUsers(tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MODULE_STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: m.isActive },
          newValues: { isActive },
          client,
        },
        tx,
      );
      return modulesRepository.findById(id, tx);
    });
    return toModuleDto(updated!);
  },

  /** Soft-deletes the module and its permissions. Refused for system modules and modules with children. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const m = await getLiveModule(id);
    if (m.isSystem) throw new BadRequestError('System modules cannot be deleted');
    if (m._count.children > 0) throw new ConflictError('Delete or move the sub-modules first');
    await prisma.$transaction(async (tx) => {
      const now = new Date();
      await tx.module.update({ where: { id }, data: { deletedAt: now, isActive: false } });
      await tx.permission.updateMany({ where: { moduleId: id, deletedAt: null }, data: { deletedAt: now } });
      await permissionVersion.bumpAllUsers(tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MODULE_DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { code: m.code, name: m.name, permissions: m.permissions.map((p) => p.key) },
          client,
        },
        tx,
      );
    });
  },

  /** Restores the module (inactive) and the permissions deleted with it. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const m = await modulesRepository.findById(id);
    if (!m) throw new NotFoundError('Module');
    if (!m.deletedAt) throw new BadRequestError('Module is not deleted');
    if (m.parentId) await assertParent(m.parentId);
    const restored = await prisma.$transaction(async (tx) => {
      await tx.module.update({ where: { id }, data: { deletedAt: null } });
      await tx.permission.updateMany({ where: { moduleId: id, deletedAt: m.deletedAt }, data: { deletedAt: null } });
      await permissionVersion.bumpAllUsers(tx);
      await auditService.log(
        { actorId: access.userId, action: AuditAction.MODULE_RESTORED, entityType: ENTITY, entityId: id, client },
        tx,
      );
      return modulesRepository.findById(id, tx);
    });
    return toModuleDto(restored!);
  },
};
