import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

export const moduleSelect = {
  id: true,
  parentId: true,
  code: true,
  name: true,
  description: true,
  sortOrder: true,
  isActive: true,
  isSystem: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  parent: { select: { id: true, code: true, name: true } },
  permissions: {
    where: { deletedAt: null },
    select: { id: true, key: true, isActive: true, action: { select: { id: true, code: true, name: true, sortOrder: true } } },
    orderBy: { action: { sortOrder: 'asc' } },
  },
  _count: { select: { children: { where: { deletedAt: null } } } },
} satisfies Prisma.ModuleSelect;

export type ModuleRow = Prisma.ModuleGetPayload<{ select: typeof moduleSelect }>;

export const toModuleDto = ({ _count, ...m }: ModuleRow) => ({ ...m, childCount: _count.children });

export const modulesRepository = {
  async list(where: Prisma.ModuleWhereInput, orderBy: Prisma.ModuleOrderByWithRelationInput, skip: number, take: number) {
    const [rows, total] = await prisma.$transaction([
      prisma.module.findMany({ where, orderBy, skip, take, select: moduleSelect }),
      prisma.module.count({ where }),
    ]);
    return { rows, total };
  },
  all: () =>
    prisma.module.findMany({ where: { deletedAt: null }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: moduleSelect }),
  findById: (id: string, db: Db = prisma) => db.module.findUnique({ where: { id }, select: moduleSelect }),
  /** id -> parentId for every live module (cycle detection). */
  async parentMap(): Promise<Map<string, string | null>> {
    const rows = await prisma.module.findMany({ where: { deletedAt: null }, select: { id: true, parentId: true } });
    return new Map(rows.map((r) => [r.id, r.parentId]));
  },
  actionsByCodes: (codes: string[]) =>
    prisma.action.findMany({ where: { code: { in: codes }, deletedAt: null }, select: { id: true, code: true, name: true } }),
};
