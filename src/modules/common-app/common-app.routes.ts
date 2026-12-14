import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, loadAccess, requireAccess } from '../../shared/access';
import { ValidationError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { apiBase } from '../files/uploads.routes';
import { appNotifications } from './common-app.notifications';
import { commonAppService } from './common-app.service';
import { APP_TYPE_MESSAGE, appTypeOf, appUser, callerOf, langOf } from './common-app.shared';
import {
  appConfigQuery,
  cropsQuery,
  districtsQuery,
  divisionsQuery,
  fileUrlQuery,
  geocodeQuery,
  langQuery,
  legalTypeParam,
  mastersQuery,
  masterTypeParam,
  notificationsQuery,
  presignSchema,
  statesQuery,
  talukasQuery,
  updateLegalPageSchema,
  varietiesQuery,
  villageParam,
  villagesQuery,
  type AppConfigQuery,
  type DistrictsQuery,
  type GeocodeQuery,
  type MastersQuery,
  type NotificationsQuery,
  type PresignInput,
  type UpdateLegalPageInput,
  type VillagesQuery,
} from './common-app.validator';

/**
 * Farmer App API: Common APIs C1–C21 (contract "common"), mounted at /common in src/routes.ts (after appDeviceRouter).
 * Public routes (GET /app-config, GET /legal/:type) are declared BEFORE `commonAppRouter.use(authenticate, appUser)`.
 * Every other route: a signed-in user of one of the SCT mobile apps (X-App-Type, see appUser).
 * legalPagesRouter (C21b, admin) is mounted at /legal-pages.
 */
export const commonAppRouter = Router();
export const legalPagesRouter = Router();

const q = <T>(req: Request) => req.validatedQuery as T;
const lang = (req: Request, res?: Response) => langOf(req, res ? callerOf(res).language : null);

// ── Public ───────────────────────────────────────────────────────────────────
commonAppRouter.get('/app-config', validate({ query: appConfigQuery }), async (req: Request, res: Response) => {
  const app = appTypeOf(req, true);
  if (!app) throw new ValidationError([{ field: 'X-App-Type', message: APP_TYPE_MESSAGE }]);
  const version = req.header('X-App-Version')?.trim() || q<AppConfigQuery>(req).version;
  sendSuccess(res, await commonAppService.appConfig(app, version));
});
commonAppRouter.get('/legal/:type', validate({ params: legalTypeParam, query: langQuery }), async (req: Request, res: Response) => {
  const page = await commonAppService.legal(String(req.params.type), langOf(req));
  res.setHeader('Cache-Control', 'public, max-age=300');
  sendSuccess(res, page);
});

// ── App users (FARMER / DISTRIBUTOR / OFFICER) ───────────────────────────────
commonAppRouter.use(authenticate, appUser);

// Masters (C2–C12). The generic /masters/:type comes after every specific /masters/... route.
commonAppRouter.get('/masters/countries', validate({ query: langQuery }), (req: Request, res: Response) => {
  sendSuccess(res, commonAppService.countries(lang(req, res)));
});
commonAppRouter.get('/masters/states', validate({ query: statesQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.states(q<{ countryId: string }>(req).countryId));
});
commonAppRouter.get('/masters/divisions', validate({ query: divisionsQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.divisions(q<{ stateId: string }>(req).stateId));
});
commonAppRouter.get('/masters/districts', validate({ query: districtsQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.districts(q<DistrictsQuery>(req)));
});
commonAppRouter.get('/masters/talukas', validate({ query: talukasQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.talukas(q<{ districtId: string }>(req).districtId));
});
commonAppRouter.get('/masters/villages', validate({ query: villagesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commonAppService.villages(q<VillagesQuery>(req));
  sendSuccess(res, items, { meta });
});
commonAppRouter.get('/masters/location/:villageId', validate({ params: villageParam }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.villagePath(String(req.params.villageId)));
});
commonAppRouter.get('/masters/crops', validate({ query: cropsQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.crops(q<{ search?: string }>(req).search, lang(req, res), apiBase(req)));
});
commonAppRouter.get('/masters/crop-varieties', validate({ query: varietiesQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.varieties(q<{ cropId: string }>(req).cropId, lang(req, res)));
});
commonAppRouter.get('/masters/land-units', validate({ query: langQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.landUnits(lang(req, res)));
});
commonAppRouter.get('/masters/:type', validate({ params: masterTypeParam, query: mastersQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.master(String(req.params.type), q<MastersQuery>(req), callerOf(res), lang(req, res)));
});

// Reverse geocode (C13).
commonAppRouter.get('/geocode/reverse', validate({ query: geocodeQuery }), async (req: Request, res: Response) => {
  const { lat, lng } = q<GeocodeQuery>(req);
  sendSuccess(res, await commonAppService.reverseGeocode(lat, lng, lang(req, res)));
});

// Files (C14, C15). The bytes still go to PUT /uploads/{token}.
commonAppRouter.post('/uploads/presign', validate({ body: presignSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.presign(await loadAccess(req), callerOf(res), req.body as PresignInput, apiBase(req)));
});
commonAppRouter.get('/files/url', validate({ query: fileUrlQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.fileUrl(await loadAccess(req), q<{ fileKey: string }>(req).fileKey, apiBase(req)));
});

// Notifications (C16–C20). read-all is declared before /:id.
commonAppRouter.get('/notifications', validate({ query: notificationsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await appNotifications.list(callerOf(res), q<NotificationsQuery>(req), lang(req, res));
  sendSuccess(res, items, { meta });
});
commonAppRouter.get('/notifications/unread-count', async (_req: Request, res: Response) => {
  sendSuccess(res, await appNotifications.unreadCount(callerOf(res)));
});
commonAppRouter.patch('/notifications/read-all', async (_req: Request, res: Response) => {
  sendSuccess(res, await appNotifications.markAllRead(callerOf(res)), { message: 'All notifications marked as read' });
});
commonAppRouter.get(
  '/notifications/:id',
  validate({ params: commonSchemas.uuidParam, query: langQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await appNotifications.get(callerOf(res), String(req.params.id), lang(req, res)));
  },
);
commonAppRouter.patch('/notifications/:id/read', validate({ params: commonSchemas.uuidParam }), async (req: Request, res: Response) => {
  sendSuccess(res, await appNotifications.markRead(callerOf(res), String(req.params.id)));
});

// ── C21b: legal page editing (Admin Panel; reuses settings:view / settings:edit) ──
legalPagesRouter.use(authenticate);
legalPagesRouter.get('/', authorize('settings:view'), async (_req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.legalAdmin.list());
});
legalPagesRouter.get('/:type', authorize('settings:view'), validate({ params: legalTypeParam }), async (req: Request, res: Response) => {
  sendSuccess(res, await commonAppService.legalAdmin.get(String(req.params.type)));
});
legalPagesRouter.put(
  '/:type',
  authorize('settings:edit'),
  validate({ params: legalTypeParam, body: updateLegalPageSchema }),
  async (req: Request, res: Response) => {
    const page = await commonAppService.legalAdmin.update(
      requireAccess(req),
      String(req.params.type),
      req.body as UpdateLegalPageInput,
      getClientInfo(req),
    );
    sendSuccess(res, page, { message: 'Page updated' });
  },
);
