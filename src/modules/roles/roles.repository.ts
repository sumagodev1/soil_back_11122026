import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

export const roleListSelect = {
  id: true,
  name: true,
  code: true,
  description: true,
  isActive: true,
  isSystem: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  _count: {
    select: {
      users: { where: { user: { deletedAt: null } } },
      permissions: { where: { permission: { deletedAt: null } } },
    },
  },
} satisfies Prisma.RoleSelect;

export type RoleListRow = Prisma.RoleGetPayload<{ select: typeof roleListSelect }>;

export function toRoleDto(r: RoleListRow) {
  const { _count, ...rest } = r;
  return { ...rest, userCount: _count.users, permissionCount: _count.permissions };
}

export const rolesRepository = {
  async list(where: Prisma.RoleWhereInput, orderBy: Prisma.RoleOrderByWithRelationInput, skip: number, take: number) {
    const [rows, total] = await prisma.$transaction([
      prisma.role.findMany({ where, orderBy, skip, take, select: roleListSelect }),
      prisma.role.count({ where }),
    ]);
    return { rows, total };
  },

  findById(id: string, db: Db = prisma) {
    return db.role.findUnique({ where: { id }, select: roleListSelect });
  },

  grantsOf(roleId: string, db: Db = prisma) {
    return db.rolePermission.findMany({
      where: { roleId, permission: { deletedAt: null } },
      select: {
        scope: true,
        grantedAt: true,
        permission: {
          select: {
            id: true,
            key: true,
            description: true,
            isActive: true,
            module: { select: { id: true, code: true, name: true } },
            action: { select: { id: true, code: true, name: true } },
          },
        },
      },
      orderBy: { permission: { key: 'asc' } },
    });
  },

  /** Resolves permission ids to keys; only existing, non-deleted permissions are returned. */
  permissionsByIds(ids: string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return prisma.permission.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true, key: true } });
  },
};
