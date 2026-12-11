import { ForbiddenError } from '../errors/AppError';
import type { AccessContext } from './accessContext';

/**
 * Data-level access. A role permission carries a scope:
 *   ALL - every record
 *   OWN - only records the user owns (by default: records the user created, `createdById`)
 *
 * Use in services:
 *   const where = { ...filters, ...ownershipFilter(access, 'invoices:list') };
 *   assertOwnership(access, 'invoices:edit', invoice.createdById);
 */
export function ownershipFilter(access: AccessContext, key: string): { createdById?: string } {
  return ownershipFilterBy(access, key, 'createdById');
}

/** Same as ownershipFilter, for tables whose owner column is not created_by (e.g. 'ownerId', 'assignedToId'). */
export function ownershipFilterBy<F extends string>(
  access: AccessContext,
  key: string,
  ownerField: F,
): Partial<Record<F, string>> {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  return scope === 'ALL' ? {} : ({ [ownerField]: access.userId } as Record<F, string>);
}

/** Throws unless the caller may act on a record owned by `ownerId` under permission `key`. */
export function assertOwnership(access: AccessContext, key: string, ownerId: string | null | undefined): void {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  if (scope === 'OWN' && ownerId !== access.userId) {
    throw new ForbiddenError(`Your "${key}" permission only covers records you own`);
  }
}
