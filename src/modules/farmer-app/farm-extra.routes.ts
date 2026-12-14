import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { sendSuccess } from '../../utils/apiResponse';
import { apiBase } from '../files/uploads.routes';
import { idempotentSubmit } from './farm-extra.idempotency';
import { farmExtraService } from './farm-extra.service';
import {
  plantationCropsQuery,
  scheduleActivitiesQuery,
  scheduleSummaryQuery,
  type PlantationCropsQuery,
  type ScheduleActivitiesQuery,
  type ScheduleSummaryQuery,
} from './farm-extra.validator';
import { farmerGuard, meOf, ownFarmer } from './farmer-app.guard';

/**
 * Farmer App API: farm / plantation / schedule gaps (contract "farm": F5.3, F5.6, F6.1, F6.2 + request aliases and
 * Idempotency-Key on F5.7 / F6.4), mounted in src/routes.ts at /farmer immediately before farmerAppRouter.
 * Per-route guards only (`...farmerGuard`); the only router-level middleware allowed is farmDocCompat.
 */
export const farmExtraRouter = Router();

type Body = Record<string, unknown>;
const isObject = (v: unknown): v is Body => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (b: Body, k: string) => Object.prototype.hasOwnProperty.call(b, k);

/** Renames a doc key to the existing one when only the doc key is sent (both sent → the strict validator answers 422). */
function alias(b: Body, from: string, to: string) {
  if (!has(b, from) || has(b, to)) return;
  b[to] = b[from];
  delete b[from];
}

/** F5.2 / F5.4 doc names: farmName → name, location { latitude, longitude } | null → latitude / longitude, villageText ignored. */
function farmAliases(b: Body) {
  alias(b, 'farmName', 'name');
  if (has(b, 'location') && !has(b, 'latitude') && !has(b, 'longitude')) {
    const loc = b.location;
    if (loc === null) {
      b.latitude = null;
      b.longitude = null;
      delete b.location;
    } else if (isObject(loc) && typeof loc.latitude === 'number' && typeof loc.longitude === 'number' && Object.keys(loc).length === 2) {
      b.latitude = loc.latitude;
      b.longitude = loc.longitude;
      delete b.location;
    }
  }
  // "Other" village text is not stored (the farm falls back to the registered village).
  delete b.villageText;
}

/** F5.7 doc names: plantationArea → area, otherDetails → remarks. */
function plantationAliases(b: Body) {
  alias(b, 'plantationArea', 'area');
  alias(b, 'otherDetails', 'remarks');
}

const COMPLETE_PATH = /^\/schedule\/activities\/([^/]+)\/complete\/?$/;

/**
 * 🔒 replay only after the farmer guard (401 / 403 first): a deactivated, deleted or login-off farmer is refused even
 * for a key whose response is stored. Without the header nothing runs here (farmerAppRouter guards the route).
 */
async function guardedSubmit(req: Request, res: Response, scope: string): Promise<boolean> {
  if (req.header('Idempotency-Key') === undefined) return false;
  await authenticate(req, res, () => undefined);
  await ownFarmer(req, res, () => undefined);
  return idempotentSubmit(req, res, scope);
}

/**
 * Runs for every /farmer/* request before the existing router: rewrites doc request names on the farm / plantation
 * submits and applies the 🔒 Idempotency-Key replay to F5.7 and F6.4. Anything else passes straight through.
 */
async function farmDocCompat(req: Request, res: Response, next: NextFunction) {
  const path = req.path;
  const body = isObject(req.body) ? req.body : undefined;
  if (req.method === 'POST' && path === '/farms') {
    if (body) farmAliases(body);
  } else if (req.method === 'PUT' && /^\/farms\/[^/]+\/?$/.test(path)) {
    if (body) farmAliases(body);
  } else if (req.method === 'POST' && (path === '/plantations' || path === '/plantations/')) {
    if (body) plantationAliases(body);
    if (await guardedSubmit(req, res, 'POST /farmer/plantations')) return;
  } else if (req.method === 'POST' && COMPLETE_PATH.test(path)) {
    const id = COMPLETE_PATH.exec(path)![1]!;
    if (await guardedSubmit(req, res, `POST /farmer/schedule/activities/${id}/complete`)) return;
  }
  next();
}
farmExtraRouter.use(farmDocCompat);

const byId = validate({ params: commonSchemas.uuidParam });

// F5.3 Farm details (the existing router has PUT / DELETE /farms/:id only).
farmExtraRouter.get('/farms/:id', ...farmerGuard, byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmExtraService.farmDetail(meOf(res), String(req.params.id)));
});

// F5.6 Crops for plantation.
farmExtraRouter.get('/plantation-crops', ...farmerGuard, validate({ query: plantationCropsQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await farmExtraService.plantationCrops(meOf(res), req.validatedQuery as PlantationCropsQuery, apiBase(req)));
});

// F6.1 Schedule summary (registered before the existing GET /schedule/activities/:id cannot shadow it: different depth).
farmExtraRouter.get('/schedule/summary', ...farmerGuard, validate({ query: scheduleSummaryQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await farmExtraService.scheduleSummary(meOf(res), req.validatedQuery as ScheduleSummaryQuery));
});

// F6.2 Activity list (paged).
farmExtraRouter.get(
  '/schedule/activities',
  ...farmerGuard,
  validate({ query: scheduleActivitiesQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await farmExtraService.scheduleActivities(meOf(res), req.validatedQuery as ScheduleActivitiesQuery);
    sendSuccess(res, items, { meta });
  },
);
