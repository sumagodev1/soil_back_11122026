import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { runCommerceJobs, sendUnansweredOrderReminders } from '../../src/modules/commerce/commerce.jobs';
import { financialYear } from '../../src/modules/commerce/commerce.shared';
import { TEST_ORIGIN } from '../setup/testEnv';

/**
 * Step 17: Distributor commerce — orders (D6, Admin DA18–19), Product Order Invoices / Farmer Sales Invoices (D7–D8,
 * DA21), payments, reversals and payment modes (DA20). One tier set for the whole file.
 */

const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '3')}`;
const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

type Data = { [k: string]: any };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

async function call(method: Method, path: string, body?: unknown, s?: Session, headers: Record<string, string> = {}) {
  const token = (s ?? (await superAdmin())).token;
  let r = api()[method](`${P}${path}`).set(bearer(token));
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return body === undefined ? r : r.send(body as object);
}
async function ok<T = Data>(path: string, body: unknown, s?: Session, headers?: Record<string, string>): Promise<T> {
  const res = await call('post', path, body, s, headers);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function get<T = Data>(path: string, s?: Session): Promise<T> {
  const res = await call('get', path, undefined, s);
  if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
const notes = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });

// ── Shared fixtures ─────────────────────────────────────────────────────────
async function makeEnv() {
  const s = uid();
  const loc = (body: Data) => ok('/locations', body);
  const state = await loc({ level: 'STATE', name: `CState ${s}` });
  const div1 = await loc({ parentId: state.id, level: 'DIVISION', name: `CDivA ${s}` });
  const dist1 = await loc({ parentId: div1.id, level: 'DISTRICT', name: `CDistA ${s}` });
  const tal1 = await loc({ parentId: dist1.id, level: 'TALUKA', name: `CTalA ${s}` });
  const v1 = await loc({ parentId: tal1.id, level: 'VILLAGE', name: `CVillA ${s}` });
  const v2 = await loc({ parentId: tal1.id, level: 'VILLAGE', name: `CVillB ${s}` });
  const div2 = await loc({ parentId: state.id, level: 'DIVISION', name: `CDivB ${s}` });
  const dist2 = await loc({ parentId: div2.id, level: 'DISTRICT', name: `CDistB ${s}` });
  const tal2 = await loc({ parentId: dist2.id, level: 'TALUKA', name: `CTalB ${s}` });
  const v3 = await loc({ parentId: tal2.id, level: 'VILLAGE', name: `CVillC ${s}` });

  const S = s.toUpperCase();
  const top = await ok('/tiers', {
    code: `CTOP_${S}`,
    name: `CTop ${s}`,
    areaLevel: 'DISTRICT',
    canAddSubordinates: true,
    canAddFarmers: true,
    canSellToFarmers: true,
  });
  const mid = await ok('/tiers', {
    code: `CMID_${S}`,
    name: `CMid ${s}`,
    parentId: top.id,
    areaLevel: 'DISTRICT',
    canAddSubordinates: true,
    canAddFarmers: true,
    canSellToFarmers: true,
  });
  const low = await ok('/tiers', {
    code: `CLOW_${S}`,
    name: `CLow ${s}`,
    parentId: mid.id,
    areaLevel: 'DISTRICT',
    canOrderFromMainCompany: false,
    canOrderFromAnyAncestor: false,
  });

  const categoryId = (await ok('/masters/product_category', { name: `CCat ${s}` })).id as string;
  const today = new Date(`${todayIst()}T00:00:00Z`);
  async function product(name: string, packs: { sizeValue: number; unit: string }[], prices: [number, number, number | null, number][]) {
    const p = await ok('/products', { name: `${name} ${s}`, categoryId, packs, description: 'Organic soil conditioner.' });
    for (const [i, pack] of (p.packs as { id: string }[]).entries()) {
      const [t, m, l, farmer] = prices[i]!;
      await prisma.priceVersion.create({
        data: {
          packId: pack.id,
          effectiveFrom: today,
          basePrice: '77.77',
          farmerPrice: farmer.toFixed(2),
          rolePrices: {
            create: [
              { tierId: top.id, price: t.toFixed(2) },
              { tierId: mid.id, price: m.toFixed(2) },
              ...(l === null ? [] : [{ tierId: low.id, price: l.toFixed(2) }]),
            ],
          },
        },
      });
    }
    await prisma.product.update({ where: { id: p.id }, data: { isActive: true } });
    return p as { id: string; packs: { id: string }[] };
  }
  const single = await product('Soil Charger', [{ sizeValue: 1, unit: 'LITRE' }], [[110, 120, 130, 200]]);
  const multi = await product(
    'Bio Boost',
    [
      { sizeValue: 500, unit: 'ML' },
      { sizeValue: 5, unit: 'LITRE' },
    ],
    [
      [50, 60, 70, 90],
      [500, 600, 700, 900],
    ],
  );
  const noLowPrice = await product('Root Guard', [{ sizeValue: 1, unit: 'KG' }], [[10, 20, null, 40]]);
  const inactive = await product('Old Mix', [{ sizeValue: 1, unit: 'KG' }], [[10, 20, 30, 40]]);
  await prisma.product.update({ where: { id: inactive.id }, data: { isActive: false } });

  const distributorRole = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  return { state, div1, dist1, v1, v2, div2, dist2, v3, tiers: { top, mid, low }, single, multi, noLowPrice, inactive, distributorRole };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());

/** An approved, active distributor with an app login. */
async function distributor(tier: 'top' | 'mid' | 'low', parentId: string | null, businessName = `Agro ${uid()}`) {
  const e = await env();
  const profile = await ok<{ id: string; code: string }>('/distributors', {
    businessName,
    ownerName: 'Sunil More',
    mobile: mobile(),
    tierId: e.tiers[tier].id,
    ...(parentId ? { parentId } : {}),
    areaIds: [e.dist1.id],
  });
  await prisma.distributorProfile.update({ where: { id: profile.id }, data: { accountStatus: 'ACTIVE', verificationStatus: 'APPROVED' } });
  const session = await createUser(null, { roleIds: [e.distributorRole.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/distributors/${profile.id}/user`, { userId })).status).toBe(200);
  return { id: profile.id, code: profile.code, session, userId, businessName };
}
type Dist = Awaited<ReturnType<typeof distributor>>;

let chainPromise: Promise<{ top: Dist; mid: Dist; low: Dist }> | undefined;
const chain = () =>
  (chainPromise ??= (async () => {
    const top = await distributor('top', null);
    const mid = await distributor('mid', top.id);
    const low = await distributor('low', mid.id);
    return { top, mid, low };
  })());

const place = (e: Awaited<ReturnType<typeof makeEnv>>, extra: Data = {}) => ({
  locationName: 'Main Godown',
  villageId: e.v1.id,
  address: 'Plot 4, MIDC Road',
  contactPerson: 'Anil Kadam',
  contactNumber: '9876501234',
  ...extra,
});
async function submit(d: Dist, supplier: Data, items: Data[], expectedTotal: number, extra: Data = {}, key?: string) {
  const e = await env();
  return call(
    'post',
    '/distributor/orders',
    { supplier, items, expectedTotal, deliveryLocations: [place(e)], payment: { mode: 'CASH' }, ...extra },
    d.session,
    key ? { 'Idempotency-Key': key } : {},
  );
}
async function companyOrder(d: Dist, qty = 2) {
  const e = await env();
  const r = await submit(d, { type: 'COMPANY' }, [{ productId: e.single.id, quantity: qty }], 120 * qty);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { orderId: string; orderNo: string; status: string; totalAmount: number };
}
async function farmer(d: Dist, extra: Data = {}) {
  const e = await env();
  return ok<{ id: string; code: string }>('/farmers', {
    firstName: 'Ganesh',
    lastName: 'Jadhav',
    mobile: mobile(),
    villageId: e.v1.id,
    distributorId: d.id,
    ...extra,
  });
}

describe('Distributor app: products and suppliers', () => {
  it('lists one row per pack with my own tier price only (never the base price); 410 / 404 for a product', async () => {
    const e = await env();
    const { mid } = await chain();
    const res = await call('get', `/distributor/products?search=${encodeURIComponent('Bio Boost')}&limit=100`, undefined, mid.session);
    expect(res.status).toBe(200);
    const rows = (res.body.data as Data[]).filter((r) => r.productId === e.multi.id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.myPrice).sort((a, b) => a - b)).toEqual([60, 600]);
    expect(rows.map((r) => r.farmerSellingPrice).sort((a, b) => a - b)).toEqual([90, 900]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('basePrice');
    expect(text).not.toContain('77.77');

    const detail = await get(`/distributor/products/${e.single.id}`, mid.session);
    expect(detail).toMatchObject({ productId: e.single.id, myPrice: 120, farmerSellingPrice: 200, priceConfigured: true });
    expect(JSON.stringify(detail)).not.toContain('77.77');
    expect((await call('get', `/distributor/products/${e.inactive.id}`, undefined, mid.session)).status).toBe(410);
    expect((await call('get', `/distributor/products/${e.v1.id}`, undefined, mid.session)).status).toBe(404);

    const { low } = await chain();
    const lowRow = (await get<Data[]>(`/distributor/products?search=${encodeURIComponent('Root Guard')}`, low.session)).find(
      (r) => r.productId === e.noLowPrice.id,
    )!;
    expect(lowRow).toMatchObject({ myPrice: null, priceConfigured: false });
  });

  it('suppliers: Company and / or upstream Distributors only (403 for others)', async () => {
    const e = await env();
    const { top, mid, low } = await chain();
    const midSup = await get<Data[]>('/distributor/orders/suppliers', mid.session);
    expect(midSup.map((x) => x.type)).toEqual(['COMPANY', 'DISTRIBUTOR']);
    expect(midSup[1]).toMatchObject({ distributorId: top.id });
    const lowSup = await get<Data[]>('/distributor/orders/suppliers', low.session);
    expect(lowSup).toHaveLength(1);
    expect(lowSup[0]).toMatchObject({ type: 'DISTRIBUTOR', distributorId: mid.id });

    const items = [{ productId: e.single.id, quantity: 1 }];
    const no = (r: { status: number; body: Data }) => {
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('You cannot order from this supplier.');
    };
    no(await call('post', '/distributor/orders/preview', { supplier: { type: 'COMPANY' }, items }, low.session));
    no(await call('post', '/distributor/orders/preview', { supplier: { type: 'DISTRIBUTOR', distributorId: top.id }, items }, low.session));
    no(await call('post', '/distributor/orders/preview', { supplier: { type: 'DISTRIBUTOR', distributorId: low.id }, items }, mid.session));
    no(await call('post', '/distributor/orders/preview', { supplier: { type: 'DISTRIBUTOR', distributorId: mid.id }, items }, mid.session));

    // An unapproved distributor cannot use commerce.
    await prisma.distributorProfile.update({ where: { id: low.id }, data: { verificationStatus: 'PENDING_VERIFICATION' } });
    const blocked = await call('get', '/distributor/orders/suppliers', undefined, low.session);
    await prisma.distributorProfile.update({ where: { id: low.id }, data: { verificationStatus: 'APPROVED' } });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('PROFILE_NOT_APPROVED');
  });
});

describe('Distributor app: placing orders', () => {
  it('preview prices at my tier; 410 inactive, 422 pack / price / duplicates, 409 PRICE_CHANGED', async () => {
    const e = await env();
    const { mid, low } = await chain();
    const pvRes = await call(
      'post',
      '/distributor/orders/preview',
      { supplier: { type: 'COMPANY' }, items: [{ productId: e.single.id, quantity: 3 }] },
      mid.session,
    );
    expect(pvRes.status, JSON.stringify(pvRes.body)).toBe(200);
    const pv = pvRes.body.data;
    expect(pv).toMatchObject({ totalAmount: 360 });
    expect(pv.lines[0]).toMatchObject({ rate: 120, amount: 360, quantity: 3 });

    const preview = (s: Session, items: Data[], supplier: Data = { type: 'COMPANY' }) =>
      call('post', '/distributor/orders/preview', { supplier, items }, s);
    const gone = await preview(mid.session, [{ productId: e.inactive.id, quantity: 1 }]);
    expect(gone.status).toBe(410);
    expect(gone.body.error.code).toBe('CONTENT_UNAVAILABLE');
    const pack = await preview(mid.session, [{ productId: e.multi.id, quantity: 1 }]);
    expect(pack.status).toBe(422);
    expect(pack.body.error.details[0]).toMatchObject({ field: 'items.0.packId', message: 'Choose a pack size.' });
    const dup = await preview(mid.session, [
      { productId: e.single.id, quantity: 1 },
      { productId: e.single.id, quantity: 2 },
    ]);
    expect(dup.status).toBe(422);
    const noPrice = await preview(low.session, [{ productId: e.noLowPrice.id, quantity: 1 }], {
      type: 'DISTRIBUTOR',
      distributorId: mid.id,
    });
    expect(noPrice.status).toBe(422);
    expect(noPrice.body.error.details[0].field).toBe('items.0.productId');
    expect((await preview(mid.session, [{ productId: e.single.id, quantity: 0 }])).status).toBe(422);

    const changed = await submit(mid, { type: 'COMPANY' }, [{ productId: e.single.id, quantity: 2 }], 200);
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('PRICE_CHANGED');
    expect(changed.body.error.details).toEqual(
      expect.arrayContaining([
        { field: 'expectedTotal', message: '240.00' },
        { field: 'items.0.rate', message: '120.00' },
      ]),
    );
  });

  it('delivery locations: 1–3, one Division, no repeats; saved locations CRUD', async () => {
    const e = await env();
    const { mid, low } = await chain();
    const items = [{ productId: e.single.id, quantity: 1 }];
    const bad = async (deliveryLocations: Data[], field: string, message?: string) => {
      const r = await submit(mid, { type: 'COMPANY' }, items, 120, { deliveryLocations });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.details[0].field).toBe(field);
      if (message) expect(r.body.error.details[0].message).toBe(message);
    };
    await bad([], 'deliveryLocations', 'Add 1 to 3 delivery locations.');
    await bad(
      [place(e), place(e, { locationName: 'B' + uid() }), place(e, { locationName: 'C' + uid() }), place(e, { locationName: 'D' + uid() })],
      'deliveryLocations',
    );
    await bad(
      [place(e), place(e, { villageId: e.v3.id, locationName: 'Other godown' })],
      'deliveryLocations',
      'All delivery locations must be in the same Division.',
    );
    await bad([place(e), place(e)], 'deliveryLocations.1', 'This location is already selected.');
    await bad([place(e, { villageId: e.dist1.id })], 'deliveryLocations.0.villageId', 'Choose an active village.');

    // Saved locations.
    const saved = await ok('/distributor/delivery-locations', place(e, { locationName: 'Godown 2' }), mid.session);
    expect(saved).toMatchObject({ locationName: 'Godown 2', divisionId: e.div1.id });
    const upd = await call(
      'put',
      `/distributor/delivery-locations/${saved.deliveryLocationId}`,
      place(e, { locationName: 'Godown 3', villageId: e.v2.id }),
      mid.session,
    );
    expect(upd.status).toBe(200);
    expect(upd.body.data.village).toBe(e.v2.name);
    expect((await call('put', `/distributor/delivery-locations/${saved.deliveryLocationId}`, place(e), low.session)).status).toBe(404);
    const used = await submit(mid, { type: 'COMPANY' }, items, 120, {
      deliveryLocations: [{ savedLocationId: saved.deliveryLocationId, deliveryNote: 'Gate 2' }],
    });
    expect(used.status, JSON.stringify(used.body)).toBe(201);
    const del = await call('delete', `/distributor/delivery-locations/${saved.deliveryLocationId}`, undefined, mid.session);
    expect(del.status).toBe(200);
    expect(
      (await get<Data[]>('/distributor/delivery-locations', mid.session)).some((l) => l.deliveryLocationId === saved.deliveryLocationId),
    ).toBe(false);
    const detail = await get(`/distributor/orders/${used.body.data.orderId}`, mid.session);
    expect(detail.deliveryLocations[0]).toMatchObject({ locationName: 'Godown 3', deliveryNote: 'Gate 2' });
  });

  it('payments: cash / online rules, card numbers refused, duplicate references warned; idempotent submit', async () => {
    const e = await env();
    const { mid } = await chain();
    const items = [{ productId: e.single.id, quantity: 1 }];
    const pay = (payment: Data) => submit(mid, { type: 'COMPANY' }, items, 120, { payment });
    const field = async (payment: Data, f: string) => {
      const r = await pay(payment);
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.details[0].field).toBe(f);
      return r.body.error.details[0].message as string;
    };
    expect(await field({ mode: 'CASH', transactionReference: 'UTR12345' }, 'payment.transactionReference')).toBe(
      'Cash payments have no transaction reference.',
    );
    expect(await field({ mode: 'ONLINE' }, 'payment.onlineType')).toBe('Choose UPI or Card.');
    expect(await field({ mode: 'ONLINE', onlineType: 'UPI' }, 'payment.transactionReference')).toBeTruthy();
    expect(
      await field({ mode: 'ONLINE', onlineType: 'CARD', transactionReference: '4111111111111111' }, 'payment.transactionReference'),
    ).toBe('Do not enter a card number. Enter the transaction / approval reference.');

    const ref = `UTR${uid()}`.slice(0, 20).replace(/[^A-Za-z0-9]/g, '');
    const first = await pay({ mode: 'ONLINE', onlineType: 'UPI', transactionReference: ref });
    expect(first.status).toBe(201);
    expect(first.body.data.warnings).toEqual([]);
    const check = await call('post', '/distributor/payments/check-reference', { reference: ref.toLowerCase() }, mid.session);
    expect(check.body.data).toEqual({ usedBefore: true });
    const second = await pay({ mode: 'ONLINE', onlineType: 'UPI', transactionReference: ref.toLowerCase() });
    expect(second.status).toBe(201);
    expect(second.body.data.warnings).toEqual(['DUPLICATE_PAYMENT_REFERENCE']);

    // Idempotency: same key → same order, no second record.
    const key = `k-${uid()}`;
    const a = await submit(mid, { type: 'COMPANY' }, items, 120, {}, key);
    const b = await submit(mid, { type: 'COMPANY' }, items, 120, {}, key);
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.body.data.orderId).toBe(a.body.data.orderId);
    expect(await prisma.order.count({ where: { buyerId: mid.id, idempotencyKey: key } })).toBe(1);
    const long = await submit(mid, { type: 'COMPANY' }, items, 120, {}, 'x'.repeat(65));
    expect(long.status).toBe(422);
  });

  it('drafts: save, replace, submit from the draft; a submitted draft cannot be edited (409)', async () => {
    const e = await env();
    const { mid } = await chain();
    const draft = await ok(
      '/distributor/orders/drafts',
      { supplier: { type: 'COMPANY' }, items: [{ productId: e.single.id, quantity: 1 }], remarks: 'Urgent' },
      mid.session,
    );
    expect(draft).toMatchObject({ status: 'DRAFT', totalAmount: 120 });
    const upd = await call(
      'put',
      `/distributor/orders/drafts/${draft.orderId}`,
      { supplier: { type: 'COMPANY' }, items: [{ productId: e.single.id, quantity: 4 }] },
      mid.session,
    );
    expect(upd.status).toBe(200);
    expect(upd.body.data.totalAmount).toBe(480);
    const drafts = await get<Data[]>('/distributor/orders?tab=DRAFT', mid.session);
    expect(drafts.some((o) => o.orderId === draft.orderId)).toBe(true);
    expect((await get<Data[]>('/distributor/orders?limit=100', mid.session)).some((o) => o.orderId === draft.orderId)).toBe(false);
    // Drafts never reach the admin panel.
    expect((await call('get', `/orders/${draft.orderId}`)).status).toBe(404);

    const r = await submit(mid, { type: 'COMPANY' }, [{ productId: e.single.id, quantity: 4 }], 480, { draftOrderId: draft.orderId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data.orderId).toBe(draft.orderId);
    expect(r.body.data.orderNo).toMatch(/^ORD-\d{8}-\d{4}$/);
    const again = await call(
      'put',
      `/distributor/orders/drafts/${draft.orderId}`,
      { supplier: { type: 'COMPANY' }, items: [] },
      mid.session,
    );
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This order is no longer a draft.');
  });
});

describe('Orders end to end', () => {
  it('lists the newest order first by default on both tabs; sortOrder=asc reverses it', async () => {
    const { mid } = await chain();
    const o1 = await companyOrder(mid);
    const o2 = await companyOrder(mid);
    const ids = async (q: string) =>
      (await get<Data[]>(`/orders?limit=100&buyerId=${mid.id}&${q}`))
        .map((x) => x.id as string)
        .filter((id) => id === o1.orderId || id === o2.orderId);
    expect(await ids('tab=company')).toEqual([o2.orderId, o1.orderId]);
    expect(await ids('tab=all')).toEqual([o2.orderId, o1.orderId]);
    expect(await ids('tab=company&sortOrder=asc')).toEqual([o1.orderId, o2.orderId]);
  });

  it('Company order: admins told, processed with orders:edit (POI generated), buyer told; documents and links', async () => {
    const { mid } = await chain();
    const admin = await superAdmin();
    const editor = await createUser({ 'orders:list': 'ALL', 'orders:view': 'ALL', 'orders:edit': 'ALL' });
    const viewer = await createUser({ 'orders:list': 'ALL', 'orders:view': 'ALL' });
    const o = await companyOrder(mid);
    expect(o).toMatchObject({ status: 'SUBMITTED', totalAmount: 240 });
    const told = (await notes(admin.user.id, 'COMPANY_ORDER_ADMIN')).find((n) => n.message.includes(o.orderNo));
    expect(told).toBeTruthy();
    expect((await notes(editor.user.id, 'COMPANY_ORDER_ADMIN')).some((n) => n.message.includes(o.orderNo))).toBe(true);

    const list = await call('get', '/orders?tab=company&limit=100', undefined, viewer);
    expect(list.status).toBe(200);
    expect((list.body.data as Data[]).some((x) => x.id === o.orderId)).toBe(true);
    expect((await get('/orders/counts', viewer)).companyToProcess).toBeGreaterThan(0);
    const detail = await get(`/orders/${o.orderId}`, viewer);
    expect(detail).toMatchObject({ status: 'SUBMITTED', allowedActions: [], supplier: { type: 'COMPANY' } });
    expect(detail.lines[0]).toMatchObject({ quantity: 2, rate: 120, amount: 240 });
    expect((await get(`/orders/${o.orderId}`, editor)).allowedActions).toEqual(['ACCEPT', 'REJECT']);

    expect((await call('post', `/orders/${o.orderId}/accept`, {}, viewer)).status).toBe(403);
    const stale = await call('post', `/orders/${o.orderId}/accept`, { expectedUpdatedAt: '2020-01-01T00:00:00.000Z' }, editor);
    expect(stale.status).toBe(409);
    const acc = await call('post', `/orders/${o.orderId}/accept`, { expectedUpdatedAt: detail.updatedAt }, editor);
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(acc.body.data.status).toBe('INVOICED');
    const billNo = acc.body.data.invoice.billNo as string;
    // Q65: Main Company orders have their own series (seller code SCT).
    expect(billNo).toMatch(/^POI\/SCT\/\d{4}-\d{2}\/\d{6}$/);
    expect((await call('post', `/orders/${o.orderId}/accept`, {}, editor)).status).toBe(409);
    expect((await notes(mid.userId, 'ORDER_ACCEPTED')).some((n) => n.message.includes(o.orderNo) && n.message.includes(billNo))).toBe(true);

    // The buyer's invoice, its signed document link, and the admin document.
    const invoices = await get<Data[]>('/distributor/invoices?type=POI&limit=100', mid.session);
    const inv = invoices.find((i) => i.billNo === billNo)!;
    expect(inv).toMatchObject({ myRole: 'BUYER', invoiceState: 'ACTIVE', paymentStatus: 'PAID', totalAmount: 240 });
    const snap = await get(`/distributor/invoices/${inv.invoiceId}`, mid.session);
    expect(snap).toMatchObject({ billNo, type: 'POI', totalAmount: 240, orderNo: o.orderNo });
    expect(JSON.stringify(snap)).not.toContain('77.77');
    const link = await get(`/distributor/invoices/${inv.invoiceId}/pdf`, mid.session);
    expect(link).toMatchObject({ format: 'HTML', expiresInSec: 300 });
    const doc = await api().get(new URL(link.pdfUrl).pathname);
    expect(doc.status).toBe(200);
    expect(doc.headers['content-type']).toContain('text/html');
    expect(doc.text).toContain(billNo);
    expect((await api().get(`${P}/invoice-documents/not-a-token`)).status).toBe(404);
    const adminDoc = await call('get', `/invoices/${inv.invoiceId}/document`);
    expect(adminDoc.status).toBe(200);
    expect(adminDoc.headers['cache-control']).toBe('private, no-store');
    expect(adminDoc.headers['content-disposition']).toBe(`inline; filename="${billNo.replace(/\//g, '-')}.html"`);
  });

  it('upstream-Distributor order: the supplier is told, accepts or rejects; the buyer cancels; 409 after', async () => {
    const e = await env();
    const { mid, low } = await chain();
    const sup = { type: 'DISTRIBUTOR', distributorId: mid.id };
    const order = async () => {
      const r = await submit(low, sup, [{ productId: e.single.id, quantity: 1 }], 130);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.message).toBe(`Order ${r.body.data.orderNo} submitted to ${mid.businessName}`);
      return r.body.data as { orderId: string; orderNo: string };
    };
    const a = await order();
    expect((await notes(mid.userId, 'ORDER_PLACED_SUPPLIER')).some((n) => n.message.includes(a.orderNo))).toBe(true);
    const received = await get<Data[]>('/distributor/orders-received?status=PENDING&limit=100', mid.session);
    expect(received.some((x) => x.orderId === a.orderId)).toBe(true);
    const rd = await get(`/distributor/orders-received/${a.orderId}`, mid.session);
    expect(rd).toMatchObject({ allowedActions: ['ACCEPT', 'REJECT'] });
    expect(rd.lines[0].rate).toBe(130);
    expect((await call('get', `/distributor/orders-received/${a.orderId}`, undefined, low.session)).status).toBe(404);

    expect((await call('post', `/distributor/orders-received/${a.orderId}/reject`, { reason: 'No' }, mid.session)).status).toBe(422);
    const rej = await call('post', `/distributor/orders-received/${a.orderId}/reject`, { reason: 'Out of stock' }, mid.session);
    expect(rej.status).toBe(200);
    expect(rej.body.data).toMatchObject({ status: 'REJECTED', rejectionReason: 'Out of stock' });
    expect((await notes(low.userId, 'ORDER_REJECTED')).some((n) => n.message.includes('Out of stock'))).toBe(true);
    const late = await call('post', `/distributor/orders-received/${a.orderId}/accept`, undefined, mid.session);
    expect(late.status).toBe(409);
    expect(late.body.error.message).toBe('This order can no longer be accepted. It is Rejected.');

    const b = await order();
    const c = await call('post', `/distributor/orders/${b.orderId}/cancel`, { reason: 'Ordered by mistake' }, low.session);
    expect(c.status).toBe(200);
    expect(c.body.data.status).toBe('CANCELLED');
    expect((await call('post', `/distributor/orders/${b.orderId}/cancel`, {}, low.session)).status).toBe(409);
    expect((await call('post', `/distributor/orders-received/${b.orderId}/accept`, undefined, mid.session)).status).toBe(409);
    expect((await notes(mid.userId, 'ORDER_CANCELLED')).some((n) => n.message.includes(b.orderNo))).toBe(true);
    expect((await call('post', `/distributor/orders/${b.orderId}/cancel`, {}, mid.session)).status).toBe(404);

    const d = await order();
    const acc = await call('post', `/distributor/orders-received/${d.orderId}/accept`, undefined, mid.session);
    expect(acc.status).toBe(200);
    expect(acc.body.data.status).toBe('INVOICED');
    const poi = (await get<Data[]>('/distributor/invoices?type=POI&limit=100', mid.session)).find(
      (i) => i.invoiceId === acc.body.data.invoice.invoiceId,
    );
    expect(poi).toMatchObject({ myRole: 'SUPPLIER' });
    const mine = await get(`/distributor/orders/${d.orderId}`, low.session);
    expect(mine).toMatchObject({ status: 'INVOICED', invoice: { billNo: acc.body.data.invoice.billNo } });
    expect(mine.timeline.map((t: Data) => t.status)).toEqual(['SUBMITTED', 'ACCEPTED', 'INVOICED']);

    // Other distributors see none of it.
    const { top } = await chain();
    expect((await call('get', `/distributor/orders/${d.orderId}`, undefined, top.session)).status).toBe(404);
    expect((await call('get', `/distributor/invoices/${acc.body.data.invoice.invoiceId}`, undefined, top.session)).status).toBe(404);
    expect((await call('get', `/distributor/invoices/${acc.body.data.invoice.invoiceId}/pdf`, undefined, top.session)).status).toBe(404);
  });

  it('admin: edit processes Company orders only; approve overrides upstream orders; OWN scope', async () => {
    const e = await env();
    const { mid, low } = await chain();
    const editor = await createUser({ 'orders:list': 'ALL', 'orders:view': 'ALL', 'orders:edit': 'ALL' });
    const approver = await createUser({ 'orders:list': 'ALL', 'orders:view': 'ALL', 'orders:approve': 'ALL' });
    const r = await submit(low, { type: 'DISTRIBUTOR', distributorId: mid.id }, [{ productId: e.single.id, quantity: 2 }], 260);
    const o = r.body.data as { orderId: string; orderNo: string };

    const seen = await get(`/orders/${o.orderId}`, editor);
    expect(seen).toMatchObject({ allowedActions: [], viewOnlyReason: 'Placed with an upstream Distributor – view only.' });
    expect((await call('post', `/orders/${o.orderId}/accept`, {}, editor)).status).toBe(403);
    expect((await call('post', `/orders/${o.orderId}/reject`, { reason: 'Too short' }, approver)).status).toBe(422);
    const company = await companyOrder(mid, 1);
    expect((await call('post', `/orders/${company.orderId}/accept`, {}, approver)).status).toBe(403);

    expect((await get(`/orders/${o.orderId}`, approver)).allowedActions).toEqual(['ACCEPT', 'REJECT']);
    const rej = await call('post', `/orders/${o.orderId}/reject`, { reason: 'Supplier is unavailable this month.' }, approver);
    expect(rej.status, JSON.stringify(rej.body)).toBe(200);
    expect(rej.body.data.status).toBe('REJECTED');
    expect(rej.body.data.timeline.at(-1).note).toContain('Processed by SCT Admin on behalf of the supplier');

    // OWN: only orders whose buyer or supplier the caller created.
    const own = await createUser({ 'orders:list': 'OWN', 'orders:view': 'OWN' });
    const list = await get<Data[]>('/orders?limit=100', own);
    expect(list).toHaveLength(0);
    expect((await call('get', `/orders/${o.orderId}`, undefined, own)).status).toBe(403);
    await prisma.distributorProfile.update({ where: { id: low.id }, data: { createdById: own.user.id } });
    try {
      const mineNow = await get<Data[]>('/orders?limit=100', own);
      expect(mineNow.length).toBeGreaterThan(0);
      expect(mineNow.every((x) => x.buyer.id === low.id)).toBe(true);
      expect((await call('get', `/orders/${o.orderId}`, undefined, own)).status).toBe(200);
    } finally {
      await prisma.distributorProfile.update({ where: { id: low.id }, data: { createdById: (await superAdmin()).user.id } });
    }
    expect((await call('get', '/orders', undefined, await createUser({ 'invoices:list': 'ALL' }))).status).toBe(403);
  });

  it('exports orders, invoices and payments as CSV and Excel (audited)', async () => {
    const { mid } = await chain();
    const o = await companyOrder(mid, 1);
    const csv = await call('get', `/orders/export?format=csv&search=${o.orderNo}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain(o.orderNo);
    expect(csv.headers['content-disposition']).toMatch(/orders-\d{8}\.csv/);
    // A cross-origin Admin Panel can read the file name (CORS exposes Content-Disposition).
    const cross = await call('get', `/orders/export?format=csv&search=${o.orderNo}`, undefined, undefined, { Origin: TEST_ORIGIN });
    expect(cross.status).toBe(200);
    expect(cross.headers['access-control-expose-headers']).toMatch(/Content-Disposition/i);
    const xlsx = await call('get', '/orders/export?format=xlsx');
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect((await call('get', '/orders/export?format=pdf')).status).toBe(422);
    expect((await call('get', '/invoices/export?format=csv&type=POI')).status).toBe(200);
    const pay = await call('get', `/payments/export?format=csv&search=${o.orderNo}`);
    expect(pay.status).toBe(200);
    expect(pay.text).toContain(o.orderNo);
    expect(await prisma.auditLog.count({ where: { action: 'ORDERS_EXPORTED' } })).toBeGreaterThan(0);
    const noExport = await createUser({ 'orders:list': 'ALL' });
    expect((await call('get', '/orders/export?format=csv', undefined, noExport)).status).toBe(403);
  });
});

describe('Farmer sales, invoices and payments', () => {
  it('sale: preview at the Farmer Selling Price, confirm → FSI; area result, alerts, tier and assignment rules', async () => {
    const e = await env();
    const { mid, low, top } = await chain();
    const f = await farmer(mid);
    const items = [{ productId: e.single.id, quantity: 2 }];
    const farmers = await get<Data[]>('/distributor/farmers?limit=100', mid.session);
    expect(farmers.some((x) => x.farmerId === f.id)).toBe(true);
    expect((await get('/distributor/sales/area-check?farmerId=' + f.id, mid.session)).areaResult).toBe('WITHIN_AREA');

    const pv = await call('post', '/distributor/sales/preview', { farmerId: f.id, items }, mid.session);
    expect(pv.status, JSON.stringify(pv.body)).toBe(200);
    expect(pv.body.data).toMatchObject({ totalAmount: 400, soldTo: { farmerName: 'Ganesh Jadhav' } });
    const sale = await ok('/distributor/sales', { farmerId: f.id, items, expectedTotal: 400, payment: { mode: 'CASH' } }, mid.session, {
      'Idempotency-Key': `s-${uid()}`,
    });
    expect(sale).toMatchObject({ areaResult: 'WITHIN_AREA', paymentStatus: 'PAID' });
    expect(sale.saleNo).toMatch(/^FS-\d{8}-\d{4}$/);
    expect((await notes(mid.userId, 'FARMER_SALE_INVOICE')).some((n) => n.message.includes(sale.invoice.billNo))).toBe(true);
    const fsi = await get(`/distributor/invoices/${sale.invoice.invoiceId}`, mid.session);
    expect(fsi).toMatchObject({ type: 'FSI', soldTo: { farmerName: 'Ganesh Jadhav' }, totalAmount: 400 });
    expect((await get<Data[]>('/distributor/sales?limit=100', mid.session)).some((s) => s.saleId === sale.saleId)).toBe(true);
    expect((await get(`/distributor/sales/${sale.saleId}`, mid.session)).lines[0]).toMatchObject({ rate: 200, quantity: 2 });
    expect((await call('get', `/distributor/sales/${sale.saleId}`, undefined, top.session)).status).toBe(404);

    // Purchases on the farmer record.
    const purchases = await get<Data[]>(`/farmers/${f.id}/purchases`);
    expect(purchases[0]).toMatchObject({ billNo: sale.invoice.billNo, totalAmount: 400, areaResult: 'WITHIN_AREA', paymentStatus: 'PAID' });
    expect((await call('get', `/farmers/${f.id}/purchases`, undefined, await createUser({ 'farmers:view': 'ALL' }))).status).toBe(403);

    // Outside the area → stored on the sale, admins alerted.
    const away = await farmer(mid);
    await prisma.farmerProfile.update({ where: { id: away.id }, data: { villageId: e.v3.id } });
    const out = await ok('/distributor/sales', { farmerId: away.id, items, expectedTotal: 400, payment: { mode: 'CASH' } }, mid.session);
    expect(out.areaResult).toBe('OUTSIDE_AREA');
    const admin = await superAdmin();
    expect((await notes(admin.user.id, 'FARMER_SALE_AREA_ALERT_ADMIN')).some((n) => n.message.includes(out.invoice.billNo))).toBe(true);

    // Full name, tier, assignment, price changes.
    const noLast = await farmer(mid, { lastName: null });
    const nl = await call(
      'post',
      '/distributor/sales',
      { farmerId: noLast.id, items, expectedTotal: 400, payment: { mode: 'CASH' } },
      mid.session,
    );
    expect(nl.status).toBe(422);
    expect(nl.body.error.details[0].field).toBe('farmerId');
    const notMine = await call(
      'post',
      '/distributor/sales',
      { farmerId: f.id, items, expectedTotal: 400, payment: { mode: 'CASH' } },
      top.session,
    );
    expect(notMine.status).toBe(403);
    expect(notMine.body.error.code).toBe('NOT_ASSIGNED');
    const lowSale = await call('post', '/distributor/sales/preview', { farmerId: f.id, items }, low.session);
    expect(lowSale.status).toBe(403);
    const changed = await call(
      'post',
      '/distributor/sales',
      { farmerId: f.id, items, expectedTotal: 399, payment: { mode: 'CASH' } },
      mid.session,
    );
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('PRICE_CHANGED');
  });

  it('cancel & reissue (invoices:approve): new bill number, old kept with a watermark; 409 twice', async () => {
    const e = await env();
    const { mid } = await chain();
    const f = await farmer(mid);
    const sale = await ok(
      '/distributor/sales',
      { farmerId: f.id, items: [{ productId: e.single.id, quantity: 1 }], expectedTotal: 200, payment: { mode: 'CASH' } },
      mid.session,
    );
    const id = sale.invoice.invoiceId as string;
    const viewer = await createUser({ 'invoices:list': 'ALL', 'invoices:view': 'ALL' });
    const approver = await createUser({ 'invoices:list': 'ALL', 'invoices:view': 'ALL', 'invoices:approve': 'ALL' });
    expect((await get(`/invoices/${id}`, viewer)).canCancelReissue).toBe(false);
    expect((await get(`/invoices/${id}`, approver)).canCancelReissue).toBe(true);
    const list = await get<Data[]>(`/invoices?type=FSI&search=${encodeURIComponent(sale.invoice.billNo)}`, viewer);
    expect(list[0]).toMatchObject({ id, state: 'ACTIVE', areaResult: 'WITHIN_AREA' });
    expect((await call('get', '/invoices', undefined, viewer)).status).toBe(422);

    const reason = 'Farmer name was spelt wrongly on the invoice.';
    expect((await call('post', `/invoices/${id}/cancel-reissue`, { reason }, viewer)).status).toBe(403);
    expect((await call('post', `/invoices/${id}/cancel-reissue`, { reason: 'short' }, approver)).status).toBe(422);
    const r = await call('post', `/invoices/${id}/cancel-reissue`, { reason }, approver);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.cancelled).toMatchObject({ id, state: 'CANCELLED', cancelReason: reason });
    expect(r.body.data.reissued).toMatchObject({ state: 'ACTIVE', reissuedFrom: { id, billNo: sale.invoice.billNo } });
    expect(r.body.data.reissued.billNo).not.toBe(sale.invoice.billNo);
    expect(r.body.data.reissued.document.reissueOf).toBe(sale.invoice.billNo);
    expect((await call('post', `/invoices/${id}/cancel-reissue`, { reason }, approver)).status).toBe(409);
    const doc = await call('get', `/invoices/${id}/document`, undefined, viewer);
    expect(doc.text).toContain('CANCELLED');
    expect((await notes(mid.userId, 'INVOICE_REISSUED')).some((n) => n.message.includes(r.body.data.reissued.billNo))).toBe(true);
    expect((await get(`/distributor/sales/${sale.saleId}`, mid.session)).invoice.billNo).toBe(r.body.data.reissued.billNo);
  });

  it('payments: list, summary, reverse (payments:approve, once); app history and summary net of reversals', async () => {
    const e = await env();
    const { mid } = await chain();
    const o = await companyOrder(mid, 1);
    const viewer = await createUser({ 'payments:list': 'ALL', 'payments:view': 'ALL' });
    const approver = await createUser({ 'payments:list': 'ALL', 'payments:view': 'ALL', 'payments:approve': 'ALL' });
    const rows = await get<Data[]>(`/payments?search=${o.orderNo}`, viewer);
    expect(rows).toHaveLength(1);
    const p = rows[0]!;
    expect(p).toMatchObject({ kind: 'PRODUCT_ORDER', amount: 120, status: 'PAID', mode: 'CASH', payee: { type: 'COMPANY' } });
    const sum = await get(`/payments/summary?search=${o.orderNo}`, viewer);
    expect(sum).toMatchObject({ count: 1, amount: 120, byMode: { CASH: { count: 1, amount: 120 } }, reversed: { count: 0 } });

    const before = await get('/distributor/payments/summary', mid.session);
    expect((await get(`/payments/${p.id}`, viewer)).canReverse).toBe(false);
    const reason = 'Order rejected; refunded by bank transfer.';
    expect((await call('post', `/payments/${p.id}/reverse`, { reason }, viewer)).status).toBe(403);
    const rv = await call('post', `/payments/${p.id}/reverse`, { reason }, approver);
    expect(rv.status, JSON.stringify(rv.body)).toBe(200);
    expect(rv.body.data).toMatchObject({ status: 'REVERSED', reversal: { reason, amount: 120 }, canReverse: false });
    const twice = await call('post', `/payments/${p.id}/reverse`, { reason }, approver);
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('This payment has already been reversed.');
    expect((await notes(mid.userId, 'PAYMENT_REVERSED')).some((n) => n.message.includes(o.orderNo))).toBe(true);
    const after = await get('/distributor/payments/summary', mid.session);
    expect(Math.round((before.totalPaidToSuppliers - after.totalPaidToSuppliers) * 100) / 100).toBe(120);

    const mine = await get<Data[]>('/distributor/payments?direction=PAID&limit=100', mid.session);
    const row = mine.find((x) => x.paymentId === p.id)!;
    expect(row).toMatchObject({ direction: 'PAID', status: 'REVERSED', reference: { orderNo: o.orderNo } });
    const detail = await get(`/distributor/payments/${p.id}`, mid.session);
    expect(detail.reversals[0]).toMatchObject({ reason });
    const { top } = await chain();
    expect((await call('get', `/distributor/payments/${p.id}`, undefined, top.session)).status).toBe(404);
    void e;
  });

  it('payment modes: at least one stays on; a disabled mode is refused at once', async () => {
    const e = await env();
    const { mid } = await chain();
    const editor = await createUser({ 'payments:list': 'ALL', 'payments:edit': 'ALL' });
    const lister = await createUser({ 'payments:list': 'ALL' });
    try {
      expect((await get<Data[]>('/payment-modes', lister)).map((m) => m.mode)).toEqual(['CASH', 'UPI', 'CARD']);
      expect((await call('put', '/payment-modes', { modes: [{ mode: 'CARD', enabled: false }] }, lister)).status).toBe(403);
      const none = await call(
        'put',
        '/payment-modes',
        {
          modes: [
            { mode: 'CASH', enabled: false },
            { mode: 'UPI', enabled: false },
            { mode: 'CARD', enabled: false },
          ],
        },
        editor,
      );
      expect(none.status).toBe(422);
      expect(none.body.error.details[0]).toEqual({ field: 'body.modes', message: 'At least one payment mode must stay enabled.' });
      const off = await call('put', '/payment-modes', { modes: [{ mode: 'CARD', enabled: false }] }, editor);
      expect(off.status).toBe(200);
      expect(off.body.data.find((m: Data) => m.mode === 'CARD')).toMatchObject({ enabled: false, updatedBy: { id: editor.user.id } });
      const app = await get<Data[]>('/distributor/payment-modes', mid.session);
      expect(app).toEqual([
        { mode: 'CASH', enabled: true },
        { mode: 'ONLINE', enabled: true, onlineTypes: ['UPI'] },
      ]);
      const r = await submit(mid, { type: 'COMPANY' }, [{ productId: e.single.id, quantity: 1 }], 120, {
        payment: { mode: 'ONLINE', onlineType: 'CARD', transactionReference: 'APPR1234' },
      });
      expect(r.status).toBe(422);
      expect(r.body.error.details[0]).toEqual({ field: 'payment.mode', message: 'This payment mode is not available.' });
      expect(await prisma.auditLog.count({ where: { action: 'PAYMENT_MODES_UPDATED', actorId: editor.user.id } })).toBe(1);
    } finally {
      await prisma.paymentModeSetting.updateMany({ data: { enabled: true } });
    }
  });

  it('the printable invoice escapes stored text', async () => {
    const e = await env();
    const { top } = await chain();
    const evil = await distributor('mid', top.id, `Evil <script>alert(1)</script> ${uid()}`);
    const o = await companyOrder(evil, 1);
    const acc = await call('post', `/orders/${o.orderId}/accept`, {});
    expect(acc.status).toBe(200);
    const doc = await call('get', `/invoices/${acc.body.data.invoice.id}/document`);
    expect(doc.status).toBe(200);
    expect(doc.text).not.toContain('<script>alert(1)</script>');
    expect(doc.text).toContain('&lt;script&gt;');
    void e;
  });
});

describe('Bill number series per seller (Q65)', () => {
  it('POI / FSI numbers run per seller + type + FY: <TYPE>/<seller code>/<FY>/<seq>; reissue continues the series', async () => {
    const e = await env();
    const { top } = await chain();
    const seller = await distributor('mid', top.id);
    const buyer = await distributor('low', seller.id);
    const fy = financialYear().label;
    const items = [{ productId: e.single.id, quantity: 1 }];

    // A Distributor's first POI starts its own series at 000001, whatever other sellers issued before.
    const r = await submit(buyer, { type: 'DISTRIBUTOR', distributorId: seller.id }, items, 130);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const acc = await call('post', `/distributor/orders-received/${r.body.data.orderId}/accept`, undefined, seller.session);
    expect(acc.status, JSON.stringify(acc.body)).toBe(200);
    expect(acc.body.data.invoice.billNo).toBe(`POI/${seller.code}/${fy}/000001`);

    // FSI: a separate series of the same seller.
    const f = await farmer(seller);
    const sale = (n: number) =>
      ok('/distributor/sales', { farmerId: f.id, items, expectedTotal: 200, payment: { mode: 'CASH' } }, seller.session, {
        'Idempotency-Key': `q65-${n}-${uid()}`,
      });
    const s1 = await sale(1);
    const s2 = await sale(2);
    expect(s1.invoice.billNo).toBe(`FSI/${seller.code}/${fy}/000001`);
    expect(s2.invoice.billNo).toBe(`FSI/${seller.code}/${fy}/000002`);
    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: s2.invoice.invoiceId } });
    expect(stored).toMatchObject({ fy, seq: 2, sellerId: seller.id });

    // Another Distributor's series is independent.
    const other = await distributor('mid', top.id);
    const of = await farmer(other);
    const os = await ok('/distributor/sales', { farmerId: of.id, items, expectedTotal: 200, payment: { mode: 'CASH' } }, other.session);
    expect(os.invoice.billNo).toBe(`FSI/${other.code}/${fy}/000001`);

    // Cancel & reissue takes the next number of the original seller's series.
    const re = await call('post', `/invoices/${s1.invoice.invoiceId}/cancel-reissue`, { reason: 'Wrong farmer name on the invoice.' });
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect(re.body.data.reissued.billNo).toBe(`FSI/${seller.code}/${fy}/000003`);

    // Main Company POIs: seller code SCT.
    const co = await companyOrder(seller, 1);
    const coAcc = await call('post', `/orders/${co.orderId}/accept`, {});
    expect(coAcc.status, JSON.stringify(coAcc.body)).toBe(200);
    expect(coAcc.body.data.invoice.billNo).toMatch(new RegExp(`^POI/SCT/${fy}/\\d{6}$`));
  });
});

describe('Unanswered order reminders (Q194 / Q79)', () => {
  const DAY = 86_400_000;
  const backdate = (orderId: string, days: number) =>
    prisma.$executeRaw`UPDATE sct_orders SET submitted_at = ${new Date(Date.now() - days * DAY)} WHERE id = ${orderId}::uuid`;
  const KEY = 'orders.supplierReminderDays';

  it('reminds the supplier Distributor / admins once a day while an order stays Submitted past the setting', async () => {
    const e = await env();
    const { top } = await chain();
    const supplier = await distributor('mid', top.id);
    const buyer = await distributor('low', supplier.id);
    const admin = await superAdmin();
    const items = [{ productId: e.single.id, quantity: 1 }];
    const place = async () => {
      const r = await submit(buyer, { type: 'DISTRIBUTOR', distributorId: supplier.id }, items, 130);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body.data as { orderId: string; orderNo: string };
    };
    const late = await place();
    const recent = await place();
    const answered = await place();
    const company = await companyOrder(supplier, 1);
    await backdate(late.orderId, 3);
    await backdate(recent.orderId, 0.5);
    await backdate(answered.orderId, 3);
    await backdate(company.orderId, 5);
    expect(
      (await call('post', `/distributor/orders-received/${answered.orderId}/reject`, { reason: 'Out of stock' }, supplier.session)).status,
    ).toBe(200);
    const before = await prisma.order.findUniqueOrThrow({ where: { id: late.orderId }, select: { updatedAt: true } });

    const supplierNotes = async () =>
      (await notes(supplier.userId, 'ORDER_AWAITING_RESPONSE')).filter((n) =>
        [late, recent, answered].some((o) => n.message.includes(o.orderNo)),
      );
    const adminNotes = async () =>
      (await notes(admin.user.id, 'ORDER_AWAITING_RESPONSE_ADMIN')).filter((n) => n.message.includes(company.orderNo));

    // Off (0): nothing.
    await prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: 0 }, update: { value: 0 } });
    try {
      expect(await sendUnansweredOrderReminders()).toEqual({ reminded: 0 });
    } finally {
      await prisma.appSetting.deleteMany({ where: { key: KEY } });
    }
    expect(await supplierNotes()).toHaveLength(0);

    // Default 2 days: only the Submitted order older than 2 days; the Company order goes to the admins.
    const now = new Date();
    const first = await sendUnansweredOrderReminders(now);
    expect(first.reminded).toBeGreaterThanOrEqual(2);
    const sent = await supplierNotes();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ title: `Order ${late.orderNo} awaits your response` });
    expect(sent[0]!.message).toBe(`${buyer.businessName} placed order ${late.orderNo} 3 days ago. Please accept or reject it.`);
    expect(sent[0]!.deepLink).toMatchObject({ screen: 'ORDER_RECEIVED_DETAILS', params: { orderId: late.orderId } });
    const told = await adminNotes();
    expect(told).toHaveLength(1);
    expect(told[0]!.message).toContain('SCT Vedic Main Company 5 days ago');
    // The reminder is not an edit of the order (its optimistic-lock version stays).
    expect((await prisma.order.findUniqueOrThrow({ where: { id: late.orderId }, select: { updatedAt: true } })).updatedAt).toEqual(
      before.updatedAt,
    );

    // Same day again: no repeat. Next day: one more.
    await sendUnansweredOrderReminders(now);
    expect(await supplierNotes()).toHaveLength(1);
    expect(await adminNotes()).toHaveLength(1);
    await sendUnansweredOrderReminders(new Date(now.getTime() + DAY));
    expect(await supplierNotes()).toHaveLength(2);
    expect(await adminNotes()).toHaveLength(2);
    expect((await supplierNotes()).filter((n) => n.message.includes(late.orderNo))).toHaveLength(2);
    // Answered orders stop the reminders; the newer one is now old enough.
    expect((await call('post', `/distributor/orders-received/${late.orderId}/accept`, undefined, supplier.session)).status).toBe(200);
    await sendUnansweredOrderReminders(new Date(now.getTime() + 2 * DAY));
    const after = await supplierNotes();
    expect(after.filter((n) => n.message.includes(late.orderNo))).toHaveLength(2);
    expect(after.filter((n) => n.message.includes(recent.orderNo))).toHaveLength(1);
  });

  it('the jobs tick sends them only from 09:00 IST', async () => {
    const key = 'order-awaiting-response:2030-01-15';
    // Off for this check, so the far-future run reminds nobody.
    await prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: 0 }, update: { value: 0 } });
    try {
      // 2030-01-15 02:00 UTC = 07:30 IST: too early, the day key is not taken.
      await runCommerceJobs(new Date('2030-01-15T02:00:00Z'));
      expect(await prisma.jobRun.count({ where: { key } })).toBe(0);
      // 04:00 UTC = 09:30 IST: runs once for the day.
      await runCommerceJobs(new Date('2030-01-15T04:00:00Z'));
      expect(await prisma.jobRun.findUnique({ where: { key } })).toMatchObject({ result: { reminded: 0 } });
    } finally {
      await prisma.appSetting.deleteMany({ where: { key: KEY } });
      await prisma.jobRun.deleteMany({ where: { key } });
    }
  });
});
