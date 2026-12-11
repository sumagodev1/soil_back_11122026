import { prisma } from '../../database/prisma';
import { NotFoundError, UnauthorizedError } from '../../shared/errors/AppError';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import type { ClientInfo } from '../../utils/requestContext';
import { authRepository, authUserSelect } from '../auth/auth.repository';
import { toAuthUser, type AuthUser } from '../auth/auth.service';
import type { UpdateProfileInput } from './me.validator';

export interface SessionInfo {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  signedInAt: Date;
  lastActiveAt: Date;
  expiresAt: Date;
  current: boolean;
}

export const meService = {
  async getProfile(userId: string): Promise<AuthUser> {
    const row = await authRepository.findAuthUser(userId);
    if (!row) throw new UnauthorizedError();
    return toAuthUser(row);
  },

  async updateProfile(userId: string, input: UpdateProfileInput, client: ClientInfo): Promise<AuthUser> {
    const before = await prisma.user.findUnique({
      where: { id: userId },
      select: { firstName: true, lastName: true, phone: true, avatarUrl: true },
    });
    if (!before) throw new UnauthorizedError();

    const row = await prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({
        where: { id: userId },
        data: { ...input, updatedById: userId },
        select: authUserSelect,
      });
      await auditService.log(
        {
          actorId: userId,
          action: AuditAction.PROFILE_UPDATED,
          entityType: 'user',
          entityId: userId,
          oldValues: before,
          newValues: input,
          client,
        },
        tx,
      );
      return updated;
    });
    return toAuthUser(row);
  },

  /** One active session = one refresh-token family with a live (unrevoked, unexpired) token. */
  async listSessions(userId: string, currentSessionId: string): Promise<SessionInfo[]> {
    const active = await prisma.refreshToken.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (active.length === 0) return [];

    const starts = await prisma.refreshToken.groupBy({
      by: ['familyId'],
      where: { familyId: { in: active.map((t) => t.familyId) } },
      _min: { createdAt: true },
    });
    const startOf = new Map(starts.map((s) => [s.familyId, s._min.createdAt]));

    return active.map((t) => ({
      id: t.familyId,
      ipAddress: t.ipAddress,
      userAgent: t.userAgent,
      signedInAt: startOf.get(t.familyId) ?? t.createdAt,
      lastActiveAt: t.createdAt,
      expiresAt: t.expiresAt,
      current: t.familyId === currentSessionId,
    }));
  },

  async revokeSession(userId: string, sessionId: string, client: ClientInfo): Promise<void> {
    // Scoped to the caller's own sessions: another user's session id is simply "not found".
    const { count } = await prisma.refreshToken.updateMany({
      where: { userId, familyId: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (count === 0) throw new NotFoundError('Session');
    await auditService.log({
      actorId: userId,
      action: AuditAction.SESSION_REVOKED,
      entityType: 'session',
      entityId: sessionId,
      client,
    });
  },
};
