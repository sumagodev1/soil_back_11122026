import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { ownershipFilterBy, type AccessContext } from '../../shared/access';

export interface LoginActivityDay {
  date: string; // YYYY-MM-DD in the requested time zone
  successful: number;
  failed: number;
  uniqueUsers: number;
}

/** Start of "today" in the given IANA time zone, as a UTC Date. */
async function startOfToday(tz: string): Promise<Date> {
  const [row] = await prisma.$queryRaw<{ start: Date }[]>(
    Prisma.sql`SELECT (date_trunc('day', now() AT TIME ZONE ${tz}) AT TIME ZONE ${tz}) AS start`,
  );
  return row!.start;
}

export const dashboardService = {
  /** Headline counts. Aggregates only - no personal data - so dashboard:view is enough. */
  async stats(tz: string) {
    const now = new Date();
    const today = await startOfToday(tz);
    const live = { deletedAt: null } as const;

    const [
      totalUsers, activeUsers, lockedUsers, deletedUsers, newUsersToday,
      totalRoles, activeRoles,
      totalPermissions, activePermissions,
      totalModules, totalMenus,
      activeSessions, loginsToday, failedLoginsToday,
    ] = await prisma.$transaction([
      prisma.user.count({ where: live }),
      prisma.user.count({ where: { ...live, isActive: true } }),
      prisma.user.count({ where: { ...live, lockedUntil: { gt: now } } }),
      prisma.user.count({ where: { deletedAt: { not: null } } }),
      prisma.user.count({ where: { ...live, createdAt: { gte: today } } }),
      prisma.role.count({ where: live }),
      prisma.role.count({ where: { ...live, isActive: true } }),
      prisma.permission.count({ where: live }),
      prisma.permission.count({ where: { ...live, isActive: true } }),
      prisma.module.count({ where: live }),
      prisma.menu.count({ where: live }),
      prisma.refreshToken.count({ where: { revokedAt: null, expiresAt: { gt: now } } }),
      prisma.loginAttempt.count({ where: { success: true, createdAt: { gte: today } } }),
      prisma.loginAttempt.count({ where: { success: false, createdAt: { gte: today } } }),
    ]);

    return {
      users: {
        total: totalUsers,
        active: activeUsers,
        inactive: totalUsers - activeUsers,
        locked: lockedUsers,
        deleted: deletedUsers,
        newToday: newUsersToday,
      },
      roles: { total: totalRoles, active: activeRoles, inactive: totalRoles - activeRoles },
      permissions: { total: totalPermissions, active: activePermissions, inactive: totalPermissions - activePermissions },
      modules: { total: totalModules },
      menus: { total: totalMenus },
      sessions: { active: activeSessions },
      logins: { today: { successful: loginsToday, failed: failedLoginsToday } },
      timeZone: tz,
      generatedAt: now,
    };
  },

  /**
   * Successful / failed logins per day for the last `days` days, in the caller's time zone.
   * Days with no activity are included with zeros, so the chart has no gaps.
   */
  async loginActivity(days: number, tz: string): Promise<LoginActivityDay[]> {
    const rows = await prisma.$queryRaw<
      { date: string; successful: bigint; failed: bigint; unique_users: bigint }[]
    >(Prisma.sql`
      WITH days AS (
        SELECT generate_series(
          (now() AT TIME ZONE ${tz})::date - (${days}::int - 1),
          (now() AT TIME ZONE ${tz})::date,
          interval '1 day'
        )::date AS day
      ),
      attempts AS (
        SELECT (created_at AT TIME ZONE ${tz})::date AS day, success, user_id
        FROM login_attempts
        WHERE created_at >= now() - (${days}::int + 1) * interval '1 day'
      )
      SELECT to_char(d.day, 'YYYY-MM-DD') AS date,
             count(a.*) FILTER (WHERE a.success)          AS successful,
             count(a.*) FILTER (WHERE a.success = false)  AS failed,
             count(DISTINCT a.user_id) FILTER (WHERE a.success) AS unique_users
      FROM days d
      LEFT JOIN attempts a ON a.day = d.day
      GROUP BY d.day
      ORDER BY d.day
    `);
    return rows.map((r) => ({
      date: r.date,
      successful: Number(r.successful),
      failed: Number(r.failed),
      uniqueUsers: Number(r.unique_users),
    }));
  },

  /** Latest audit entries. OWN scope on audit_logs:list = only your own activity. */
  async recentActivity(access: AccessContext, limit: number) {
    const rows = await prisma.auditLog.findMany({
      where: ownershipFilterBy(access, 'audit_logs:list', 'actorId'),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      select: {
        id: true,
        action: true,
        entityType: true,
        entityId: true,
        ipAddress: true,
        createdAt: true,
        actor: { select: { id: true, email: true, firstName: true, lastName: true } },
      },
    });
    return rows.map((r) => ({
      ...r,
      actor: r.actor ? { ...r.actor, name: [r.actor.firstName, r.actor.lastName].filter(Boolean).join(' ') } : null,
    }));
  },
};
