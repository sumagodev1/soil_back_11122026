import type { NextFunction, Request, Response } from 'express';
import { ForbiddenError, UnauthorizedError } from '../shared/errors/AppError';
import { PERMISSION_KEY_PATTERN, type AccessContext } from '../shared/access/accessContext';
import { permissionResolver } from '../shared/access/permissionResolver';
import { logger } from '../utils/logger';

/**
 * Every permission key used by a route is registered here at startup, so the server can warn
 * about keys that do not exist in the database (typos, modules not yet created). See server.ts.
 */
export const referencedPermissionKeys = new Set<string>();

function register(keys: string[]): void {
  for (const key of keys) {
    if (!PERMISSION_KEY_PATTERN.test(key)) {
      throw new Error(`authorize(): invalid permission key "${key}" - expected "module:action"`);
    }
    referencedPermissionKeys.add(key);
  }
}

/** Resolves (and memoises on the request) the caller's effective access. Requires `authenticate` first. */
export async function loadAccess(req: Request): Promise<AccessContext> {
  if (req.access) return req.access;
  if (!req.auth) throw new UnauthorizedError();
  req.access = await permissionResolver.resolve(req.auth.userId, req.auth.permVersion);
  return req.access;
}

function deny(req: Request, required: string[], mode: 'all' | 'any'): never {
  logger.warn(
    { userId: req.auth?.userId, required, mode, method: req.method, url: req.originalUrl },
    'Access denied',
  );
  const list = required.join(mode === 'all' ? ', ' : ' or ');
  throw new ForbiddenError(`Missing permission: ${list}`);
}

/**
 * Centralised API-level authorization. The only way routes check permissions:
 *
 *   router.post('/users', authenticate, authorize('users:create'), ...)
 *   router.get('/reports', authenticate, authorize('reports:view', 'reports:export'), ...)   // needs both
 *
 * The decision is made against the database-backed effective permissions, never the client's claims.
 */
export function authorize(...keys: string[]) {
  if (keys.length === 0) throw new Error('authorize() needs at least one permission key');
  register(keys);
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const access = await loadAccess(req);
    if (!access.canAll(keys)) deny(req, keys, 'all');
    next();
  };
}

/** Passes when the caller holds at least one of the keys. */
export function authorizeAny(...keys: string[]) {
  if (keys.length === 0) throw new Error('authorizeAny() needs at least one permission key');
  register(keys);
  return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const access = await loadAccess(req);
    if (!access.canAny(keys)) deny(req, keys, 'any');
    next();
  };
}

/** For services/controllers that need the access context after authorize() ran. */
export function requireAccess(req: Request): AccessContext {
  if (!req.access) throw new UnauthorizedError();
  return req.access;
}
