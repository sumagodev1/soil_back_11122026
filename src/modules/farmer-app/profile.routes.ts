import { Router, type Request, type Response } from 'express';
import { commonSchemas, validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { apiBase } from '../files/uploads.routes';
import { ensureOwnFarmer, meOf } from './farmer-app.guard';
import { farmerDocsAppService } from './profile.documents';
import { farmerPrefsService } from './profile.prefs';
import { farmerProfileService } from './profile.service';
import {
  changeDistributorSchema,
  changeOfficerSchema,
  docsListQuery,
  farmerProfileUpdateSchema,
  farmLocationSchema,
  farmPhotosSchema,
  languageSchema,
  myVideosQuery,
  notificationPrefsSchema,
  photoSchema,
  productBillSchema,
  soilReportSchema,
  type ChangeDistributorInput,
  type ChangeOfficerInput,
  type FarmerProfileUpdateInput,
  type FarmLocationInput,
  type FarmPhotosInput,
  type LanguageInput,
  type NotificationPrefsInput,
  type PageQuery,
  type PhotoInput,
  type ProductBillInput,
  type SoilReportInput,
} from './profile.validator';

/**
 * Farmer App API: profile & my documents (contract "profile": F2.1–F2.7, F2.10–F2.18), paths relative to /farmer.
 * Mounted in src/routes.ts at /farmer AFTER farmerAppRouter; the own-farmer guard has run (res.locals.farmer, see meOf).
 * No RBAC permission key: FARMER role + own live ACTIVE profile with login on (403 otherwise; 401 anonymous).
 */
export const farmerProfileRouter = Router();
farmerProfileRouter.use(ensureOwnFarmer);

const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

// ── Profile (F2.1–F2.7) ─────────────────────────────────────────────────────
farmerProfileRouter.get('/profile', async (req: Request, res: Response) => {
  sendSuccess(res, await farmerProfileService.get(meOf(res), apiBase(req)));
});
farmerProfileRouter.put('/profile', validate({ body: farmerProfileUpdateSchema }), async (req: Request, res: Response) => {
  const r = await farmerProfileService.update(requireAccess(req), meOf(res), req.body as FarmerProfileUpdateInput, getClientInfo(req));
  sendSuccess(res, r, { message: 'Profile updated.' });
});
farmerProfileRouter.put('/profile/photo', validate({ body: photoSchema }), async (req: Request, res: Response) => {
  const r = await farmerProfileService.photo(requireAccess(req), meOf(res), req.body as PhotoInput, apiBase(req), getClientInfo(req));
  sendSuccess(res, r, { message: 'Photo updated.' });
});
farmerProfileRouter.put('/profile/farm-location', validate({ body: farmLocationSchema }), async (req: Request, res: Response) => {
  const r = await farmerProfileService.farmLocation(meOf(res), req.body as FarmLocationInput, getClientInfo(req));
  sendSuccess(res, r, { message: 'Farm location updated.' });
});
farmerProfileRouter.put('/profile/officer', validate({ body: changeOfficerSchema }), async (req: Request, res: Response) => {
  const r = await farmerProfileService.changeOfficer(meOf(res), req.body as ChangeOfficerInput, getClientInfo(req));
  sendSuccess(res, r, { message: 'Officer changed.' });
});
farmerProfileRouter.put('/profile/distributor', validate({ body: changeDistributorSchema }), async (req: Request, res: Response) => {
  const r = await farmerProfileService.changeDistributor(meOf(res), req.body as ChangeDistributorInput, getClientInfo(req));
  sendSuccess(res, r, { message: 'Distributor changed.' });
});
farmerProfileRouter.put('/profile/language', validate({ body: languageSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await farmerProfileService.language(meOf(res), req.body as LanguageInput, getClientInfo(req)), {
    message: 'Language changed.',
  });
});

// ── Notification preferences (F2.10) ────────────────────────────────────────
farmerProfileRouter.get('/profile/notification-preferences', async (_req: Request, res: Response) => {
  sendSuccess(res, await farmerPrefsService.get(meOf(res).id));
});
farmerProfileRouter.put(
  '/profile/notification-preferences',
  validate({ body: notificationPrefsSchema }),
  async (req: Request, res: Response) => {
    const body = req.body as NotificationPrefsInput;
    sendSuccess(res, await farmerPrefsService.update(meOf(res).id, body.preferences), { message: 'Preferences saved.' });
  },
);

// ── My videos (F2.11) ───────────────────────────────────────────────────────
farmerProfileRouter.get('/my-videos', validate({ query: myVideosQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerProfileService.myVideos(meOf(res), req.validatedQuery as PageQuery);
  sendSuccess(res, items, { meta });
});

// ── My documents (F2.12–F2.18) ──────────────────────────────────────────────
farmerProfileRouter.get('/soil-reports', validate({ query: docsListQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerDocsAppService.listSoil(meOf(res), req.validatedQuery as PageQuery, apiBase(req));
  sendSuccess(res, items, { meta });
});
farmerProfileRouter.post('/soil-reports', validate({ body: soilReportSchema }), async (req: Request, res: Response) => {
  const r = await farmerDocsAppService.addSoil(requireAccess(req), meOf(res), req.body as SoilReportInput, getClientInfo(req));
  sendSuccess(res, r, { statusCode: 201, message: 'Document uploaded.' });
});
farmerProfileRouter.delete('/soil-reports/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerDocsAppService.hide(meOf(res), 'SOIL_REPORT', id(req), getClientInfo(req)), { message: 'Deleted.' });
});
farmerProfileRouter.get('/product-bills', validate({ query: docsListQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerDocsAppService.listBills(meOf(res), req.validatedQuery as PageQuery, apiBase(req));
  sendSuccess(res, items, { meta });
});
farmerProfileRouter.post('/product-bills', validate({ body: productBillSchema }), async (req: Request, res: Response) => {
  const r = await farmerDocsAppService.addBill(requireAccess(req), meOf(res), req.body as ProductBillInput, getClientInfo(req));
  sendSuccess(res, r, { statusCode: 201, message: 'Document uploaded.' });
});
farmerProfileRouter.delete('/product-bills/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerDocsAppService.hide(meOf(res), 'PRODUCT_BILL', id(req), getClientInfo(req)), { message: 'Deleted.' });
});
farmerProfileRouter.get('/farm-photos', async (req: Request, res: Response) => {
  sendSuccess(res, await farmerDocsAppService.listPhotos(meOf(res), apiBase(req)));
});
farmerProfileRouter.post('/farm-photos', validate({ body: farmPhotosSchema }), async (req: Request, res: Response) => {
  const r = await farmerDocsAppService.addPhotos(requireAccess(req), meOf(res), req.body as FarmPhotosInput, getClientInfo(req));
  sendSuccess(res, r, { statusCode: 201, message: 'Photos uploaded.' });
});
farmerProfileRouter.delete('/farm-photos/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerDocsAppService.hide(meOf(res), 'FARM_PHOTO', id(req), getClientInfo(req)), { message: 'Deleted.' });
});
