import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { NotFoundError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { OwnFarmer } from '../farmer-app/farmer-app.service';
import { DOCUMENT_URL_TTL_SEC, signInvoiceToken } from './commerce.document';
import { paymentStatus, type InvoiceDocument } from './commerce.shared';

/**
 * Farmer app "Purchased bills" (Q66): the Farmer Sales Invoices (FSI) issued to the signed-in farmer, whatever the
 * selling Distributor (also one no longer linked to the farmer). Seller details come from the invoice snapshot.
 * Cancelled invoices are listed too (invoiceState CANCELLED, next to their reissue). Someone else's invoice → 404.
 */
export const farmerInvoicesQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type FarmerInvoicesQuery = z.infer<typeof farmerInvoicesQuery>;

const ownWhere = (me: OwnFarmer): Prisma.InvoiceWhereInput => ({ type: 'FSI', farmerId: me.id });
const include = {
  sale: { select: { saleNo: true, payment: { include: { reversal: true } } } },
} satisfies Prisma.InvoiceInclude;
type Row = Prisma.InvoiceGetPayload<{ include: typeof include }>;

const seller = (doc: InvoiceDocument) => ({ firmName: doc.seller.firmName, name: doc.seller.name, mobile: doc.seller.mobile });
const payStatus = (i: Row) => (i.sale?.payment ? paymentStatus(i.sale.payment) : ('PAID' as const));

export const farmerInvoicesService = {
  async list(me: OwnFarmer, q: FarmerInvoicesQuery) {
    const where = ownWhere(me);
    const [rows, total] = await Promise.all([
      prisma.invoice.findMany({
        where,
        include,
        orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.invoice.count({ where }),
    ]);
    return paginated(
      rows.map((i) => {
        const doc = i.document as unknown as InvoiceDocument;
        return {
          invoiceId: i.id,
          billNo: i.billNo,
          billDate: i.issuedAt,
          saleNo: i.sale?.saleNo ?? doc.farmerSaleNo ?? null,
          seller: seller(doc),
          itemCount: doc.lines.length,
          totalAmount: Number(i.totalAmount),
          paymentMode: doc.payment.mode,
          paymentStatus: payStatus(i),
          invoiceState: i.state,
        };
      }),
      total,
      q.page,
      q.limit,
    );
  },

  /** The stored invoice document (lines, seller, payment) and a 5-minute signed link to the printable HTML. */
  async get(me: OwnFarmer, id: string, baseUrl: string) {
    const i = await prisma.invoice.findFirst({ where: { AND: [{ id }, ownWhere(me)] }, include });
    if (!i) throw new NotFoundError('Invoice');
    return {
      invoiceId: i.id,
      invoiceState: i.state,
      cancelledAt: i.cancelledAt,
      paymentStatus: payStatus(i),
      ...(i.document as unknown as InvoiceDocument),
      documentLink: {
        pdfUrl: `${baseUrl}/invoice-documents/${signInvoiceToken(i.id)}`,
        format: 'HTML' as const,
        expiresInSec: DOCUMENT_URL_TTL_SEC,
      },
    };
  },
};
