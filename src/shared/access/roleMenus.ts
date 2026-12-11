import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { SUPER_ADMIN_ROLE } from './accessContext';

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * Which roles show which sidebar items (table role_menus).
 *
 * The default assignment keeps the sidebar consistent with permissions: a role gets the items that
 * are open to everyone and the items whose permissions it holds. It is applied when a role or a
 * menu item is created (and by the migration/seeder), and the admin panel can re-apply it.
 * The Super Admin role is never stored here: it sees every item.
 */
export const roleMenus = {
  /** Live menu items the role should see by default. */
  async defaultMenuIdsForRole(roleId: string, db: Db = prisma): Promise<string[]> {
    const rows = await db.menu.findMany({
      where: {
        deletedAt: null,
        OR: [{ permissions: { none: {} } }, { permissions: { some: { permission: { roles: { some: { roleId } } } } } }],
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  },

  /** Live roles (except Super Admin) that should see an item with these permissions by default. */
  async defaultRoleIdsForMenu(permissionIds: string[], db: Db = prisma): Promise<string[]> {
    const rows = await db.role.findMany({
      where: {
        deletedAt: null,
        code: { not: SUPER_ADMIN_ROLE },
        ...(permissionIds.length && { permissions: { some: { permissionId: { in: permissionIds } } } }),
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  },

  async replaceForRole(roleId: string, menuIds: string[], db: Db): Promise<void> {
    await db.roleMenu.deleteMany({ where: { roleId } });
    if (menuIds.length) await db.roleMenu.createMany({ data: menuIds.map((menuId) => ({ roleId, menuId })), skipDuplicates: true });
  },

  async replaceForMenu(menuId: string, roleIds: string[], db: Db): Promise<void> {
    await db.roleMenu.deleteMany({ where: { menuId } });
    if (roleIds.length) await db.roleMenu.createMany({ data: roleIds.map((roleId) => ({ roleId, menuId })), skipDuplicates: true });
  },
};
