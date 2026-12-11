import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

export const menuSelect = {
  id: true,
  parentId: true,
  title: true,
  icon: true,
  route: true,
  sortOrder: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  module: { select: { id: true, code: true, name: true } },
  permissions: { select: { permission: { select: { id: true, key: true, isActive: true } } } },
  roles: { select: { role: { select: { id: true, code: true, name: true, isActive: true } } } },
} satisfies Prisma.MenuSelect;

export type MenuRow = Prisma.MenuGetPayload<{ select: typeof menuSelect }>;

export const toMenuDto = ({ permissions, roles, ...m }: MenuRow) => ({
  ...m,
  permissions: permissions.map((p) => p.permission).sort((a, b) => a.key.localeCompare(b.key)),
  /** Roles whose sidebar shows this item (Super Admin sees every item and is never listed). */
  roles: roles.map((r) => r.role).sort((a, b) => a.name.localeCompare(b.name)),
});

export const menusRepository = {
  allLive: () => prisma.menu.findMany({ where: { deletedAt: null }, select: menuSelect }),
  /** Deleted items, newest first, with the title of their parent (live or not). */
  allDeleted: () =>
    prisma.menu.findMany({
      where: { deletedAt: { not: null } },
      orderBy: [{ deletedAt: 'desc' }, { title: 'asc' }],
      select: { ...menuSelect, parent: { select: { id: true, title: true, deletedAt: true } } },
    }),
  findById: (id: string, db: Db = prisma) => db.menu.findUnique({ where: { id }, select: menuSelect }),
  async parentMap(): Promise<Map<string, string | null>> {
    const rows = await prisma.menu.findMany({ where: { deletedAt: null }, select: { id: true, parentId: true } });
    return new Map(rows.map((r) => [r.id, r.parentId]));
  },
  async replacePermissions(menuId: string, permissionIds: string[], db: Db) {
    await db.menuPermission.deleteMany({ where: { menuId } });
    if (permissionIds.length) {
      await db.menuPermission.createMany({ data: permissionIds.map((permissionId) => ({ menuId, permissionId })) });
    }
  },
};
