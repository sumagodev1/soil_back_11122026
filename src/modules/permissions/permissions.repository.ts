import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

export const permissionSelect = {
  id: true,
  key: true,
  description: true,
  isActive: true,
  isSystem: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  module: { select: { id: true, code: true, name: true, isActive: true } },
  action: { select: { id: true, code: true, name: true } },
  _count: { select: { roles: { where: { role: { deletedAt: null } } } } },
} satisfies Prisma.PermissionSelect;

export type PermissionRow = Prisma.PermissionGetPayload<{ select: typeof permissionSelect }>;

export const toPermissionDto = ({ _count, ...p }: PermissionRow) => ({ ...p, roleCount: _count.roles });

export const permissionsRepository = {
  async list(where: Prisma.PermissionWhereInput, orderBy: Prisma.PermissionOrderByWithRelationInput, skip: number, take: number) {
    const [rows, total] = await prisma.$transaction([
      prisma.permission.findMany({ where, orderBy, skip, take, select: permissionSelect }),
      prisma.permission.count({ where }),
    ]);
    return { rows, total };
  },
  findById: (id: string, db: Db = prisma) => db.permission.findUnique({ where: { id }, select: permissionSelect }),
  findByModuleAction: (moduleId: string, actionId: string) =>
    prisma.permission.findUnique({ where: { moduleId_actionId: { moduleId, actionId } }, select: permissionSelect }),
};
