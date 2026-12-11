import { prisma } from '../database/prisma';
import { logger } from '../utils/logger';

const ONE_HOUR = 60 * 60 * 1000;
/** Keep expired/revoked rows for a while so reuse detection and session history still work. */
const RETENTION_DAYS = 30;

/** Deletes refresh and reset tokens that expired more than RETENTION_DAYS ago. */
export async function cleanupExpiredTokens(): Promise<void> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * ONE_HOUR);
  const [refresh, reset] = await Promise.all([
    prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: cutoff } } }),
    prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lt: cutoff } } }),
  ]);
  if (refresh.count || reset.count) {
    logger.info({ refresh: refresh.count, reset: reset.count }, 'Expired tokens cleaned up');
  }
}

/** Runs once at startup and then hourly. In a multi-instance deployment run it from one instance or a cron job. */
export function startTokenCleanupJob(): NodeJS.Timeout {
  const run = () => cleanupExpiredTokens().catch((err) => logger.error({ err }, 'Token cleanup failed'));
  void run();
  const timer = setInterval(run, ONE_HOUR);
  timer.unref();
  return timer;
}
