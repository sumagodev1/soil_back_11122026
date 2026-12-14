import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';

/**
 * Distributor commerce (build step 17): orders, Product Order Invoices (POI), farmer sales with Farmer Sales
 * Invoices (FSI), payments. Admin shapes: frontend/src/api/commerce.api.ts. App shapes: SCT_Vedic_Distributor_App_API
 * D4.1, D5–D8. Business rules that need the database (prices, suppliers, payment modes, delivery locations) are
 * checked by commerce.engine.ts, whose 422 fields have no "body." prefix (items.0.productId, payment.mode…).
 */
export const ORDER_STATUSES = ['SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED'] as const;
export const MODE_CODES = ['CASH', 'UPI', 'CARD'] as const;
export const AREA_RESULTS = ['WITHIN_AREA', 'OUTSIDE_AREA', 'AREA_NOT_VERIFIED'] as const;
const day = z.iso.date('Use YYYY-MM-DD');
export const fromBeforeTo = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;
export const fromBeforeToIssue = { message: 'End date cannot be earlier than start date.', path: ['to'] };
const optionalSearch = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((v) => v || undefined);

/** Admin reject / cancel-reissue / reversal reason (spec "proposed 10–250"). */
export const adminReason = z
  .string('Enter a reason of 10 to 250 characters.')
  .trim()
  .min(10, 'Enter a reason of 10 to 250 characters.')
  .max(250, 'Enter a reason of 10 to 250 characters.');
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();
const exportFormat = z.enum(['csv', 'xlsx'], 'Use format=csv or format=xlsx');

// ── Distributor app ─────────────────────────────────────────────────────────
const page = {
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};
export const itemSchema = z.strictObject({
  productId: z.uuid('Choose a product'),
  /** Required when the product has more than one active pack size. */
  packId: z.uuid('Choose a pack size.').nullable().optional(),
  quantity: z
    .number('Enter a quantity')
    .int('Enter a whole number')
    .min(1, 'Enter a quantity of 1 to 99,999')
    .max(99_999, 'Enter a quantity of 1 to 99,999'),
});
export type ItemInput = z.infer<typeof itemSchema>;
const items = z.array(itemSchema, 'Add at least one product').min(1, 'Add at least one product').max(50, 'At most 50 lines');

export const supplierSchema = z.discriminatedUnion(
  'type',
  [
    z.strictObject({ type: z.literal('COMPANY') }),
    z.strictObject({ type: z.literal('DISTRIBUTOR'), distributorId: z.uuid('Choose a supplier') }),
  ],
  'Choose who to order from',
);
export type SupplierInput = z.infer<typeof supplierSchema>;

/** Payment as sent by the app; the mode / type / reference rules are checked by the engine (payment.* fields). */
export const paymentSchema = z.strictObject({
  mode: z.enum(['CASH', 'ONLINE'], 'Choose Cash or Online'),
  onlineType: z.enum(['UPI', 'CARD'], 'Choose UPI or Card.').nullable().optional(),
  transactionReference: z.string().trim().max(100).nullable().optional(),
});
export type PaymentInput = z.infer<typeof paymentSchema>;

const coords = z.strictObject({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }).nullable();
/** A saved location (savedLocationId) or a new one; field rules are checked by the engine (deliveryLocations.<i>.*). */
export const orderLocationSchema = z.strictObject({
  savedLocationId: z.uuid('Choose one of your saved locations').optional(),
  locationName: z.string().trim().max(200).optional(),
  villageId: z.uuid('Choose a village').optional(),
  address: z.string().trim().max(500).optional(),
  contactPerson: z.string().trim().max(200).optional(),
  contactNumber: z.string().trim().max(20).optional(),
  location: coords.optional(),
  deliveryNote: z
    .string()
    .trim()
    .max(500)
    .nullable()
    .optional()
    .transform((v) => v || null),
  saveForLater: z.boolean().optional(),
});
export type OrderLocationInput = z.infer<typeof orderLocationSchema>;

const remarks = z
  .string()
  .trim()
  .max(250, 'Remarks: at most 250 characters')
  .nullable()
  .optional()
  .transform((v) => v || null);
const money = z.number('Send the total you saw').min(0).max(1e12);

export const previewOrderSchema = z.strictObject({ supplier: supplierSchema, items });
export type PreviewOrderInput = z.infer<typeof previewOrderSchema>;

export const draftOrderSchema = z.strictObject({
  supplier: supplierSchema,
  items: z.array(itemSchema).max(50, 'At most 50 lines').default([]),
  remarks,
});
export type DraftOrderInput = z.infer<typeof draftOrderSchema>;

export const submitOrderSchema = z.strictObject({
  draftOrderId: z.uuid().nullable().optional(),
  supplier: supplierSchema,
  items,
  expectedTotal: money,
  deliveryLocations: z.array(orderLocationSchema, 'Add 1 to 3 delivery locations.').max(10, 'Add 1 to 3 delivery locations.'),
  payment: paymentSchema,
  remarks,
});
export type SubmitOrderInput = z.infer<typeof submitOrderSchema>;

export const ORDER_TABS = ['ALL', 'PENDING', 'INVOICED', 'REJECTED_CANCELLED', 'DRAFT'] as const;
export const myOrdersQuery = z
  .object({
    tab: z.enum(ORDER_TABS, `Use one of ${ORDER_TABS.join(', ')}`).default('ALL'),
    from: day.optional(),
    to: day.optional(),
    ...page,
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type MyOrdersQuery = z.infer<typeof myOrdersQuery>;

export const RECEIVED_TABS = ['ALL', 'PENDING', 'INVOICED', 'REJECTED_CANCELLED'] as const;
export const receivedOrdersQuery = z
  .object({
    status: z.enum(RECEIVED_TABS, `Use one of ${RECEIVED_TABS.join(', ')}`).default('ALL'),
    from: day.optional(),
    to: day.optional(),
    ...page,
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type ReceivedOrdersQuery = z.infer<typeof receivedOrdersQuery>;

export const cancelOrderSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(250, 'Reason: at most 250 characters')
    .nullable()
    .optional()
    .transform((v) => v || null),
});
export type CancelOrderInput = z.infer<typeof cancelOrderSchema>;

/** D6.14: supplier reject reason (5–250, proposed). */
export const supplierRejectSchema = z.strictObject({
  reason: z
    .string('Enter a reason of 5 to 250 characters.')
    .trim()
    .min(5, 'Enter a reason of 5 to 250 characters.')
    .max(250, 'Enter a reason of 5 to 250 characters.'),
});
export type SupplierRejectInput = z.infer<typeof supplierRejectSchema>;

export const deliveryLocationSchema = z.strictObject({
  locationName: z.string('Enter a location name').trim().min(2, 'Location name: 2–50 characters').max(50, 'Location name: 2–50 characters'),
  villageId: z.uuid('Choose a village'),
  address: z.string('Enter the address').trim().min(1, 'Enter the address').max(200, 'Address: at most 200 characters'),
  contactPerson: z
    .string('Enter the contact person')
    .trim()
    .min(2, 'Contact person: 2–100 characters')
    .max(100, 'Contact person: 2–100 characters'),
  contactNumber: z
    .string('Enter the contact number')
    .trim()
    .regex(/^[6-9]\d{9}$/, 'Enter a 10-digit mobile number starting with 6–9'),
  location: coords.optional().transform((v) => v ?? null),
});
export type DeliveryLocationInput = z.infer<typeof deliveryLocationSchema>;

export const appProductsQuery = z.object({
  availableFor: z.enum(['ORDERING', 'FARMER_SALE']).optional(),
  categoryId: z.uuid().optional(),
  search: optionalSearch,
  ...page,
});
export type AppProductsQuery = z.infer<typeof appProductsQuery>;

/** D4.1: villageId, source APP | MANUAL, isNew (true = New tab; Distributor-app New badge, cleared by D4.2). */
export const appFarmersQuery = z.object({
  search: optionalSearch,
  villageId: z.uuid('Choose a village from the list').optional(),
  source: z.enum(['APP', 'MANUAL'], 'Use source=APP or source=MANUAL').optional(),
  isNew: booleanQuery.optional(),
  ...page,
});
export type AppFarmersQuery = z.infer<typeof appFarmersQuery>;

export const areaCheckQuery = z.object({ farmerId: z.uuid('Choose a farmer') });
export const previewSaleSchema = z.strictObject({ farmerId: z.uuid('Choose a farmer'), items });
export type PreviewSaleInput = z.infer<typeof previewSaleSchema>;
export const confirmSaleSchema = z.strictObject({
  farmerId: z.uuid('Choose a farmer'),
  items,
  expectedTotal: money,
  payment: paymentSchema,
});
export type ConfirmSaleInput = z.infer<typeof confirmSaleSchema>;

export const mySalesQuery = z
  .object({ from: day.optional(), to: day.optional(), farmerId: z.uuid().optional(), ...page })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type MySalesQuery = z.infer<typeof mySalesQuery>;

export const myInvoicesQuery = z
  .object({
    type: z.enum(['POI', 'FSI'], 'Choose type POI or FSI'),
    search: optionalSearch,
    from: day.optional(),
    to: day.optional(),
    ...page,
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type MyInvoicesQuery = z.infer<typeof myInvoicesQuery>;

export const myPaymentsSummaryQuery = z.object({ from: day.optional(), to: day.optional() }).refine(fromBeforeTo, fromBeforeToIssue);
export type MyPaymentsSummaryQuery = z.infer<typeof myPaymentsSummaryQuery>;
export const myPaymentsQuery = z
  .object({ from: day.optional(), to: day.optional(), direction: z.enum(['PAID', 'RECEIVED']).optional(), ...page })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type MyPaymentsQuery = z.infer<typeof myPaymentsQuery>;

export const checkReferenceSchema = z.strictObject({
  reference: z
    .string('Enter the transaction reference')
    .trim()
    .regex(/^[A-Za-z0-9]{4,50}$/, 'Enter the transaction reference (4–50 letters or numbers).'),
});

/** Idempotency-Key header (optional, ≤ 64 characters). */
export const idempotencyKey = z.string().trim().min(1).max(64, 'Idempotency-Key: at most 64 characters').optional();

// ── Admin Panel ─────────────────────────────────────────────────────────────
const orderFilters = {
  tab: z.enum(['company', 'all']).default('all'),
  status: csvList(ORDER_STATUSES).optional(),
  buyerId: z.uuid().optional(),
  supplierType: z.enum(['COMPANY', 'DISTRIBUTOR']).optional(),
  supplierId: z.uuid().optional(),
  tierId: z.uuid().optional(),
  /** The buyer's business village is inside it. */
  locationId: z.uuid().optional(),
  /** Delivery Division. */
  divisionId: z.uuid().optional(),
  paymentMode: z.enum(MODE_CODES).optional(),
  from: day.optional(),
  to: day.optional(),
};
const orderSort = ['orderDate', 'totalAmount'] as const;
/** Default: newest submitted first (desc) on both tabs. */
export const ordersQuery = listQuerySchema(orderSort, 'orderDate', orderFilters).refine(fromBeforeTo, fromBeforeToIssue);
export type OrdersQuery = z.infer<typeof ordersQuery>;
export const exportOrdersQuery = z
  .object({
    search: optionalSearch,
    ...orderFilters,
    sortBy: z.enum(orderSort).default('orderDate'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: exportFormat,
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type ExportOrdersQuery = z.infer<typeof exportOrdersQuery>;

export const orderActionSchema = z.strictObject({ expectedUpdatedAt });
export type OrderActionInput = z.infer<typeof orderActionSchema>;
export const adminRejectSchema = z.strictObject({ reason: adminReason, expectedUpdatedAt });
export type AdminRejectInput = z.infer<typeof adminRejectSchema>;

const invoiceFilters = {
  type: z.enum(['POI', 'FSI'], 'Choose type POI or FSI'),
  state: z.enum(['ACTIVE', 'CANCELLED']).optional(),
  distributorId: z.uuid().optional(),
  tierId: z.uuid().optional(),
  supplierType: z.enum(['COMPANY', 'DISTRIBUTOR']).optional(),
  supplierId: z.uuid().optional(),
  farmerId: z.uuid().optional(),
  areaResult: z.enum(AREA_RESULTS).optional(),
  paymentMode: z.enum(MODE_CODES).optional(),
  from: day.optional(),
  to: day.optional(),
};
const invoiceSort = ['billDate', 'totalAmount'] as const;
export const invoicesQuery = listQuerySchema(invoiceSort, 'billDate', invoiceFilters).refine(fromBeforeTo, fromBeforeToIssue);
export type InvoicesQuery = z.infer<typeof invoicesQuery>;
export const exportInvoicesQuery = z
  .object({
    search: optionalSearch,
    ...invoiceFilters,
    sortBy: z.enum(invoiceSort).default('billDate'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: exportFormat,
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type ExportInvoicesQuery = z.infer<typeof exportInvoicesQuery>;
export const reasonSchema = z.strictObject({ reason: adminReason });
export type ReasonInput = z.infer<typeof reasonSchema>;

const paymentFilters = {
  kind: z.enum(['PRODUCT_ORDER', 'FARMER_SALE']).optional(),
  invoiceType: z.enum(['POI', 'FSI']).optional(),
  distributorId: z.uuid().optional(),
  tierId: z.uuid().optional(),
  mode: z.enum(MODE_CODES).optional(),
  status: z.enum(['PAID', 'REVERSED']).optional(),
  from: day.optional(),
  to: day.optional(),
};
const paymentSort = ['recordedAt', 'amount'] as const;
export const paymentsQuery = listQuerySchema(paymentSort, 'recordedAt', paymentFilters).refine(fromBeforeTo, fromBeforeToIssue);
export type PaymentsQuery = z.infer<typeof paymentsQuery>;
export const paymentsSummaryQuery = z.object({ search: optionalSearch, ...paymentFilters }).refine(fromBeforeTo, fromBeforeToIssue);
export type PaymentsSummaryQuery = z.infer<typeof paymentsSummaryQuery>;
export const exportPaymentsQuery = z
  .object({
    search: optionalSearch,
    ...paymentFilters,
    sortBy: z.enum(paymentSort).default('recordedAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    format: exportFormat,
  })
  .refine(fromBeforeTo, fromBeforeToIssue);
export type ExportPaymentsQuery = z.infer<typeof exportPaymentsQuery>;

export const paymentModesSchema = z.strictObject({
  modes: z
    .array(z.strictObject({ mode: z.enum(MODE_CODES), enabled: z.boolean() }), 'Send the payment modes')
    .min(1, 'Send 1 to 3 payment modes')
    .max(3, 'Send 1 to 3 payment modes')
    .refine((m) => new Set(m.map((x) => x.mode)).size === m.length, 'Each payment mode may appear only once'),
});
export type PaymentModesInput = z.infer<typeof paymentModesSchema>;
