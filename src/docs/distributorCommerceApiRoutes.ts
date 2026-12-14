import {
  appFarmersQuery,
  appProductsQuery,
  areaCheckQuery,
  cancelOrderSchema,
  checkReferenceSchema,
  confirmSaleSchema,
  deliveryLocationSchema,
  draftOrderSchema,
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
} from '../modules/commerce/commerce.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Step 17: the Distributor app's commerce (D4.1 minimal, D5 products, D6 orders, D7 farmer sales, D8 invoices and
 * payments) and the public signed invoice document link.
 */
const APP =
  'Distributor app: DISTRIBUTOR role, live distributor profile (not suspended / deactivated, login on) and an APPROVED profile (403 PROFILE_NOT_APPROVED otherwise).';
const OWN = 'Own records only: another distributor’s record answers 404.';
const PRICES =
  'Only the caller’s own tier price (myPrice / rate) and the Farmer Selling Price are returned; base price, other tiers’ prices and margins never are.';
const ITEMS =
  'items: 1–50 lines { productId, packId? (required when the product has several active pack sizes: 422 items.<i>.packId "Choose a pack size."), quantity 1–99 999 }. Inactive / unknown product → 410 CONTENT_UNAVAILABLE (details items.<i>.productId); missing price → 422 items.<i>.productId "Price not configured – please contact SCT Admin"; the same pack twice → 422.';
const PAYMENT =
  'payment { mode CASH | ONLINE (must be enabled, else 422 payment.mode "This payment mode is not available."), onlineType UPI | CARD (ONLINE: 422 payment.onlineType "Choose UPI or Card."), transactionReference (ONLINE: 4–50 letters / digits; a card number → 422 "Do not enter a card number. Enter the transaction / approval reference.") }. Amount = total (never sent). A reference used before by you → warnings ["DUPLICATE_PAYMENT_REFERENCE"] (never blocks).';
const PRICE_CHANGED =
  'expectedTotal differs from the current total by ≥ 0.005 → 409 PRICE_CHANGED "Prices have changed. Please confirm the new total." with details [{ field: "expectedTotal", message: <new total> }, { field: "items.<i>.rate", message: <rate> }…]; resend with the new total and a new Idempotency-Key.';
const IDEM =
  'Header Idempotency-Key (optional, ≤ 64 characters): a repeat with the same key returns the first result (201) with no new side effects.';
const ID = '00000000-0000-4000-8000-000000000000';
const D = (r: Omit<RouteDoc, 'tag' | 'auth'>): RouteDoc => ({
  tag: 'Distributor App',
  auth: 'bearer',
  ...r,
  description: `${APP} ${r.description ?? ''}`.trim(),
});

export const distributorCommerceApiRoutes: RouteDoc[] = [
  D({
    method: 'get',
    path: '/distributor/farmers',
    summary: 'D4.1: my farmers (My Farmers, farmer lookup for the sale / visit)',
    description:
      'Live farmers currently linked to me. search: name, mobile, Farmer ID; villageId; source APP | MANUAL; isNew (true = New tab). isNew: linked to me within Settings → farmer.newBadgeDays and not opened (D4.2) since. landArea / landUnit / crops: entered in D4.4, else the Farmer App farms and active plantations.',
    query: appFarmersQuery,
    response: 'AppFarmer[]',
  }),
  D({
    method: 'get',
    path: '/distributor/products',
    summary: 'D5.1: products, one row per active pack size, with my price',
    description: `availableFor ORDERING | FARMER_SALE, categoryId, search (name). ${PRICES} priceConfigured false → show "Price not configured – please contact SCT Admin".`,
    query: appProductsQuery,
    response: 'AppProduct[]',
  }),
  D({
    method: 'get',
    path: '/distributor/products/{id}',
    summary: 'D5.2: product details with its pack sizes and my prices',
    description: `Inactive → 410 CONTENT_UNAVAILABLE; unknown → 404. ${PRICES}`,
    response: 'AppProductDetail',
  }),
  D({
    method: 'get',
    path: '/distributor/orders/suppliers',
    summary: 'D6.1: who I may order from (Company and / or my upstream Distributors, nearest first)',
    description:
      'COMPANY when my tier may order from the Main Company; DISTRIBUTOR = my live, ACTIVE, APPROVED ancestors (all of them when my tier may order from any ancestor, else my direct parent). Never lower, sibling or unrelated Distributors.',
    response: 'AppSupplier[]!',
  }),
  D({
    method: 'get',
    path: '/distributor/delivery-locations',
    summary: 'D6.2: my saved delivery locations',
    response: 'DeliveryLocation[]!',
  }),
  D({
    method: 'post',
    path: '/distributor/delivery-locations',
    summary: 'D6.2: save a delivery location',
    description: 'villageId: an active village (its Division is derived).',
    body: deliveryLocationSchema,
    status: 201,
    response: 'DeliveryLocation',
    example: {
      locationName: 'Godown 2',
      villageId: ID,
      address: 'MIDC Road, Lonikand',
      contactPerson: 'Anil Kadam',
      contactNumber: '9876501234',
      location: null,
    },
  }),
  D({
    method: 'put',
    path: '/distributor/delivery-locations/{id}',
    summary: 'D6.3: edit a saved delivery location (full object)',
    description: `Submitted orders keep their own snapshot. ${OWN}`,
    body: deliveryLocationSchema,
    response: 'DeliveryLocation',
  }),
  D({
    method: 'delete',
    path: '/distributor/delivery-locations/{id}',
    summary: 'D6.3: remove a saved delivery location',
    description: OWN,
    response: 'DeliveryLocationDeleted',
  }),
  D({
    method: 'post',
    path: '/distributor/orders/preview',
    summary: 'D6.4: price an order (rate = my tier price, whatever the supplier; no tax)',
    description: `${ITEMS} Supplier not eligible → 403 "You cannot order from this supplier.". Use totalAmount as expectedTotal when submitting.`,
    body: previewOrderSchema,
    response: 'OrderPreview',
  }),
  D({
    method: 'post',
    path: '/distributor/orders/drafts',
    summary: 'D6.5: save a draft order (supplier, lines, remarks; priced now, re-priced at submit)',
    body: draftOrderSchema,
    status: 201,
    response: 'DraftOrderResult',
  }),
  D({
    method: 'put',
    path: '/distributor/orders/drafts/{id}',
    summary: 'D6.6: replace a draft order',
    description: `Not a draft any more → 409 "This order is no longer a draft.". ${OWN}`,
    body: draftOrderSchema,
    response: 'DraftOrderResult',
  }),
  D({
    method: 'post',
    path: '/distributor/orders',
    summary: 'D6.7: submit an order with full payment 🔒',
    description: `${IDEM} ${ITEMS} ${PAYMENT} deliveryLocations: 1–3 (422 deliveryLocations "Add 1 to 3 delivery locations."), each a savedLocationId of mine or new fields (locationName 2–50, villageId, address 1–200, contactPerson 2–100, contactNumber, location, saveForLater) + deliveryNote ≤ 200; one Division (422 "All delivery locations must be in the same Division."); no repeats (422 "This location is already selected."). ${PRICE_CHANGED} draftOrderId converts my draft. The supplier (or SCT admins for a Company order) is notified. Message "Order <orderNo> submitted to <supplier>".`,
    body: submitOrderSchema,
    status: 201,
    response: 'OrderSubmitResult',
  }),
  D({
    method: 'get',
    path: '/distributor/orders',
    summary: 'D6.8: my orders (tab ALL excludes drafts)',
    description: 'tab ALL | PENDING (submitted) | INVOICED | REJECTED_CANCELLED | DRAFT; from / to (submission IST date). Newest first.',
    query: myOrdersQuery,
    response: 'AppOrder[]',
  }),
  D({
    method: 'get',
    path: '/distributor/orders/{id}',
    summary: 'D6.9: my order (buyer view) with lines, delivery, payment, timeline and invoice',
    description: `allowedActions CANCEL (SUBMITTED) / EDIT_DRAFT (DRAFT). ${OWN}`,
    response: 'AppOrderDetail',
  }),
  D({
    method: 'post',
    path: '/distributor/orders/{id}/cancel',
    summary: 'D6.10: cancel my submitted order',
    description: `Optional reason ≤ 250. Not SUBMITTED → 409 "This order can no longer be cancelled.". The supplier is notified; the refund happens outside the app. ${OWN}`,
    body: cancelOrderSchema,
    response: 'OrderCancelResult',
  }),
  D({
    method: 'get',
    path: '/distributor/orders-received',
    summary: 'D6.11: orders placed with me (never drafts)',
    description: 'status ALL | PENDING | INVOICED | REJECTED_CANCELLED; from / to.',
    query: receivedOrdersQuery,
    response: 'AppReceivedOrder[]',
  }),
  D({
    method: 'get',
    path: '/distributor/orders-received/{id}',
    summary: 'D6.12: an order placed with me (rates = the buyer tier’s price for this order)',
    description: `allowedActions ACCEPT / REJECT while SUBMITTED. Only the supplier (404 otherwise).`,
    response: 'AppOrderDetail',
  }),
  D({
    method: 'post',
    path: '/distributor/orders-received/{id}/accept',
    summary: 'D6.13: accept an order placed with me — the POI is generated at once (→ INVOICED) 🔒',
    description: 'Not SUBMITTED → 409 "This order can no longer be accepted. It is <Status>.". The buyer is notified.',
    response: 'OrderAcceptResult',
  }),
  D({
    method: 'post',
    path: '/distributor/orders-received/{id}/reject',
    summary: 'D6.14: reject an order placed with me',
    description: 'reason 5–250 (422 body.reason). Not SUBMITTED → 409. The buyer is notified with the reason.',
    body: supplierRejectSchema,
    response: 'OrderRejectResult',
  }),
  D({
    method: 'get',
    path: '/distributor/sales/area-check',
    summary: 'D7.1: is the farmer within my area? (information only)',
    description:
      'WITHIN_AREA when the farmer’s village or a place above it is one of my areas; AREA_NOT_VERIFIED when the village is missing / inactive. Farmer not linked to me → 403 NOT_ASSIGNED "This record is no longer assigned to you.".',
    query: areaCheckQuery,
    response: 'AreaCheck',
  }),
  D({
    method: 'post',
    path: '/distributor/sales/preview',
    summary: 'D7.2: price a farmer sale (rate = Farmer Selling Price)',
    description: `${ITEMS} A pack is sellable only when my tier price also exists. My tier cannot sell to farmers → 403. 403 NOT_ASSIGNED.`,
    body: previewSaleSchema,
    response: 'SalePreview',
  }),
  D({
    method: 'post',
    path: '/distributor/sales',
    summary: 'D7.3: confirm a farmer sale with full payment: sale + payment + Farmer Sales Invoice 🔒',
    description: `${IDEM} ${ITEMS} ${PAYMENT} ${PRICE_CHANGED} The farmer needs a first and last name (422 farmerId). The area result is stored with the sale; Outside Area / Area Not Verified alerts SCT admins.`,
    body: confirmSaleSchema,
    status: 201,
    response: 'SaleResult',
  }),
  D({
    method: 'get',
    path: '/distributor/sales',
    summary: 'D7.4: my farmer sales',
    description: 'from / to (IST), farmerId. Newest first.',
    query: mySalesQuery,
    response: 'AppSale[]',
  }),
  D({
    method: 'get',
    path: '/distributor/sales/{id}',
    summary: 'D7.5: a farmer sale of mine',
    description: OWN,
    response: 'AppSaleDetail',
  }),
  D({
    method: 'get',
    path: '/distributor/invoices',
    summary: 'D8.1: my invoices (POI as buyer or supplier; FSI as seller)',
    description: 'type POI | FSI (required); search: bill no, order / sale no, farmer name; from / to.',
    query: myInvoicesQuery,
    response: 'AppInvoice[]',
  }),
  D({
    method: 'get',
    path: '/distributor/invoices/{id}',
    summary: 'D8.2: the invoice snapshot (+ invoiceId, invoiceState)',
    description: `gstNumber omitted when not entered. ${OWN}`,
    response: 'AppInvoiceDetail',
  }),
  D({
    method: 'get',
    path: '/distributor/invoices/{id}/pdf',
    summary: 'D8.3: a 5-minute link to the printable invoice document',
    description: `format HTML (no PDF generator yet): open, print or share the document from the link. ${OWN}`,
    response: 'InvoiceDocumentLink',
  }),
  D({
    method: 'get',
    path: '/distributor/payments/summary',
    summary: 'D8.4: total paid to suppliers and received from farmers (net of reversals)',
    description: 'from / to (default: the current IST month).',
    query: myPaymentsSummaryQuery,
    response: 'AppPaymentSummary',
  }),
  D({
    method: 'get',
    path: '/distributor/payments',
    summary: 'D8.5: my payment history',
    description: 'direction PAID (my orders) | RECEIVED (my farmer sales); from / to.',
    query: myPaymentsQuery,
    response: 'AppPayment[]',
  }),
  D({
    method: 'get',
    path: '/distributor/payments/{id}',
    summary: 'D8.6: a payment of mine with its reversals',
    description: OWN,
    response: 'AppPaymentDetail',
  }),
  D({ method: 'get', path: '/distributor/payment-modes', summary: 'D8.7: the payment modes I may use', response: 'AppPaymentMode[]!' }),
  D({
    method: 'post',
    path: '/distributor/payments/check-reference',
    summary: 'D8.8: was this transaction reference used before by me?',
    body: checkReferenceSchema,
    response: 'ReferenceCheck',
  }),

  {
    method: 'get',
    path: '/invoice-documents/{token}',
    tag: 'Distributor App',
    summary: 'The printable invoice behind a D8.3 link (the signed token is the credential, 5 minutes)',
    description: 'text/html. Expired or invalid token → 404 NOT_FOUND.',
    auth: 'public',
    response: 'html',
  },
];
