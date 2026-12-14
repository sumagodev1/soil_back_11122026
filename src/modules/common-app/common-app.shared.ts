import type { NextFunction, Request, Response } from 'express';
import { prisma } from '../../database/prisma';
import { loadAccess } from '../../shared/access';
import { ForbiddenError, ValidationError } from '../../shared/errors/AppError';
import { distributorAppService } from '../distributor-app/distributor-app.service';
import { farmerAppService } from '../farmer-app/farmer-app.service';
import { officerAppService } from '../officer-app/officer-app.service';
import { APP_KINDS, LANG_CODES, type AppKind, type AppLang } from './common-app.catalog';

/** The caller of a /common APP route (set by `appUser`). */
export interface AppCaller {
  app: AppKind;
  userId: string;
  /** The caller's profile; null only for a farmer who has not registered yet (see REGISTRATION_PATHS). */
  profileId: string | null;
  /** Farmer profile language (farmer app only), else null. */
  language: string | null;
}

export const APP_TYPE_MESSAGE = 'X-App-Type must be farmer, distributor or officer';

/** The app named by the X-App-Type header (or ?app= for C1); undefined when neither is given; 422 when invalid. */
export function appTypeOf(req: Request, allowQuery = false): AppKind | undefined {
  const header = req.header('X-App-Type')?.trim();
  const query = allowQuery && typeof req.query.app === 'string' ? req.query.app.trim() : undefined;
  const raw = header || query;
  if (!raw) return undefined;
  const app = raw.toUpperCase();
  if (!(APP_KINDS as readonly string[]).includes(app)) throw new ValidationError([{ field: 'X-App-Type', message: APP_TYPE_MESSAGE }]);
  return app as AppKind;
}

const isLang = (v: unknown): v is AppLang => typeof v === 'string' && (LANG_CODES as readonly string[]).includes(v);

/** Response language: ?lang=, then Accept-Language (first tag's primary subtag), then the fallback (farmer profile), then en. */
export function langOf(req: Request, fallback?: string | null): AppLang {
  const q = typeof req.query.lang === 'string' ? req.query.lang.trim().toLowerCase() : undefined;
  if (isLang(q)) return q;
  const header = req.header('Accept-Language');
  const first = header?.split(',')[0]?.split(';')[0]?.split('-')[0]?.trim().toLowerCase();
  if (isLang(first)) return first;
  if (isLang(fallback)) return fallback;
  return 'en';
}

/** The /common caller (after `appUser`). */
export const callerOf = (res: Response) => res.locals.app as AppCaller;

/**
 * Guard of every non-public /common route (after `authenticate`): the caller must use one of the SCT mobile apps.
 * X-App-Type picks the app (the user must hold its role); without it, the first of FARMER, DISTRIBUTOR, OFFICER the
 * user holds. The app's live-profile rules apply (403 otherwise). Distributor approval is not required.
 */
/**
 * Farmer App F1.3: after the first OTP login (nextScreen REGISTRATION_FORM) the farmer has the FARMER role but no
 * profile yet. The registration form still needs the location pickers (C2–C8), the crop / land-unit / generic masters
 * (C9–C12), reverse geocode (C13), the photo upload (C14) and viewing that upload (C15) — only these are open to them.
 */
const REGISTRATION_PATHS = [/^\/masters\//, /^\/geocode\//, /^\/uploads\/presign$/, /^\/files\/url$/];

export async function appUser(req: Request, res: Response, next: NextFunction): Promise<void> {
  const access = await loadAccess(req);
  const holds = (code: string) => access.roles.some((r) => r.code === code);
  const asked = appTypeOf(req);
  let app: AppKind;
  if (asked) {
    if (!holds(asked)) throw new ForbiddenError('This app is not available for your account');
    app = asked;
  } else {
    const found = APP_KINDS.find(holds);
    if (!found) throw new ForbiddenError('This API is for the SCT mobile apps only');
    app = found;
  }
  let caller: AppCaller;
  if (
    app === 'FARMER' &&
    REGISTRATION_PATHS.some((re) => re.test(req.path)) &&
    !(await prisma.farmerProfile.findFirst({ where: { userId: access.userId, deletedAt: null }, select: { id: true } }))
  ) {
    caller = { app, userId: access.userId, profileId: null, language: null };
  } else if (app === 'FARMER') {
    const f = await farmerAppService.resolve(access);
    caller = { app, userId: access.userId, profileId: f.id, language: f.language ?? null };
  } else if (app === 'DISTRIBUTOR') {
    const d = await distributorAppService.resolve(access);
    caller = { app, userId: access.userId, profileId: d.id, language: null };
  } else {
    const o = await officerAppService.resolve(access);
    caller = { app, userId: access.userId, profileId: o.id, language: null };
  }
  res.locals.app = caller;
  next();
}

/** Parses "1.2.3" (a pre-release / build suffix is ignored); null when it is not a version. */
export function parseVersion(v: string | null | undefined): [number, number, number] | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:[-+].*)?$/.exec((v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** a < b on major.minor.patch; false when either is not a version (an unparsable version never blocks the app). */
export function semverLt(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]!;
  return false;
}
