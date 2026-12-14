import type { AreaResult, OrderActorKind, OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { fullName } from '../farmers/farmers.shared';
import { afterCommitPushes, notify } from '../notifications/notifications.engine';
import { packLabel } from '../products/products.service';
import { isWithin, todayIst } from '../profiles/profiles.shared';
import { recipients } from '../support/support.recipients';
import { raiseSaleAreaAlerts } from '../area-alerts/area-alerts.engine';
import {
  CommerceAudit,
  companyBlock,
  companyName,
  companyParty,
  dec,
  distributorParty,
  distributorUser,
  footerBlock,
  fromCents,
  INVOICE_ENTITY,
  lockDistributorRow,
  lockInvoice,
  lockOrder,
  lockPayment,
  looksLikeCard,
  money2,
  nextBillNo,
  nextDocNumber,
  ORDER_ENTITY,
  OVERRIDE_NOTE,
  PAYMENT_ENTITY,
  partySelect,
  SALE_ENTITY,
  STALE_ORDER,
  STATUS_LABEL,
  TITLES,
  toCents,
  type CompanyBlock,
  type InvoiceDocument,
  type InvoiceParty,
  type PartyRow,
} from './commerce.shared';
import type { ConfirmSaleInput, ItemInput, OrderLocationInput, PaymentInput, SubmitOrderInput, SupplierInput } from './commerce.validator';

/**
 * The commerce engine (build step 17), used by the Distributor app and the Admin Panel: prices, eligible
 * suppliers, payment and delivery-location rules, and the transactions that submit / accept / reject / cancel an
 * order, confirm a farmer sale, cancel & reissue an invoice and reverse a payment. Every change is one
 * transaction with its audit and notifications (pushes after commit).
 */
type Db = Prisma.TransactionClient;
const UNAVAILABLE = 'This product is no longer available.';
export const PRICE_MISSING = 'Price not configured – please contact SCT Admin';

// ── Prices ──────────────────────────────────────────────────────────────────
export type Purpose = 'ORDER' | 'SALE';
export interface PricedLine {
  productId: string;
  packId: string;
  productName: string;
  unitPackSize: string;
  quantity: number;
  rateCents: number;
  amountCents: number;
  priceVersionId: string;
  sortOrder: number;
}

const unavailable = (field: string) => new AppError(410, 'CONTENT_UNAVAILABLE', UNAVAILABLE, [{ field, message: UNAVAILABLE }]);

/** The current price version (latest effective_from ≤ IST today) of each pack, with the role price of `tierId`. */
export async function currentVersions(db: Db, packIds: string[], tierId: string, today = todayIst()) {
  const rows = packIds.length
    ? await db.priceVersion.findMany({
        where: { packId: { in: packIds }, effectiveFrom: { lte: new Date(`${today}T00:00:00Z`) } },
        include: { rolePrices: { where: { tierId } } },
        orderBy: [{ effectiveFrom: 'desc' }],
      })
    : [];
  const out = new Map<string, (typeof rows)[number]>();
  for (const v of rows) if (!out.has(v.packId)) out.set(v.packId, v);
  return out;
}

/**
 * Prices order lines (rate = RolePrice of the buyer's tier) or sale lines (rate = Farmer Selling Price; the
 * seller's tier price must exist too). Unknown / inactive / not-for-this-purpose → 410 CONTENT_UNAVAILABLE;
 * pack missing (several packs), same pack twice or no price → 422.
 */
export async function priceItems(db: Db, items: ItemInput[], purpose: Purpose, tierId: string) {
  const products = await db.product.findMany({
    where: { id: { in: [...new Set(items.map((i) => i.productId))] } },
    include: { packs: { orderBy: [{ sortOrder: 'asc' }, { unit: 'asc' }, { sizeValue: 'asc' }] } },
  });
  const byId = new Map(products.map((p) => [p.id, p]));
  const issues: ErrorDetail[] = [];
  const seen = new Set<string>();
  const chosen: { item: ItemInput; i: number; product: (typeof products)[number]; pack: (typeof products)[number]['packs'][number] }[] = [];
  items.forEach((item, i) => {
    const p = byId.get(item.productId);
    if (!p || !p.isActive || !(purpose === 'ORDER' ? p.forOrdering : p.forFarmerSale)) throw unavailable(`items.${i}.productId`);
    const active = p.packs.filter((k) => k.isActive);
    let pack = item.packId ? p.packs.find((k) => k.id === item.packId) : active.length === 1 ? active[0] : undefined;
    if (item.packId && (!pack || !pack.isActive)) throw unavailable(`items.${i}.packId`);
    if (!item.packId && !active.length) throw unavailable(`items.${i}.productId`);
    if (!pack) {
      issues.push({ field: `items.${i}.packId`, message: 'Choose a pack size.' });
      return;
    }
    if (seen.has(pack.id)) {
      issues.push({ field: `items.${i}.packId`, message: `This product is already in the ${purpose === 'ORDER' ? 'order' : 'sale'}.` });
      return;
    }
    seen.add(pack.id);
    pack = pack!;
    chosen.push({ item, i, product: p, pack });
  });
  const versions = await currentVersions(
    db,
    chosen.map((c) => c.pack.id),
    tierId,
  );
  const lines: PricedLine[] = [];
  for (const c of chosen) {
    const v = versions.get(c.pack.id);
    const tierPrice = v?.rolePrices[0] ? toCents(v.rolePrices[0].price) : 0;
    const rate = purpose === 'ORDER' ? tierPrice : tierPrice > 0 && v ? toCents(v.farmerPrice) : 0;
    if (!v || rate <= 0) {
      issues.push({ field: `items.${c.i}.productId`, message: PRICE_MISSING });
      continue;
    }
    lines.push({
      productId: c.product.id,
      packId: c.pack.id,
      productName: c.product.name,
      unitPackSize: packLabel(c.pack),
      quantity: c.item.quantity,
      rateCents: rate,
      amountCents: rate * c.item.quantity,
      priceVersionId: v.id,
      sortOrder: c.i + 1,
    });
  }
  if (issues.length) throw new ValidationError(issues);
  return { lines, totalCents: lines.reduce((s, l) => s + l.amountCents, 0) };
}

export const lineDto = (l: PricedLine) => ({
  productId: l.productId,
  packId: l.packId,
  name: l.productName,
  unitPackSize: l.unitPackSize,
  quantity: l.quantity,
  rate: fromCents(l.rateCents),
  amount: fromCents(l.amountCents),
});

/** 409 PRICE_CHANGED when the computed total differs from what the user saw (details: new total and line rates). */
export function assertExpectedTotal(expectedTotal: number, priced: { lines: PricedLine[]; totalCents: number }) {
  if (Math.abs(priced.totalCents / 100 - expectedTotal) < 0.005 - 1e-9) return;
  throw new AppError(409, 'PRICE_CHANGED', 'Prices have changed. Please confirm the new total.', [
    { field: 'expectedTotal', message: money2(priced.totalCents) },
    ...priced.lines.map((l, i) => ({ field: `items.${i}.rate`, message: money2(l.rateCents) })),
  ]);
}

// ── Suppliers ───────────────────────────────────────────────────────────────
const ancestorSelect = { ...partySelect, parentId: true, accountStatus: true, verificationStatus: true, deletedAt: true } as const;

export async function loadBuyer(db: Db, id: string) {
  const d = await db.distributorProfile.findUnique({
    where: { id },
    select: {
      ...partySelect,
      parentId: true,
      tier: {
        select: { id: true, name: true, canOrderFromMainCompany: true, canOrderFromAnyAncestor: true, canSellToFarmers: true },
      },
    },
  });
  if (!d) throw new NotFoundError('Distributor');
  return d;
}
export type BuyerRow = Awaited<ReturnType<typeof loadBuyer>>;

/**
 * D6.1: COMPANY when the buyer's tier may order from the Main Company; DISTRIBUTOR = live, ACTIVE, APPROVED
 * ancestors via parentId (all of them when the tier may order from any ancestor, else the direct parent only),
 * nearest first. Never lower, sibling, unrelated or self.
 */
export async function eligibleSuppliers(db: Db, buyer: BuyerRow) {
  const chain: PartyRow[] = [];
  const visited = new Set<string>([buyer.id]);
  let next = buyer.parentId;
  while (next && !visited.has(next) && visited.size < 60) {
    visited.add(next);
    const d = await db.distributorProfile.findUnique({ where: { id: next }, select: ancestorSelect });
    if (!d) break;
    if (!d.deletedAt && d.accountStatus === 'ACTIVE' && d.verificationStatus === 'APPROVED') chain.push(d);
    if (!buyer.tier.canOrderFromAnyAncestor) break;
    next = d.parentId;
  }
  return { company: buyer.tier.canOrderFromMainCompany, distributors: chain };
}

/** The chosen supplier, re-checked (403 "You cannot order from this supplier."). */
export async function resolveSupplier(db: Db, buyer: BuyerRow, s: SupplierInput) {
  const ok = await eligibleSuppliers(db, buyer);
  if (s.type === 'COMPANY') {
    if (!ok.company) throw new ForbiddenError('You cannot order from this supplier.');
    return { type: 'COMPANY' as const, supplier: null };
  }
  const d = ok.distributors.find((x) => x.id === s.distributorId);
  if (!d) throw new ForbiddenError('You cannot order from this supplier.');
  return { type: 'DISTRIBUTOR' as const, supplier: d };
}

// ── Payment ─────────────────────────────────────────────────────────────────
const NOT_AVAILABLE = 'This payment mode is not available.';
/** D8.7 switches: CASH, UPI, CARD → enabled. */
export async function modeSwitches(db: Db = prisma) {
  const rows = await db.paymentModeSetting.findMany();
  const on = (c: string) => rows.find((r) => r.code === c)?.enabled ?? false;
  return { CASH: on('CASH'), UPI: on('UPI'), CARD: on('CARD') };
}

/** Mode enabled, ONLINE needs a type and a 4–50 alphanumeric reference that is not a card number; CASH has neither. */
export async function checkPayment(db: Db, p: PaymentInput) {
  const on = await modeSwitches(db);
  const ref = p.transactionReference?.trim() || null;
  const fail = (field: string, message: string) => new ValidationError([{ field: `payment.${field}`, message }]);
  if (p.mode === 'CASH') {
    if (!on.CASH) throw fail('mode', NOT_AVAILABLE);
    if (p.onlineType) throw fail('onlineType', 'Cash payments have no online type.');
    if (ref) throw fail('transactionReference', 'Cash payments have no transaction reference.');
    return { mode: 'CASH' as const, onlineType: null, reference: null };
  }
  if (!p.onlineType) {
    if (!on.UPI && !on.CARD) throw fail('mode', NOT_AVAILABLE);
    throw fail('onlineType', 'Choose UPI or Card.');
  }
  if (!on[p.onlineType]) throw fail('mode', NOT_AVAILABLE);
  if (ref && looksLikeCard(ref))
    throw fail('transactionReference', 'Do not enter a card number. Enter the transaction / approval reference.');
  if (!ref || !/^[A-Za-z0-9]{4,50}$/.test(ref))
    throw fail('transactionReference', 'Enter the transaction reference (4–50 letters or numbers).');
  return { mode: 'ONLINE' as const, onlineType: p.onlineType, reference: ref };
}
export type CheckedPayment = Awaited<ReturnType<typeof checkPayment>>;

/** Was the reference used before in a payment of this distributor (as payer or seller), any case? */
export async function referenceUsed(db: Db, distributorId: string, reference: string) {
  const rows = await db.$queryRaw<{ x: number }[]>`
    SELECT 1 AS x FROM sct_payments
     WHERE distributor_id = ${distributorId}::uuid AND transaction_reference IS NOT NULL
       AND LOWER(transaction_reference) = LOWER(${reference}) LIMIT 1`;
  return rows.length > 0;
}

// ── Locations ───────────────────────────────────────────────────────────────
export interface VillageInfo {
  id: string;
  name: string;
  level: string;
  isActive: boolean;
  live: boolean;
  divisionId: string | null;
  divisionName: string | null;
  /** "Village, Taluka, District, Division" */
  path: string;
}
/** Village facts with its Division ancestor, for many ids in one query. */
export async function villageInfo(db: Db, ids: string[]) {
  const wanted = [...new Set(ids)];
  const out = new Map<string, VillageInfo>();
  if (!wanted.length) return out;
  const rows = await db.$queryRaw<
    { start: string; id: string; name: string; level: string; is_active: boolean; deleted: boolean; depth: number }[]
  >`
    WITH RECURSIVE up AS (
      SELECT id AS start, id, parent_id, name, level, is_active, deleted_at, 0 AS depth FROM sct_locations WHERE id = ANY(${wanted}::uuid[])
      UNION ALL
      SELECT up.start, l.id, l.parent_id, l.name, l.level, l.is_active, l.deleted_at, up.depth + 1
        FROM sct_locations l JOIN up ON l.id = up.parent_id WHERE up.depth < 10
    )
    SELECT start::text AS start, id::text AS id, name, level::text AS level, is_active, deleted_at IS NOT NULL AS deleted, depth
      FROM up ORDER BY start, depth`;
  for (const id of wanted) {
    const chain = rows.filter((r) => r.start === id);
    const self = chain[0];
    if (!self) continue;
    const divIdx = chain.findIndex((r) => r.level === 'DIVISION');
    const div = divIdx >= 0 ? chain[divIdx]! : null;
    out.set(id, {
      id,
      name: self.name,
      level: self.level,
      isActive: self.is_active,
      live: !self.deleted,
      divisionId: div?.id ?? null,
      divisionName: div?.name ?? null,
      path: (divIdx >= 0 ? chain.slice(0, divIdx + 1) : chain).map((r) => r.name).join(', '),
    });
  }
  return out;
}

export interface DeliverySnapshot {
  seq: number;
  locationName: string;
  villageId: string;
  villageName: string;
  villagePath: string;
  divisionId: string;
  address: string;
  contactPerson: string;
  contactNumber: string;
  latitude: string | null;
  longitude: string | null;
  deliveryNote: string | null;
  saveForLater: boolean;
}

/**
 * 1–3 delivery locations (saved or new), one Division, no repeats. Returns the snapshot rows and the Division;
 * `saveForLater` new ones are inserted by the caller.
 */
export async function resolveDeliveryLocations(db: Db, distributorId: string, input: OrderLocationInput[]) {
  if (input.length < 1 || input.length > 3)
    throw new ValidationError([{ field: 'deliveryLocations', message: 'Add 1 to 3 delivery locations.' }]);
  const savedIds = input.map((l) => l.savedLocationId).filter((x): x is string => !!x);
  const saved = savedIds.length
    ? await db.savedDeliveryLocation.findMany({ where: { id: { in: savedIds }, distributorId, deletedAt: null } })
    : [];
  const issues: ErrorDetail[] = [];
  const drafts = input.map((l, i) => {
    const f = (k: string) => `deliveryLocations.${i}.${k}`;
    if (l.deliveryNote && l.deliveryNote.length > 200)
      issues.push({ field: f('deliveryNote'), message: 'Delivery note: at most 200 characters' });
    if (l.savedLocationId) {
      const s = saved.find((x) => x.id === l.savedLocationId);
      if (!s) {
        issues.push({ field: f('savedLocationId'), message: 'Choose one of your saved locations.' });
        return null;
      }
      return {
        locationName: s.locationName,
        villageId: s.villageId,
        address: s.address,
        contactPerson: s.contactPerson,
        contactNumber: s.contactNumber,
        latitude: s.latitude === null ? null : s.latitude.toString(),
        longitude: s.longitude === null ? null : s.longitude.toString(),
        deliveryNote: l.deliveryNote ?? null,
        saveForLater: false,
        savedId: s.id,
      };
    }
    const name = l.locationName ?? '';
    if (name.length < 2 || name.length > 50) issues.push({ field: f('locationName'), message: 'Location name: 2–50 characters' });
    if (!l.villageId) issues.push({ field: f('villageId'), message: 'Choose a village' });
    const address = l.address ?? '';
    if (address.length < 1 || address.length > 200) issues.push({ field: f('address'), message: 'Address: 1–200 characters' });
    const person = l.contactPerson ?? '';
    if (person.length < 2 || person.length > 100) issues.push({ field: f('contactPerson'), message: 'Contact person: 2–100 characters' });
    if (!/^[6-9]\d{9}$/.test(l.contactNumber ?? ''))
      issues.push({ field: f('contactNumber'), message: 'Enter a 10-digit mobile number starting with 6–9' });
    return {
      locationName: name,
      villageId: l.villageId ?? '',
      address,
      contactPerson: person,
      contactNumber: l.contactNumber ?? '',
      latitude: l.location ? l.location.latitude.toFixed(6) : null,
      longitude: l.location ? l.location.longitude.toFixed(6) : null,
      deliveryNote: l.deliveryNote ?? null,
      saveForLater: !!l.saveForLater,
      savedId: null as string | null,
    };
  });
  if (issues.length) throw new ValidationError(issues);
  const villages = await villageInfo(
    db,
    drafts.map((d) => d!.villageId),
  );
  drafts.forEach((d, i) => {
    const v = villages.get(d!.villageId);
    if (!v || !v.live || !v.isActive || v.level !== 'VILLAGE' || !v.divisionId)
      issues.push({
        field: `deliveryLocations.${i}.${d!.savedId ? 'savedLocationId' : 'villageId'}`,
        message: 'Choose an active village.',
      });
  });
  if (issues.length) throw new ValidationError(issues);
  const seenKeys = new Set<string>();
  drafts.forEach((d, i) => {
    const key = d!.savedId ?? '';
    const natural = `${d!.locationName.toLowerCase()}|${d!.villageId}|${d!.address.toLowerCase()}`;
    if ((key && seenKeys.has(key)) || seenKeys.has(natural))
      issues.push({ field: `deliveryLocations.${i}`, message: 'This location is already selected.' });
    if (key) seenKeys.add(key);
    seenKeys.add(natural);
  });
  if (issues.length) throw new ValidationError(issues);
  const divisions = new Set(drafts.map((d) => villages.get(d!.villageId)!.divisionId));
  if (divisions.size > 1)
    throw new ValidationError([{ field: 'deliveryLocations', message: 'All delivery locations must be in the same Division.' }]);
  const rows: DeliverySnapshot[] = drafts.map((d, i) => {
    const v = villages.get(d!.villageId)!;
    return {
      seq: i + 1,
      locationName: d!.locationName,
      villageId: d!.villageId,
      villageName: v.name,
      villagePath: v.path.slice(0, 400),
      divisionId: v.divisionId!,
      address: d!.address,
      contactPerson: d!.contactPerson,
      contactNumber: d!.contactNumber,
      latitude: d!.latitude,
      longitude: d!.longitude,
      deliveryNote: d!.deliveryNote,
      saveForLater: d!.saveForLater,
    };
  });
  return { rows, divisionId: rows[0]!.divisionId };
}

/** WITHIN_AREA when the village or an ancestor is one of the seller's areas; AREA_NOT_VERIFIED when it is missing / inactive. */
export async function areaResultOf(db: Db, sellerId: string, villageId: string | null): Promise<AreaResult> {
  if (!villageId) return 'AREA_NOT_VERIFIED';
  const v = await db.location.findUnique({ where: { id: villageId }, select: { isActive: true, deletedAt: true } });
  if (!v || !v.isActive || v.deletedAt) return 'AREA_NOT_VERIFIED';
  const areas = await db.distributorArea.findMany({ where: { distributorId: sellerId }, select: { locationId: true } });
  return (await isWithin(
    villageId,
    areas.map((a) => a.locationId),
    db,
  ))
    ? 'WITHIN_AREA'
    : 'OUTSIDE_AREA';
}

// ── Orders ──────────────────────────────────────────────────────────────────
interface OrderParties {
  buyer: InvoiceParty;
  supplier: InvoiceParty;
}
const label = (s: OrderStatus) => STATUS_LABEL[s] ?? s;

async function event(
  tx: Db,
  orderId: string,
  status: OrderStatus,
  actorKind: OrderActorKind,
  actorId: string | null,
  note: string | null,
  at: Date,
) {
  await tx.orderEvent.create({ data: { orderId, status, actorKind, actorId, note, at } });
}

/** Admins who can list AND open orders of a buyer created by `ownerId` (+ Super Admins). */
export const orderAdmins = (db: Db, ownerId: string | null) => recipients(['orders:list', 'orders:view'], db, { ownerId });

/** The submit response (also for an idempotent repeat). */
function submitResult(o: { id: string; orderNo: string | null; status: OrderStatus; totalAmount: Prisma.Decimal }, warnings: string[]) {
  return {
    orderId: o.id,
    orderNo: o.orderNo!,
    status: o.status,
    totalAmount: Number(o.totalAmount),
    paymentStatus: 'PAID' as const,
    warnings,
  };
}

export const commerceEngine = {
  /**
   * D6.7: submit an order with full payment (one transaction). Idempotency-Key: an existing order of this buyer
   * with the key is returned as is. `draftOrderId` turns the own draft into the order.
   */
  async submitOrder(access: AccessContext, buyerId: string, input: SubmitOrderInput, key: string | undefined, client: ClientInfo) {
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          await lockDistributorRow(tx, buyerId);
          if (key) {
            const dup = await tx.order.findUnique({ where: { buyerId_idempotencyKey: { buyerId, idempotencyKey: key } } });
            if (dup && dup.status !== 'DRAFT') return { ...submitResult(dup, []), supplierName: null as string | null, repeat: true };
          }
          const buyer = await loadBuyer(tx, buyerId);
          const sup = await resolveSupplier(tx, buyer, input.supplier);
          const priced = await priceItems(tx, input.items, 'ORDER', buyer.tier.id);
          const pay = await checkPayment(tx, input.payment);
          const delivery = await resolveDeliveryLocations(tx, buyerId, input.deliveryLocations);
          let draft = null;
          if (input.draftOrderId) {
            draft = await tx.order.findFirst({ where: { id: input.draftOrderId, buyerId } });
            if (!draft) throw new NotFoundError('Order');
            draft = await lockOrder(tx, draft.id);
            if (draft.status !== 'DRAFT') throw new ConflictError('This order is no longer a draft.');
          }
          assertExpectedTotal(input.expectedTotal, priced);
          const warnings = pay.reference && (await referenceUsed(tx, buyerId, pay.reference)) ? ['DUPLICATE_PAYMENT_REFERENCE'] : [];

          const now = new Date();
          const company = await companyBlock(tx);
          const parties: OrderParties = {
            buyer: distributorParty(buyer),
            supplier: sup.supplier ? distributorParty(sup.supplier) : companyParty(company),
          };
          const supplierName = sup.supplier ? sup.supplier.businessName : company.name;
          const orderNo = await nextDocNumber(tx, 'ORD', now);
          const data = {
            orderNo,
            buyerTierId: buyer.tier.id,
            supplierType: sup.type,
            supplierId: sup.supplier?.id ?? null,
            status: 'SUBMITTED' as const,
            totalAmount: dec(priced.totalCents),
            remarks: input.remarks ?? null,
            divisionId: delivery.divisionId,
            parties: parties as unknown as Prisma.InputJsonValue,
            idempotencyKey: key ?? null,
            submittedAt: now,
          };
          const order = draft
            ? await tx.order.update({ where: { id: draft.id }, data })
            : await tx.order.create({ data: { ...data, buyerId, createdById: access.userId } });
          if (draft) await tx.orderItem.deleteMany({ where: { orderId: order.id } });
          await tx.orderItem.createMany({
            data: priced.lines.map((l) => ({
              orderId: order.id,
              productId: l.productId,
              packId: l.packId,
              productName: l.productName,
              unitPackSize: l.unitPackSize,
              quantity: l.quantity,
              rate: dec(l.rateCents),
              amount: dec(l.amountCents),
              priceVersionId: l.priceVersionId,
              sortOrder: l.sortOrder,
            })),
          });
          await tx.orderDeliveryLocation.createMany({
            data: delivery.rows.map(({ saveForLater: _s, ...r }) => ({ ...r, orderId: order.id })),
          });
          const toSave = delivery.rows.filter((r) => r.saveForLater);
          if (toSave.length)
            await tx.savedDeliveryLocation.createMany({
              data: toSave.map((r) => ({
                distributorId: buyerId,
                locationName: r.locationName,
                villageId: r.villageId,
                address: r.address,
                contactPerson: r.contactPerson,
                contactNumber: r.contactNumber,
                latitude: r.latitude,
                longitude: r.longitude,
              })),
            });
          await tx.payment.create({
            data: {
              kind: 'PRODUCT_ORDER',
              orderId: order.id,
              payerDistributorId: buyerId,
              payeeType: sup.type,
              payeeDistributorId: sup.supplier?.id ?? null,
              distributorId: buyerId,
              mode: pay.mode,
              onlineType: pay.onlineType,
              amount: dec(priced.totalCents),
              transactionReference: pay.reference,
              recordedById: access.userId,
              recordedByName: buyer.ownerName.slice(0, 150),
              recordedAt: now,
            },
          });
          await event(tx, order.id, 'SUBMITTED', 'BUYER', access.userId, null, now);
          await auditService.log(
            {
              actorId: access.userId,
              action: CommerceAudit.ORDER_SUBMITTED,
              entityType: ORDER_ENTITY,
              entityId: order.id,
              newValues: {
                orderNo,
                buyerId,
                supplierType: sup.type,
                supplierId: sup.supplier?.id ?? null,
                totalAmount: fromCents(priced.totalCents),
                lines: priced.lines.length,
                paymentMode: pay.onlineType ?? pay.mode,
                fromDraft: !!draft,
                warnings,
              },
              client,
            },
            tx,
          );
          if (sup.supplier) {
            const userId = await distributorUser(tx, sup.supplier.id);
            if (userId)
              await notify(
                {
                  template: 'ORDER_PLACED_SUPPLIER',
                  userIds: [userId],
                  vars: { orderNo, buyerName: buyer.businessName },
                  deepLink: { screen: 'ORDER_RECEIVED_DETAILS', params: { orderId: order.id } },
                },
                tx,
              );
          } else {
            await notify(
              {
                template: 'COMPANY_ORDER_ADMIN',
                userIds: await orderAdmins(tx, buyer.createdById),
                vars: { buyerName: buyer.businessName, orderNo, event: 'New order' },
                deepLink: { screen: 'ORDER', params: { orderId: order.id } },
              },
              tx,
            );
          }
          return { ...submitResult(order, warnings), supplierName, repeat: false };
        },
        { timeout: 30_000 },
      ),
    );
  },

  /**
   * Accept (supplier in the app, or an admin): SUBMITTED only; events ACCEPTED + INVOICED; the POI is issued in
   * the same transaction; the buyer is notified.
   */
  async acceptOrder(
    access: AccessContext,
    orderId: string,
    actor: { kind: 'SUPPLIER' | 'ADMIN'; expectedUpdatedAt?: string },
    client: ClientInfo,
  ) {
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const o = await lockOrder(tx, orderId);
          if (o.status !== 'SUBMITTED') throw new ConflictError(`This order can no longer be accepted. It is ${label(o.status)}.`);
          if (actor.expectedUpdatedAt && new Date(actor.expectedUpdatedAt).getTime() !== o.updatedAt.getTime())
            throw new ConflictError(STALE_ORDER);
          const now = new Date();
          const override = actor.kind === 'ADMIN' && o.supplierType === 'DISTRIBUTOR';
          await event(tx, o.id, 'ACCEPTED', actor.kind, access.userId, override ? OVERRIDE_NOTE : null, now);
          await event(tx, o.id, 'INVOICED', actor.kind, access.userId, null, new Date(now.getTime() + 1));
          const invoice = await issuePoi(tx, access, o, now, null);
          await tx.order.update({ where: { id: o.id }, data: { status: 'INVOICED', acceptedAt: now, processedById: access.userId } });
          await auditService.log(
            {
              actorId: access.userId,
              action: CommerceAudit.ORDER_ACCEPTED,
              entityType: ORDER_ENTITY,
              entityId: o.id,
              oldValues: { status: o.status },
              newValues: { status: 'INVOICED', orderNo: o.orderNo, by: actor.kind, override, billNo: invoice.billNo },
              client,
            },
            tx,
          );
          await auditService.log(
            {
              actorId: access.userId,
              action: CommerceAudit.INVOICE_ISSUED,
              entityType: INVOICE_ENTITY,
              entityId: invoice.id,
              newValues: { type: 'POI', billNo: invoice.billNo, orderId: o.id, orderNo: o.orderNo, totalAmount: Number(o.totalAmount) },
              client,
            },
            tx,
          );
          const buyerUser = await distributorUser(tx, o.buyerId);
          if (buyerUser)
            await notify(
              {
                template: 'ORDER_ACCEPTED',
                userIds: [buyerUser],
                vars: { orderNo: o.orderNo!, supplierName: await supplierNameOf(o, tx), billNo: invoice.billNo },
                deepLink: { screen: 'ORDER_DETAILS', params: { orderId: o.id } },
              },
              tx,
            );
          return { orderId: o.id, status: 'INVOICED' as const, invoice: { invoiceId: invoice.id, billNo: invoice.billNo } };
        },
        { timeout: 30_000 },
      ),
    );
  },

  /** Reject (supplier 5–250 / admin 10–250 reason, checked by the validators): SUBMITTED only; the buyer is notified. */
  async rejectOrder(
    access: AccessContext,
    orderId: string,
    actor: { kind: 'SUPPLIER' | 'ADMIN'; reason: string; expectedUpdatedAt?: string },
    client: ClientInfo,
  ) {
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const o = await lockOrder(tx, orderId);
        if (o.status !== 'SUBMITTED') throw new ConflictError(`This order can no longer be rejected. It is ${label(o.status)}.`);
        if (actor.expectedUpdatedAt && new Date(actor.expectedUpdatedAt).getTime() !== o.updatedAt.getTime())
          throw new ConflictError(STALE_ORDER);
        const now = new Date();
        const override = actor.kind === 'ADMIN' && o.supplierType === 'DISTRIBUTOR';
        const note = override ? `${actor.reason} (${OVERRIDE_NOTE})`.slice(0, 250) : actor.reason;
        await tx.order.update({
          where: { id: o.id },
          data: { status: 'REJECTED', rejectedAt: now, rejectionReason: actor.reason, processedById: access.userId },
        });
        await event(tx, o.id, 'REJECTED', actor.kind, access.userId, note, now);
        await auditService.log(
          {
            actorId: access.userId,
            action: CommerceAudit.ORDER_REJECTED,
            entityType: ORDER_ENTITY,
            entityId: o.id,
            oldValues: { status: o.status },
            newValues: { status: 'REJECTED', orderNo: o.orderNo, reason: actor.reason, by: actor.kind, override },
            client,
          },
          tx,
        );
        const buyerUser = await distributorUser(tx, o.buyerId);
        if (buyerUser)
          await notify(
            {
              template: 'ORDER_REJECTED',
              userIds: [buyerUser],
              vars: { orderNo: o.orderNo!, supplierName: await supplierNameOf(o, tx), reason: actor.reason },
              deepLink: { screen: 'ORDER_DETAILS', params: { orderId: o.id } },
            },
            tx,
          );
        return { orderId: o.id, status: 'REJECTED' as const, rejectionReason: actor.reason };
      }),
    );
  },

  /** D6.10: the buyer cancels a SUBMITTED order (optional reason); the supplier (or the admins, Company order) is told. */
  async cancelOrder(access: AccessContext, buyerId: string, orderId: string, reason: string | null, client: ClientInfo) {
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const own = await tx.order.findFirst({ where: { id: orderId, buyerId }, select: { id: true } });
        if (!own) throw new NotFoundError('Order');
        const o = await lockOrder(tx, orderId);
        if (o.status !== 'SUBMITTED') throw new ConflictError('This order can no longer be cancelled.');
        const now = new Date();
        await tx.order.update({ where: { id: o.id }, data: { status: 'CANCELLED', cancelledAt: now, cancelReason: reason } });
        await event(tx, o.id, 'CANCELLED', 'BUYER', access.userId, reason, now);
        await auditService.log(
          {
            actorId: access.userId,
            action: CommerceAudit.ORDER_CANCELLED,
            entityType: ORDER_ENTITY,
            entityId: o.id,
            oldValues: { status: o.status },
            newValues: { status: 'CANCELLED', orderNo: o.orderNo, reason },
            client,
          },
          tx,
        );
        const buyer = await tx.distributorProfile.findUniqueOrThrow({
          where: { id: o.buyerId },
          select: { businessName: true, createdById: true },
        });
        if (o.supplierId) {
          const userId = await distributorUser(tx, o.supplierId);
          if (userId)
            await notify(
              {
                template: 'ORDER_CANCELLED',
                userIds: [userId],
                vars: { orderNo: o.orderNo!, buyerName: buyer.businessName },
                deepLink: { screen: 'ORDER_RECEIVED_DETAILS', params: { orderId: o.id } },
              },
              tx,
            );
        } else {
          await notify(
            {
              template: 'COMPANY_ORDER_ADMIN',
              userIds: await orderAdmins(tx, buyer.createdById),
              vars: { buyerName: buyer.businessName, orderNo: o.orderNo!, event: 'Order cancelled' },
              deepLink: { screen: 'ORDER', params: { orderId: o.id } },
            },
            tx,
          );
        }
        return { orderId: o.id, status: 'CANCELLED' as const, cancelledAt: now };
      }),
    );
  },

  /**
   * D7.3: confirm a farmer sale with full payment: sale + lines + payment + FSI together; the area result is
   * stored; the seller is notified, and admins for OUTSIDE_AREA / AREA_NOT_VERIFIED.
   */
  async confirmSale(access: AccessContext, sellerId: string, input: ConfirmSaleInput, key: string | undefined, client: ClientInfo) {
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          await lockDistributorRow(tx, sellerId);
          if (key) {
            const dup = await tx.farmerSale.findUnique({
              where: { distributorId_idempotencyKey: { distributorId: sellerId, idempotencyKey: key } },
              include: { invoices: { orderBy: { issuedAt: 'asc' }, take: 1 } },
            });
            if (dup) return saleResult(dup, dup.invoices[0]!, []);
          }
          const seller = await loadBuyer(tx, sellerId);
          const farmer = await saleFarmer(tx, seller, input.farmerId);
          const priced = await priceItems(tx, input.items, 'SALE', seller.tier.id);
          const pay = await checkPayment(tx, input.payment);
          assertExpectedTotal(input.expectedTotal, priced);
          const warnings = pay.reference && (await referenceUsed(tx, sellerId, pay.reference)) ? ['DUPLICATE_PAYMENT_REFERENCE'] : [];
          const area = await areaResultOf(tx, sellerId, farmer.villageId);
          const now = new Date();
          const saleNo = await nextDocNumber(tx, 'FS', now);
          const soldBy = distributorParty(seller);
          const soldTo = soldToOf(farmer);
          const sale = await tx.farmerSale.create({
            data: {
              saleNo,
              distributorId: sellerId,
              sellerTierId: seller.tier.id,
              farmerId: farmer.id,
              farmerVillageId: farmer.villageId,
              areaResult: area,
              totalAmount: dec(priced.totalCents),
              parties: { soldBy, soldTo: { farmerId: farmer.id, ...soldTo } } as unknown as Prisma.InputJsonValue,
              idempotencyKey: key ?? null,
              confirmedAt: now,
              createdById: access.userId,
            },
          });
          await tx.farmerSaleItem.createMany({
            data: priced.lines.map((l) => ({
              saleId: sale.id,
              productId: l.productId,
              packId: l.packId,
              productName: l.productName,
              unitPackSize: l.unitPackSize,
              quantity: l.quantity,
              rate: dec(l.rateCents),
              amount: dec(l.amountCents),
              priceVersionId: l.priceVersionId,
              sortOrder: l.sortOrder,
            })),
          });
          await tx.payment.create({
            data: {
              kind: 'FARMER_SALE',
              saleId: sale.id,
              payerFarmerId: farmer.id,
              payeeType: 'DISTRIBUTOR',
              payeeDistributorId: sellerId,
              distributorId: sellerId,
              mode: pay.mode,
              onlineType: pay.onlineType,
              amount: dec(priced.totalCents),
              transactionReference: pay.reference,
              recordedById: access.userId,
              recordedByName: seller.ownerName.slice(0, 150),
              recordedAt: now,
            },
          });
          const company = await companyBlock(tx);
          const { billNo, fy, seq } = await nextBillNo(tx, 'FSI', sellerId, now);
          const document: InvoiceDocument = {
            type: 'FSI',
            title: TITLES.FSI,
            billNo,
            billDateTime: now.toISOString(),
            orderNo: null,
            farmerSaleNo: saleNo,
            company,
            seller: soldBy,
            buyer: null,
            soldTo,
            lines: priced.lines.map((l) => ({
              productName: l.productName,
              quantity: l.quantity,
              unitPackSize: l.unitPackSize,
              rate: fromCents(l.rateCents),
              amount: fromCents(l.amountCents),
            })),
            totalAmount: fromCents(priced.totalCents),
            deliveryLocations: null,
            payment: {
              mode: pay.mode,
              onlineType: pay.onlineType,
              amountPaid: fromCents(priced.totalCents),
              transactionReference: pay.reference,
              status: 'PAID',
            },
            footer: await footerBlock(company, tx),
            reissueOf: null,
          };
          const invoice = await tx.invoice.create({
            data: {
              type: 'FSI',
              billNo,
              fy,
              seq,
              saleId: sale.id,
              document: document as unknown as Prisma.InputJsonValue,
              totalAmount: dec(priced.totalCents),
              sellerType: 'DISTRIBUTOR',
              sellerId,
              farmerId: farmer.id,
              issuedAt: now,
              createdById: access.userId,
            },
          });
          await auditService.log(
            {
              actorId: access.userId,
              action: CommerceAudit.FARMER_SALE_CONFIRMED,
              entityType: SALE_ENTITY,
              entityId: sale.id,
              newValues: {
                saleNo,
                farmerId: farmer.id,
                areaResult: area,
                totalAmount: fromCents(priced.totalCents),
                paymentMode: pay.onlineType ?? pay.mode,
                warnings,
              },
              client,
            },
            tx,
          );
          await auditService.log(
            {
              actorId: access.userId,
              action: CommerceAudit.INVOICE_ISSUED,
              entityType: INVOICE_ENTITY,
              entityId: invoice.id,
              newValues: { type: 'FSI', billNo, saleId: sale.id, saleNo, totalAmount: fromCents(priced.totalCents) },
              client,
            },
            tx,
          );
          const sellerUser = await distributorUser(tx, sellerId);
          if (sellerUser)
            await notify(
              {
                template: 'FARMER_SALE_INVOICE',
                userIds: [sellerUser],
                vars: { billNo, farmerName: soldTo.farmerName },
                deepLink: { screen: 'INVOICE_DETAILS', params: { invoiceId: invoice.id } },
              },
              tx,
            );
          // Step 19: Area Alerts (Outside Area / Area Not Verified, Cross-Area Sales) and their admin notifications.
          if (area !== 'WITHIN_AREA')
            await raiseSaleAreaAlerts(tx, {
              sale: { id: sale.id, areaResult: area, confirmedAt: now, farmerVillageId: farmer.villageId },
              seller: { id: sellerId, businessName: seller.businessName, createdById: seller.createdById },
              farmer: { name: soldTo.farmerName, village: soldTo.village },
              invoice: { id: invoice.id, billNo },
            });
          return saleResult(sale, invoice, warnings);
        },
        { timeout: 30_000 },
      ),
    );
  },

  /**
   * Cancel & Reissue (admin): the original becomes CANCELLED (document unchanged); a new invoice with a new bill
   * number copies lines / totals / payment and re-snapshots the parties, company and footer. Notifies the parties.
   */
  async cancelReissue(access: AccessContext, invoiceId: string, reason: string, client: ClientInfo) {
    return afterCommitPushes(() =>
      prisma.$transaction(
        async (tx) => {
          const inv = await lockInvoice(tx, invoiceId);
          if (inv.state !== 'ACTIVE') throw new ConflictError('This invoice is already cancelled.');
          const now = new Date();
          await tx.invoice.update({
            where: { id: inv.id },
            data: { state: 'CANCELLED', cancelledAt: now, cancelledById: access.userId, cancelReason: reason },
          });
          const old = inv.document as unknown as InvoiceDocument;
          const company = await companyBlock(tx);
          const { billNo, fy, seq } = await nextBillNo(tx, inv.type, inv.sellerId, now);
          const party = async (id: string | null) =>
            id ? distributorParty(await tx.distributorProfile.findUniqueOrThrow({ where: { id }, select: partySelect })) : null;
          const doc: InvoiceDocument = {
            ...old,
            billNo,
            billDateTime: now.toISOString(),
            company,
            footer: await footerBlock(company, tx),
            reissueOf: inv.billNo,
          };
          if (inv.type === 'POI') {
            doc.seller = inv.sellerId ? (await party(inv.sellerId))! : companyParty(company);
            doc.buyer = await party(inv.buyerId);
          } else {
            doc.seller = (await party(inv.sellerId))!;
            const farmer = await tx.farmerProfile.findUniqueOrThrow({
              where: { id: inv.farmerId! },
              include: { village: { select: { name: true } } },
            });
            doc.soldTo = { ...soldToOf(farmer), farmName: old.soldTo?.farmName ?? null };
          }
          const next = await tx.invoice.create({
            data: {
              type: inv.type,
              billNo,
              fy,
              seq,
              orderId: inv.orderId,
              saleId: inv.saleId,
              document: doc as unknown as Prisma.InputJsonValue,
              totalAmount: inv.totalAmount,
              sellerType: inv.sellerType,
              sellerId: inv.sellerId,
              buyerId: inv.buyerId,
              farmerId: inv.farmerId,
              reissuedFromId: inv.id,
              issuedAt: now,
              createdById: access.userId,
            },
          });
          await auditService.log(
            {
              actorId: access.userId,
              action: CommerceAudit.INVOICE_CANCELLED_REISSUED,
              entityType: INVOICE_ENTITY,
              entityId: inv.id,
              oldValues: { state: 'ACTIVE', billNo: inv.billNo },
              newValues: { state: 'CANCELLED', reason, reissuedId: next.id, newBillNo: billNo, oldBillNo: inv.billNo },
              client,
            },
            tx,
          );
          const userIds = (
            await Promise.all((inv.type === 'POI' ? [inv.buyerId, inv.sellerId] : [inv.sellerId]).map((id) => distributorUser(tx, id)))
          ).filter((x): x is string => !!x);
          if (userIds.length)
            await notify(
              {
                template: 'INVOICE_REISSUED',
                userIds,
                vars: { oldBillNo: inv.billNo, billNo },
                deepLink: { screen: 'INVOICE_DETAILS', params: { invoiceId: next.id } },
              },
              tx,
            );
          return { cancelledId: inv.id, reissuedId: next.id, billNo };
        },
        { timeout: 30_000 },
      ),
    );
  },

  /** Reverse a payment (admin): one full-amount reversal; the payment row never changes; the distributor is told. */
  async reversePayment(access: AccessContext, paymentId: string, reason: string, client: ClientInfo) {
    return afterCommitPushes(() =>
      prisma.$transaction(async (tx) => {
        const p = await lockPayment(tx, paymentId);
        if (p.reversal) throw new ConflictError('This payment has already been reversed.');
        const r = await tx.paymentReversal.create({ data: { paymentId: p.id, amount: p.amount, reason, reversedById: access.userId } });
        let reference = '';
        let deepLink: { screen: string; params: Record<string, string> } | null = null;
        if (p.orderId) {
          const o = await tx.order.findUniqueOrThrow({ where: { id: p.orderId }, select: { orderNo: true } });
          reference = o.orderNo ?? '';
          deepLink = { screen: 'ORDER_DETAILS', params: { orderId: p.orderId } };
        } else if (p.saleId) {
          const inv = await tx.invoice.findFirst({ where: { saleId: p.saleId }, orderBy: [{ state: 'asc' }, { issuedAt: 'desc' }] });
          const s = await tx.farmerSale.findUniqueOrThrow({ where: { id: p.saleId }, select: { saleNo: true } });
          reference = inv?.billNo ?? s.saleNo;
          deepLink = inv ? { screen: 'INVOICE_DETAILS', params: { invoiceId: inv.id } } : null;
        }
        await auditService.log(
          {
            actorId: access.userId,
            action: CommerceAudit.PAYMENT_REVERSED,
            entityType: PAYMENT_ENTITY,
            entityId: p.id,
            oldValues: { status: 'PAID' },
            newValues: { status: 'REVERSED', reason, amount: Number(p.amount), reference, reversalId: r.id },
            client,
          },
          tx,
        );
        const userId = await distributorUser(tx, p.distributorId);
        if (userId) await notify({ template: 'PAYMENT_REVERSED', userIds: [userId], vars: { reference }, deepLink }, tx);
        return r;
      }),
    );
  },
};

// ── Helpers of the transactions ─────────────────────────────────────────────
async function supplierNameOf(o: { supplierType: string; parties: Prisma.JsonValue | null }, db: Db) {
  const p = o.parties as unknown as OrderParties | null;
  return o.supplierType === 'COMPANY' ? await companyName(db) : (p?.supplier.firmName ?? '');
}

type SaleFarmer = Prisma.FarmerProfileGetPayload<{ include: { village: { select: { name: true } } } }>;
export function soldToOf(f: SaleFarmer) {
  return { farmerName: fullName(f), farmerCode: f.code, mobile: f.mobile, village: f.village.name, farmName: null as string | null };
}

/** The seller's own live farmer with a full name (403 NOT_ASSIGNED / 422 farmerId); the tier must sell to farmers. */
export async function saleFarmer(db: Db, seller: BuyerRow, farmerId: string, opts: { requireFullName?: boolean } = {}) {
  if (!seller.tier.canSellToFarmers) throw new ForbiddenError('Your tier cannot sell to farmers.');
  const f = await db.farmerProfile.findFirst({
    where: { id: farmerId, distributorId: seller.id, deletedAt: null },
    include: { village: { select: { name: true } } },
  });
  if (!f) throw new AppError(403, 'NOT_ASSIGNED', 'This record is no longer assigned to you.');
  if (opts.requireFullName !== false && (!f.firstName?.trim() || !f.lastName?.trim()))
    throw new ValidationError([{ field: 'farmerId', message: "Add the farmer's full name before confirming the sale." }]);
  return f;
}

function saleResult(
  sale: { id: string; saleNo: string; areaResult: AreaResult },
  invoice: { id: string; billNo: string },
  warnings: string[],
) {
  return {
    saleId: sale.id,
    saleNo: sale.saleNo,
    areaResult: sale.areaResult,
    invoice: { invoiceId: invoice.id, billNo: invoice.billNo },
    paymentStatus: 'PAID' as const,
    warnings,
  };
}

/** Builds and stores the POI of an order from its snapshots (seller = company settings now, or the supplier snapshot). */
async function issuePoi(
  tx: Db,
  access: AccessContext,
  o: {
    id: string;
    orderNo: string | null;
    parties: Prisma.JsonValue | null;
    supplierType: 'COMPANY' | 'DISTRIBUTOR';
    supplierId: string | null;
    buyerId: string;
    totalAmount: Prisma.Decimal;
  },
  now: Date,
  reissueOf: string | null,
) {
  const [items, delivery, payment] = await Promise.all([
    tx.orderItem.findMany({ where: { orderId: o.id }, orderBy: { sortOrder: 'asc' } }),
    tx.orderDeliveryLocation.findMany({ where: { orderId: o.id }, orderBy: { seq: 'asc' } }),
    tx.payment.findUniqueOrThrow({ where: { orderId: o.id } }),
  ]);
  const parties = o.parties as unknown as OrderParties;
  const company: CompanyBlock = await companyBlock(tx);
  const { billNo, fy, seq } = await nextBillNo(tx, 'POI', o.supplierId, now);
  const document: InvoiceDocument = {
    type: 'POI',
    title: TITLES.POI,
    billNo,
    billDateTime: now.toISOString(),
    orderNo: o.orderNo,
    farmerSaleNo: null,
    company,
    seller: o.supplierType === 'COMPANY' ? companyParty(company) : parties.supplier,
    buyer: parties.buyer,
    soldTo: null,
    lines: items.map((l) => ({
      productName: l.productName,
      quantity: l.quantity,
      unitPackSize: l.unitPackSize,
      rate: Number(l.rate),
      amount: Number(l.amount),
    })),
    totalAmount: Number(o.totalAmount),
    deliveryLocations: delivery.map((d) => ({
      seq: d.seq,
      locationName: d.locationName,
      village: d.villageName,
      address: d.address,
      contactPerson: d.contactPerson,
      contactNumber: d.contactNumber,
      deliveryNote: d.deliveryNote,
    })),
    payment: {
      mode: payment.mode,
      onlineType: payment.onlineType,
      amountPaid: Number(payment.amount),
      transactionReference: payment.transactionReference,
      status: 'PAID',
    },
    footer: await footerBlock(company, tx),
    reissueOf,
  };
  return tx.invoice.create({
    data: {
      type: 'POI',
      billNo,
      fy,
      seq,
      orderId: o.id,
      document: document as unknown as Prisma.InputJsonValue,
      totalAmount: o.totalAmount,
      sellerType: o.supplierType,
      sellerId: o.supplierId,
      buyerId: o.buyerId,
      issuedAt: now,
      createdById: access.userId,
    },
  });
}
