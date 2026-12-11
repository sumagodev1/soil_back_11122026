import { env } from './config/env';
import { createApp } from './app';
import { checkDatabaseConnection, prisma } from './database/prisma';
import { logger } from './utils/logger';
import { startTokenCleanupJob } from './jobs/tokenCleanup';
import { startSctJobs } from './modules/notifications/notifications.jobs';
import { verifyPermissionKeys } from './shared/access/verifyPermissionKeys';

async function bootstrap(): Promise<void> {
  try {
    await checkDatabaseConnection();
    logger.info('Database connection established');
  } catch (err) {
    logger.fatal({ err }, 'Cannot connect to the database. Check DATABASE_URL in .env');
    process.exit(1);
  }

  startTokenCleanupJob();
  startSctJobs(); // SCT: scheduled messages, birthdays, retention (sct_job_runs)

  const app = createApp();
  await verifyPermissionKeys();
  const server = app.listen(env.PORT, () => {
    logger.info(`RBAC API listening on http://localhost:${env.PORT}${env.API_PREFIX} (${env.NODE_ENV})`);
  });

  // Graceful shutdown: stop accepting connections, finish in-flight requests, close DB pool.
  const shutdown = (signal: string) => {
    logger.info(`${signal} received, shutting down gracefully`);
    server.close(async () => {
      await prisma.$disconnect();
      logger.info('Shutdown complete');
      process.exit(0);
    });
    setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled promise rejection');
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception - exiting');
  process.exit(1);
});

void bootstrap();
