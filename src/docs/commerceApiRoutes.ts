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
} from '../modules/commerce/commerce.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Step 17 (Admin Panel §8.6, DA18–DA21): orders, Product Order Invoices (POI) / Farmer Sales Invoices (FSI),
 * payments, payment modes and the farmer record's purchases. Shapes: frontend/src/api/commerce.api.ts.
 */
const OWN_ORDERS =
  'OWN scope: orders whose buyer OR supplier Distributor you created (403 / filtered otherwise). Drafts are never returned (404).';
const OWN_INVOICES =
  'OWN scope: POIs whose buyer or supplier Distributor you created, FSIs whose seller you created (403 / filtered otherwise).';
const OWN_PAYMENTS =
  'OWN scope follows the order / sale: the buyer or supplier Distributor (orders), the seller (farmer sales) created by you.';
const DATES = 'from / to: IST dates, from ≤ to (422 body.to "End date cannot be earlier than start date.").';
const EXPORT =
  'Same filters as the list, ≤ 10 000 rows (more → 422 "Too many rows to export (N). Narrow the filters to 10,000 rows or fewer."). format=csv (UTF-8 with BOM) or xlsx. Audited.';
const REASON = 'reason 10–250 (422 body.reason "Enter a reason of 10 to 250 characters.").';
const ID = '00000000-0000-4000-8000-000000000000';

export const commerceApiRoutes: RouteDoc[] = [
  // ── Orders (DA18–DA19) ────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/orders',
    tag: 'Orders',
    summary: 'Distributor orders (Company orders to process, or all) with filters',
    description: `tab: company (supplier SCT Vedic Main Company and SUBMITTED) | all. search: order no, buyer business / owner name, code, mobile. status (comma list, ignored for tab=company), buyerId, supplierType, supplierId, tierId (buyer tier at submission), locationId (buyer's business village inside it), divisionId (delivery Division), paymentMode CASH | UPI | CARD. ${DATES} sortBy orderDate | totalAmount; default newest submitted first (orderDate desc) on both tabs. ${OWN_ORDERS}`,
    auth: 'bearer',
    permissions: ['orders:list'],
    query: ordersQuery,
    response: 'AdminOrder[]',
  },
  {
    method: 'get',
    path: '/orders/counts',
    tag: 'Orders',
    summary: 'Order counts (Company orders to process, submitted, invoiced, rejected, cancelled) over your scope',
    auth: 'bearer',
    permissions: ['orders:list'],
    response: 'OrderCounts',
  },
  {
    method: 'get',
    path: '/orders/export',
    tag: 'Orders',
    summary: 'Export orders (CSV / Excel)',
    description: `${EXPORT} File orders-YYYYMMDD.csv|xlsx. Columns: Order ID, Date, Buyer code, Buyer firm, Buyer tier, Supplier, Division, Items, Total, Payment mode, Status, Bill No.`,
    auth: 'bearer',
    permissions: ['orders:export'],
    query: exportOrdersQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/orders/{id}',
    tag: 'Orders',
    summary: 'Order details: lines, delivery locations, payment, timeline, invoices, allowed actions',
    description: `allowedActions ACCEPT / REJECT while SUBMITTED: Company orders with orders:edit, upstream-Distributor orders with orders:approve (override); viewOnlyReason "Placed with an upstream Distributor – view only." when only the override is missing. ${OWN_ORDERS}`,
    auth: 'bearer',
    permissions: ['orders:view'],
    response: 'AdminOrderDetail',
  },
  {
    method: 'post',
    path: '/orders/{id}/accept',
    tag: 'Orders',
    summary: 'Accept an order: the Product Order Invoice is generated at once (→ INVOICED)',
    description:
      'Needs orders:edit for a Company order, orders:approve for an order placed with an upstream Distributor (override, timeline note "Processed by SCT Admin on behalf of the supplier"), else 403. SUBMITTED only (409 "This order can no longer be accepted. It is <Status>."); expectedUpdatedAt mismatch → 409 "This order was changed by someone else. Reload it and try again.". The buyer is notified. Returns the order.',
    auth: 'bearer',
    permissions: ['orders:view'],
    body: orderActionSchema,
    response: 'AdminOrderDetail',
  },
  {
    method: 'post',
    path: '/orders/{id}/reject',
    tag: 'Orders',
    summary: 'Reject an order (reason mandatory; the payment stays Paid — refund outside the app)',
    description: `Same keys as accept. ${REASON} SUBMITTED only (409). The buyer is notified with the reason.`,
    auth: 'bearer',
    permissions: ['orders:view'],
    body: adminRejectSchema,
    response: 'AdminOrderDetail',
    example: { reason: 'Stock of Soil Charger is not available this week.' },
  },

  // ── Invoices (DA21) ───────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/invoices',
    tag: 'Invoices',
    summary: 'Product Order Invoices or Farmer Sales Invoices (type required)',
    description: `type POI | FSI (required). search: bill no, order / sale no, seller / buyer / farmer name, code, mobile. state, distributorId (POI: buyer or supplier; FSI: seller), tierId, supplierType / supplierId (POI), farmerId / areaResult (FSI), paymentMode. ${DATES} sortBy billDate | totalAmount; default newest bill first (billDate desc). ${OWN_INVOICES}`,
    auth: 'bearer',
    permissions: ['invoices:list'],
    query: invoicesQuery,
    response: 'AdminInvoice[]',
  },
  {
    method: 'get',
    path: '/invoices/export',
    tag: 'Invoices',
    summary: 'Export invoices (CSV / Excel)',
    description: `${EXPORT} File invoices-poi|fsi-YYYYMMDD.csv|xlsx. Columns: Bill No, Date, Seller, Buyer / Farmer, Order / Sale No, Total, Payment mode, Paid, Area result, State, Reissue of.`,
    auth: 'bearer',
    permissions: ['invoices:export'],
    query: exportInvoicesQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/invoices/{id}',
    tag: 'Invoices',
    summary: 'Invoice details with the frozen document snapshot',
    description: `canCancelReissue = invoices:approve (scope covering it) and ACTIVE. ${OWN_INVOICES}`,
    auth: 'bearer',
    permissions: ['invoices:view'],
    response: 'AdminInvoiceDetail',
  },
  {
    method: 'get',
    path: '/invoices/{id}/document',
    tag: 'Invoices',
    summary: 'The printable invoice (self-contained HTML, A4; Print / Save as PDF in the browser)',
    description: `text/html; charset=utf-8, Cache-Control private, no-store, Content-Disposition inline; filename="<bill no with / → ->.html". A cancelled invoice carries a CANCELLED watermark with the date and reason. ${OWN_INVOICES}`,
    auth: 'bearer',
    permissions: ['invoices:view'],
    response: 'html',
  },
  {
    method: 'post',
    path: '/invoices/{id}/cancel-reissue',
    tag: 'Invoices',
    summary: 'Cancel & Reissue: the original is kept as Cancelled and a new invoice with a new Bill Number is issued',
    description: `${REASON} ACTIVE only (409 "This invoice is already cancelled."). The new document copies lines, totals and payment and re-snapshots the parties, company details and footer; "Reissue of <old bill no>". Order / sale status and payment unchanged. The parties are notified. ${OWN_INVOICES}`,
    auth: 'bearer',
    permissions: ['invoices:approve', 'invoices:view'],
    body: reasonSchema,
    response: 'CancelReissueResult',
    example: { reason: 'Buyer GST number was wrong on the original invoice.' },
  },

  // ── Payments (DA20) ───────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/payments',
    tag: 'Payments',
    summary: 'Payment records of orders and farmer sales',
    description: `search: order / sale / bill no, transaction reference, distributor / farmer name, code, mobile. kind, invoiceType, distributorId, tierId, mode CASH | UPI | CARD, status PAID | REVERSED. ${DATES} sortBy recordedAt | amount; default newest payment first (recordedAt desc). ${OWN_PAYMENTS}`,
    auth: 'bearer',
    permissions: ['payments:list'],
    query: paymentsQuery,
    response: 'AdminPayment[]',
  },
  {
    method: 'get',
    path: '/payments/summary',
    tag: 'Payments',
    summary: 'Totals for the same filters: all payments, by mode, reversed (no pending / due figures)',
    auth: 'bearer',
    permissions: ['payments:list'],
    query: paymentsSummaryQuery,
    response: 'PaymentSummary',
  },
  {
    method: 'get',
    path: '/payments/export',
    tag: 'Payments',
    summary: 'Export payments (CSV / Excel)',
    description: `${EXPORT} File payments-YYYYMMDD.csv|xlsx. Columns: Invoice type, Bill No / Order ID, Distributor, Payer, Payee, Mode, Online Type, Reference, Amount, Recorded by, Date, Status, Reversal reason.`,
    auth: 'bearer',
    permissions: ['payments:export'],
    query: exportPaymentsQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/payments/{id}',
    tag: 'Payments',
    summary: 'Payment details with the reversal',
    description: `canReverse = payments:approve (scope covering it) and not reversed. ${OWN_PAYMENTS}`,
    auth: 'bearer',
    permissions: ['payments:view'],
    response: 'AdminPaymentDetail',
  },
  {
    method: 'post',
    path: '/payments/{id}/reverse',
    tag: 'Payments',
    summary: 'Record a payment reversal (refund made outside the app; the original payment is kept)',
    description: `${REASON} One full-amount reversal per payment (409 "This payment has already been reversed."). The distributor is notified. Audited.`,
    auth: 'bearer',
    permissions: ['payments:approve', 'payments:view'],
    body: reasonSchema,
    response: 'AdminPaymentDetail',
    example: { reason: 'Order rejected; amount refunded by bank transfer.' },
  },
  {
    method: 'get',
    path: '/payment-modes',
    tag: 'Payments',
    summary: 'The payment modes Cash, Online – UPI, Online – Card and whether each is on',
    auth: 'bearer',
    permissions: ['payments:list'],
    response: 'PaymentModeSetting[]!',
  },
  {
    method: 'put',
    path: '/payment-modes',
    tag: 'Payments',
    summary: 'Switch payment modes on / off (applies to new orders and sales at once)',
    description:
      'modes: 1–3 entries, each mode once. All off → 422 body.modes "At least one payment mode must stay enabled.". Audited (old / new).',
    auth: 'bearer',
    permissions: ['payments:edit'],
    body: paymentModesSchema,
    response: 'PaymentModeSetting[]!',
    example: { modes: [{ mode: 'CARD', enabled: false }] },
  },

  // ── Farmer record → Purchases ─────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmers/{id}/purchases',
    tag: 'Farmers',
    summary: "The farmer's Farmer Sales Invoices (purchase history, cancelled ones too), newest first",
    description:
      'farmers:view (OWN = farmers you created) and invoices:list (OWN = FSIs of sellers you created: the others are left out). Deleted farmer → 404.',
    auth: 'bearer',
    permissions: ['farmers:view', 'invoices:list'],
    response: 'FarmerPurchase[]!',
  },
];

export const COMMERCE_EXAMPLE_ID = ID;
