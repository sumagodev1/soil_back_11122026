import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { permissionCache } from './permissionCache';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Invalidation API. Call one of these (inside the same transaction as the change) whenever
 * something that affects effective permissions changes. Bumping users.perm_version makes every
 * access token issued before the change answer 401 TOKEN_STALE; the frontend refreshes once and
 * receives a token - and permissions - that reflect the change. Nothing has to wait for a TTL.
 *
 *  - user's roles changed                         -> bumpUsers([userId])
 *  - role permissions / role status changed       -> bumpUsersWithRole(roleId)
 *  - permission activated/deactivated/deleted     -> bumpUsersWithPermission(permissionId)
 *  - module activated/deactivated/deleted         -> bumpAllUsers()
 *  - permissions created or restored              -> bumpSuperAdmins()
 */
export const permissionVersion = {
  async bumpUsers(userIds: string[], db: Db = prisma): Promise<number> {
    if (userIds.length === 0) return 0;
    const { count } = await db.user.updateMany({
      where: { id: { in: userIds } },
      data: { permVersion: { increment: 1 } },
    });
    permissionCache.invalidateUsers(userIds);
    return count;
  },

  async bumpUsersWithRole(roleId: string, db: Db = prisma): Promise<number> {
    const rows = await db.userRole.findMany({ where: { roleId }, select: { userId: true } });
    return this.bumpUsers(rows.map((r) => r.userId), db);
  },

  async bumpUsersWithPermission(permissionId: string, db: Db = prisma): Promise<number> {
    const rows = await db.userRole.findMany({
      where: { role: { permissions: { some: { permissionId } } } },
      select: { userId: true },
      distinct: ['userId'],
    });
    // Super Admins hold every permission implicitly, so they are affected too.
    const supers = await db.userRole.findMany({
      where: { role: { code: 'SUPER_ADMIN' } },
      select: { userId: true },
    });
    const ids = [...new Set([...rows, ...supers].map((r) => r.userId))];
    return this.bumpUsers(ids, db);
  },

  /** Super Admins implicitly hold every permission: call after creating or restoring permissions. */
  async bumpSuperAdmins(db: Db = prisma): Promise<number> {
    const rows = await db.userRole.findMany({ where: { role: { code: 'SUPER_ADMIN' } }, select: { userId: true } });
    return this.bumpUsers(rows.map((r) => r.userId), db);
  },

  async bumpAllUsers(db: Db = prisma): Promise<number> {
    const { count } = await db.user.updateMany({ data: { permVersion: { increment: 1 } } });
    permissionCache.clear();
    return count;
  },
};
