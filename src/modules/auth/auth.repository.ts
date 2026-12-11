import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

type Db = Prisma.TransactionClient | typeof prisma;

/** Fields returned to the client as "the logged-in user". */
export const authUserSelect = {
  id: true,
  email: true,
  username: true,
  firstName: true,
  lastName: true,
  phone: true,
  avatarUrl: true,
  lastLoginAt: true,
  roles: {
    where: { role: { isActive: true, deletedAt: null } },
    select: { role: { select: { id: true, code: true, name: true } } },
  },
} satisfies Prisma.UserSelect;

export type AuthUserRow = Prisma.UserGetPayload<{ select: typeof authUserSelect }>;

/** All database access for authentication lives here; the service holds the rules. */
export const authRepository = {
  findUserForLogin(identifier: string) {
    const value = identifier.trim();
    return prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [{ email: value.toLowerCase() }, { username: value }],
      },
    });
  },

  findActiveUserByEmail(email: string) {
    return prisma.user.findFirst({ where: { email, deletedAt: null, isActive: true } });
  },

  findAuthUser(userId: string, db: Db = prisma) {
    return db.user.findUnique({ where: { id: userId }, select: authUserSelect });
  },

  recordLoginAttempt(data: Prisma.LoginAttemptUncheckedCreateInput, db: Db = prisma) {
    return db.loginAttempt.create({ data });
  },

  /** Atomically increments the failure counter and returns the new value. */
  async incrementFailedLogins(userId: string): Promise<number> {
    const user = await prisma.user.update({
      where: { id: userId },
      data: { failedLoginCount: { increment: 1 } },
      select: { failedLoginCount: true },
    });
    return user.failedLoginCount;
  },

  lockUser(userId: string, until: Date) {
    return prisma.user.update({ where: { id: userId }, data: { lockedUntil: until, failedLoginCount: 0 } });
  },

  markLoginSuccess(userId: string, db: Db = prisma) {
    return db.user.update({
      where: { id: userId },
      data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
  },

  // ---------- refresh tokens ----------

  createRefreshToken(data: Prisma.RefreshTokenUncheckedCreateInput, db: Db = prisma) {
    return db.refreshToken.create({ data });
  },

  findRefreshTokenByHash(tokenHash: string) {
    return prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, isActive: true, deletedAt: true, permVersion: true } } },
    });
  },

  /**
   * Marks a token as rotated only if it is still unrevoked. Returns false when another request
   * rotated it first (race) - the caller then treats it as reuse.
   */
  async markRotated(tokenId: string, replacedBy: string, db: Db): Promise<boolean> {
    const now = new Date();
    const result = await db.refreshToken.updateMany({
      where: { id: tokenId, revokedAt: null },
      data: { revokedAt: now, replacedBy, lastUsedAt: now },
    });
    return result.count === 1;
  },

  revokeFamily(familyId: string, db: Db = prisma) {
    return db.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  },

  revokeAllForUser(userId: string, db: Db = prisma, exceptFamilyId?: string) {
    return db.refreshToken.updateMany({
      where: { userId, revokedAt: null, ...(exceptFamilyId ? { familyId: { not: exceptFamilyId } } : {}) },
      data: { revokedAt: new Date() },
    });
  },

  // ---------- password reset ----------

  invalidateResetTokens(userId: string, db: Db = prisma) {
    return db.passwordResetToken.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: new Date() },
    });
  },

  createResetToken(data: Prisma.PasswordResetTokenUncheckedCreateInput, db: Db = prisma) {
    return db.passwordResetToken.create({ data });
  },

  findResetTokenByHash(tokenHash: string) {
    return prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: { select: { id: true, isActive: true, deletedAt: true, passwordHash: true } } },
    });
  },

  /** Single-use guard: only succeeds for the first caller. */
  async consumeResetToken(tokenId: string, db: Db): Promise<boolean> {
    const result = await db.passwordResetToken.updateMany({
      where: { id: tokenId, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    return result.count === 1;
  },

  updatePassword(userId: string, passwordHash: string, db: Db) {
    return db.user.update({
      where: { id: userId },
      data: { passwordHash, passwordChangedAt: new Date(), failedLoginCount: 0, lockedUntil: null },
    });
  },
};
