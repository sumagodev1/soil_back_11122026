import { createHmac } from 'node:crypto';
import type { InvoiceState } from '@prisma/client';
import { env } from '../../config/env';
import { NotFoundError } from '../../shared/errors/AppError';
import { safeEqual } from '../../utils/crypto';
import type { InvoiceDocument, InvoiceParty } from './commerce.shared';

/**
 * The printable invoice (no PDF library in the repo yet): a self-contained HTML5 page with inline CSS and A4 print
 * styles, every text HTML-escaped. "Print / Save as PDF" happens in the browser / app. A cancelled invoice gets a
 * diagonal CANCELLED watermark with the date and reason; a reissue shows "Reissue of <bill no>". No tax lines.
 */
const esc = (v: unknown) =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
const rupees = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const IST = { timeZone: 'Asia/Kolkata' } as const;
const dateOf = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { ...IST, day: '2-digit', month: '2-digit', year: 'numeric' });
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { ...IST, hour: '2-digit', minute: '2-digit' });
const modeText = (p: InvoiceDocument['payment']) => (p.mode === 'CASH' ? 'Cash' : 'Online');

function row(label: string, value: unknown) {
  return `<tr><th>${esc(label)}</th><td>${esc(value)}</td></tr>`;
}
function party(title: string, p: InvoiceParty) {
  const rows =
    p.type === 'COMPANY'
      ? [row('Company', p.firmName), p.address ? row('Address', p.address) : '', p.mobile ? row('Phone', p.mobile) : '']
      : [
          row('Firm', p.firmName),
          row('Name', p.name),
          row('Role', p.role),
          row('Mobile', p.mobile),
          row('License No.', p.licenseNumber ?? '—'),
        ];
  if (p.gstNumber) rows.push(row('GST No.', p.gstNumber));
  return `<section class="party"><h3>${esc(title)}</h3><table class="kv">${rows.join('')}</table></section>`;
}

export function renderInvoiceHtml(
  doc: InvoiceDocument,
  state: InvoiceState,
  meta: { cancelledAt?: Date | null; cancelReason?: string | null } = {},
) {
  const fsi = doc.type === 'FSI';
  const logo =
    doc.company.logoUrl && /^https:\/\//i.test(doc.company.logoUrl) ? `<img class="logo" src="${esc(doc.company.logoUrl)}" alt="" />` : '';
  const head = [
    row('Bill Number', doc.billNo),
    row(fsi ? 'Bill Date & Time' : 'Bill Date', fsi ? `${dateOf(doc.billDateTime)} ${timeOf(doc.billDateTime)}` : dateOf(doc.billDateTime)),
    fsi ? row('Farmer Sale ID', doc.farmerSaleNo) : row('Order ID', doc.orderNo),
    doc.reissueOf ? row('Reissue of', doc.reissueOf) : '',
  ].join('');
  const parties = fsi
    ? party('Sold By', doc.seller) +
      (doc.soldTo
        ? `<section class="party"><h3>Sold To</h3><p class="farmer">${esc(doc.soldTo.farmerName)}</p><table class="kv">${[
            row('Farmer ID', doc.soldTo.farmerCode),
            row('Mobile', doc.soldTo.mobile),
            row('Village', doc.soldTo.village),
            doc.soldTo.farmName ? row('Farm', doc.soldTo.farmName) : '',
          ].join('')}</table></section>`
        : '')
    : party('Seller', doc.seller) + (doc.buyer ? party('Buyer', doc.buyer) : '');
  const lines = doc.lines
    .map(
      (l, i) =>
        `<tr><td>${i + 1}</td><td>${esc(l.productName)}</td><td class="n">${esc(l.quantity)}</td><td>${esc(l.unitPackSize)}</td><td class="n">${esc(
          rupees(l.rate),
        )}</td><td class="n">${esc(rupees(l.amount))}</td></tr>`,
    )
    .join('');
  const delivery =
    !fsi && doc.deliveryLocations?.length
      ? `<h3>Delivery Location(s)</h3><table class="grid"><thead><tr><th>#</th><th>Location</th><th>Village</th><th>Address</th><th>Contact</th><th>Delivery Note</th></tr></thead><tbody>${doc.deliveryLocations
          .map(
            (d) =>
              `<tr><td>${esc(d.seq)}</td><td>${esc(d.locationName)}</td><td>${esc(d.village)}</td><td>${esc(d.address)}</td><td>${esc(
                d.contactPerson,
              )}, ${esc(d.contactNumber)}</td><td>${esc(d.deliveryNote ?? '')}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '';
  const pay = [
    row('Mode', modeText(doc.payment)),
    doc.payment.onlineType ? row('Online Type', doc.payment.onlineType === 'UPI' ? 'UPI' : 'Card') : '',
    row('Amount Paid', rupees(doc.payment.amountPaid)),
    doc.payment.transactionReference ? row('Reference', doc.payment.transactionReference) : '',
    row('Status', 'Paid'),
  ].join('');
  const cancelled =
    state === 'CANCELLED'
      ? `<div class="watermark" aria-hidden="true">CANCELLED</div><p class="cancelled">Cancelled${
          meta.cancelledAt ? ` on ${esc(dateOf(meta.cancelledAt.toISOString()))}` : ''
        }${meta.cancelReason ? `. Reason: ${esc(meta.cancelReason)}` : ''}</p>`
      : '';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(doc.billNo)}</title>
<style>
@page { size: A4; margin: 14mm; }
* { box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12px; margin: 0; padding: 16px; position: relative; }
header { display: flex; align-items: center; gap: 16px; border-bottom: 2px solid #1b5e20; padding-bottom: 8px; }
.logo { max-height: 56px; max-width: 160px; }
h1 { font-size: 16px; margin: 0; color: #1b5e20; }
h2 { font-size: 13px; margin: 2px 0 0; font-weight: normal; }
h3 { font-size: 12px; margin: 14px 0 4px; text-transform: uppercase; color: #1b5e20; }
.company { font-size: 11px; color: #333; }
.parties { display: flex; gap: 16px; }
.party { flex: 1; }
.farmer { font-size: 15px; font-weight: bold; margin: 2px 0 4px; }
table { border-collapse: collapse; width: 100%; }
.kv th { text-align: left; width: 34%; font-weight: normal; color: #555; padding: 2px 4px; vertical-align: top; }
.kv td { padding: 2px 4px; }
.grid th, .grid td { border: 1px solid #bbb; padding: 4px 6px; text-align: left; }
.grid th { background: #f1f8e9; }
.n { text-align: right !important; }
.total td { font-weight: bold; }
footer { margin-top: 24px; border-top: 1px solid #ccc; padding-top: 8px; font-size: 11px; }
.sign { text-align: right; margin-top: 28px; }
.cancelled { color: #b71c1c; font-weight: bold; }
.watermark { position: fixed; top: 40%; left: 0; right: 0; text-align: center; font-size: 96px; color: rgba(183, 28, 28, 0.18); transform: rotate(-30deg); pointer-events: none; z-index: 10; }
@media print { body { padding: 0; } }
</style></head>
<body>
${cancelled}
<header>${logo}<div><h1>${esc(doc.title)}</h1><h2>${esc(doc.company.name)}</h2><div class="company">${esc(doc.company.address)}${
    doc.company.gstin ? ` · GSTIN ${esc(doc.company.gstin)}` : ''
  }</div></div></header>
<table class="kv">${head}</table>
<div class="parties">${parties}</div>
<h3>Products</h3>
<table class="grid"><thead><tr><th>#</th><th>Name</th><th class="n">Qty</th><th>Unit / Pack Size</th><th class="n">Rate</th><th class="n">Amount</th></tr></thead>
<tbody>${lines}<tr class="total"><td colspan="5" class="n">Total</td><td class="n">${esc(rupees(doc.totalAmount))}</td></tr></tbody></table>
${delivery}
<h3>Payment</h3>
<table class="kv">${pay}</table>
<footer>
${doc.footer.terms ? `<p>${esc(doc.footer.terms)}</p>` : ''}
${doc.footer.contact ? `<p>Contact: ${esc(doc.footer.contact)}</p>` : ''}
<p class="sign">${esc(doc.footer.signatory)}<br />Authorised Signatory</p>
</footer>
</body></html>`;
}

/** File name of the document: the bill number with / → - (POI-2026-27-000001.html). */
export const documentFileName = (billNo: string) => `${billNo.replace(/[\\/]/g, '-').replace(/[^A-Za-z0-9._-]/g, '')}.html`;

// ── Short-lived signed links for the Distributor app (D8.3) ──────────────────
export const DOCUMENT_URL_TTL_SEC = 300;
const SECRET = `${env.JWT_ACCESS_SECRET}:sct-invoices`;
type DocToken = { i: string; e: number; t: 'inv' };

export function signInvoiceToken(invoiceId: string, ttlSec = DOCUMENT_URL_TTL_SEC) {
  const data = Buffer.from(
    JSON.stringify({ i: invoiceId, e: Math.floor(Date.now() / 1000) + ttlSec, t: 'inv' } satisfies DocToken),
  ).toString('base64url');
  return `${data}.${createHmac('sha256', SECRET).update(data).digest('base64url')}`;
}

/** The invoice id of a valid, unexpired token; 404 otherwise (the token is the credential). */
export function verifyInvoiceToken(token: string): string {
  const [data, sig] = token.split('.');
  if (!data || !sig || !safeEqual(sig, createHmac('sha256', SECRET).update(data).digest('base64url'))) throw new NotFoundError('Invoice');
  let body: DocToken;
  try {
    body = JSON.parse(Buffer.from(data, 'base64url').toString()) as DocToken;
  } catch {
    throw new NotFoundError('Invoice');
  }
  if (body.t !== 'inv' || typeof body.i !== 'string' || !(body.e >= Date.now() / 1000)) throw new NotFoundError('Invoice');
  return body.i;
}
