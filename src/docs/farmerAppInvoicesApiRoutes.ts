import { farmerInvoicesQuery } from '../modules/commerce/commerce.farmer';
import type { RouteDoc } from './apiRoutes';

/**
 * Farmer App API docs: "Purchased bills" (Q66) — the farmer's own Farmer Sales Invoices.
 * Spread into sctApiRoutes.ts; component schemas from farmerInvoicesSchemas() are spread into openapi.ts components.
 */
const FARMER_APP =
  'Farmer app (role FARMER, no permission key): the caller must be linked to a live farmer profile that is ACTIVE with login on (403 otherwise).';
const SCOPE =
  'Only Farmer Sales Invoices (FSI) issued to the caller, from any Distributor (also one no longer linked to the farmer); seller details are the snapshot printed on the bill. Cancelled invoices are included (invoiceState CANCELLED; the reissued bill is a separate ACTIVE row).';

export const farmerInvoicesApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/farmer/invoices',
    tag: 'Farmer App',
    summary: 'My purchased bills (Farmer Sales Invoices), newest first',
    description: `${FARMER_APP} ${SCOPE} Paged (page, limit ≤ 100, default 20).`,
    auth: 'bearer',
    query: farmerInvoicesQuery,
    response: 'FarmerAppInvoice[]',
    operationId: 'farmerAppListInvoices',
  },
  {
    method: 'get',
    path: '/farmer/invoices/{id}',
    tag: 'Farmer App',
    summary: 'Purchased bill details with lines and a signed document link',
    description: `${FARMER_APP} ${SCOPE} The stored invoice document (seller, soldTo, lines, totalAmount, payment, footer), the live paymentStatus (REVERSED after an SCT reversal; payment.status is the printed value, always PAID) plus documentLink: a 5-minute signed URL (GET /invoice-documents/{token}, no auth header) to the printable HTML bill — fetch a fresh one each time it is opened. Someone else's invoice, a Product Order Invoice or an unknown id → 404.`,
    auth: 'bearer',
    response: 'FarmerAppInvoiceDetail',
    operationId: 'farmerAppGetInvoice',
  },
];

export function farmerInvoicesSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const uuid = { type: 'string', format: 'uuid' };
  const int = { type: 'integer' };
  const num = { type: 'number' };
  const nstr = { type: ['string', 'null'] };
  const time = { type: 'string', format: 'date-time' };
  const ntime = { type: ['string', 'null'], format: 'date-time' };
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const invState = { type: 'string', enum: ['ACTIVE', 'CANCELLED'] };
  const payStatus = { type: 'string', enum: ['PAID', 'REVERSED'] };
  return {
    FarmerAppInvoice: obj({
      invoiceId: uuid,
      billNo: str,
      billDate: time,
      saleNo: nstr,
      seller: obj({ firmName: str, name: str, mobile: str }),
      itemCount: int,
      totalAmount: num,
      paymentMode: { type: 'string', enum: ['CASH', 'ONLINE'] },
      paymentStatus: payStatus,
      invoiceState: invState,
    }),
    FarmerAppInvoiceDetail: {
      allOf: [ref('AppInvoiceDetail'), obj({ cancelledAt: ntime, paymentStatus: payStatus, documentLink: ref('InvoiceDocumentLink') })],
    },
  };
}
