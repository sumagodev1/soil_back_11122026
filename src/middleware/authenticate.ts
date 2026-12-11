import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../database/prisma';
import { AppError, UnauthorizedError } from '../shared/errors/AppError';
import { verifyAccessToken } from '../utils/jwt';

/**
 * Protects a route with a Bearer access token. On every request it checks, against the database:
 *  1. the JWT signature, issuer, audience and expiry;
 *  2. the user still exists, is not soft-deleted and is active;
 *  3. the password has not changed since the token was issued;
 *  4. the user's roles/permissions have not changed since (perm_version), otherwise TOKEN_STALE;
 *  5. the login session (refresh-token family) has not been revoked (logout, logout-all, session revoke).
 *
 * The frontend reacts to TOKEN_EXPIRED / TOKEN_STALE by calling POST /auth/refresh once and retrying.
 */
export async function authenticate(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const header = req.get('authorization');
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  if (!match?.[1]) throw new UnauthorizedError('Missing or malformed Authorization header');

  const payload = verifyAccessToken(match[1]);

  const [user, activeSession] = await Promise.all([
    prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, isActive: true, deletedAt: true, permVersion: true, passwordChangedAt: true },
    }),
    prisma.refreshToken.findFirst({
      where: { familyId: payload.sid, userId: payload.sub, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    }),
  ]);

  if (!user || user.deletedAt) throw new UnauthorizedError('User no longer exists');
  if (!user.isActive) throw new AppError(401, 'ACCOUNT_INACTIVE', 'Your account has been deactivated');
  if (!activeSession) throw new AppError(401, 'SESSION_REVOKED', 'Your session has ended, please log in again');

  // JWT iat has 1-second resolution; tokens issued in the same second as the change remain valid.
  if (user.passwordChangedAt && payload.iat < Math.floor(user.passwordChangedAt.getTime() / 1000)) {
    throw new AppError(401, 'SESSION_REVOKED', 'Password was changed, please log in again');
  }
  if (payload.pv !== user.permVersion) {
    throw new AppError(401, 'TOKEN_STALE', 'Your permissions have changed, please refresh your session');
  }

  req.auth = { userId: user.id, sessionId: payload.sid, permVersion: user.permVersion };
  next();
}

/** Narrowing helper for controllers behind `authenticate`. */
export function requireAuth(req: Request): NonNullable<Request['auth']> {
  if (!req.auth) throw new UnauthorizedError();
  return req.auth;
}
