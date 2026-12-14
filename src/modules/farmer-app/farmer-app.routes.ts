import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { loadAccess, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { meetingsAppService } from '../meetings/meetings.app';
import { farmerAppMeetingsQuery, type AppMeetingsQuery } from '../meetings/meetings.validator';
import { farmerSupportService } from '../support/support.farmer';
import {
  createTicketSchema,
  farmerReplySchema,
  farmerTicketsQuery,
  reopenTicketSchema,
  type CreateTicketInput,
  type FarmerReplyInput,
  type FarmerTicketsQuery,
  type ReopenTicketInput,
} from '../support/support.validator';
import { ValidationError } from '../../shared/errors/AppError';
import { idempotencyKey } from '../commerce/commerce.validator';
import { farmerVisitsAppService } from '../farm-visits/farm-visits.app';
import {
  cancelVisitSchema,
  farmerDoneSchema,
  farmerVisitsQuery,
  scheduleVisitSchema,
  type CancelVisitInput,
  type FarmerDoneInput,
  type FarmerVisitsQuery,
  type ScheduleVisitInput,
} from '../farm-visits/farm-visits.validator';
import { apiBase } from '../files/uploads.routes';
import { cropResultsAppService } from '../crop-results/crop-results.app';
import {
  myCropResultsQuery,
  submitCropResultSchema,
  type MyCropResultsQuery,
  type SubmitCropResultInput,
} from '../crop-results/crop-results.validator';
import { dealerEnquiriesAppService } from '../dealer-enquiries/dealer-enquiries.app';
import { submitEnquirySchema, type SubmitEnquiryInput } from '../dealer-enquiries/dealer-enquiries.validator';
import { locatorAppService } from '../distributor-locator/locator.app';
import {
  contactLogSchema,
  searchDistributorsQuery,
  type ContactLogInput,
  type SearchDistributorsQuery,
} from '../distributor-locator/locator.validator';
import { usageAppService } from '../farmer-usage/usage.app';
import { sessionsSchema, type SessionsInput } from '../farmer-usage/farmer-usage.validator';
import { farmerInvoicesQuery, farmerInvoicesService, type FarmerInvoicesQuery } from '../commerce/commerce.farmer';
import { farmerAppService, type OwnFarmer } from './farmer-app.service';
import {
  completeSchema,
  farmSchema,
  plantationSchema,
  plantationsQuery,
  scheduleQuery,
  updateFarmSchema,
  type CompleteInput,
  type FarmInput,
  type PlantationInput,
  type ScheduleQuery,
  type UpdateFarmInput,
} from './farmer-app.validator';

/**
 * Mounted at /api/v1/farmer: the Farmer app's farms, plantations and crop schedule (Development Plan F5 / F6),
 * Help & Support (F10, step 15) and Meetings (F8, step 16).
 * Role-based, no RBAC permission key: the signed-in user must hold FARMER and be linked to a live, ACTIVE farmer
 * profile whose login is on (403 otherwise). Remarks, alerts and private data are never returned here.
 */
export const farmerAppRouter = Router();

/** Resolves the caller's own farmer profile once per request. */
async function ownFarmer(req: Request, res: Response, next: NextFunction) {
  res.locals.farmer = await farmerAppService.resolve(await loadAccess(req));
  next();
}
const me = (res: Response) => res.locals.farmer as OwnFarmer;
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

farmerAppRouter.use(authenticate, ownFarmer);
farmerAppRouter.get('/plantation-options', async (_req: Request, res: Response) => {
  sendSuccess(res, await farmerAppService.plantationOptions());
});

// Farms (F15).
farmerAppRouter.get('/farms', async (_req: Request, res: Response) => {
  sendSuccess(res, await farmerAppService.farms(me(res)));
});
farmerAppRouter.post('/farms', validate({ body: farmSchema }), async (req: Request, res: Response) => {
  const f = await farmerAppService.createFarm(requireAccess(req), me(res), req.body as FarmInput, getClientInfo(req));
  sendSuccess(res, f, { statusCode: 201, message: 'Farm added' });
});
farmerAppRouter.put('/farms/:id', byId, validate({ body: updateFarmSchema }), async (req: Request, res: Response) => {
  const f = await farmerAppService.updateFarm(requireAccess(req), me(res), id(req), req.body as UpdateFarmInput, getClientInfo(req));
  sendSuccess(res, f, { message: 'Farm updated' });
});
farmerAppRouter.delete('/farms/:id', byId, async (req: Request, res: Response) => {
  await farmerAppService.removeFarm(requireAccess(req), me(res), id(req), getClientInfo(req));
  sendSuccess(res, { farmId: id(req) }, { message: 'Farm deleted' });
});

// Plantations (F5).
farmerAppRouter.get('/plantations', validate({ query: plantationsQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery as { status?: 'ACTIVE' | 'HARVESTED' };
  sendSuccess(res, await farmerAppService.plantations(me(res), q.status));
});
farmerAppRouter.post('/plantations', validate({ body: plantationSchema }), async (req: Request, res: Response) => {
  const r = await farmerAppService.createPlantation(requireAccess(req), me(res), req.body as PlantationInput, getClientInfo(req));
  sendSuccess(res, r, { statusCode: 201, message: r.message });
});
farmerAppRouter.get('/plantations/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerAppService.plantation(me(res), id(req), apiBase(req)));
});
farmerAppRouter.patch('/plantations/:id/harvest', byId, async (req: Request, res: Response) => {
  const opts = { harvestDate: (req.body as { harvestDate?: unknown } | undefined)?.harvestDate, baseUrl: apiBase(req) };
  sendSuccess(res, await farmerAppService.harvest(requireAccess(req), me(res), id(req), getClientInfo(req), opts), {
    message: 'Marked as harvested',
  });
});
farmerAppRouter.delete('/plantations/:id', byId, async (req: Request, res: Response) => {
  await farmerAppService.removePlantation(requireAccess(req), me(res), id(req), getClientInfo(req));
  sendSuccess(res, { plantationId: id(req) }, { message: 'Plantation deleted' });
});

// Schedule (F6).
farmerAppRouter.get('/schedule', validate({ query: scheduleQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await farmerAppService.schedule(me(res), req.validatedQuery as ScheduleQuery));
});
farmerAppRouter.get('/schedule/activities/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerAppService.activity(me(res), id(req), apiBase(req)));
});
farmerAppRouter.post('/schedule/activities/:id/complete', byId, validate({ body: completeSchema }), async (req: Request, res: Response) => {
  const r = await farmerAppService.complete(requireAccess(req), me(res), id(req), req.body as CompleteInput, getClientInfo(req));
  sendSuccess(res, r, { message: 'Activity completed' });
});

// Help & Support (F10, step 15). The farmer never sees the repeated flag, assignee, route or internal notes.
farmerAppRouter.get('/support/options', async (_req: Request, res: Response) => {
  sendSuccess(res, await farmerSupportService.options(me(res)));
});
farmerAppRouter.get('/support/faqs', async (_req: Request, res: Response) => {
  sendSuccess(res, await farmerSupportService.faqs(me(res)));
});
farmerAppRouter.get('/tickets', validate({ query: farmerTicketsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerSupportService.list(me(res), req.validatedQuery as FarmerTicketsQuery);
  sendSuccess(res, items, { meta });
});
farmerAppRouter.post('/tickets', validate({ body: createTicketSchema }), async (req: Request, res: Response) => {
  const t = await farmerSupportService.create(requireAccess(req), me(res), req.body as CreateTicketInput, getClientInfo(req));
  sendSuccess(res, t, { statusCode: 201, message: 'Ticket raised' });
});
farmerAppRouter.get('/tickets/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerSupportService.get(me(res), id(req)));
});
farmerAppRouter.post('/tickets/:id/messages', byId, validate({ body: farmerReplySchema }), async (req: Request, res: Response) => {
  const m = await farmerSupportService.reply(requireAccess(req), me(res), id(req), req.body as FarmerReplyInput, getClientInfo(req));
  sendSuccess(res, m, { statusCode: 201, message: 'Reply sent' });
});
farmerAppRouter.post('/tickets/:id/reopen', byId, validate({ body: reopenTicketSchema }), async (req: Request, res: Response) => {
  const t = await farmerSupportService.reopen(requireAccess(req), me(res), id(req), req.body as ReopenTicketInput, getClientInfo(req));
  sendSuccess(res, t, { message: 'Ticket reopened' });
});

// Meetings (F8, step 16): meetings this farmer is in the audience of (404 otherwise).
const ownMeetings = (res: Response) => ({ app: 'FARMER' as const, profileId: me(res).id });
farmerAppRouter.get('/meetings', validate({ query: farmerAppMeetingsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await meetingsAppService.list(ownMeetings(res), req.validatedQuery as AppMeetingsQuery);
  sendSuccess(res, items, { meta });
});
farmerAppRouter.get('/meetings/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await meetingsAppService.get(ownMeetings(res), id(req)));
});
farmerAppRouter.post('/meetings/:id/join', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await meetingsAppService.join({ ...ownMeetings(res), userId: me(res).userId }, id(req)));
});

// Visit requests (F11.1–F11.5, step 18b): own visits only (404 otherwise). Free of cost. 🔒 = optional Idempotency-Key.
function idemKey(req: Request) {
  const r = idempotencyKey.safeParse(req.header('Idempotency-Key') ?? undefined);
  if (!r.success) throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }]);
  return r.data;
}
farmerAppRouter.get('/visits', validate({ query: farmerVisitsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerVisitsAppService.list(me(res), req.validatedQuery as FarmerVisitsQuery);
  sendSuccess(res, items, { meta });
});
farmerAppRouter.post('/visits', validate({ body: scheduleVisitSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await farmerVisitsAppService.schedule(me(res), req.body as ScheduleVisitInput, key);
  sendSuccess(res, r.data, { statusCode: 201, message: r.message });
});
farmerAppRouter.get('/visits/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerVisitsAppService.get(me(res), id(req), apiBase(req)));
});
farmerAppRouter.post('/visits/:id/cancel', byId, validate({ body: cancelVisitSchema }), async (req: Request, res: Response) => {
  const r = await farmerVisitsAppService.cancel(me(res), id(req), req.body as CancelVisitInput);
  sendSuccess(res, r, { message: 'Visit cancelled.' });
});
farmerAppRouter.post('/visits/:id/done', byId, validate({ body: farmerDoneSchema }), async (req: Request, res: Response) => {
  const r = await farmerVisitsAppService.done(requireAccess(req), me(res), id(req), req.body as FarmerDoneInput);
  sendSuccess(res, r, { message: 'Visit Done recorded.' });
});

// Distributor Locator (F9.1–F9.4, step 19): Active and Verified Distributors; the farmer's own Distributor always.
farmerAppRouter.get('/distributors/my', async (_req: Request, res: Response) => {
  sendSuccess(res, await locatorAppService.my(me(res)));
});
farmerAppRouter.get('/distributors', validate({ query: searchDistributorsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await locatorAppService.search(me(res), req.validatedQuery as SearchDistributorsQuery);
  sendSuccess(res, items, { meta });
});
farmerAppRouter.get('/distributors/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await locatorAppService.get(me(res), id(req)));
});
farmerAppRouter.post('/distributors/:id/contact-log', byId, validate({ body: contactLogSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await locatorAppService.contactLog(me(res), id(req), req.body as ContactLogInput));
});

// Crop Results (F12.1–F12.3, F12.7, step 19): own submissions; a deleted one is hidden from the farmer (404).
farmerAppRouter.get('/crop-results/options', async (_req: Request, res: Response) => {
  sendSuccess(res, await cropResultsAppService.options(me(res)));
});
farmerAppRouter.get('/crop-results', validate({ query: myCropResultsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await cropResultsAppService.list(me(res), req.validatedQuery as MyCropResultsQuery, apiBase(req));
  sendSuccess(res, items, { meta });
});
farmerAppRouter.post('/crop-results', validate({ body: submitCropResultSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await cropResultsAppService.submit(requireAccess(req), me(res), req.body as SubmitCropResultInput, key);
  sendSuccess(res, r, { statusCode: 201, message: 'Crop result submitted.' });
});
farmerAppRouter.get('/crop-results/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await cropResultsAppService.get(me(res), id(req), apiBase(req)));
});
farmerAppRouter.delete('/crop-results/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await cropResultsAppService.remove(me(res), id(req)), { message: 'Deleted.' });
});

// Dealer Enquiry (F12.4 / F12.5, step 19): Admin Remarks are never returned.
farmerAppRouter.get('/dealer-enquiry', async (_req: Request, res: Response) => {
  sendSuccess(res, await dealerEnquiriesAppService.form(me(res)));
});
farmerAppRouter.post('/dealer-enquiry', validate({ body: submitEnquirySchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await dealerEnquiriesAppService.submit(me(res), req.body as SubmitEnquiryInput, key);
  sendSuccess(res, r, { statusCode: 201, message: 'Enquiry submitted.' });
});

// App usage (F12.6, step 19): sessions for the Super Admin ranking; never shown to the farmer.
farmerAppRouter.get('/usage/config', async (_req: Request, res: Response) => {
  sendSuccess(res, await usageAppService.config());
});
farmerAppRouter.post('/usage/sessions', validate({ body: sessionsSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await usageAppService.sessions(me(res), req.body as SessionsInput));
});

// Purchased bills (Q66): the farmer's own Farmer Sales Invoices from any Distributor (someone else's → 404).
farmerAppRouter.get('/invoices', validate({ query: farmerInvoicesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerInvoicesService.list(me(res), req.validatedQuery as FarmerInvoicesQuery);
  sendSuccess(res, items, { meta });
});
farmerAppRouter.get('/invoices/:id', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerInvoicesService.get(me(res), id(req), apiBase(req)));
});
