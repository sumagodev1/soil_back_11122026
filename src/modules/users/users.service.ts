import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import {
  assertOwnership,
  escalationGuard,
  ownershipFilter,
  permissionResolver,
  permissionVersion,
  type AccessContext,
} from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import { paginated, paging } from '../../utils/pagination';
import { hashPassword } from '../../utils/password';
import type { ClientInfo } from '../../utils/requestContext';
import { toUserDto, usersRepository, type UserRow } from './users.repository';
import type { CreateUserInput, ListUsersQuery, UpdateUserInput } from './users.validator';

const ENTITY = 'user';

async function getLiveUser(id: string): Promise<UserRow> {
  const user = await usersRepository.findById(id);
  if (!user || user.deletedAt) throw new NotFoundError('User');
  return user;
}

async function assertRolesExist(roleIds: string[]): Promise<void> {
  const found = await usersRepository.existingRoleIds(roleIds);
  if (found.length !== roleIds.length) throw new NotFoundError('One or more roles');
}

export const usersService = {
  /** GET /users - OWN scope lists only users the caller created. */
  async list(access: AccessContext, q: ListUsersQuery) {
    if (q.deleted && !access.can('users:delete')) {
      throw new ForbiddenError('Missing permission: users:delete (required to list deleted users)');
    }
    const now = new Date();
    const where: Prisma.UserWhereInput = {
      deletedAt: q.deleted ? { not: null } : null,
      ...ownershipFilter(access, 'users:list'),
      ...(q.status === 'active' && { isActive: true }),
      ...(q.status === 'inactive' && { isActive: false }),
      ...(q.status === 'locked' && { lockedUntil: { gt: now } }),
      ...(q.roleId && { roles: { some: { roleId: q.roleId } } }),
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
    const { rows, total } = await usersRepository.list(where, { [q.sortBy]: q.sortOrder }, skip, take);
    return paginated(rows.map(toUserDto), total, q.page, q.limit);
  },

  async get(access: AccessContext, id: string) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:view', user.createdById);
    return toUserDto(user);
  },

  /** GET /users/:id/access - the user's effective roles and permissions. */
  async getAccess(access: AccessContext, id: string) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:view', user.createdById);
    const target = await permissionResolver.resolveForUser(id);
    return {
      userId: id,
      isSuperAdmin: target!.isSuperAdmin,
      roles: user.roles.map((r) => r.role),
      permissions: target!.toPermissionList(),
      modules: target!.toModuleMap(),
    };
  },

  async create(access: AccessContext, input: CreateUserInput, client: ClientInfo) {
    await assertRolesExist(input.roleIds);
    await escalationGuard.assertCanAssignRoles(access, input.roleIds);
    const passwordHash = await hashPassword(input.password);
    const { roleIds, password: _password, ...data } = input;

    const user = await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: {
          ...data,
          passwordHash,
          passwordChangedAt: new Date(),
          createdById: access.userId,
          updatedById: access.userId,
        },
      });
      await usersRepository.replaceRoles(created.id, roleIds, access.userId, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.USER_CREATED,
          entityType: ENTITY,
          entityId: created.id,
          newValues: { ...data, roleIds },
          client,
        },
        tx,
      );
      return usersRepository.findById(created.id, tx);
    });
    return toUserDto(user!);
  },

  async update(access: AccessContext, id: string, input: UpdateUserInput, client: ClientInfo) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:edit', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'edit');

    const { oldValues, newValues, changed } = diff(user as unknown as Record<string, unknown>, input);
    if (!changed) return toUserDto(user);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { ...newValues, updatedById: access.userId } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.USER_UPDATED, entityType: ENTITY, entityId: id, oldValues, newValues, client },
        tx,
      );
      return usersRepository.findById(id, tx);
    });
    return toUserDto(updated!);
  },

  /** Deactivating ends every session of the user immediately. */
  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:edit', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'status');
    if (user.isActive === isActive) return toUserDto(user);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { isActive, updatedById: access.userId } });
      let sessionsRevoked = 0;
      if (!isActive) sessionsRevoked = (await usersRepository.revokeSessions(id, tx)).count;
      await permissionVersion.bumpUsers([id], tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.USER_STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: user.isActive },
          newValues: { isActive, sessionsRevoked },
          client,
        },
        tx,
      );
      return usersRepository.findById(id, tx);
    });
    return toUserDto(updated!);
  },

  /** PUT /users/:id/roles - replaces the full role set. */
  async setRoles(access: AccessContext, id: string, roleIds: string[], client: ClientInfo) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:edit', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'roles');
    await assertRolesExist(roleIds);
    await escalationGuard.assertCanAssignRoles(access, roleIds);

    const before = user.roles.map((r) => r.role);
    const updated = await prisma.$transaction(async (tx) => {
      await usersRepository.replaceRoles(id, roleIds, access.userId, tx);
      await tx.user.update({ where: { id }, data: { updatedById: access.userId } });
      await permissionVersion.bumpUsers([id], tx);
      const after = await usersRepository.findById(id, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.USER_ROLES_UPDATED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { roles: before.map((r) => r.code) },
          newValues: { roles: after!.roles.map((r) => r.role.code) },
          client,
        },
        tx,
      );
      return after;
    });
    return toUserDto(updated!);
  },

  /** Admin sets a new password; the user's sessions end and the account is unlocked. */
  async resetPassword(access: AccessContext, id: string, newPassword: string, client: ClientInfo) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:edit', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'reset_password');
    const passwordHash = await hashPassword(newPassword);

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: {
          passwordHash,
          passwordChangedAt: new Date(),
          failedLoginCount: 0,
          lockedUntil: null,
          updatedById: access.userId,
        },
      });
      await tx.passwordResetToken.updateMany({ where: { userId: id, usedAt: null }, data: { usedAt: new Date() } });
      const { count } = await usersRepository.revokeSessions(id, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.USER_PASSWORD_RESET_BY_ADMIN,
          entityType: ENTITY,
          entityId: id,
          newValues: { sessionsRevoked: count },
          client,
        },
        tx,
      );
    });
  },

  async unlock(access: AccessContext, id: string, client: ClientInfo) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:edit', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'status');
    if (!user.lockedUntil && user.failedLoginCount === 0) return toUserDto(user);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { lockedUntil: null, failedLoginCount: 0 } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.USER_UNLOCKED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { lockedUntil: user.lockedUntil, failedLoginCount: user.failedLoginCount },
          client,
        },
        tx,
      );
      return usersRepository.findById(id, tx);
    });
    return toUserDto(updated!);
  },

  /** Soft delete: the row stays for history, the account is deactivated and all sessions end. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const user = await getLiveUser(id);
    assertOwnership(access, 'users:delete', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'delete');

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: { deletedAt: new Date(), isActive: false, updatedById: access.userId },
      });
      const { count } = await usersRepository.revokeSessions(id, tx);
      await permissionVersion.bumpUsers([id], tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.USER_DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { email: user.email, username: user.username, roles: user.roles.map((r) => r.role.code) },
          newValues: { sessionsRevoked: count },
          client,
        },
        tx,
      );
    });
  },

  /** Restores a soft-deleted user. The account stays inactive until an admin activates it. */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const user = await usersRepository.findById(id);
    if (!user) throw new NotFoundError('User');
    if (!user.deletedAt) throw new BadRequestError('User is not deleted');
    assertOwnership(access, 'users:delete', user.createdById);
    await escalationGuard.assertCanManageUser(access, id, 'delete');

    const restored = await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { deletedAt: null, updatedById: access.userId } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.USER_RESTORED, entityType: ENTITY, entityId: id, client },
        tx,
      );
      return usersRepository.findById(id, tx);
    });
    return toUserDto(restored!);
  },
};
