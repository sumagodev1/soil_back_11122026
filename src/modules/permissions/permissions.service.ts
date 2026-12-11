import type { PermissionScope, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { permissionVersion, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { permissionsRepository, toPermissionDto, type PermissionRow } from './permissions.repository';
import type { CreatePermissionInput, ListPermissionsQuery } from './permissions.validator';

const ENTITY = 'permission';

async function getLivePermission(id: string): Promise<PermissionRow> {
  const p = await permissionsRepository.findById(id);
  if (!p || p.deletedAt) throw new NotFoundError('Permission');
  return p;
}

export interface MatrixCell {
  permissionId: string;
  key: string;
  isActive: boolean;
  /** Present only when the matrix is requested for a role: the scope the role holds, or null. */
  granted?: PermissionScope | null;
}

export const permissionsService = {
  async list(access: AccessContext, q: ListPermissionsQuery) {
    if (q.deleted && !access.can('permissions:delete')) {
      throw new ForbiddenError('Missing permission: permissions:delete (required to list deleted permissions)');
    }
    const where: Prisma.PermissionWhereInput = {
      deletedAt: q.deleted ? { not: null } : null,
      ...(q.moduleId && { moduleId: q.moduleId }),
      ...(q.actionId && { actionId: q.actionId }),
      ...(q.status && { isActive: q.status === 'active' }),
      ...(q.search && {
        OR: [
          { key: { contains: q.search, mode: 'insensitive' } },
          { description: { contains: q.search, mode: 'insensitive' } },
        ],
      }),
    };
    const { skip, take } = paging(q.page, q.limit);
    const { rows, total } = await permissionsRepository.list(where, { [q.sortBy]: q.sortOrder }, skip, take);
    return paginated(rows.map(toPermissionDto), total, q.page, q.limit);
  },

  /**
   * GET /permissions/matrix - modules (rows) x actions (columns). A cell is null when that
   * module does not support the action. With ?roleId the role's grants are filled in, which is
   * exactly what the frontend Permission Matrix component renders and edits.
   */
  async matrix(access: AccessContext, roleId?: string) {
    if (roleId && !access.can('roles:view')) throw new ForbiddenError('Missing permission: roles:view');
    const [actions, modules, grants] = await Promise.all([
      prisma.action.findMany({
        where: { deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: { id: true, code: true, name: true },
      }),
      prisma.module.findMany({
        where: { deletedAt: null },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          parentId: true,
          code: true,
          name: true,
          isActive: true,
          permissions: {
            where: { deletedAt: null, action: { deletedAt: null } },
            select: { id: true, key: true, isActive: true, action: { select: { code: true } } },
          },
        },
      }),
      roleId
        ? prisma.rolePermission.findMany({ where: { roleId }, select: { permissionId: true, scope: true } })
        : Promise.resolve(null),
    ]);
    if (roleId) {
      const role = await prisma.role.findUnique({ where: { id: roleId }, select: { deletedAt: true } });
      if (!role || role.deletedAt) throw new NotFoundError('Role');
    }
    const grantOf = grants ? new Map(grants.map((g) => [g.permissionId, g.scope])) : null;

    // Depth-first order so sub-modules follow their parent; depth lets the UI indent them.
    const byParent = new Map<string | null, typeof modules>();
    for (const m of modules) byParent.set(m.parentId, [...(byParent.get(m.parentId) ?? []), m]);
    const rows: {
      id: string;
      code: string;
      name: string;
      isActive: boolean;
      depth: number;
      parentId: string | null;
      cells: Record<string, MatrixCell | null>;
    }[] = [];
    const walk = (parentId: string | null, depth: number) => {
      for (const m of byParent.get(parentId) ?? []) {
        const cells: Record<string, MatrixCell | null> = {};
        for (const a of actions) {
          const p = m.permissions.find((x) => x.action.code === a.code);
          cells[a.code] = p
            ? { permissionId: p.id, key: p.key, isActive: p.isActive, ...(grantOf && { granted: grantOf.get(p.id) ?? null }) }
            : null;
        }
        rows.push({ id: m.id, code: m.code, name: m.name, isActive: m.isActive, depth, parentId: m.parentId, cells });
        walk(m.id, depth + 1);
      }
    };
    walk(null, 0);
    return { actions, modules: rows, ...(roleId && { roleId }) };
  },

  async get(id: string) {
    return toPermissionDto(await getLivePermission(id));
  },

  /** Creates module:action. A previously deleted permission for the same pair is restored instead. */
  async create(access: AccessContext, input: CreatePermissionInput, client: ClientInfo) {
    const [module, action] = await Promise.all([
      prisma.module.findUnique({ where: { id: input.moduleId } }),
      prisma.action.findUnique({ where: { id: input.actionId } }),
    ]);
    if (!module || module.deletedAt) throw new NotFoundError('Module');
    if (!action || action.deletedAt) throw new NotFoundError('Action');

    const existing = await permissionsRepository.findByModuleAction(module.id, action.id);
    if (existing && !existing.deletedAt) throw new ConflictError(`Permission ${existing.key} already exists`);

    const description = input.description ?? `${action.name} ${module.name}`;
    const saved = await prisma.$transaction(async (tx) => {
      const p = existing
        ? await tx.permission.update({ where: { id: existing.id }, data: { deletedAt: null, isActive: true, description } })
        : await tx.permission.create({
            data: { moduleId: module.id, actionId: action.id, key: `${module.code}:${action.code}`, description },
          });
      // A restored permission brings back its old role grants, so its holders are affected too.
      if (existing) await permissionVersion.bumpUsersWithPermission(p.id, tx);
      else await permissionVersion.bumpSuperAdmins(tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.PERMISSION_CREATED,
          entityType: ENTITY,
          entityId: p.id,
          newValues: { key: p.key, description, restored: !!existing },
          client,
        },
        tx,
      );
      return permissionsRepository.findById(p.id, tx);
    });
    return toPermissionDto(saved!);
  },

  async update(access: AccessContext, id: string, description: string | null, client: ClientInfo) {
    const p = await getLivePermission(id);
    if (p.description === description) return toPermissionDto(p);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.permission.update({ where: { id }, data: { description } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.PERMISSION_UPDATED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { description: p.description },
          newValues: { description },
          client,
        },
        tx,
      );
      return permissionsRepository.findById(id, tx);
    });
    return toPermissionDto(updated!);
  },

  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const p = await getLivePermission(id);
    if (p.isSystem && !isActive) throw new BadRequestError('System permissions cannot be deactivated');
    if (p.isActive === isActive) return toPermissionDto(p);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.permission.update({ where: { id }, data: { isActive } });
      const affected = await permissionVersion.bumpUsersWithPermission(id, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.PERMISSION_STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: p.isActive },
          newValues: { isActive, usersAffected: affected },
          client,
        },
        tx,
      );
      return permissionsRepository.findById(id, tx);
    });
    return toPermissionDto(updated!);
  },

  /**
   * Brings back a deleted permission, inactive: its old role grants and menu links come back with
   * it, but take effect only once it is activated. Its module and action must not be deleted.
   */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const p = await permissionsRepository.findById(id);
    if (!p) throw new NotFoundError('Permission');
    if (!p.deletedAt) throw new BadRequestError('Permission is not deleted');
    const [module, action] = await Promise.all([
      prisma.module.findUnique({ where: { id: p.module.id }, select: { deletedAt: true } }),
      prisma.action.findUnique({ where: { id: p.action.id }, select: { deletedAt: true } }),
    ]);
    if (!module || module.deletedAt) throw new ConflictError(`Restore module ${p.module.name} first`);
    if (!action || action.deletedAt) throw new ConflictError(`Restore action ${p.action.name} first`);
    const restored = await prisma.$transaction(async (tx) => {
      await tx.permission.update({ where: { id }, data: { deletedAt: null, isActive: false } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.PERMISSION_RESTORED, entityType: ENTITY, entityId: id, newValues: { key: p.key }, client },
        tx,
      );
      return permissionsRepository.findById(id, tx);
    });
    return toPermissionDto(restored!);
  },

  /** Soft delete. Role grants are kept so restoring the permission brings them back. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const p = await getLivePermission(id);
    if (p.isSystem) throw new BadRequestError('System permissions cannot be deleted');
    await prisma.$transaction(async (tx) => {
      const affected = await permissionVersion.bumpUsersWithPermission(id, tx);
      await tx.permission.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.PERMISSION_DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { key: p.key, roleCount: p._count.roles },
          newValues: { usersAffected: affected },
          client,
        },
        tx,
      );
    });
  },
};
