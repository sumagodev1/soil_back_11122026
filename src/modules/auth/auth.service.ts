import { randomUUID } from 'node:crypto';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import { AppError, BadRequestError, UnauthorizedError } from '../../shared/errors/AppError';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { mailService, passwordResetEmail } from '../../shared/mail/mail.service';
import { generateToken, sha256 } from '../../utils/crypto';
import { signAccessToken } from '../../utils/jwt';
import { logger } from '../../utils/logger';
import { hashPassword, verifyPassword } from '../../utils/password';
import type { ClientInfo } from '../../utils/requestContext';
import { authRepository, type AuthUserRow } from './auth.repository';
import type { ChangePasswordInput, ForgotPasswordInput, LoginInput, ResetPasswordInput } from './auth.validator';

export interface AuthUser {
  id: string;
  email: string;
  username: string;
  firstName: string;
  lastName: string | null;
  phone: string | null;
  avatarUrl: string | null;
  lastLoginAt: Date | null;
  roles: { id: string; code: string; name: string }[];
}

export interface SessionTokens {
  accessToken: string;
  tokenType: 'Bearer';
  /** Access token lifetime in seconds. */
  expiresIn: number;
  /** Raw refresh token - only ever placed in the HTTP-only cookie, never in a response body. */
  refreshToken: string;
  refreshTokenExpiresAt: Date;
}

export function toAuthUser(row: AuthUserRow): AuthUser {
  const { roles, ...rest } = row;
  return { ...rest, roles: roles.map((r) => r.role) };
}

/** Generic message for every login failure that must not reveal whether the account exists. */
const INVALID_CREDENTIALS = 'Invalid email/username or password';

/**
 * bcrypt hash of a random value, compared against when the account does not exist so that
 * "unknown user" and "wrong password" take the same time (prevents user enumeration by timing).
 */
let dummyHashPromise: Promise<string> | null = null;
const dummyHash = () => (dummyHashPromise ??= hashPassword(generateToken(16)));

const refreshExpiry = () => new Date(Date.now() + env.REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);

async function issueSession(
  user: { id: string; permVersion: number },
  client: ClientInfo,
  familyId: string = randomUUID(),
  db: Parameters<typeof authRepository.createRefreshToken>[1] = prisma,
): Promise<SessionTokens & { tokenId: string; familyId: string }> {
  const refreshToken = generateToken();
  const expiresAt = refreshExpiry();
  const row = await authRepository.createRefreshToken(
    {
      userId: user.id,
      tokenHash: sha256(refreshToken),
      familyId,
      ipAddress: client.ipAddress,
      userAgent: client.userAgent,
      expiresAt,
    },
    db,
  );
  const access = signAccessToken({ userId: user.id, sessionId: familyId, permVersion: user.permVersion });
  return {
    accessToken: access.token,
    tokenType: 'Bearer',
    expiresIn: access.expiresIn,
    refreshToken,
    refreshTokenExpiresAt: expiresAt,
    tokenId: row.id,
    familyId,
  };
}

/** Background part of forgot-password: create a single-use reset token and e-mail the link. */
async function processForgotPassword(input: ForgotPasswordInput, client: ClientInfo): Promise<void> {
  const user = await authRepository.findActiveUserByEmail(input.email);
  if (!user) return;

  const rawToken = generateToken(32);
  const expiresAt = new Date(Date.now() + env.PASSWORD_RESET_TTL_MINUTES * 60_000);

  await prisma.$transaction(async (tx) => {
    await authRepository.invalidateResetTokens(user.id, tx); // only the newest link works
    await authRepository.createResetToken({ userId: user.id, tokenHash: sha256(rawToken), expiresAt }, tx);
    await auditService.log(
      {
        actorId: user.id,
        action: AuditAction.AUTH_PASSWORD_RESET_REQUESTED,
        entityType: 'user',
        entityId: user.id,
        client,
      },
      tx,
    );
  });

  const link = `${env.FRONTEND_URL}/reset-password?token=${encodeURIComponent(rawToken)}`;
  await mailService.send(
    passwordResetEmail({ to: user.email, name: user.firstName, link, ttlMinutes: env.PASSWORD_RESET_TTL_MINUTES }),
  );
}

export const authService = {
  /**
   * POST /auth/login
   * Order of checks: user exists -> not locked -> password -> active.
   * The password is verified before revealing "inactive", so the status of an account
   * is never disclosed to someone who does not know its password.
   */
  async login(input: LoginInput, client: ClientInfo): Promise<{ user: AuthUser; tokens: SessionTokens }> {
    const attempt = (userId: string | null, success: boolean, failureReason?: string) =>
      authRepository.recordLoginAttempt({
        userId,
        email: input.identifier.toLowerCase().slice(0, 255),
        ipAddress: client.ipAddress,
        userAgent: client.userAgent,
        success,
        failureReason: failureReason ?? null,
      });

    const user = await authRepository.findUserForLogin(input.identifier);

    if (!user) {
      await verifyPassword(input.password, await dummyHash());
      await attempt(null, false, 'USER_NOT_FOUND');
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await attempt(user.id, false, 'ACCOUNT_LOCKED');
      const minutes = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60_000);
      throw new AppError(
        423,
        'ACCOUNT_LOCKED',
        `Account is temporarily locked after too many failed attempts. Try again in ${minutes} minute(s).`,
      );
    }

    const passwordOk = await verifyPassword(input.password, user.passwordHash);
    if (!passwordOk) {
      const failures = await authRepository.incrementFailedLogins(user.id);
      await attempt(user.id, false, 'INVALID_PASSWORD');
      if (failures >= env.MAX_FAILED_LOGIN_ATTEMPTS) {
        const until = new Date(Date.now() + env.ACCOUNT_LOCK_MINUTES * 60_000);
        await authRepository.lockUser(user.id, until);
        await auditService.log({
          actorId: user.id,
          action: AuditAction.AUTH_ACCOUNT_LOCKED,
          entityType: 'user',
          entityId: user.id,
          newValues: { lockedUntil: until, failedAttempts: failures },
          client,
        });
      }
      throw new UnauthorizedError(INVALID_CREDENTIALS);
    }

    if (!user.isActive) {
      await attempt(user.id, false, 'ACCOUNT_INACTIVE');
      throw new AppError(403, 'ACCOUNT_INACTIVE', 'Your account has been deactivated. Contact an administrator.');
    }

    const { tokens, authUser } = await prisma.$transaction(async (tx) => {
      await authRepository.markLoginSuccess(user.id, tx);
      const session = await issueSession(user, client, undefined, tx);
      await authRepository.recordLoginAttempt(
        {
          userId: user.id,
          email: user.email,
          ipAddress: client.ipAddress,
          userAgent: client.userAgent,
          success: true,
        },
        tx,
      );
      await auditService.log(
        {
          actorId: user.id,
          action: AuditAction.AUTH_LOGIN,
          entityType: 'session',
          entityId: session.familyId,
          client,
        },
        tx,
      );
      const row = await authRepository.findAuthUser(user.id, tx);
      return { tokens: session, authUser: row! };
    });

    return { user: toAuthUser(authUser), tokens };
  },

  /**
   * POST /auth/refresh - refresh-token rotation with reuse detection.
   * Each refresh token works exactly once. Presenting an already-rotated token means it was
   * copied (stolen or replayed): the whole session family is revoked and the user must log in again.
   */
  async refresh(rawToken: string, client: ClientInfo): Promise<SessionTokens> {
    const stored = await authRepository.findRefreshTokenByHash(sha256(rawToken));
    if (!stored) throw new AppError(401, 'INVALID_REFRESH_TOKEN', 'Invalid session, please log in again');

    const reuse = async () => {
      await authRepository.revokeFamily(stored.familyId);
      await auditService.log({
        actorId: stored.userId,
        action: AuditAction.AUTH_TOKEN_REUSE_DETECTED,
        entityType: 'session',
        entityId: stored.familyId,
        client,
      });
      logger.warn({ userId: stored.userId, familyId: stored.familyId }, 'Refresh token reuse detected');
      return new AppError(401, 'TOKEN_REUSE_DETECTED', 'Session invalidated for security reasons, please log in again');
    };

    if (stored.revokedAt) {
      if (stored.replacedBy) throw await reuse();
      throw new AppError(401, 'SESSION_REVOKED', 'Your session has ended, please log in again');
    }
    if (stored.expiresAt <= new Date()) {
      throw new AppError(401, 'SESSION_EXPIRED', 'Your session has expired, please log in again');
    }
    if (!stored.user.isActive || stored.user.deletedAt) {
      await authRepository.revokeFamily(stored.familyId);
      throw new AppError(401, 'ACCOUNT_INACTIVE', 'Your account has been deactivated');
    }

    const result = await prisma.$transaction(async (tx) => {
      const next = await issueSession(stored.user, client, stored.familyId, tx);
      const rotated = await authRepository.markRotated(stored.id, next.tokenId, tx);
      if (!rotated) return null; // a concurrent request already used this token
      return next;
    });
    if (!result) throw await reuse();
    return result;
  },

  /** POST /auth/logout - ends the session the refresh cookie belongs to. Always succeeds. */
  async logout(rawToken: string | null, client: ClientInfo): Promise<void> {
    if (!rawToken) return;
    const stored = await authRepository.findRefreshTokenByHash(sha256(rawToken));
    if (!stored) return;
    await authRepository.revokeFamily(stored.familyId);
    await auditService.log({
      actorId: stored.userId,
      action: AuditAction.AUTH_LOGOUT,
      entityType: 'session',
      entityId: stored.familyId,
      client,
    });
  },

  /** POST /auth/logout-all - ends every session of the current user on every device. */
  async logoutAll(userId: string, client: ClientInfo): Promise<number> {
    const { count } = await authRepository.revokeAllForUser(userId);
    await auditService.log({
      actorId: userId,
      action: AuditAction.AUTH_LOGOUT_ALL,
      entityType: 'user',
      entityId: userId,
      newValues: { sessionsRevoked: count },
      client,
    });
    return count;
  },

  /**
   * POST /auth/forgot-password - always answers the same way, whether or not the e-mail exists.
   * All work (lookup, token, e-mail) runs in the background after the response is decided,
   * so neither the body nor the response time reveals whether the account exists.
   */
  async forgotPassword(input: ForgotPasswordInput, client: ClientInfo): Promise<void> {
    void processForgotPassword(input, client).catch((err) =>
      logger.error({ err }, 'Failed to process password reset request'),
    );
  },

  /** POST /auth/reset-password - single-use token; ends every existing session of the user. */
  async resetPassword(input: ResetPasswordInput, client: ClientInfo): Promise<void> {
    const invalid = () => new AppError(400, 'INVALID_RESET_TOKEN', 'This reset link is invalid or has expired');

    const stored = await authRepository.findResetTokenByHash(sha256(input.token));
    if (!stored || stored.usedAt || stored.expiresAt <= new Date()) throw invalid();
    if (!stored.user.isActive || stored.user.deletedAt) throw invalid();

    if (await verifyPassword(input.newPassword, stored.user.passwordHash)) {
      throw new BadRequestError('New password must be different from the current password', [
        { field: 'newPassword', message: 'Must differ from the current password' },
      ]);
    }
    const newHash = await hashPassword(input.newPassword);

    await prisma.$transaction(async (tx) => {
      if (!(await authRepository.consumeResetToken(stored.id, tx))) throw invalid();
      await authRepository.updatePassword(stored.userId, newHash, tx);
      await authRepository.invalidateResetTokens(stored.userId, tx);
      await authRepository.revokeAllForUser(stored.userId, tx);
      await auditService.log(
        {
          actorId: stored.userId,
          action: AuditAction.AUTH_PASSWORD_RESET,
          entityType: 'user',
          entityId: stored.userId,
          client,
        },
        tx,
      );
    });
  },

  /**
   * PUT /auth/change-password - requires the current password. Every OTHER session is ended;
   * the current session continues with a fresh access token (returned to the caller).
   */
  async changePassword(
    auth: { userId: string; sessionId: string },
    input: ChangePasswordInput,
    client: ClientInfo,
  ): Promise<{ accessToken: string; tokenType: 'Bearer'; expiresIn: number; sessionsRevoked: number }> {
    const user = await prisma.user.findUnique({ where: { id: auth.userId } });
    if (!user || user.deletedAt || !user.isActive) throw new UnauthorizedError();

    if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
      throw new BadRequestError('Current password is incorrect', [
        { field: 'currentPassword', message: 'Incorrect password' },
      ]);
    }
    if (input.newPassword === input.currentPassword) {
      throw new BadRequestError('New password must be different from the current password', [
        { field: 'newPassword', message: 'Must differ from the current password' },
      ]);
    }
    const newHash = await hashPassword(input.newPassword);

    const sessionsRevoked = await prisma.$transaction(async (tx) => {
      await authRepository.updatePassword(user.id, newHash, tx);
      await authRepository.invalidateResetTokens(user.id, tx);
      const { count } = await authRepository.revokeAllForUser(user.id, tx, auth.sessionId);
      await auditService.log(
        {
          actorId: user.id,
          action: AuditAction.AUTH_PASSWORD_CHANGED,
          entityType: 'user',
          entityId: user.id,
          newValues: { otherSessionsRevoked: count },
          client,
        },
        tx,
      );
      return count;
    });

    const access = signAccessToken({ userId: user.id, sessionId: auth.sessionId, permVersion: user.permVersion });
    return { accessToken: access.token, tokenType: 'Bearer', expiresIn: access.expiresIn, sessionsRevoked };
  },

  issueSession,
};
