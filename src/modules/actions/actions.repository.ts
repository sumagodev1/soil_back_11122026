import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

export const actionSelect = {
  id: true,
  code: true,
  name: true,
  sortOrder: true,
  isSystem: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  _count: { select: { permissions: { where: { deletedAt: null } } } },
} satisfies Prisma.ActionSelect;

export type ActionRow = Prisma.ActionGetPayload<{ select: typeof actionSelect }>;

export const toActionDto = ({ _count, ...a }: ActionRow) => ({ ...a, permissionCount: _count.permissions });

export const actionsRepository = {
  list: (deleted = false) =>
    prisma.action.findMany({
      where: { deletedAt: deleted ? { not: null } : null },
      orderBy: deleted ? [{ deletedAt: 'desc' }] : [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: actionSelect,
    }),
  findByCode: (code: string) => prisma.action.findUnique({ where: { code }, select: actionSelect }),
  findById: (id: string, db: Prisma.TransactionClient | typeof prisma = prisma) =>
    db.action.findUnique({ where: { id }, select: actionSelect }),
  /** Live permissions that use the action. */
  usageCount: (id: string) => prisma.permission.count({ where: { actionId: id, deletedAt: null } }),
};
