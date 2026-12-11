import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

/** Never includes password_hash. */
export const userSelect = {
  id: true,
  email: true,
  username: true,
  firstName: true,
  lastName: true,
  phone: true,
  avatarUrl: true,
  isActive: true,
  lockedUntil: true,
  failedLoginCount: true,
  lastLoginAt: true,
  createdById: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
  createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
  roles: {
    where: { role: { deletedAt: null } },
    select: { role: { select: { id: true, code: true, name: true, isActive: true } } },
    orderBy: { role: { name: 'asc' } },
  },
} satisfies Prisma.UserSelect;

export type UserRow = Prisma.UserGetPayload<{ select: typeof userSelect }>;

export function toUserDto(u: UserRow) {
  const { roles, failedLoginCount, ...rest } = u;
  return {
    ...rest,
    isLocked: !!u.lockedUntil && u.lockedUntil > new Date(),
    failedLoginCount,
    roles: roles.map((r) => r.role),
  };
}

export const usersRepository = {
  async list(where: Prisma.UserWhereInput, orderBy: Prisma.UserOrderByWithRelationInput, skip: number, take: number) {
    const [rows, total] = await prisma.$transaction([
      prisma.user.findMany({ where, orderBy, skip, take, select: userSelect }),
      prisma.user.count({ where }),
    ]);
    return { rows, total };
  },

  findById(id: string, db: Db = prisma) {
    return db.user.findUnique({ where: { id }, select: userSelect });
  },

  findRaw(id: string) {
    return prisma.user.findUnique({ where: { id } });
  },

  async existingRoleIds(roleIds: string[]): Promise<string[]> {
    if (roleIds.length === 0) return [];
    const rows = await prisma.role.findMany({ where: { id: { in: roleIds }, deletedAt: null }, select: { id: true } });
    return rows.map((r) => r.id);
  },

  async currentRoleIds(userId: string, db: Db = prisma): Promise<string[]> {
    const rows = await db.userRole.findMany({ where: { userId }, select: { roleId: true } });
    return rows.map((r) => r.roleId);
  },

  async replaceRoles(userId: string, roleIds: string[], assignedById: string, db: Db) {
    await db.userRole.deleteMany({ where: { userId, roleId: { notIn: roleIds } } });
    if (roleIds.length) {
      await db.userRole.createMany({
        data: roleIds.map((roleId) => ({ userId, roleId, assignedById })),
        skipDuplicates: true,
      });
    }
  },

  revokeSessions(userId: string, db: Db) {
    return db.refreshToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
  },
};
