import { prisma } from '../../database/prisma';
import { referencedPermissionKeys } from '../../middleware/authorize';
import { logger } from '../../utils/logger';

/**
 * Startup check: warns about permission keys used in authorize(...) that do not exist in the
 * database. Such a route would be reachable by Super Admin only. Usually means a typo, or a
 * module/permission that still has to be created (Modules API or a seeder).
 */
export async function verifyPermissionKeys(): Promise<void> {
  const keys = [...referencedPermissionKeys];
  if (keys.length === 0) return;
  const found = await prisma.permission.findMany({
    where: { key: { in: keys }, deletedAt: null },
    select: { key: true },
  });
  const known = new Set(found.map((p) => p.key));
  const missing = keys.filter((k) => !known.has(k));
  if (missing.length) {
    logger.warn({ missing }, 'Routes reference permission keys that do not exist in the database');
  } else {
    logger.info(`All ${keys.length} permission keys used by routes exist in the database`);
  }
}
