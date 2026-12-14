import type { NextFunction, Request, Response } from 'express';
import { AppError, type ErrorDetail } from '../../shared/errors/AppError';
import { getSetting } from '../settings/settings.service';
import { APP_KINDS, type AppKind } from './common-app.catalog';
import { semverLt } from './common-app.shared';

/**
 * Farmer App API §5.5 (`426 FORCE_UPDATE`). Mounted in routes.ts on the mobile-app paths only (OTP login, app
 * refresh, /common/*, /farmer/*); admin routes never see it.
 *
 * - X-App-Version missing or not major.minor.patch → allowed (the same rule as C1 forceUpdate).
 * - The app is X-App-Type (case-insensitive); without it, /farmer/* is the Farmer app and any other path is allowed.
 *   An unknown X-App-Type is left to the route (422 there).
 * - Blocked when the version is below Settings `app.<app>.minVersion` (the value C1 reports; empty = no minimum).
 *   C1 (GET /common/app-config) itself is never blocked: the app needs it for the store link.
 */
export const FORCE_UPDATE_MESSAGE = 'A new version of the app is available. Please update the app to continue.';

export class ForceUpdateError extends AppError {
  constructor(details: ErrorDetail[]) {
    super(426, 'FORCE_UPDATE', FORCE_UPDATE_MESSAGE, details);
  }
}

function appOf(req: Request): AppKind | null {
  const raw = req.header('X-App-Type')?.trim().toUpperCase();
  if (raw) return (APP_KINDS as readonly string[]).includes(raw) ? (raw as AppKind) : null;
  return /\/farmer$/.test(req.baseUrl) ? 'FARMER' : null;
}

export async function forceUpdateGuard(req: Request, _res: Response, next: NextFunction): Promise<void> {
  const version = req.header('X-App-Version')?.trim();
  if (!version || (/\/common$/.test(req.baseUrl) && req.path === '/app-config')) return next();
  const app = appOf(req);
  if (!app) return next();
  const a = app.toLowerCase();
  const min = (await getSetting<string>(`app.${a}.minVersion`)).trim();
  if (!min || !semverLt(version, min)) return next();
  const [android, ios] = await Promise.all([getSetting<string>(`app.${a}.androidStoreUrl`), getSetting<string>(`app.${a}.iosStoreUrl`)]);
  const platform = req.header('X-Platform')?.trim().toLowerCase();
  const details: ErrorDetail[] = [{ field: 'minVersion', message: min }];
  const store = (field: string, url: string) => {
    if (url.trim()) details.push({ field, message: url.trim() });
  };
  if (platform === 'android') store('storeUrl', android);
  else if (platform === 'ios') store('storeUrl', ios);
  else {
    store('storeUrl.android', android);
    store('storeUrl.ios', ios);
  }
  throw new ForceUpdateError(details);
}
