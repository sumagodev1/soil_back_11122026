import type { InvoiceType, OnlineType, PaymentMode, Prisma, SupplierType } from '@prisma/client';
import { NotFoundError } from '../../shared/errors/AppError';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { activeUser } from '../support/support.shared';

/**
 * Pieces shared by the commerce engine, the Distributor app and the Admin Panel (build step 17): constants,
 * money in paise, numbering (order / sale / bill numbers), the company and party snapshot blocks, and the
 * invoice document shape (frontend/src/api/commerce.api.ts `InvoiceDocument`).
 */
export const COMPANY_NAME = 'SCT Vedic Main Company';
export const ORDER_ENTITY = 'order';
export const SALE_ENTITY = 'farmer_sale';
export const INVOICE_ENTITY = 'invoice';
export const PAYMENT_ENTITY = 'payment';
export const CommerceAudit = {
  ORDER_SUBMITTED: 'ORDER_SUBMITTED',
  ORDER_ACCEPTED: 'ORDER_ACCEPTED',
  ORDER_REJECTED: 'ORDER_REJECTED',
  ORDER_CANCELLED: 'ORDER_CANCELLED',
  INVOICE_ISSUED: 'INVOICE_ISSUED',
  INVOICE_CANCELLED_REISSUED: 'INVOICE_CANCELLED_REISSUED',
  FARMER_SALE_CONFIRMED: 'FARMER_SALE_CONFIRMED',
  PAYMENT_REVERSED: 'PAYMENT_REVERSED',
  PAYMENT_MODES_UPDATED: 'PAYMENT_MODES_UPDATED',
  ORDERS_EXPORTED: 'ORDERS_EXPORTED',
  INVOICES_EXPORTED: 'INVOICES_EXPORTED',
  PAYMENTS_EXPORTED: 'PAYMENTS_EXPORTED',
} as const;
export const OVERRIDE_NOTE = 'Processed by SCT Admin on behalf of the supplier';
export const STALE_ORDER = 'This order was changed by someone else. Reload it and try again.';
export const MODE_LABEL = { CASH: 'Cash', UPI: 'Online – UPI', CARD: 'Online – Card' } as const;
export const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  ACCEPTED: 'Accepted',
  INVOICED: 'Invoiced',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};
export const AREA_LABEL: Record<string, string> = {
  WITHIN_AREA: 'Within Area',
  OUTSIDE_AREA: 'Outside Area',
  AREA_NOT_VERIFIED: 'Area Not Verified',
};
export const TITLES: Record<InvoiceType, string> = {
  POI: 'PRODUCT ORDER INVOICE – Distributor Purchase Invoice',
  FSI: 'FARMER SALES INVOICE – Distributor to Farmer Sale',
};

// ── Money (paise) ───────────────────────────────────────────────────────────
export const toCents = (v: Prisma.Decimal | number | string) => Math.round(Number(v) * 100);
export const fromCents = (c: number) => Math.round(c) / 100;
/** Decimal string for Prisma ("9400.00"). */
export const dec = (c: number) => (c / 100).toFixed(2);
export const num = (v: Prisma.Decimal | number | null | undefined) => (v === null || v === undefined ? null : Number(v));
export const money2 = (c: number) => (c / 100).toFixed(2);

// ── Dates and numbers ───────────────────────────────────────────────────────
/** Indian financial year (April–March) of an instant's IST date: { label '2026-27', start '2026-04-01' }. */
export function financialYear(at = new Date()) {
  const d = todayIst(at);
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return { label: `${start}-${String((start + 1) % 100).padStart(2, '0')}`, start: `${start}-04-01` };
}

async function bump(tx: Prisma.TransactionClient, scope: string, day: string) {
  const [row] = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO sct_daily_counters (scope, day, value) VALUES (${scope}, ${day}::date, 1)
    ON CONFLICT (scope, day) DO UPDATE SET value = sct_daily_counters.value + 1
    RETURNING value`;
  return row!.value;
}

/** ORD-YYYYMMDD-NNNN / FS-YYYYMMDD-NNNN (IST date; grows past 9999), inside the creating transaction. */
export async function nextDocNumber(tx: Prisma.TransactionClient, scope: 'ORD' | 'FS', now = new Date()) {
  const day = todayIst(now);
  const seq = await bump(tx, scope, day);
  return `${scope}-${day.replace(/-/g, '')}-${String(seq).padStart(4, '0')}`;
}

/** Seller code in Main Company bill numbers (Distributor codes are DST-NNNNNN, so they never clash). */
export const COMPANY_SELLER_CODE = 'SCT';

/**
 * Next bill number POI/<seller code>/2026-27/000001 (Q65): one counter per seller (the Distributor, or the SCT
 * Main Company) + invoice type + FY (or one continuous counter per seller and type when
 * billing.resetEachFinancialYear is off); the prefix comes from billing.poiPrefix / fsiPrefix. The seller code is
 * the Distributor's code (DST-000001) or SCT. Invoices issued before Q65 keep their POI/2026-27/000001 numbers.
 */
export async function nextBillNo(tx: Prisma.TransactionClient, type: InvoiceType, sellerId: string | null, now = new Date()) {
  const fy = financialYear(now);
  const [reset, prefix, seller] = await Promise.all([
    getSetting<boolean>('billing.resetEachFinancialYear', tx),
    getSetting<string>(type === 'POI' ? 'billing.poiPrefix' : 'billing.fsiPrefix', tx),
    sellerId ? tx.distributorProfile.findUniqueOrThrow({ where: { id: sellerId }, select: { code: true } }) : null,
  ]);
  const code = seller?.code ?? COMPANY_SELLER_CODE;
  const seq = await bump(tx, `${type}:${sellerId ?? COMPANY_SELLER_CODE}`, reset ? fy.start : '1970-01-01');
  return { billNo: `${prefix || type}/${code}/${fy.label}/${String(seq).padStart(6, '0')}`, fy: fy.label, seq };
}

// ── Company, parties, footer ────────────────────────────────────────────────
export interface InvoiceParty {
  type: SupplierType;
  firmName: string;
  name: string;
  role: string;
  mobile: string;
  licenseNumber: string | null;
  gstNumber?: string;
  address?: string;
}
export interface CompanyBlock {
  name: string;
  address: string;
  gstin: string | null;
  supportPhone: string;
  helplineHours: string;
  logoUrl: string | null;
}
export interface InvoiceDocument {
  type: InvoiceType;
  title: string;
  billNo: string;
  billDateTime: string;
  orderNo: string | null;
  farmerSaleNo: string | null;
  company: CompanyBlock;
  seller: InvoiceParty;
  buyer: InvoiceParty | null;
  soldTo: { farmerName: string; farmerCode: string; mobile: string; village: string; farmName: string | null } | null;
  lines: { productName: string; quantity: number; unitPackSize: string; rate: number; amount: number }[];
  totalAmount: number;
  deliveryLocations:
    | {
        seq: number;
        locationName: string;
        village: string;
        address: string;
        contactPerson: string;
        contactNumber: string;
        deliveryNote: string | null;
      }[]
    | null;
  payment: { mode: PaymentMode; onlineType: OnlineType | null; amountPaid: number; transactionReference: string | null; status: 'PAID' };
  footer: { signatory: string; terms: string; contact: string };
  reissueOf: string | null;
}

/** The company.* / invoice.* settings now. */
type SettingsDb = Parameters<typeof getSetting>[1];
export async function companyBlock(db?: SettingsDb): Promise<CompanyBlock> {
  const [name, address, gstin, supportPhone, helplineHours, logoUrl] = await Promise.all(
    ['company.name', 'company.address', 'company.gstin', 'company.supportPhone', 'company.helplineHours', 'company.logoUrl'].map((k) =>
      getSetting<string>(k, db),
    ),
  );
  return {
    name: name || COMPANY_NAME,
    address: address ?? '',
    gstin: gstin || null,
    supportPhone: supportPhone ?? '',
    helplineHours: helplineHours ?? '',
    logoUrl: logoUrl && /^https:\/\//i.test(logoUrl) ? logoUrl : null,
  };
}
export async function footerBlock(company: CompanyBlock, db?: SettingsDb) {
  const [signatory, terms] = await Promise.all([getSetting<string>('invoice.signatory', db), getSetting<string>('invoice.terms', db)]);
  return {
    signatory: signatory || `For ${company.name}`,
    terms: terms ?? '',
    contact: [company.supportPhone, company.helplineHours].filter(Boolean).join(' · '),
  };
}
export async function companyName(db?: SettingsDb) {
  return (await getSetting<string>('company.name', db)) || COMPANY_NAME;
}
export function companyParty(c: CompanyBlock): InvoiceParty {
  return {
    type: 'COMPANY',
    firmName: c.name,
    name: c.name,
    role: COMPANY_NAME,
    mobile: c.supportPhone,
    licenseNumber: null,
    ...(c.gstin ? { gstNumber: c.gstin } : {}),
    ...(c.address ? { address: c.address } : {}),
  };
}

export const partySelect = {
  id: true,
  code: true,
  businessName: true,
  ownerName: true,
  mobile: true,
  gstin: true,
  licenseNumber: true,
  createdById: true,
  userId: true,
  tier: { select: { id: true, name: true } },
} satisfies Prisma.DistributorProfileSelect;
export type PartyRow = Prisma.DistributorProfileGetPayload<{ select: typeof partySelect }>;

/** Distributor party block (gstNumber only when entered). */
export function distributorParty(d: PartyRow): InvoiceParty {
  return {
    type: 'DISTRIBUTOR',
    firmName: d.businessName,
    name: d.ownerName,
    role: d.tier.name,
    mobile: d.mobile,
    licenseNumber: d.licenseNumber ?? null,
    ...(d.gstin ? { gstNumber: d.gstin } : {}),
  };
}

// ── Live references for the admin lists ─────────────────────────────────────
export const refSelect = {
  id: true,
  code: true,
  businessName: true,
  ownerName: true,
  mobile: true,
  createdById: true,
  tier: { select: { id: true, name: true } },
} satisfies Prisma.DistributorProfileSelect;
export type RefRow = Prisma.DistributorProfileGetPayload<{ select: typeof refSelect }>;
export const distributorRef = (d: RefRow) => ({
  id: d.id,
  code: d.code,
  businessName: d.businessName,
  ownerName: d.ownerName,
  tier: d.tier ? { id: d.tier.id, name: d.tier.name } : null,
  mobile: d.mobile,
});

// ── Users ───────────────────────────────────────────────────────────────────
/** The distributor's linked active user (live profile), or null. */
export async function distributorUser(db: Prisma.TransactionClient, distributorId: string | null | undefined) {
  if (!distributorId) return null;
  const d = await db.distributorProfile.findFirst({ where: { id: distributorId, deletedAt: null }, select: { userId: true } });
  return activeUser(db, d?.userId);
}

// ── Locks ───────────────────────────────────────────────────────────────────
// Lock order everywhere: distributor (buyer / seller) → order / invoice / payment → counters.
export async function lockDistributorRow(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ${id}::uuid FOR UPDATE`;
}
export async function lockOrder(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_orders WHERE id = ${id}::uuid FOR UPDATE`;
  const o = await tx.order.findUnique({ where: { id } });
  if (!o) throw new NotFoundError('Order');
  return o;
}
export async function lockInvoice(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_invoices WHERE id = ${id}::uuid FOR UPDATE`;
  const i = await tx.invoice.findUnique({ where: { id } });
  if (!i) throw new NotFoundError('Invoice');
  return i;
}
export async function lockPayment(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_payments WHERE id = ${id}::uuid FOR UPDATE`;
  const p = await tx.payment.findUnique({ where: { id }, include: { reversal: true } });
  if (!p) throw new NotFoundError('Payment');
  return p;
}

/** Card-like number (13–19 digits passing the Luhn check). */
export function looksLikeCard(ref: string) {
  if (!/^\d{13,19}$/.test(ref)) return false;
  let sum = 0;
  for (let i = 0; i < ref.length; i++) {
    let d = Number(ref[ref.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Payment status in the API: REVERSED when a reversal exists. */
export const paymentStatus = (p: { reversal?: unknown | null }) => (p.reversal ? ('REVERSED' as const) : ('PAID' as const));
