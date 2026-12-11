import type { PermissionScope } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { ForbiddenError, NotFoundError } from '../errors/AppError';
import { scopeCovers, SUPER_ADMIN_ROLE, type AccessContext } from './accessContext';
import { permissionResolver } from './permissionResolver';

/**
 * Privilege-escalation rules. Enforced in services (backend), never only in the UI.
 * Super Admin passes every check.
 *
 *  1. You can only grant permissions you hold yourself, with no wider scope than yours.
 *  2. You can only assign roles whose permissions are all within your own.
 *  3. Only a Super Admin can assign the SUPER_ADMIN role or modify a system role.
 *  4. You cannot change your own roles or status, or delete yourself.
 *  5. You can only manage users whose permissions are all within your own
 *     (an admin cannot take over a more powerful account, e.g. by resetting its password).
 */

export interface Grant {
  key: string;
  scope: PermissionScope;
}

function exceeding(actor: AccessContext, grants: Grant[]): string[] {
  if (actor.isSuperAdmin) return [];
  return grants
    .filter((g) => !scopeCovers(actor.scopeOf(g.key), g.scope))
    .map((g) => (actor.scopeOf(g.key) ? `${g.key} (${g.scope})` : g.key));
}

async function roleGrants(roleIds: string[]) {
  const roles = await prisma.role.findMany({
    where: { id: { in: roleIds }, deletedAt: null },
    select: {
      id: true,
      code: true,
      name: true,
      isSystem: true,
      permissions: { select: { scope: true, permission: { select: { key: true } } } },
    },
  });
  return roles.map((r) => ({
    ...r,
    grants: r.permissions.map((p) => ({ key: p.permission.key, scope: p.scope })),
  }));
}

export type UserAction = 'edit' | 'roles' | 'status' | 'delete' | 'reset_password';

export const escalationGuard = {
  /** Rule 1 - before saving a role's permission set. */
  assertCanGrant(actor: AccessContext, grants: Grant[]): void {
    const over = exceeding(actor, grants);
    if (over.length) {
      throw new ForbiddenError(`You cannot grant permissions you do not hold: ${over.join(', ')}`);
    }
  },

  /** Rules 2 & 3 - before assigning roles to a user. */
  async assertCanAssignRoles(actor: AccessContext, roleIds: string[]): Promise<void> {
    if (actor.isSuperAdmin || roleIds.length === 0) return;
    const roles = await roleGrants(roleIds);
    if (roles.length !== new Set(roleIds).size) throw new NotFoundError('One or more roles');
    for (const role of roles) {
      if (role.code === SUPER_ADMIN_ROLE) {
        throw new ForbiddenError('Only a Super Admin can assign the Super Admin role');
      }
      const over = exceeding(actor, role.grants);
      if (over.length) {
        throw new ForbiddenError(`Role "${role.name}" has permissions you do not hold: ${over.join(', ')}`);
      }
    }
  },

  /** Rule 3 + rule 1 - before editing, deleting or changing the permissions of a role. */
  async assertCanManageRole(actor: AccessContext, roleId: string): Promise<void> {
    if (actor.isSuperAdmin) return;
    const [role] = await roleGrants([roleId]);
    if (!role) throw new NotFoundError('Role');
    if (role.isSystem) throw new ForbiddenError('Only a Super Admin can modify a system role');
    const over = exceeding(actor, role.grants);
    if (over.length) {
      throw new ForbiddenError(`Role "${role.name}" has permissions you do not hold: ${over.join(', ')}`);
    }
  },

  /** Rules 4 & 5 - before any admin action on another user account. */
  async assertCanManageUser(actor: AccessContext, targetUserId: string, action: UserAction): Promise<void> {
    if (actor.userId === targetUserId && action !== 'edit') {
      const what = { roles: 'roles', status: 'status', delete: 'account', reset_password: 'password this way' }[action];
      throw new ForbiddenError(
        action === 'delete'
          ? 'You cannot delete your own account'
          : action === 'reset_password'
            ? 'Use change-password to change your own password'
            : `You cannot change your own ${what}`,
      );
    }
    if (actor.isSuperAdmin) return;

    const target = await permissionResolver.resolveForUser(targetUserId);
    if (!target) throw new NotFoundError('User');
    if (target.isSuperAdmin) throw new ForbiddenError('Only a Super Admin can manage a Super Admin account');

    const over = exceeding(actor, target.toPermissionList());
    if (over.length) {
      throw new ForbiddenError('You cannot manage a user who has permissions you do not hold');
    }
  },
};
