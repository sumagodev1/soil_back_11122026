import type { PaymentModeCode, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { findLive, fullName, istDayStart, nextDay, people, personOf, type Person } from '../farmers/farmers.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';
import { renderInvoiceHtml, documentFileName } from './commerce.document';
import { commerceEngine } from './commerce.engine';
import { assertExportSize, istDateTime, MAX_EXPORT_ROWS, sendExport } from './commerce.export';
import {
  AREA_LABEL,
  CommerceAudit,
  companyName,
  distributorRef,
  INVOICE_ENTITY,
  MODE_LABEL,
  ORDER_ENTITY,
  PAYMENT_ENTITY,
  paymentStatus,
  refSelect,
  STATUS_LABEL,
  type InvoiceDocument,
} from './commerce.shared';
import type {
  AdminRejectInput,
  ExportInvoicesQuery,
  ExportOrdersQuery,
  ExportPaymentsQuery,
  InvoicesQuery,
  OrderActionInput,
  OrdersQuery,
  PaymentModesInput,
  PaymentsQuery,
  PaymentsSummaryQuery,
} from './commerce.validator';

/**
 * Admin Panel commerce (§8.6, DA18–DA21): orders (Company orders processed with orders:edit, upstream-Distributor
 * orders overridden with orders:approve), invoices (printable document, Cancel & Reissue with invoices:approve),
 * payments (summary, reversal with payments:approve, payment modes with payments:edit) and the farmer record's
 * purchases. OWN scope: orders / POIs = buyer OR supplier distributor created by the caller; FSIs = seller;
 * payments follow their order / sale. Drafts are never returned.
 */
const OVERRIDE_VIEW_ONLY = 'Placed with an upstream Distributor – view only.';

/** OWN covers a record when the caller created any of its distributors. */
function scopeCovers(access: AccessContext, key: string, owners: (string | null | undefined)[]) {
  const scope = access.scopeOf(key);
  return scope === 'ALL' || (scope === 'OWN' && owners.includes(access.userId));
}
function assertOwnAny(access: AccessContext, key: string, owners: (string | null | undefined)[]) {
  if (!access.scopeOf(key)) throw new ForbiddenError(`Missing permission: ${key}`);
  if (!scopeCovers(access, key, owners)) throw new ForbiddenError(`Your "${key}" permission only covers records you own`);
}
const ownBy = (access: AccessContext, key: string) => {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  return scope === 'ALL' ? null : access.userId;
};
const range = (from?: string, to?: string) =>
  from || to ? { ...(from ? { gte: istDayStart(from) } : {}), ...(to ? { lt: istDayStart(nextDay(to)) } : {}) } : undefined;
const modeWhere = (m: PaymentModeCode): Prisma.PaymentWhereInput => (m === 'CASH' ? { mode: 'CASH' } : { mode: 'ONLINE', onlineType: m });
const distributorSearch = (s: string): Prisma.DistributorProfileWhereInput => ({
  OR: [
    { businessName: { contains: s, mode: 'insensitive' } },
    { ownerName: { contains: s, mode: 'insensitive' } },
    { code: { contains: s, mode: 'insensitive' } },
    { mobile: { contains: s } },
  ],
});

type PaymentRow = Prisma.PaymentGetPayload<{ include: { reversal: true } }>;
const paymentBrief = (p: PaymentRow) => ({
  id: p.id,
  mode: p.mode,
  onlineType: p.onlineType,
  amount: Number(p.amount),
  status: paymentStatus(p),
});
const reversalDto = (p: PaymentRow, users: Map<string, Person>) =>
  p.reversal
    ? {
        reason: p.reversal.reason,
        amount: Number(p.reversal.amount),
        at: p.reversal.reversedAt,
        by: personOf(users, p.reversal.reversedById),
      }
    : null;
type InvRef = { id: string; type: 'POI' | 'FSI'; billNo: string; state: 'ACTIVE' | 'CANCELLED'; issuedAt: Date };
const invRef = (i: InvRef) => ({ id: i.id, type: i.type, billNo: i.billNo, state: i.state });
/** The ACTIVE invoice, or the latest one when all are cancelled (newest-first input). */
const pickInvoice = (list: InvRef[]) => list.find((i) => i.state === 'ACTIVE') ?? list[0] ?? null;

// ── Orders ──────────────────────────────────────────────────────────────────
const orderInclude = {
  buyer: { select: refSelect },
  buyerTier: { select: { name: true } },
  supplier: { select: refSelect },
  division: { select: { id: true, name: true } },
  payment: { include: { reversal: true } },
  invoices: { select: { id: true, type: true, billNo: true, state: true, issuedAt: true }, orderBy: { issuedAt: 'desc' } },
  _count: { select: { items: true } },
} satisfies Prisma.OrderInclude;
type OrderRow = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;

async function toOrder(o: OrderRow, company: string) {
  const inv = pickInvoice(o.invoices);
  return {
    id: o.id,
    orderNo: o.orderNo!,
    orderDate: o.submittedAt!,
    status: o.status as Exclude<typeof o.status, 'DRAFT'>,
    buyer: distributorRef(o.buyer),
    buyerTierName: o.buyerTier.name,
    supplier: {
      type: o.supplierType,
      distributor: o.supplier ? distributorRef(o.supplier) : null,
      name: o.supplier ? o.supplier.businessName : company,
    },
    totalAmount: Number(o.totalAmount),
    itemCount: o._count.items,
    payment: paymentBrief(o.payment!),
    invoice: inv ? invRef(inv) : null,
    division: o.division,
    updatedAt: o.updatedAt,
  };
}

async function orderWhere(access: AccessContext, q: Omit<OrdersQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>, key: string) {
  const own = ownBy(access, key);
  const and: Prisma.OrderWhereInput[] = [{ status: { not: 'DRAFT' } }];
  if (own) and.push({ OR: [{ buyer: { createdById: own } }, { supplier: { createdById: own } }] });
  if (q.tab === 'company') and.push({ supplierType: 'COMPANY', status: 'SUBMITTED' });
  else if (q.status?.length) and.push({ status: { in: q.status } });
  if (q.buyerId) and.push({ buyerId: q.buyerId });
  if (q.supplierType) and.push({ supplierType: q.supplierType });
  if (q.supplierId) and.push({ supplierId: q.supplierId });
  if (q.tierId) and.push({ buyerTierId: q.tierId });
  if (q.divisionId) and.push({ divisionId: q.divisionId });
  if (q.locationId) and.push({ buyer: { villageId: { in: await selfAndDescendants(q.locationId) } } });
  if (q.paymentMode) and.push({ payment: modeWhere(q.paymentMode) });
  const r = range(q.from, q.to);
  if (r) and.push({ submittedAt: r });
  if (q.search) {
    const s = q.search;
    and.push({ OR: [{ orderNo: { contains: s, mode: 'insensitive' } }, { buyer: distributorSearch(s) }] });
  }
  return { AND: and } satisfies Prisma.OrderWhereInput;
}
/** Newest submitted first by default (both tabs); ties: newest id first. */
const orderSort = (q: { sortBy: string; sortOrder?: 'asc' | 'desc' }): Prisma.OrderOrderByWithRelationInput[] => {
  const dir = q.sortOrder ?? 'desc';
  return [q.sortBy === 'totalAmount' ? { totalAmount: dir } : { submittedAt: dir }, { submittedAt: dir }, { id: 'desc' }];
};

async function findOrder(access: AccessContext, id: string, keys: string[]) {
  const o = await prisma.order.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      supplierType: true,
      buyer: { select: { createdById: true } },
      supplier: { select: { createdById: true } },
    },
  });
  if (!o || o.status === 'DRAFT') throw new NotFoundError('Order');
  for (const k of keys) assertOwnAny(access, k, [o.buyer.createdById, o.supplier?.createdById]);
  return o;
}

async function orderDetail(access: AccessContext, id: string) {
  const o = await prisma.order.findUniqueOrThrow({
    where: { id },
    include: {
      ...orderInclude,
      items: { orderBy: { sortOrder: 'asc' } },
      deliveryLocations: { orderBy: { seq: 'asc' } },
      events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] },
    },
  });
  const users = await people([o.payment?.recordedById, o.payment?.reversal?.reversedById, ...o.events.map((e) => e.actorId)]);
  const owners = [o.buyer.createdById, o.supplier?.createdById];
  const key = o.supplierType === 'COMPANY' ? 'orders:edit' : 'orders:approve';
  const can = o.status === 'SUBMITTED' && scopeCovers(access, key, owners);
  const p = o.payment!;
  return {
    ...(await toOrder(o, await companyName())),
    remarks: o.remarks,
    lines: o.items.map((l) => ({
      id: l.id,
      productId: l.productId,
      packId: l.packId,
      productName: l.productName,
      unitPackSize: l.unitPackSize,
      quantity: l.quantity,
      rate: Number(l.rate),
      amount: Number(l.amount),
    })),
    deliveryLocations: o.deliveryLocations.map((d) => ({
      seq: d.seq,
      locationName: d.locationName,
      village: { id: d.villageId, name: d.villageName },
      villagePath: d.villagePath,
      address: d.address,
      contactPerson: d.contactPerson,
      contactNumber: d.contactNumber,
      location: d.latitude !== null && d.longitude !== null ? { latitude: Number(d.latitude), longitude: Number(d.longitude) } : null,
      deliveryNote: d.deliveryNote,
    })),
    payment: {
      ...paymentBrief(p),
      transactionReference: p.transactionReference,
      recordedAt: p.recordedAt,
      recordedBy: personOf(users, p.recordedById),
      reversal: reversalDto(p, users),
    },
    timeline: o.events.map((e) => ({
      status: e.status,
      at: e.at,
      actorKind: e.actorKind,
      actor: personOf(users, e.actorId),
      note: e.note,
    })),
    rejectionReason: o.rejectionReason,
    cancelReason: o.cancelReason,
    invoices: o.invoices.map(invRef),
    allowedActions: can ? (['ACCEPT', 'REJECT'] as const) : ([] as const),
    viewOnlyReason: o.status === 'SUBMITTED' && o.supplierType === 'DISTRIBUTOR' && !can ? OVERRIDE_VIEW_ONLY : null,
  };
}

/** Accept / reject need orders:edit for a Company order, orders:approve (override) for an upstream-Distributor order. */
async function assertActionKey(access: AccessContext, id: string) {
  const o = await findOrder(access, id, ['orders:view']);
  const key = o.supplierType === 'COMPANY' ? 'orders:edit' : 'orders:approve';
  if (!access.can(key)) {
    throw new ForbiddenError(
      o.supplierType === 'COMPANY' ? 'You cannot process orders placed with SCT Vedic Main Company.' : OVERRIDE_VIEW_ONLY,
    );
  }
  assertOwnAny(access, key, [o.buyer.createdById, o.supplier?.createdById]);
}

export const adminOrdersService = {
  async list(access: AccessContext, q: OrdersQuery) {
    const where = await orderWhere(access, q, 'orders:list');
    const [rows, total, company] = await Promise.all([
      prisma.order.findMany({ where, include: orderInclude, orderBy: orderSort(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.order.count({ where }),
      companyName(),
    ]);
    return paginated(await Promise.all(rows.map((r) => toOrder(r, company))), total, q.page, q.limit);
  },

  async counts(access: AccessContext) {
    const own = ownBy(access, 'orders:list');
    const base: Prisma.OrderWhereInput = {
      status: { not: 'DRAFT' },
      ...(own ? { OR: [{ buyer: { createdById: own } }, { supplier: { createdById: own } }] } : {}),
    };
    const [groups, companyToProcess] = await Promise.all([
      prisma.order.groupBy({ by: ['status'], where: base, _count: { _all: true } }),
      prisma.order.count({ where: { AND: [base, { supplierType: 'COMPANY', status: 'SUBMITTED' }] } }),
    ]);
    const n = (s: string) => groups.find((g) => g.status === s)?._count._all ?? 0;
    return { companyToProcess, submitted: n('SUBMITTED'), invoiced: n('INVOICED'), rejected: n('REJECTED'), cancelled: n('CANCELLED') };
  },

  async export(access: AccessContext, q: ExportOrdersQuery, res: Response, client: ClientInfo) {
    const where = await orderWhere(access, q, 'orders:export');
    assertExportSize(await prisma.order.count({ where }));
    const rows = await prisma.order.findMany({ where, include: orderInclude, orderBy: orderSort(q), take: MAX_EXPORT_ROWS });
    const company = await companyName();
    const items = await Promise.all(rows.map((r) => toOrder(r, company)));
    await sendExport(
      res,
      q.format,
      'orders',
      [
        'Order ID',
        'Date',
        'Buyer code',
        'Buyer firm',
        'Buyer tier',
        'Supplier',
        'Division',
        'Items',
        'Total',
        'Payment mode',
        'Status',
        'Bill No',
      ],
      items.map((o) => [
        o.orderNo,
        istDateTime(o.orderDate),
        o.buyer.code,
        o.buyer.businessName,
        o.buyerTierName,
        o.supplier.distributor ? `${o.supplier.distributor.code} ${o.supplier.name}` : o.supplier.name,
        o.division?.name ?? '',
        o.itemCount,
        o.totalAmount,
        o.payment.mode === 'CASH' ? MODE_LABEL.CASH : MODE_LABEL[o.payment.onlineType ?? 'UPI'],
        STATUS_LABEL[o.status] ?? o.status,
        o.invoice?.billNo ?? '',
      ]),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: CommerceAudit.ORDERS_EXPORTED,
      entityType: ORDER_ENTITY,
      newValues: { count: items.length, format, filters },
      client,
    });
  },

  async get(access: AccessContext, id: string) {
    await findOrder(access, id, ['orders:view']);
    return orderDetail(access, id);
  },

  async accept(access: AccessContext, id: string, input: OrderActionInput, client: ClientInfo) {
    await assertActionKey(access, id);
    await commerceEngine.acceptOrder(access, id, { kind: 'ADMIN', expectedUpdatedAt: input.expectedUpdatedAt }, client);
    return orderDetail(access, id);
  },

  async reject(access: AccessContext, id: string, input: AdminRejectInput, client: ClientInfo) {
    await assertActionKey(access, id);
    await commerceEngine.rejectOrder(
      access,
      id,
      { kind: 'ADMIN', reason: input.reason, expectedUpdatedAt: input.expectedUpdatedAt },
      client,
    );
    return orderDetail(access, id);
  },
};

// ── Invoices ────────────────────────────────────────────────────────────────
const invoiceInclude = {
  seller: { select: refSelect },
  buyer: { select: refSelect },
  farmer: { select: { id: true, code: true, firstName: true, lastName: true, mobile: true, village: { select: { name: true } } } },
  order: { select: { orderNo: true, payment: { include: { reversal: true } } } },
  sale: { select: { saleNo: true, areaResult: true, payment: { include: { reversal: true } } } },
  reissuedFrom: { select: { id: true, billNo: true } },
  reissuedTo: { select: { id: true, billNo: true } },
} satisfies Prisma.InvoiceInclude;
type InvoiceRow = Prisma.InvoiceGetPayload<{ include: typeof invoiceInclude }>;

function toInvoice(i: InvoiceRow, company: string) {
  const pay = (i.order?.payment ?? i.sale?.payment)!;
  return {
    id: i.id,
    type: i.type,
    billNo: i.billNo,
    billDate: i.issuedAt,
    state: i.state,
    seller: {
      type: i.sellerType,
      distributor: i.seller ? distributorRef(i.seller) : null,
      name: i.seller ? i.seller.businessName : company,
    },
    buyer: i.buyer ? distributorRef(i.buyer) : null,
    farmer: i.farmer
      ? { id: i.farmer.id, code: i.farmer.code, name: fullName(i.farmer), mobile: i.farmer.mobile, village: i.farmer.village.name }
      : null,
    orderId: i.orderId,
    orderNo: i.order?.orderNo ?? null,
    saleId: i.saleId,
    saleNo: i.sale?.saleNo ?? null,
    totalAmount: Number(i.totalAmount),
    payment: paymentBrief(pay),
    areaResult: i.sale?.areaResult ?? null,
    reissuedFrom: i.reissuedFrom,
    reissuedTo: i.reissuedTo,
  };
}
const invoiceOwners = (i: { type: string; seller: { createdById: string | null } | null; buyer: { createdById: string | null } | null }) =>
  i.type === 'POI' ? [i.buyer?.createdById, i.seller?.createdById] : [i.seller?.createdById];

async function invoiceWhere(access: AccessContext, q: Omit<InvoicesQuery, 'page' | 'limit' | 'sortBy' | 'sortOrder'>, key: string) {
  const own = ownBy(access, key);
  const poi = q.type === 'POI';
  const and: Prisma.InvoiceWhereInput[] = [{ type: q.type }];
  if (own) and.push(poi ? { OR: [{ buyer: { createdById: own } }, { seller: { createdById: own } }] } : { seller: { createdById: own } });
  if (q.state) and.push({ state: q.state });
  if (q.distributorId)
    and.push(poi ? { OR: [{ buyerId: q.distributorId }, { sellerId: q.distributorId }] } : { sellerId: q.distributorId });
  if (q.tierId) and.push(poi ? { order: { buyerTierId: q.tierId } } : { sale: { sellerTierId: q.tierId } });
  if (poi && q.supplierType) and.push({ sellerType: q.supplierType });
  if (poi && q.supplierId) and.push({ sellerId: q.supplierId });
  if (!poi && q.farmerId) and.push({ farmerId: q.farmerId });
  if (!poi && q.areaResult) and.push({ sale: { areaResult: q.areaResult } });
  if (q.paymentMode) and.push(poi ? { order: { payment: modeWhere(q.paymentMode) } } : { sale: { payment: modeWhere(q.paymentMode) } });
  const r = range(q.from, q.to);
  if (r) and.push({ issuedAt: r });
  if (q.search) {
    const s = q.search;
    and.push({
      OR: [
        { billNo: { contains: s, mode: 'insensitive' } },
        { order: { orderNo: { contains: s, mode: 'insensitive' } } },
        { sale: { saleNo: { contains: s, mode: 'insensitive' } } },
        { seller: distributorSearch(s) },
        { buyer: distributorSearch(s) },
        {
          farmer: {
            OR: [
              { firstName: { contains: s, mode: 'insensitive' } },
              { lastName: { contains: s, mode: 'insensitive' } },
              { code: { contains: s, mode: 'insensitive' } },
              { mobile: { contains: s } },
            ],
          },
        },
      ],
    });
  }
  return { AND: and } satisfies Prisma.InvoiceWhereInput;
}
const invoiceSort = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.InvoiceOrderByWithRelationInput[] => [
  q.sortBy === 'totalAmount' ? { totalAmount: q.sortOrder } : { issuedAt: q.sortOrder },
  { issuedAt: q.sortOrder },
  { id: 'desc' },
];

async function findInvoice(access: AccessContext, id: string, keys: string[]) {
  const i = await prisma.invoice.findUnique({
    where: { id },
    select: { id: true, type: true, state: true, seller: { select: { createdById: true } }, buyer: { select: { createdById: true } } },
  });
  if (!i) throw new NotFoundError('Invoice');
  for (const k of keys) assertOwnAny(access, k, invoiceOwners(i));
  return i;
}

async function invoiceDetail(access: AccessContext, id: string) {
  const i = await prisma.invoice.findUniqueOrThrow({ where: { id }, include: invoiceInclude });
  const users = await people([i.cancelledById]);
  return {
    ...toInvoice(i, await companyName()),
    document: i.document as unknown as InvoiceDocument,
    cancelledAt: i.cancelledAt,
    cancelledBy: personOf(users, i.cancelledById),
    cancelReason: i.cancelReason,
    createdAt: i.createdAt,
    canCancelReissue: i.state === 'ACTIVE' && scopeCovers(access, 'invoices:approve', invoiceOwners(i)),
  };
}

export const adminInvoicesService = {
  async list(access: AccessContext, q: InvoicesQuery) {
    const where = await invoiceWhere(access, q, 'invoices:list');
    const [rows, total, company] = await Promise.all([
      prisma.invoice.findMany({ where, include: invoiceInclude, orderBy: invoiceSort(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.invoice.count({ where }),
      companyName(),
    ]);
    return paginated(
      rows.map((r) => toInvoice(r, company)),
      total,
      q.page,
      q.limit,
    );
  },

  async export(access: AccessContext, q: ExportInvoicesQuery, res: Response, client: ClientInfo) {
    const where = await invoiceWhere(access, q, 'invoices:export');
    assertExportSize(await prisma.invoice.count({ where }));
    const rows = await prisma.invoice.findMany({ where, include: invoiceInclude, orderBy: invoiceSort(q), take: MAX_EXPORT_ROWS });
    const company = await companyName();
    const items = rows.map((r) => toInvoice(r, company));
    await sendExport(
      res,
      q.format,
      `invoices-${q.type.toLowerCase()}`,
      [
        'Bill No',
        'Date',
        'Seller',
        q.type === 'POI' ? 'Buyer' : 'Farmer',
        q.type === 'POI' ? 'Order No' : 'Sale No',
        'Total',
        'Payment mode',
        'Paid',
        'Area result',
        'State',
        'Reissue of',
      ],
      items.map((i) => [
        i.billNo,
        istDateTime(i.billDate),
        i.seller.distributor ? `${i.seller.distributor.code} ${i.seller.name}` : i.seller.name,
        i.buyer ? `${i.buyer.code} ${i.buyer.businessName}` : i.farmer ? `${i.farmer.code} ${i.farmer.name}` : '',
        i.orderNo ?? i.saleNo ?? '',
        i.totalAmount,
        i.payment.mode === 'CASH' ? MODE_LABEL.CASH : MODE_LABEL[i.payment.onlineType ?? 'UPI'],
        i.payment.status === 'PAID' ? 'Paid' : 'Reversed',
        i.areaResult ? AREA_LABEL[i.areaResult]! : '',
        i.state === 'ACTIVE' ? 'Active' : 'Cancelled',
        i.reissuedFrom?.billNo ?? '',
      ]),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: CommerceAudit.INVOICES_EXPORTED,
      entityType: INVOICE_ENTITY,
      newValues: { count: items.length, format, filters },
      client,
    });
  },

  async get(access: AccessContext, id: string) {
    await findInvoice(access, id, ['invoices:view']);
    return invoiceDetail(access, id);
  },

  /** The printable HTML (invoices:view + OWN). */
  async document(access: AccessContext, id: string) {
    await findInvoice(access, id, ['invoices:view']);
    return renderStored(id);
  },

  async cancelReissue(access: AccessContext, id: string, reason: string, client: ClientInfo) {
    await findInvoice(access, id, ['invoices:approve', 'invoices:view']);
    const r = await commerceEngine.cancelReissue(access, id, reason, client);
    return { cancelled: await invoiceDetail(access, r.cancelledId), reissued: await invoiceDetail(access, r.reissuedId) };
  },

  /** Farmer record → Purchases (farmers:view + OWN, invoices:list: OWN = FSIs of sellers you created). */
  async farmerPurchases(access: AccessContext, farmerId: string) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    const own = ownBy(access, 'invoices:list');
    const rows = await prisma.invoice.findMany({
      where: { type: 'FSI', farmerId, ...(own ? { seller: { createdById: own } } : {}) },
      include: {
        seller: { select: { id: true, code: true, businessName: true } },
        sale: { select: { saleNo: true, areaResult: true, payment: { include: { reversal: true } }, _count: { select: { items: true } } } },
      },
      orderBy: [{ issuedAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map((i) => ({
      invoiceId: i.id,
      billNo: i.billNo,
      billDate: i.issuedAt,
      state: i.state,
      saleId: i.saleId!,
      saleNo: i.sale!.saleNo,
      seller: i.seller!,
      totalAmount: Number(i.totalAmount),
      lineCount: i.sale!._count.items,
      areaResult: i.sale!.areaResult,
      paymentStatus: paymentStatus(i.sale!.payment!),
    }));
  },
};

/** Stored document → HTML with the file name (watermark when cancelled). */
export async function renderStored(id: string) {
  const i = await prisma.invoice.findUnique({ where: { id } });
  if (!i) throw new NotFoundError('Invoice');
  return {
    html: renderInvoiceHtml(i.document as unknown as InvoiceDocument, i.state, {
      cancelledAt: i.cancelledAt,
      cancelReason: i.cancelReason,
    }),
    fileName: documentFileName(i.billNo),
  };
}

// ── Payments ────────────────────────────────────────────────────────────────
const paymentInclude = {
  reversal: true,
  distributor: { select: refSelect },
  payerFarmer: { select: { id: true, code: true, firstName: true, lastName: true } },
  payeeDistributor: { select: { id: true, businessName: true, createdById: true } },
  order: {
    select: {
      orderNo: true,
      status: true,
      invoices: { select: { id: true, type: true, billNo: true, state: true, issuedAt: true }, orderBy: { issuedAt: 'desc' } },
    },
  },
  sale: {
    select: {
      saleNo: true,
      invoices: { select: { id: true, type: true, billNo: true, state: true, issuedAt: true }, orderBy: { issuedAt: 'desc' } },
    },
  },
} satisfies Prisma.PaymentInclude;
type PaymentFull = Prisma.PaymentGetPayload<{ include: typeof paymentInclude }>;

function toPayment(p: PaymentFull, users: Map<string, Person>, company: string) {
  const inv = pickInvoice(p.order?.invoices ?? p.sale?.invoices ?? []);
  return {
    id: p.id,
    kind: p.kind,
    invoiceType: inv?.type ?? null,
    invoiceId: inv?.id ?? null,
    billNo: inv?.billNo ?? null,
    orderId: p.orderId,
    orderNo: p.order?.orderNo ?? null,
    saleId: p.saleId,
    saleNo: p.sale?.saleNo ?? null,
    distributor: distributorRef(p.distributor),
    payer: p.payerFarmer
      ? { type: 'FARMER' as const, id: p.payerFarmer.id, code: p.payerFarmer.code, name: fullName(p.payerFarmer) }
      : { type: 'DISTRIBUTOR' as const, id: p.distributor.id, code: p.distributor.code, name: p.distributor.businessName },
    payee: { type: p.payeeType, id: p.payeeDistributorId, name: p.payeeDistributor?.businessName ?? company },
    mode: p.mode,
    onlineType: p.onlineType,
    transactionReference: p.transactionReference,
    amount: Number(p.amount),
    status: paymentStatus(p),
    recordedAt: p.recordedAt,
    recordedBy: personOf(users, p.recordedById),
    reversal: reversalDto(p, users),
  };
}
async function toPayments(rows: PaymentFull[]) {
  const [users, company] = await Promise.all([people(rows.flatMap((r) => [r.recordedById, r.reversal?.reversedById])), companyName()]);
  return rows.map((r) => toPayment(r, users, company));
}

function paymentWhere(access: AccessContext, q: Omit<PaymentsSummaryQuery, never>, key: string): Prisma.PaymentWhereInput {
  const own = ownBy(access, key);
  const and: Prisma.PaymentWhereInput[] = [];
  if (own) and.push({ OR: [{ distributor: { createdById: own } }, { payeeDistributor: { createdById: own } }] });
  if (q.kind) and.push({ kind: q.kind });
  if (q.invoiceType === 'POI') and.push({ kind: 'PRODUCT_ORDER', order: { invoices: { some: {} } } });
  if (q.invoiceType === 'FSI') and.push({ kind: 'FARMER_SALE' });
  if (q.distributorId) and.push({ distributorId: q.distributorId });
  if (q.tierId) and.push({ OR: [{ order: { buyerTierId: q.tierId } }, { sale: { sellerTierId: q.tierId } }] });
  if (q.mode) and.push(modeWhere(q.mode));
  if (q.status) and.push(q.status === 'PAID' ? { reversal: { is: null } } : { reversal: { isNot: null } });
  const r = range(q.from, q.to);
  if (r) and.push({ recordedAt: r });
  if (q.search) {
    const s = q.search;
    const bill = { invoices: { some: { billNo: { contains: s, mode: 'insensitive' as const } } } };
    and.push({
      OR: [
        { order: { orderNo: { contains: s, mode: 'insensitive' } } },
        { order: bill },
        { sale: { saleNo: { contains: s, mode: 'insensitive' } } },
        { sale: bill },
        { transactionReference: { contains: s, mode: 'insensitive' } },
        { distributor: distributorSearch(s) },
        {
          payerFarmer: {
            OR: [
              { firstName: { contains: s, mode: 'insensitive' } },
              { lastName: { contains: s, mode: 'insensitive' } },
              { code: { contains: s, mode: 'insensitive' } },
              { mobile: { contains: s } },
            ],
          },
        },
      ],
    });
  }
  return { AND: and };
}
const paymentSort = (q: { sortBy: string; sortOrder: 'asc' | 'desc' }): Prisma.PaymentOrderByWithRelationInput[] => [
  q.sortBy === 'amount' ? { amount: q.sortOrder } : { recordedAt: q.sortOrder },
  { recordedAt: q.sortOrder },
  { id: 'desc' },
];

async function findPayment(access: AccessContext, id: string, keys: string[]) {
  const p = await prisma.payment.findUnique({
    where: { id },
    select: { id: true, distributor: { select: { createdById: true } }, payeeDistributor: { select: { createdById: true } } },
  });
  if (!p) throw new NotFoundError('Payment');
  for (const k of keys) assertOwnAny(access, k, [p.distributor.createdById, p.payeeDistributor?.createdById]);
  return p;
}

async function paymentDetail(access: AccessContext, id: string) {
  const p = await prisma.payment.findUniqueOrThrow({ where: { id }, include: paymentInclude });
  const [dto] = await toPayments([p]);
  const inv = pickInvoice(p.order?.invoices ?? p.sale?.invoices ?? []);
  return {
    ...dto!,
    orderStatus: (p.order?.status ?? null) as Exclude<NonNullable<typeof p.order>['status'], 'DRAFT'> | null,
    invoiceState: inv?.state ?? null,
    canReverse: !p.reversal && scopeCovers(access, 'payments:approve', [p.distributor.createdById, p.payeeDistributor?.createdById]),
  };
}

const MODE_ROWS: { mode: PaymentModeCode; label: string }[] = [
  { mode: 'CASH', label: MODE_LABEL.CASH },
  { mode: 'UPI', label: MODE_LABEL.UPI },
  { mode: 'CARD', label: MODE_LABEL.CARD },
];

export const adminPaymentsService = {
  async list(access: AccessContext, q: PaymentsQuery) {
    const where = paymentWhere(access, q, 'payments:list');
    const [rows, total] = await Promise.all([
      prisma.payment.findMany({ where, include: paymentInclude, orderBy: paymentSort(q), skip: (q.page - 1) * q.limit, take: q.limit }),
      prisma.payment.count({ where }),
    ]);
    return paginated(await toPayments(rows), total, q.page, q.limit);
  },

  /** Totals for the filters: all payments, by mode, and the reversed ones (no pending / due figures). */
  async summary(access: AccessContext, q: PaymentsSummaryQuery) {
    const where = paymentWhere(access, q, 'payments:list');
    const [all, groups, reversed] = await Promise.all([
      prisma.payment.aggregate({ where, _count: { _all: true }, _sum: { amount: true } }),
      prisma.payment.groupBy({ by: ['mode', 'onlineType'], where, _count: { _all: true }, _sum: { amount: true } }),
      prisma.payment.aggregate({ where: { AND: [where, { reversal: { isNot: null } }] }, _count: { _all: true }, _sum: { amount: true } }),
    ]);
    const byMode = { CASH: { count: 0, amount: 0 }, UPI: { count: 0, amount: 0 }, CARD: { count: 0, amount: 0 } };
    for (const g of groups) {
      const k = g.mode === 'CASH' ? 'CASH' : (g.onlineType ?? 'UPI');
      byMode[k].count += g._count._all;
      byMode[k].amount = Math.round((byMode[k].amount + Number(g._sum.amount ?? 0)) * 100) / 100;
    }
    return {
      count: all._count._all,
      amount: Number(all._sum.amount ?? 0),
      byMode,
      reversed: { count: reversed._count._all, amount: Number(reversed._sum.amount ?? 0) },
    };
  },

  async export(access: AccessContext, q: ExportPaymentsQuery, res: Response, client: ClientInfo) {
    const where = paymentWhere(access, q, 'payments:export');
    assertExportSize(await prisma.payment.count({ where }));
    const rows = await prisma.payment.findMany({ where, include: paymentInclude, orderBy: paymentSort(q), take: MAX_EXPORT_ROWS });
    const items = await toPayments(rows);
    await sendExport(
      res,
      q.format,
      'payments',
      [
        'Invoice type',
        'Bill No / Order ID',
        'Distributor',
        'Payer',
        'Payee',
        'Mode',
        'Online Type',
        'Reference',
        'Amount',
        'Recorded by',
        'Date',
        'Status',
        'Reversal reason',
      ],
      items.map((p) => [
        p.invoiceType ?? '',
        p.billNo ?? p.orderNo ?? p.saleNo ?? '',
        `${p.distributor.code} ${p.distributor.businessName}`,
        `${p.payer.code} ${p.payer.name}`,
        p.payee.name,
        p.mode === 'CASH' ? 'Cash' : 'Online',
        p.onlineType ?? '',
        p.transactionReference ?? '',
        p.amount,
        p.recordedBy?.name ?? '',
        istDateTime(p.recordedAt),
        p.status === 'PAID' ? 'Paid' : 'Reversed',
        p.reversal?.reason ?? '',
      ]),
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: CommerceAudit.PAYMENTS_EXPORTED,
      entityType: PAYMENT_ENTITY,
      newValues: { count: items.length, format, filters },
      client,
    });
  },

  async get(access: AccessContext, id: string) {
    await findPayment(access, id, ['payments:view']);
    return paymentDetail(access, id);
  },

  async reverse(access: AccessContext, id: string, reason: string, client: ClientInfo) {
    await findPayment(access, id, ['payments:approve', 'payments:view']);
    await commerceEngine.reversePayment(access, id, reason, client);
    return paymentDetail(access, id);
  },

  async modes() {
    const rows = await prisma.paymentModeSetting.findMany();
    const users = await people(rows.map((r) => r.updatedById));
    return MODE_ROWS.map((m) => {
      const r = rows.find((x) => x.code === m.mode);
      return {
        mode: m.mode,
        label: m.label,
        enabled: r?.enabled ?? false,
        updatedAt: r?.updatedAt ?? null,
        updatedBy: personOf(users, r?.updatedById),
      };
    });
  },

  /** payments:edit. At least one mode must stay enabled; audited (old / new). */
  async saveModes(access: AccessContext, input: PaymentModesInput, client: ClientInfo) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT code FROM sct_payment_modes FOR UPDATE`;
      const rows = await tx.paymentModeSetting.findMany();
      const old = Object.fromEntries(MODE_ROWS.map((m) => [m.mode, rows.find((r) => r.code === m.mode)?.enabled ?? false]));
      const next = { ...old, ...Object.fromEntries(input.modes.map((m) => [m.mode, m.enabled])) };
      if (!Object.values(next).some(Boolean))
        throw new ValidationError([{ field: 'body.modes', message: 'At least one payment mode must stay enabled.' }]);
      const now = new Date();
      for (const m of input.modes) {
        if (old[m.mode] === m.enabled && rows.some((r) => r.code === m.mode)) continue;
        await tx.paymentModeSetting.upsert({
          where: { code: m.mode },
          create: { code: m.mode, enabled: m.enabled, updatedById: access.userId, updatedAt: now },
          update: { enabled: m.enabled, updatedById: access.userId, updatedAt: now },
        });
      }
      await auditService.log(
        {
          actorId: access.userId,
          action: CommerceAudit.PAYMENT_MODES_UPDATED,
          entityType: 'payment_modes',
          oldValues: old,
          newValues: next,
          client,
        },
        tx,
      );
    });
    return adminPaymentsService.modes();
  },
};
