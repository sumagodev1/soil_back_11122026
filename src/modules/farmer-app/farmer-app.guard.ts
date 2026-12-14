import type { NextFunction, Request, Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { loadAccess } from '../../shared/access';
import { farmerAppService, type OwnFarmer } from './farmer-app.service';

/**
 * Own-farmer guard of the Farmer App API sub-routers (same rule as farmer-app.routes.ts): the caller holds FARMER and
 * is linked to a live, ACTIVE farmer profile whose login is on (403 otherwise; 401 anonymous). Sets res.locals.farmer.
 */
export async function ownFarmer(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.locals.farmer = await farmerAppService.resolve(await loadAccess(req));
  next();
}

/** Per-route guard for routers mounted at /farmer BEFORE farmerAppRouter: `router.get('/x', ...farmerGuard, handler)`. */
export const farmerGuard = [authenticate, ownFarmer] as const;

/**
 * Router-level guard for sub-routers mounted at /farmer AFTER farmerAppRouter (profile, content): farmerAppRouter's
 * `use(authenticate, ownFarmer)` has already resolved the farmer for every /farmer/* request, so this only re-runs
 * the guard if the mount order ever changes.
 */
export async function ensureOwnFarmer(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (res.locals.farmer && req.auth) return next();
  await authenticate(req, res, () => undefined);
  await ownFarmer(req, res, next);
}

/** The caller's farmer profile (after one of the guards above). */
export const meOf = (res: Response) => res.locals.farmer as OwnFarmer;
