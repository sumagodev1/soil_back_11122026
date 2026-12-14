import { randomUUID } from 'node:crypto';
import type { AppClient, Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import { AppError } from '../../shared/errors/AppError';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { generateToken, sha256 } from '../../utils/crypto';
import { signAccessToken } from '../../utils/jwt';
import { logger } from '../../utils/logger';
import type { ClientInfo } from '../../utils/requestContext';
import { authRepository } from '../auth/auth.repository';
import { appLoginResolver, type NextScreen } from './app-auth.accounts';

/**
 * Mobile-app sessions (Farmer App API A3–A5). They are ordinary RBAC refresh-token families (so the RBAC
 * `authenticate` accepts their access tokens unchanged) with a 90-day sliding refresh lifetime
 * (APP_REFRESH_TOKEN_TTL_DAYS) and one sct_app_sessions row per family (app, device, end reason).
 */
type Db = Prisma.TransactionClient | typeof prisma;

export type EndReason = 'LOGOUT' | 'REPLACED' | 'MOBILE_CHANGED' | 'ACCOUNT_DELETED' | 'REUSE' | 'INACTIVE';

export interface AppTokens {
  accessToken: string;
  accessTokenExpiresInSec: number;
  refreshToken: string;
  tokenType: 'Bearer';
}

export interface AppSessionData extends AppTokens {
  user: { id: string; appType: string; name: string | null; language: string | null };
  nextScreen: NextScreen;
  /** Distributor app: Profile Verification Status (NOT_STARTED / DRAFT / PENDING_VERIFICATION / APPROVED / REJECTED); null otherwise. */
  profileStatus: string | null;
  rejectionRemarks: string | null;
}

export interface SessionMeta {
  app: AppClient;
  deviceId: string;
  platform?: string | null;
  appVersion?: string | null;
}

const refreshExpiry = () => new Date(Date.now() + env.APP_REFRESH_TOKEN_TTL_DAYS * 86_400_000);
const PLEASE_LOG_IN = 'Please log in again.';
export const INACTIVE_MESSAGE = 'Your account is inactive. Please contact SCT support.';
const END_MESSAGES: Record<string, string> = {
  MOBILE_CHANGED: 'Your mobile number was changed. Please log in again.',
  ACCOUNT_DELETED: 'Your account has been deleted.',
  INACTIVE: INACTIVE_MESSAGE,
};

/**
 * Ends live app sessions matching `where`: revokes their refresh-token families and records the end reason.
 * Returns the ended family ids.
 */
export async function endAppSessions(db: Db, where: Prisma.AppSessionWhereInput, reason: EndReason): Promise<string[]> {
  const rows = await db.appSession.findMany({ where: { ...where, endedAt: null }, select: { familyId: true } });
  const ids = rows.map((r) => r.familyId);
  if (!ids.length) return [];
  await db.refreshToken.updateMany({ where: { familyId: { in: ids }, revokedAt: null }, data: { revokedAt: new Date() } });
  await db.appSession.updateMany({ where: { familyId: { in: ids }, endedAt: null }, data: { endedAt: new Date(), endReason: reason } });
  return ids;
}

/** Records the end reason of sessions whose tokens were already revoked elsewhere (e.g. revokeAllForUser). */
export function markAppSessionsEnded(db: Db, where: Prisma.AppSessionWhereInput, reason: EndReason) {
  return db.appSession.updateMany({ where: { ...where, endedAt: null }, data: { endedAt: new Date(), endReason: reason } });
}

/**
 * A3: a new session family on one device. Other live sessions of the same user + app + device end first
 * (REPLACED), so a device holds one session.
 */
export async function issueAppSession(
  tx: Prisma.TransactionClient,
  user: { id: string; permVersion: number },
  client: ClientInfo,
  meta: SessionMeta,
): Promise<AppTokens & { familyId: string }> {
  await endAppSessions(tx, { userId: user.id, app: meta.app, deviceId: meta.deviceId }, 'REPLACED');
  const familyId = randomUUID();
  const refreshToken = generateToken();
  await authRepository.createRefreshToken(
    {
      userId: user.id,
      tokenHash: sha256(refreshToken),
      familyId,
      ipAddress: client.ipAddress,
      userAgent: client.userAgent,
      expiresAt: refreshExpiry(),
    },
    tx,
  );
  const access = signAccessToken({ userId: user.id, sessionId: familyId, permVersion: user.permVersion });
  await tx.appSession.create({
    data: {
      familyId,
      userId: user.id,
      app: meta.app,
      deviceId: meta.deviceId,
      platform: meta.platform ?? null,
      appVersion: meta.appVersion ?? null,
    },
  });
  return { accessToken: access.token, accessTokenExpiresInSec: access.expiresIn, refreshToken, tokenType: 'Bearer', familyId };
}

/**
 * A4: refresh-token rotation for app sessions (mirrors authService.refresh). Admin web families (no
 * sct_app_sessions row) never refresh here. Reuse of a rotated token revokes the family.
 */
export async function rotateAppSession(
  raw: string,
  client: ClientInfo,
  meta: { platform?: string | null; appVersion?: string | null } = {},
): Promise<{ userId: string; app: AppClient; tokens: AppTokens }> {
  const stored = await authRepository.findRefreshTokenByHash(sha256(raw));
  const session = stored ? await prisma.appSession.findUnique({ where: { familyId: stored.familyId } }) : null;
  if (!stored || !session) throw new AppError(401, 'UNAUTHORIZED', PLEASE_LOG_IN);

  const reuse = async () => {
    await authRepository.revokeFamily(stored.familyId);
    await markAppSessionsEnded(prisma, { familyId: stored.familyId }, 'REUSE');
    await auditService.log({
      actorId: stored.userId,
      action: AuditAction.AUTH_TOKEN_REUSE_DETECTED,
      entityType: 'session',
      entityId: stored.familyId,
      newValues: { app: session.app.toLowerCase() },
      client,
    });
    logger.warn({ userId: stored.userId, familyId: stored.familyId }, 'App refresh token reuse detected');
    return new AppError(401, 'UNAUTHORIZED', PLEASE_LOG_IN);
  };

  if (stored.revokedAt) {
    if (stored.replacedBy) throw await reuse();
    const inactive = session.endReason === 'INACTIVE' ? appLoginResolver(session.app).inactiveMessage : undefined;
    throw new AppError(
      401,
      'SESSION_REVOKED',
      inactive ?? END_MESSAGES[session.endReason ?? ''] ?? 'Your session has ended. Please log in again.',
    );
  }
  if (stored.expiresAt <= new Date()) throw new AppError(401, 'UNAUTHORIZED', PLEASE_LOG_IN);
  const resolver = appLoginResolver(session.app);
  if (!stored.user.isActive || stored.user.deletedAt || !(await resolver.usable(stored.userId))) {
    await endAppSessions(prisma, { familyId: stored.familyId }, 'INACTIVE');
    throw new AppError(401, 'SESSION_REVOKED', resolver.inactiveMessage ?? INACTIVE_MESSAGE);
  }

  const result = await prisma.$transaction(async (tx) => {
    const refreshToken = generateToken();
    const row = await authRepository.createRefreshToken(
      {
        userId: stored.userId,
        tokenHash: sha256(refreshToken),
        familyId: stored.familyId,
        ipAddress: client.ipAddress,
        userAgent: client.userAgent,
        expiresAt: refreshExpiry(),
      },
      tx,
    );
    if (!(await authRepository.markRotated(stored.id, row.id, tx))) return null;
    await tx.appSession.update({
      where: { familyId: stored.familyId },
      data: {
        lastRefreshedAt: new Date(),
        ...(meta.platform ? { platform: meta.platform } : {}),
        ...(meta.appVersion ? { appVersion: meta.appVersion } : {}),
      },
    });
    return refreshToken;
  });
  if (!result) throw await reuse();
  const access = signAccessToken({ userId: stored.userId, sessionId: stored.familyId, permVersion: stored.user.permVersion });
  return {
    userId: stored.userId,
    app: session.app,
    tokens: { accessToken: access.token, accessTokenExpiresInSec: access.expiresIn, refreshToken: result, tokenType: 'Bearer' },
  };
}

/** The A3 / A4 response: tokens plus who the user is and where the app goes next. */
export async function sessionData(userId: string, app: AppClient, tokens: AppTokens): Promise<AppSessionData> {
  const who = await appLoginResolver(app).sessionUser(userId);
  return {
    accessToken: tokens.accessToken,
    accessTokenExpiresInSec: tokens.accessTokenExpiresInSec,
    refreshToken: tokens.refreshToken,
    tokenType: 'Bearer',
    user: { id: userId, appType: app.toLowerCase(), name: who.name, language: who.language },
    nextScreen: who.nextScreen,
    profileStatus: who.profileStatus ?? null,
    rejectionRemarks: who.rejectionRemarks ?? null,
  };
}
