import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import {
  escalationGuard,
  permissionVersion,
  roleMenus,
  SUPER_ADMIN_ROLE,
  type AccessContext,
  type Grant,
} from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { toUserDto, userSelect } from '../users/users.repository';
import { rolesRepository, toRoleDto, type RoleListRow } from './roles.repository';
import type { CreateRoleInput, GrantInput, ListRolesQuery, RoleUsersQuery, UpdateRoleInput } from './roles.validator';

const ENTITY = 'role';

async function getLiveRole(id: string): Promise<RoleListRow> {
  const role = await rolesRepository.findById(id);
  if (!role || role.deletedAt) throw new NotFoundError('Role');
  return role;
}

/** Maps { permissionId, scope } input to { key, scope } (needed by the escalation guard). */
async function toGrants(input: GrantInput[]): Promise<(Grant & { permissionId: string })[]> {
  const found = await rolesRepository.permissionsByIds(input.map((g) => g.permissionId));
  const keyOf = new Map(found.map((p) => [p.id, p.key]));
  const missing = input.filter((g) => !keyOf.has(g.permissionId));
  if (missing.length) throw new NotFoundError(`Permission(s) ${missing.map((m) => m.permissionId).join(', ')}`);
  return input.map((g) => ({ permissionId: g.permissionId, key: keyOf.get(g.permissionId)!, scope: g.scope }));
}

export const rolesService = {
  async list(access: AccessContext, q: ListRolesQuery) {
    if (q.deleted && !access.can('roles:delete')) {
      throw new ForbiddenError('Missing permission: roles:delete (required to list deleted roles)');
    }
    const where: Prisma.RoleWhereInput = {
      deletedAt: q.deleted ? { not: null } : null,
      ...(q.status && { isActive: q.status === 'active' }),
      ...(q.search && {
        OR: [
          { name: { contains: q.search, mode: 'insensitive' } },
          { code: { contains: q.search, mode: 'insensitive' } },
          { description: { contains: q.search, mode: 'insensitive' } },
        ],
      }),
    };
    const { skip, take } = paging(q.page, q.limit);
    const { rows, total } = await rolesRepository.list(where, { [q.sortBy]: q.sortOrder }, skip, take);
    return paginated(rows.map(toRoleDto), total, q.page, q.limit);
  },

  async get(id: string) {
    const role = await getLiveRole(id);
    const grants = await rolesRepository.grantsOf(id);
    return {
      ...toRoleDto(role),
      permissions: grants.map((g) => ({ ...g.permission, scope: g.scope, grantedAt: g.grantedAt })),
    };
  },

  async getPermissions(id: string) {
    await getLiveRole(id);
    const grants = await rolesRepository.grantsOf(id);
    return grants.map((g) => ({ ...g.permission, scope: g.scope, grantedAt: g.grantedAt }));
  },

  async create(access: AccessContext, input: CreateRoleInput, client: ClientInfo) {
    const grants = await toGrants(input.permissions);
    escalationGuard.assertCanGrant(access, grants);
    if (input.menuIds?.length) {
      const found = await prisma.menu.count({ where: { id: { in: input.menuIds }, deletedAt: null } });
      if (found !== input.menuIds.length) throw new NotFoundError('One or more menu items');
    }

    const role = await prisma.$transaction(async (tx) => {
      const created = await tx.role.create({
        data: {
          name: input.name,
          code: input.code,
          description: input.description ?? null,
          isActive: input.isActive,
          isSystem: false,
        },
      });
      if (grants.length) {
        await tx.rolePermission.createMany({
          data: grants.map((g) => ({
            roleId: created.id,
            permissionId: g.permissionId,
            scope: g.scope,
            grantedById: access.userId,
          })),
        });
      }
      // Sidebar: the items chosen in the wizard, or else every item this role may open.
      await roleMenus.replaceForRole(created.id, input.menuIds ?? (await roleMenus.defaultMenuIdsForRole(created.id, tx)), tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.ROLE_CREATED,
          entityType: ENTITY,
          entityId: created.id,
          newValues: {
            name: input.name,
            code: input.code,
            isActive: input.isActive,
            permissions: grants.map((g) => `${g.key}:${g.scope}`),
            ...(input.menuIds && { menuIds: input.menuIds }),
          },
          client,
        },
        tx,
      );
      return rolesRepository.findById(created.id, tx);
    });
    return toRoleDto(role!);
  },

  async update(access: AccessContext, id: string, input: UpdateRoleInput, client: ClientInfo) {
    const role = await getLiveRole(id);
    await escalationGuard.assertCanManageRole(access, id);
    if (role.isSystem && input.name !== undefined && input.name !== role.name) {
      throw new BadRequestError('System roles cannot be renamed');
    }
    const { oldValues, newValues, changed } = diff(role as unknown as Record<string, unknown>, input);
    if (!changed) return toRoleDto(role);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.role.update({ where: { id }, data: newValues });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.ROLE_UPDATED, entityType: ENTITY, entityId: id, oldValues, newValues, client },
        tx,
      );
      return rolesRepository.findById(id, tx);
    });
    return toRoleDto(updated!);
  },

  /** Deactivating a role removes its permissions from every holder at their next request. */
  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const role = await getLiveRole(id);
    await escalationGuard.assertCanManageRole(access, id);
    if (role.isSystem && !isActive) throw new BadRequestError('System roles cannot be deactivated');
    if (role.isActive === isActive) return toRoleDto(role);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.role.update({ where: { id }, data: { isActive } });
      const affected = await permissionVersion.bumpUsersWithRole(id, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.ROLE_STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: role.isActive },
          newValues: { isActive, usersAffected: affected },
          client,
        },
        tx,
      );
      return rolesRepository.findById(id, tx);
    });
    return toRoleDto(updated!);
  },

  /**
   * PUT /roles/:id/permissions - replaces the role's permission set.
   * Computes added / removed / scope-changed so history (grantedAt, grantedBy) is kept for unchanged rows.
   */
  async setPermissions(access: AccessContext, id: string, input: GrantInput[], client: ClientInfo) {
    const role = await getLiveRole(id);
    if (role.code === SUPER_ADMIN_ROLE) {
      throw new BadRequestError('Super Admin implicitly holds every permission; its permissions cannot be edited');
    }
    await escalationGuard.assertCanManageRole(access, id);
    const next = await toGrants(input);
    escalationGuard.assertCanGrant(access, next);

    const current = await rolesRepository.grantsOf(id);
    const currentById = new Map(current.map((g) => [g.permission.id, g]));
    const nextById = new Map(next.map((g) => [g.permissionId, g]));

    const added = next.filter((g) => !currentById.has(g.permissionId));
    const removed = current.filter((g) => !nextById.has(g.permission.id));
    const rescoped = next.filter((g) => {
      const cur = currentById.get(g.permissionId);
      return cur && cur.scope !== g.scope;
    });

    if (added.length + removed.length + rescoped.length > 0) {
      await prisma.$transaction(async (tx) => {
        if (removed.length) {
          await tx.rolePermission.deleteMany({
            where: { roleId: id, permissionId: { in: removed.map((g) => g.permission.id) } },
          });
        }
        if (added.length) {
          await tx.rolePermission.createMany({
            data: added.map((g) => ({ roleId: id, permissionId: g.permissionId, scope: g.scope, grantedById: access.userId })),
          });
        }
        for (const g of rescoped) {
          await tx.rolePermission.update({
            where: { roleId_permissionId: { roleId: id, permissionId: g.permissionId } },
            data: { scope: g.scope, grantedById: access.userId, grantedAt: new Date() },
          });
        }
        const affected = await permissionVersion.bumpUsersWithRole(id, tx);
        await auditService.log(
          {
            actorId: access.userId,
            action: AuditAction.ROLE_PERMISSIONS_UPDATED,
            entityType: ENTITY,
            entityId: id,
            oldValues: {
              removed: removed.map((g) => `${g.permission.key}:${g.scope}`),
              rescopedFrom: rescoped.map((g) => `${g.key}:${currentById.get(g.permissionId)!.scope}`),
            },
            newValues: {
              added: added.map((g) => `${g.key}:${g.scope}`),
              rescopedTo: rescoped.map((g) => `${g.key}:${g.scope}`),
              usersAffected: affected,
            },
            client,
          },
          tx,
        );
      });
    }
    return {
      added: added.length,
      removed: removed.length,
      rescoped: rescoped.length,
      permissions: await this.getPermissions(id),
    };
  },

  async listUsers(id: string, q: RoleUsersQuery) {
    await getLiveRole(id);
    const where: Prisma.UserWhereInput = {
      deletedAt: null,
      roles: { some: { roleId: id } },
      ...(q.search && {
        OR: [
          { email: { contains: q.search, mode: 'insensitive' } },
          { username: { contains: q.search, mode: 'insensitive' } },
          { firstName: { contains: q.search, mode: 'insensitive' } },
          { lastName: { contains: q.search, mode: 'insensitive' } },
        ],
      }),
    };
    const { skip, take } = paging(q.page, q.limit);
    const [rows, total] = await prisma.$transaction([
      prisma.user.findMany({ where, orderBy: { [q.sortBy]: q.sortOrder }, skip, take, select: userSelect }),
      prisma.user.count({ where }),
    ]);
    return paginated(rows.map(toUserDto), total, q.page, q.limit);
  },

  /** Soft delete. Refused for system roles and for roles still assigned to users. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const role = await getLiveRole(id);
    if (role.isSystem) throw new BadRequestError('System roles cannot be deleted');
    await escalationGuard.assertCanManageRole(access, id);
    if (role._count.users > 0) {
      throw new ConflictError(
        `Role is assigned to ${role._count.users} user(s). Remove it from those users before deleting.`,
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.role.update({ where: { id }, data: { deletedAt: new Date(), isActive: false } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.ROLE_DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { name: role.name, code: role.code },
          client,
        },
        tx,
      );
    });
  },

  /** Restores a soft-deleted role (inactive until activated). */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const role = await rolesRepository.findById(id);
    if (!role) throw new NotFoundError('Role');
    if (!role.deletedAt) throw new BadRequestError('Role is not deleted');
    const grants = (await rolesRepository.grantsOf(id)).map((g) => ({ key: g.permission.key, scope: g.scope }));
    escalationGuard.assertCanGrant(access, grants);

    const restored = await prisma.$transaction(async (tx) => {
      await tx.role.update({ where: { id }, data: { deletedAt: null } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.ROLE_RESTORED, entityType: ENTITY, entityId: id, client },
        tx,
      );
      return rolesRepository.findById(id, tx);
    });
    return toRoleDto(restored!);
  },
};
