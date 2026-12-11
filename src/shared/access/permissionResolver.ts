import type { PermissionScope } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { AccessContext, SUPER_ADMIN_ROLE, widerScope, type EffectiveAccessData } from './accessContext';
import { permissionCache } from './permissionCache';

/** A permission only counts while it, its module and its role are all active and not deleted. */
const livePermission = {
  isActive: true,
  deletedAt: null,
  module: { isActive: true, deletedAt: null },
} as const;

async function loadFromDatabase(userId: string, permVersion: number): Promise<EffectiveAccessData> {
  const userRoles = await prisma.userRole.findMany({
    where: { userId, role: { isActive: true, deletedAt: null } },
    select: {
      role: {
        select: {
          id: true,
          code: true,
          name: true,
          permissions: {
            where: { permission: livePermission },
            select: { scope: true, permission: { select: { key: true } } },
          },
        },
      },
    },
  });

  const roles = userRoles.map((ur) => ({ id: ur.role.id, code: ur.role.code, name: ur.role.name }));
  const isSuperAdmin = roles.some((r) => r.code === SUPER_ADMIN_ROLE);
  const permissions = new Map<string, PermissionScope>();

  if (isSuperAdmin) {
    // Super Admin implicitly holds every live permission, including ones added after seeding.
    const all = await prisma.permission.findMany({ where: livePermission, select: { key: true } });
    for (const p of all) permissions.set(p.key, 'ALL');
  } else {
    for (const ur of userRoles) {
      for (const rp of ur.role.permissions) {
        permissions.set(rp.permission.key, widerScope(permissions.get(rp.permission.key), rp.scope));
      }
    }
  }

  return { userId, permVersion, isSuperAdmin, roles, permissions };
}

/**
 * Resolves a user's effective permissions (union over all active roles; widest scope wins).
 * Cached per (userId, permVersion).
 */
export const permissionResolver = {
  /** For the authenticated user: permVersion is already known from the authenticate middleware. */
  async resolve(userId: string, permVersion: number): Promise<AccessContext> {
    const cached = permissionCache.get(userId, permVersion);
    if (cached) return new AccessContext(cached);
    const data = await loadFromDatabase(userId, permVersion);
    permissionCache.set(data);
    return new AccessContext(data);
  },

  /** For any user (e.g. the target of an admin action). Reads the current permVersion first. */
  async resolveForUser(userId: string): Promise<AccessContext | null> {
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { permVersion: true } });
    if (!user) return null;
    return this.resolve(userId, user.permVersion);
  },
};
