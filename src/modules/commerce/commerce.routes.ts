import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { adminInvoicesService, adminOrdersService, adminPaymentsService, renderStored } from './commerce.admin';
import { verifyInvoiceToken } from './commerce.document';
import {
  adminRejectSchema,
  exportInvoicesQuery,
  exportOrdersQuery,
  exportPaymentsQuery,
  invoicesQuery,
  orderActionSchema,
  ordersQuery,
  paymentModesSchema,
  paymentsQuery,
  paymentsSummaryQuery,
  reasonSchema,
  type AdminRejectInput,
  type ExportInvoicesQuery,
  type ExportOrdersQuery,
  type ExportPaymentsQuery,
  type InvoicesQuery,
  type OrderActionInput,
  type OrdersQuery,
  type PaymentModesInput,
  type PaymentsQuery,
  type PaymentsSummaryQuery,
  type ReasonInput,
} from './commerce.validator';

/**
 * Step 17 admin APIs, mounted at /api/v1/orders, /invoices, /payments, /payment-modes; and the public signed
 * invoice document link /invoice-documents/{token} (Distributor app D8.3). The farmer record's Purchases tab lives
 * in the farmers router; the Distributor app's commerce in the distributor-app router.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

function sendHtml(res: Response, doc: { html: string; fileName: string }) {
  res.status(200).type('text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `inline; filename="${doc.fileName}"`);
  res.send(doc.html);
}

// ── Orders ──────────────────────────────────────────────────────────────────
export const ordersRouter = Router();
ordersRouter.use(authenticate);
ordersRouter.get('/', authorize('orders:list'), validate({ query: ordersQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await adminOrdersService.list(requireAccess(req), req.validatedQuery as OrdersQuery);
  sendSuccess(res, items, { meta });
});
ordersRouter.get('/counts', authorize('orders:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await adminOrdersService.counts(requireAccess(req)));
});
ordersRouter.get('/export', authorize('orders:export'), validate({ query: exportOrdersQuery }), async (req: Request, res: Response) => {
  await adminOrdersService.export(requireAccess(req), req.validatedQuery as ExportOrdersQuery, res, getClientInfo(req));
});
ordersRouter.get('/:id', authorize('orders:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await adminOrdersService.get(requireAccess(req), id(req)));
});
ordersRouter.post(
  '/:id/accept',
  authorize('orders:view'),
  byId,
  validate({ body: orderActionSchema }),
  async (req: Request, res: Response) => {
    const o = await adminOrdersService.accept(requireAccess(req), id(req), req.body as OrderActionInput, getClientInfo(req));
    sendSuccess(res, o, { message: `Order ${o.orderNo} accepted. Invoice ${o.invoice?.billNo ?? ''} generated.` });
  },
);
ordersRouter.post(
  '/:id/reject',
  authorize('orders:view'),
  byId,
  validate({ body: adminRejectSchema }),
  async (req: Request, res: Response) => {
    const o = await adminOrdersService.reject(requireAccess(req), id(req), req.body as AdminRejectInput, getClientInfo(req));
    sendSuccess(res, o, { message: `Order ${o.orderNo} rejected` });
  },
);

// ── Invoices ────────────────────────────────────────────────────────────────
export const invoicesRouter = Router();
invoicesRouter.use(authenticate);
invoicesRouter.get('/', authorize('invoices:list'), validate({ query: invoicesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await adminInvoicesService.list(requireAccess(req), req.validatedQuery as InvoicesQuery);
  sendSuccess(res, items, { meta });
});
invoicesRouter.get(
  '/export',
  authorize('invoices:export'),
  validate({ query: exportInvoicesQuery }),
  async (req: Request, res: Response) => {
    await adminInvoicesService.export(requireAccess(req), req.validatedQuery as ExportInvoicesQuery, res, getClientInfo(req));
  },
);
invoicesRouter.get('/:id', authorize('invoices:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await adminInvoicesService.get(requireAccess(req), id(req)));
});
invoicesRouter.get('/:id/document', authorize('invoices:view'), byId, async (req: Request, res: Response) => {
  sendHtml(res, await adminInvoicesService.document(requireAccess(req), id(req)));
});
invoicesRouter.post(
  '/:id/cancel-reissue',
  authorize('invoices:approve', 'invoices:view'),
  byId,
  validate({ body: reasonSchema }),
  async (req: Request, res: Response) => {
    const r = await adminInvoicesService.cancelReissue(requireAccess(req), id(req), (req.body as ReasonInput).reason, getClientInfo(req));
    sendSuccess(res, r, { message: `Invoice ${r.cancelled.billNo} cancelled. New invoice ${r.reissued.billNo} issued.` });
  },
);

// ── Payments ────────────────────────────────────────────────────────────────
export const paymentsRouter = Router();
paymentsRouter.use(authenticate);
paymentsRouter.get('/', authorize('payments:list'), validate({ query: paymentsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await adminPaymentsService.list(requireAccess(req), req.validatedQuery as PaymentsQuery);
  sendSuccess(res, items, { meta });
});
paymentsRouter.get(
  '/summary',
  authorize('payments:list'),
  validate({ query: paymentsSummaryQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await adminPaymentsService.summary(requireAccess(req), req.validatedQuery as PaymentsSummaryQuery));
  },
);
paymentsRouter.get(
  '/export',
  authorize('payments:export'),
  validate({ query: exportPaymentsQuery }),
  async (req: Request, res: Response) => {
    await adminPaymentsService.export(requireAccess(req), req.validatedQuery as ExportPaymentsQuery, res, getClientInfo(req));
  },
);
paymentsRouter.get('/:id', authorize('payments:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await adminPaymentsService.get(requireAccess(req), id(req)));
});
paymentsRouter.post(
  '/:id/reverse',
  authorize('payments:approve', 'payments:view'),
  byId,
  validate({ body: reasonSchema }),
  async (req: Request, res: Response) => {
    const p = await adminPaymentsService.reverse(requireAccess(req), id(req), (req.body as ReasonInput).reason, getClientInfo(req));
    sendSuccess(res, p, { message: 'Payment reversal recorded' });
  },
);

// ── Payment modes ───────────────────────────────────────────────────────────
export const paymentModesRouter = Router();
paymentModesRouter.use(authenticate);
paymentModesRouter.get('/', authorize('payments:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await adminPaymentsService.modes());
});
paymentModesRouter.put('/', authorize('payments:edit'), validate({ body: paymentModesSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await adminPaymentsService.saveModes(requireAccess(req), req.body as PaymentModesInput, getClientInfo(req)), {
    message: 'Payment modes saved',
  });
});

// ── Public signed invoice document (D8.3; the token is the credential, 5 minutes) ─
export const invoiceDocumentsRouter = Router();
invoiceDocumentsRouter.get('/:token', async (req: Request, res: Response) => {
  sendHtml(res, await renderStored(verifyInvoiceToken(String(req.params.token))));
});
