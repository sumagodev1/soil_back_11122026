import { PrismaClient } from '@prisma/client';
import { isProduction } from '../config/env';
import { logger } from '../utils/logger';

function createPrismaClient() {
  const client = new PrismaClient({
    log: [
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ],
  });
  client.$on('warn', (e) => logger.warn({ prisma: e }, 'Prisma warning'));
  client.$on('error', (e) => logger.error({ prisma: e }, 'Prisma error'));
  return client;
}

/**
 * Single PrismaClient for the whole process.
 * In development, tsx watch re-imports modules on every change; caching the client on
 * globalThis prevents opening a new connection pool on each reload.
 */
const globalForPrisma = globalThis as unknown as { prisma?: ReturnType<typeof createPrismaClient> };

export const prisma = globalForPrisma.prisma ?? createPrismaClient();

if (!isProduction) globalForPrisma.prisma = prisma;

export type DbClient = typeof prisma;

export async function checkDatabaseConnection(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}
