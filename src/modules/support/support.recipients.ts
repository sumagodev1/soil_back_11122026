import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';

/**
 * Admin Panel users who receive an ADMIN notification (or may be assigned a ticket) for one or more permission
 * keys. Read-only over users / user_roles / roles / role_permissions / permissions (and modules, so a switched-off
 * module grants nothing, as in the permission resolver): active, not deleted users holding EVERY key through an
 * active, live role and a live permission (the keys may come from different roles, as in the resolver's union),
 * plus every active Super Admin. Users holding an app role (FARMER, DISTRIBUTOR, OFFICER) are never included:
 * farmers, distributors and officers are notified in their apps.
 *
 * Scope (per key): a holder counts when that key's scope is ALL, or OWN and `ownerId` is the user (the record's
 * creator, e.g. the farmer's createdById) — so nobody is told about, or assigned, a record they cannot open.
 * Without `ownerId` only ALL-scope holders (and Super Admins) count. Pass the page's :list key together with the
 * detail's :view key for anything that deep-links to a record (list guards the page, view guards GET /:id).
 */
const APP_ROLES = ['FARMER', 'DISTRIBUTOR', 'OFFICER'];
const SUPER_ADMIN = 'SUPER_ADMIN';

export async function recipients(
  permissionKeys: string | string[],
  db: Prisma.TransactionClient = prisma,
  opts: { ownerId?: string | null } = {},
): Promise<string[]> {
  const keys = [...new Set(([] as string[]).concat(permissionKeys))];
  if (!keys.length) throw new Error('recipients() needs at least one permission key');
  const ownerId = opts.ownerId ?? null;
  // Starts from the grants of the requested keys (few rows) rather than from every user.
  const rows = await db.$queryRaw<{ id: string }[]>`
    WITH grants AS (
      SELECT ur.user_id, p.key
        FROM permissions p
        JOIN modules m ON m.id = p.module_id AND m.is_active AND m.deleted_at IS NULL
        JOIN role_permissions rp ON rp.permission_id = p.id
        JOIN roles r ON r.id = rp.role_id AND r.is_active AND r.deleted_at IS NULL
        JOIN user_roles ur ON ur.role_id = r.id
       WHERE p.key = ANY(${keys}::text[]) AND p.is_active AND p.deleted_at IS NULL
         AND (rp.scope = 'ALL' OR ur.user_id = ${ownerId}::uuid)
    ),
    holders AS (
      SELECT user_id FROM grants GROUP BY user_id HAVING COUNT(DISTINCT key) = ${keys.length}
      UNION
      SELECT ur.user_id
        FROM user_roles ur
        JOIN roles r ON r.id = ur.role_id AND r.code = ${SUPER_ADMIN} AND r.is_active AND r.deleted_at IS NULL
    )
    SELECT u.id::text AS id
      FROM holders h
      JOIN users u ON u.id = h.user_id AND u.is_active AND u.deleted_at IS NULL
     WHERE NOT EXISTS (
         SELECT 1 FROM user_roles ar JOIN roles x ON x.id = ar.role_id
          WHERE ar.user_id = u.id AND x.code = ANY(${APP_ROLES}::text[]) AND x.is_active AND x.deleted_at IS NULL
       )
     ORDER BY 1`;
  return rows.map((r) => r.id);
}

/** Who can list AND open a ticket whose farmer was created by `farmerCreatedById` (assignees, ticket alerts). */
export function ticketOpeners(db: Prisma.TransactionClient, farmerCreatedById: string | null) {
  return recipients(['support_tickets:list', 'support_tickets:view'], db, { ownerId: farmerCreatedById });
}

/** Who can list AND open a query of a distributor created by `distributorCreatedById` (query alerts). */
export function queryOpeners(db: Prisma.TransactionClient, distributorCreatedById: string | null) {
  return recipients(['distributor_queries:list', 'distributor_queries:view'], db, { ownerId: distributorCreatedById });
}
