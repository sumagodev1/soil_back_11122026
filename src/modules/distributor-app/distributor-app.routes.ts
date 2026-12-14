import { z } from 'zod';
import { langOf as headerLang } from '../common-app/common-app.shared';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { loadAccess, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { distributorQueriesAppService } from '../distributor-queries/distributor-queries.app';
import { meetingsAppService } from '../meetings/meetings.app';
import { distributorAppMeetingsQuery, type AppMeetingsQuery } from '../meetings/meetings.validator';
import {
  followUpSchema,
  ownQueriesQuery,
  raiseQuerySchema,
  type FollowUpInput,
  type OwnQueriesQuery,
  type RaiseQueryInput,
} from '../distributor-queries/distributor-queries.validator';
import { businessProfileSchema } from '../distributor-verification/profile.shared';
import { commerceAppService } from '../commerce/commerce.app';
import {
  appFarmersQuery,
  appProductsQuery,
  areaCheckQuery,
  cancelOrderSchema,
  checkReferenceSchema,
  confirmSaleSchema,
  deliveryLocationSchema,
  draftOrderSchema,
  idempotencyKey,
  myInvoicesQuery,
  myOrdersQuery,
  myPaymentsQuery,
  myPaymentsSummaryQuery,
  mySalesQuery,
  previewOrderSchema,
  previewSaleSchema,
  receivedOrdersQuery,
  submitOrderSchema,
  supplierRejectSchema,
  type AppFarmersQuery,
  type AppProductsQuery,
  type CancelOrderInput,
  type ConfirmSaleInput,
  type DeliveryLocationInput,
  type DraftOrderInput,
  type MyInvoicesQuery,
  type MyOrdersQuery,
  type MyPaymentsQuery,
  type MyPaymentsSummaryQuery,
  type MySalesQuery,
  type PreviewOrderInput,
  type PreviewSaleInput,
  type ReceivedOrdersQuery,
  type SubmitOrderInput,
  type SupplierRejectInput,
} from '../commerce/commerce.validator';
import { apiBase } from '../files/uploads.routes';
import { ValidationError } from '../../shared/errors/AppError';
import { distributorTasksAppService } from '../distributor-tasks/distributor-tasks.app';
import {
  appLangQuery,
  appTasksQuery,
  taskIdParam,
  taskReportSchema,
  type AppTasksQuery,
  type TaskReportInput,
} from '../distributor-tasks/distributor-tasks.validator';
import { distributorFarmVisitsAppService } from '../farm-visits/farm-visits.app';
import { seniorRequestsAppService } from '../farm-visits/senior-requests.app';
import {
  acceptVisitRequestSchema,
  appLangQuery as visitLangQuery,
  completeVisitRequestSchema,
  linkableQuery,
  myFarmerRequestsQuery,
  myFarmVisitsQuery,
  myVisitRequestsQuery,
  raiseVisitRequestSchema,
  recordFarmVisitSchema,
  rejectVisitRequestSchema,
  type MyFarmerRequestsQuery,
  type MyFarmVisitsQuery,
  type MyVisitRequestsQuery,
  type RaiseVisitRequestInput,
  type RecordFarmVisitInput,
} from '../farm-visits/farm-visits.validator';
import { assertApproved, distributorAppService } from './distributor-app.service';
import { distributorNetworkRouter } from './distributor-app.network.routes';
import { distributorAccountRouter } from './distributor-app.account.routes';
import { distributorLearningRouter } from './learning.routes';
import { distributorFarmersRouter } from './distributor-app.farmers.routes';
import {
  checkMobileSchema,
  createChangeRequestSchema,
  directEditSchema,
  ownChangeRequestsQuery,
  submitSchema,
  type OwnChangeRequestsQuery,
} from './distributor-app.validator';

/**
 * Mounted at /api/v1/distributor: the Distributor app's own business profile (Development Plan D1.1–D1.7),
 * queries to SCT (D13.4–D13.7, step 15) and meetings (D13.1–D13.3, step 16); queries and meetings are available
 * before approval too.
 * Role-based, no RBAC permission key: the signed-in user must hold DISTRIBUTOR and be linked to a live
 * distributor profile whose account is not suspended / deactivated and whose login is on (403 otherwise).
 */
export const distributorAppRouter = Router();

/** Resolves the caller's own distributor profile once per request. */
async function ownProfile(req: Request, res: Response, next: NextFunction) {
  const d = await distributorAppService.resolve(await loadAccess(req));
  res.locals.distributorId = d.id;
  res.locals.verificationStatus = d.verificationStatus;
  next();
}
/** Gate for every route that needs an approved profile: 403 PROFILE_NOT_APPROVED otherwise. */
function approvedOnly(_req: Request, res: Response, next: NextFunction) {
  assertApproved(res.locals.verificationStatus);
  next();
}
const me = (res: Response) => String(res.locals.distributorId);

distributorAppRouter.use(authenticate, ownProfile);
distributorAppRouter.get('/profile', async (_req: Request, res: Response) => {
  sendSuccess(res, await distributorAppService.profile(me(res)));
});
distributorAppRouter.put('/profile/draft', validate({ body: businessProfileSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorAppService.saveDraft(requireAccess(req), me(res), req.body, getClientInfo(req)), {
    message: 'Draft saved',
  });
});
distributorAppRouter.post('/profile/submit', validate({ body: submitSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorAppService.submit(requireAccess(req), me(res), getClientInfo(req)), {
    message: 'Profile submitted for verification',
  });
});
distributorAppRouter.post(
  '/profile/field-officers/check-mobile',
  validate({ body: checkMobileSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorAppService.checkMobile(me(res), req.body.mobile));
  },
);
distributorAppRouter.put('/profile', approvedOnly, validate({ body: directEditSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorAppService.update(requireAccess(req), me(res), req.body, getClientInfo(req)), {
    message: 'Profile updated',
  });
});
distributorAppRouter.get(
  '/profile/change-requests',
  approvedOnly,
  validate({ query: ownChangeRequestsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await distributorAppService.changeRequests(me(res), req.validatedQuery as OwnChangeRequestsQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorAppRouter.post(
  '/profile/change-requests',
  approvedOnly,
  validate({ body: createChangeRequestSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorAppService.createChangeRequest(requireAccess(req), me(res), req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Change request sent',
    });
  },
);
distributorAppRouter.post(
  '/profile/change-requests/:id/cancel',
  approvedOnly,
  validate({ params: commonSchemas.uuidParam }),
  async (req: Request, res: Response) => {
    sendSuccess(
      res,
      await distributorAppService.cancelChangeRequest(requireAccess(req), me(res), String(req.params.id), getClientInfo(req)),
      { message: 'Change request cancelled' },
    );
  },
);

// Queries to SCT (D13.4–D13.7, step 15): own queries only; not limited to approved profiles.
distributorAppRouter.get('/query-options', async (_req: Request, res: Response) => {
  sendSuccess(res, await distributorQueriesAppService.options());
});
distributorAppRouter.get('/queries', validate({ query: ownQueriesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await distributorQueriesAppService.list(me(res), req.validatedQuery as OwnQueriesQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.post('/queries', validate({ body: raiseQuerySchema }), async (req: Request, res: Response) => {
  const q = await distributorQueriesAppService.raise(requireAccess(req), me(res), req.body as RaiseQueryInput, getClientInfo(req));
  sendSuccess(res, q, { statusCode: 201, message: 'Query sent' });
});
distributorAppRouter.get('/queries/:id', validate({ params: commonSchemas.uuidParam }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorQueriesAppService.get(me(res), String(req.params.id)));
});
distributorAppRouter.post(
  '/queries/:id/messages',
  validate({ params: commonSchemas.uuidParam, body: followUpSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorQueriesAppService.followUp(
      requireAccess(req),
      me(res),
      String(req.params.id),
      req.body as FollowUpInput,
      getClientInfo(req),
    );
    sendSuccess(res, r, { statusCode: 201, message: 'Follow-up sent' });
  },
);

// Meetings (D13.1–D13.3, step 16): meetings this distributor is in the audience of (404 otherwise); not limited to approved profiles.
const ownMeetings = (res: Response) => ({ app: 'DISTRIBUTOR' as const, profileId: me(res) });
distributorAppRouter.get('/meetings', validate({ query: distributorAppMeetingsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await meetingsAppService.list(ownMeetings(res), req.validatedQuery as AppMeetingsQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/meetings/:id', validate({ params: commonSchemas.uuidParam }), async (req: Request, res: Response) => {
  sendSuccess(res, await meetingsAppService.get(ownMeetings(res), String(req.params.id)));
});
distributorAppRouter.post('/meetings/:id/join', validate({ params: commonSchemas.uuidParam }), async (req: Request, res: Response) => {
  const userId = requireAccess(req).userId;
  sendSuccess(res, await meetingsAppService.join({ ...ownMeetings(res), userId }, String(req.params.id)));
});

// ── Commerce (step 17: D4.1 minimal, D5 products, D6 orders, D7 farmer sales, D8 invoices & payments) ─────────
// Approved profiles only. Own records only (404 otherwise). 🔒 = optional Idempotency-Key header (≤ 64 characters).
const orderId = validate({ params: commonSchemas.uuidParam });
function idemKey(req: Request) {
  const r = idempotencyKey.safeParse(req.header('Idempotency-Key') ?? undefined);
  if (!r.success) throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }]);
  return r.data;
}
distributorAppRouter.get('/farmers', approvedOnly, validate({ query: appFarmersQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commerceAppService.farmers(me(res), req.validatedQuery as AppFarmersQuery, headerLang(req));
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/products', approvedOnly, validate({ query: appProductsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commerceAppService.products(me(res), req.validatedQuery as AppProductsQuery, apiBase(req));
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/products/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.product(me(res), String(req.params.id), apiBase(req)));
});
distributorAppRouter.get('/orders/suppliers', approvedOnly, async (_req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.suppliers(me(res)));
});
distributorAppRouter.get('/delivery-locations', approvedOnly, async (_req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.deliveryLocations(me(res)));
});
distributorAppRouter.post(
  '/delivery-locations',
  approvedOnly,
  validate({ body: deliveryLocationSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await commerceAppService.addDeliveryLocation(me(res), req.body as DeliveryLocationInput), {
      statusCode: 201,
      message: 'Location saved',
    });
  },
);
distributorAppRouter.put(
  '/delivery-locations/:id',
  approvedOnly,
  orderId,
  validate({ body: deliveryLocationSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await commerceAppService.updateDeliveryLocation(me(res), String(req.params.id), req.body as DeliveryLocationInput), {
      message: 'Location updated',
    });
  },
);
distributorAppRouter.delete('/delivery-locations/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.deleteDeliveryLocation(me(res), String(req.params.id)), { message: 'Location removed' });
});
distributorAppRouter.post('/orders/preview', approvedOnly, validate({ body: previewOrderSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.previewOrder(me(res), req.body as PreviewOrderInput));
});
distributorAppRouter.post('/orders/drafts', approvedOnly, validate({ body: draftOrderSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.saveDraft(requireAccess(req), me(res), req.body as DraftOrderInput), {
    statusCode: 201,
    message: 'Draft saved',
  });
});
distributorAppRouter.put(
  '/orders/drafts/:id',
  approvedOnly,
  orderId,
  validate({ body: draftOrderSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await commerceAppService.saveDraft(requireAccess(req), me(res), req.body as DraftOrderInput, String(req.params.id)), {
      message: 'Draft saved',
    });
  },
);
distributorAppRouter.post('/orders', approvedOnly, validate({ body: submitOrderSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await commerceAppService.submitOrder(requireAccess(req), me(res), req.body as SubmitOrderInput, key, getClientInfo(req));
  const { supplierName, repeat: _repeat, ...data } = r;
  sendSuccess(res, data, {
    statusCode: 201,
    message: supplierName ? `Order ${data.orderNo} submitted to ${supplierName}` : `Order ${data.orderNo} submitted`,
  });
});
distributorAppRouter.get('/orders', approvedOnly, validate({ query: myOrdersQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commerceAppService.myOrders(me(res), req.validatedQuery as MyOrdersQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/orders/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.myOrder(me(res), String(req.params.id)));
});
distributorAppRouter.post(
  '/orders/:id/cancel',
  approvedOnly,
  orderId,
  validate({ body: cancelOrderSchema }),
  async (req: Request, res: Response) => {
    const r = await commerceAppService.cancelOrder(
      requireAccess(req),
      me(res),
      String(req.params.id),
      (req.body as CancelOrderInput).reason,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Order cancelled' });
  },
);
distributorAppRouter.get(
  '/orders-received',
  approvedOnly,
  validate({ query: receivedOrdersQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await commerceAppService.received(me(res), req.validatedQuery as ReceivedOrdersQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorAppRouter.get('/orders-received/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.receivedOne(me(res), String(req.params.id)));
});
distributorAppRouter.post('/orders-received/:id/accept', approvedOnly, orderId, async (req: Request, res: Response) => {
  const r = await commerceAppService.accept(requireAccess(req), me(res), String(req.params.id), getClientInfo(req));
  sendSuccess(res, r, { message: `Order accepted. Invoice ${r.invoice.billNo} generated.` });
});
distributorAppRouter.post(
  '/orders-received/:id/reject',
  approvedOnly,
  orderId,
  validate({ body: supplierRejectSchema }),
  async (req: Request, res: Response) => {
    const r = await commerceAppService.reject(
      requireAccess(req),
      me(res),
      String(req.params.id),
      (req.body as SupplierRejectInput).reason,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Order rejected' });
  },
);
distributorAppRouter.get('/sales/area-check', approvedOnly, validate({ query: areaCheckQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.areaCheck(me(res), (req.validatedQuery as { farmerId: string }).farmerId));
});
distributorAppRouter.post('/sales/preview', approvedOnly, validate({ body: previewSaleSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.previewSale(me(res), req.body as PreviewSaleInput));
});
distributorAppRouter.post('/sales', approvedOnly, validate({ body: confirmSaleSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await commerceAppService.confirmSale(requireAccess(req), me(res), req.body as ConfirmSaleInput, key, getClientInfo(req));
  sendSuccess(res, r, { statusCode: 201, message: `Farmer Sales Invoice ${r.invoice.billNo} generated` });
});
distributorAppRouter.get('/sales', approvedOnly, validate({ query: mySalesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commerceAppService.mySales(me(res), req.validatedQuery as MySalesQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/sales/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.mySale(me(res), String(req.params.id)));
});
distributorAppRouter.get('/invoices', approvedOnly, validate({ query: myInvoicesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commerceAppService.invoices(me(res), req.validatedQuery as MyInvoicesQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/invoices/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.invoice(me(res), String(req.params.id)));
});
distributorAppRouter.get('/invoices/:id/pdf', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.invoicePdf(me(res), String(req.params.id), apiBase(req)));
});
distributorAppRouter.get(
  '/payments/summary',
  approvedOnly,
  validate({ query: myPaymentsSummaryQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await commerceAppService.paymentsSummary(me(res), req.validatedQuery as MyPaymentsSummaryQuery));
  },
);
distributorAppRouter.get('/payments', approvedOnly, validate({ query: myPaymentsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await commerceAppService.payments(me(res), req.validatedQuery as MyPaymentsQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/payments/:id', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.payment(me(res), String(req.params.id)));
});
distributorAppRouter.get('/payment-modes', approvedOnly, async (_req: Request, res: Response) => {
  sendSuccess(res, await commerceAppService.paymentModes());
});
distributorAppRouter.post(
  '/payments/check-reference',
  approvedOnly,
  validate({ body: checkReferenceSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await commerceAppService.checkReference(me(res), (req.body as { reference: string }).reference));
  },
);

// ── Tasks (D10.1–D10.3, step 18a): own task copies only (404 otherwise); not limited to approved profiles. ─────
const langOf = (req: Request) => (req.validatedQuery as { lang: string }).lang;
distributorAppRouter.get('/tasks', validate({ query: appTasksQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await distributorTasksAppService.list(me(res), req.validatedQuery as AppTasksQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get('/tasks/:taskId', validate({ params: taskIdParam, query: appLangQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorTasksAppService.get(me(res), String(req.params.taskId), langOf(req)));
});
distributorAppRouter.post(
  '/tasks/:taskId/report',
  validate({ params: taskIdParam, body: taskReportSchema }),
  async (req: Request, res: Response) => {
    const key = idemKey(req);
    const r = await distributorTasksAppService.submitReport(
      requireAccess(req),
      me(res),
      String(req.params.taskId),
      req.body as TaskReportInput,
      key,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Report submitted' });
  },
);

// ── Farm visits & farmer requests (D11.1–D11.6) and visit requests to seniors (D12.1–D12.8), step 18b ─────────
// Approved profiles only, except D11.6 (task report selector, like the tasks). Own records only.
const visitId = validate({ params: z.object({ visitId: z.uuid('Invalid id') }) });
const requestId = validate({ params: z.object({ requestId: z.uuid('Invalid id') }) });
distributorAppRouter.get('/visit-options', approvedOnly, validate({ query: visitLangQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorFarmVisitsAppService.options(langOf(req)));
});
distributorAppRouter.get('/farm-visits/linkable', validate({ query: linkableQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorFarmVisitsAppService.linkable(me(res), (req.validatedQuery as { taskId: string }).taskId));
});
distributorAppRouter.get('/farm-visits', approvedOnly, validate({ query: myFarmVisitsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await distributorFarmVisitsAppService.list(me(res), req.validatedQuery as MyFarmVisitsQuery);
  sendSuccess(res, items, { meta });
});
distributorAppRouter.get(
  '/farm-visits/:visitId',
  approvedOnly,
  visitId,
  validate({ query: visitLangQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorFarmVisitsAppService.get(me(res), String(req.params.visitId), apiBase(req), langOf(req)));
  },
);
distributorAppRouter.post('/farm-visits', approvedOnly, validate({ body: recordFarmVisitSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await distributorFarmVisitsAppService.record(requireAccess(req), me(res), req.body as RecordFarmVisitInput, key);
  sendSuccess(res, r, { statusCode: 201, message: 'Visit saved' });
});
distributorAppRouter.get(
  '/farmer-requests',
  approvedOnly,
  validate({ query: myFarmerRequestsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await distributorFarmVisitsAppService.requests(me(res), req.validatedQuery as MyFarmerRequestsQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorAppRouter.get('/farmer-requests/:requestId', approvedOnly, requestId, async (req: Request, res: Response) => {
  sendSuccess(res, await distributorFarmVisitsAppService.request(me(res), String(req.params.requestId)));
});
distributorAppRouter.get('/visit-requests/recipients', approvedOnly, async (_req: Request, res: Response) => {
  sendSuccess(res, await seniorRequestsAppService.recipients(me(res)));
});
distributorAppRouter.post(
  '/visit-requests',
  approvedOnly,
  validate({ body: raiseVisitRequestSchema }),
  async (req: Request, res: Response) => {
    const key = idemKey(req);
    const r = await seniorRequestsAppService.raise(me(res), req.body as RaiseVisitRequestInput, key);
    sendSuccess(res, r.data, { statusCode: 201, message: r.message });
  },
);
distributorAppRouter.get(
  '/visit-requests',
  approvedOnly,
  validate({ query: myVisitRequestsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await seniorRequestsAppService.list(me(res), req.validatedQuery as MyVisitRequestsQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorAppRouter.get(
  '/visit-requests/:id',
  approvedOnly,
  orderId,
  validate({ query: visitLangQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await seniorRequestsAppService.get(me(res), String(req.params.id), langOf(req)));
  },
);
distributorAppRouter.post('/visit-requests/:id/cancel', approvedOnly, orderId, async (req: Request, res: Response) => {
  sendSuccess(res, await seniorRequestsAppService.act(me(res), String(req.params.id), 'cancel', {}), {
    message: 'Visit request cancelled.',
  });
});
distributorAppRouter.post(
  '/visit-requests/:id/accept',
  approvedOnly,
  orderId,
  validate({ body: acceptVisitRequestSchema }),
  async (req: Request, res: Response) => {
    const r = await seniorRequestsAppService.act(me(res), String(req.params.id), 'accept', req.body as { plannedVisitDate: string });
    sendSuccess(res, r, { message: 'Visit request accepted.' });
  },
);
distributorAppRouter.post(
  '/visit-requests/:id/reject',
  approvedOnly,
  orderId,
  validate({ body: rejectVisitRequestSchema }),
  async (req: Request, res: Response) => {
    const r = await seniorRequestsAppService.act(me(res), String(req.params.id), 'reject', req.body as { reason: string });
    sendSuccess(res, r, { message: 'Visit request rejected.' });
  },
);
distributorAppRouter.post(
  '/visit-requests/:id/complete',
  approvedOnly,
  orderId,
  validate({ body: completeVisitRequestSchema }),
  async (req: Request, res: Response) => {
    const r = await seniorRequestsAppService.act(me(res), String(req.params.id), 'complete', req.body as { remarks?: string });
    sendSuccess(res, r, { message: 'Visit request completed.' });
  },
);

// My Network & Subordinates (D2.1–D2.4): approved profiles only (per route).
distributorAppRouter.use(distributorNetworkRouter);
// D1.8 language (before approval) and D1.9 territory (approved only).
distributorAppRouter.use(distributorAccountRouter);
// Learning (D9.1–D9.9): approved profiles only (per route).
distributorAppRouter.use(distributorLearningRouter);
// Dashboard (D3.1) and farmers D4.2–D4.4: approved profiles only (per route).
distributorAppRouter.use(distributorFarmersRouter);
