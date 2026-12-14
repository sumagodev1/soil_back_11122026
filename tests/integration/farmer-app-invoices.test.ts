import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/**
 * Farmer app "Purchased bills" (Q66): GET /farmer/invoices and /farmer/invoices/{id} — the caller's own Farmer Sales
 * Invoices from any Distributor (also one no longer linked), newest first, with a signed document link; 404 otherwise.
 */

const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '4')}`;
const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

type Data = { [k: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

async function call(method: Method, path: string, body?: unknown, s?: Session, headers: Record<string, string> = {}) {
  const token = (s ?? (await superAdmin())).token;
  const r = api()[method](`${P}${path}`).set(bearer(token)).set(headers);
  return body === undefined ? r : r.send(body as object);
}
async function ok<T = Data>(path: string, body: unknown, s?: Session): Promise<T> {
  const res = await call('post', path, body, s);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function get<T = Data>(path: string, s?: Session): Promise<T> {
  const res = await call('get', path, undefined, s);
  if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function roleUser(code: 'FARMER' | 'DISTRIBUTOR') {
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}

// ── Fixtures ──────────────────────────────────────────────────────────────────
async function makeEnv() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `IState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `IDistrict ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `ITaluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `IVillage ${s}` });
  const tier = await ok('/tiers', {
    code: `IINV_${s.toUpperCase()}`,
    name: `IInv ${s}`,
    areaLevel: 'DISTRICT',
    canAddSubordinates: true,
    canAddFarmers: true,
    canSellToFarmers: true,
  });
  const categoryId = (await ok('/masters/product_category', { name: `ICat ${s}` })).id as string;
  const product = await ok<{ id: string; packs: { id: string }[] }>('/products', {
    name: `Soil Charger ${s}`,
    categoryId,
    packs: [{ sizeValue: 1, unit: 'LITRE' }],
    description: 'Organic soil conditioner.',
  });
  await prisma.priceVersion.create({
    data: {
      packId: product.packs[0]!.id,
      effectiveFrom: new Date(`${todayIst()}T00:00:00Z`),
      basePrice: '77.77',
      farmerPrice: '200.00',
      rolePrices: { create: [{ tierId: tier.id, price: '110.00' }] },
    },
  });
  await prisma.product.update({ where: { id: product.id }, data: { isActive: true } });
  return { district, village, tier, product };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());
// The products test allows at most 50 active tiers: retire this file's tier when done.
afterAll(async () => {
  if (envPromise) await prisma.tier.update({ where: { id: (await envPromise).tier.id }, data: { isActive: false } });
});

async function distributor(businessName = `Agro ${uid()}`) {
  const e = await env();
  const profile = await ok<{ id: string }>('/distributors', {
    businessName,
    ownerName: 'Sunil More',
    mobile: mobile(),
    tierId: e.tier.id,
    areaIds: [e.district.id],
  });
  await prisma.distributorProfile.update({ where: { id: profile.id }, data: { accountStatus: 'ACTIVE', verificationStatus: 'APPROVED' } });
  const u = await roleUser('DISTRIBUTOR');
  expect((await call('put', `/distributors/${profile.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: profile.id, session: u.session, businessName };
}
type Dist = Awaited<ReturnType<typeof distributor>>;

async function appFarmer(d: Dist) {
  const e = await env();
  const u = await roleUser('FARMER');
  const f = await ok<{ id: string }>('/farmers', {
    firstName: 'Ganesh',
    lastName: `Jadhav${uid()}`,
    mobile: mobile(),
    villageId: e.village.id,
    distributorId: d.id,
  });
  expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: f.id, session: u.session };
}

async function sell(d: Dist, farmerId: string, quantity: number) {
  const e = await env();
  const sale = await ok(
    '/distributor/sales',
    { farmerId, items: [{ productId: e.product.id, quantity }], expectedTotal: 200 * quantity, payment: { mode: 'CASH' } },
    d.session,
  );
  return sale as { saleId: string; saleNo: string; invoice: { invoiceId: string; billNo: string } };
}

describe('Farmer app: purchased bills (Q66)', () => {
  it('lists my FSIs from every Distributor (also an unlinked one), newest first; detail with lines and a signed link', async () => {
    const d1 = await distributor();
    const d2 = await distributor();
    const me = await appFarmer(d1);
    const first = await sell(d1, me.id, 2);

    // Re-linked to another Distributor, who sells too; then unlinked from both.
    await prisma.farmerProfile.update({ where: { id: me.id }, data: { distributorId: d2.id } });
    const second = await sell(d2, me.id, 1);
    await prisma.farmerProfile.update({ where: { id: me.id }, data: { distributorId: null } });

    const res = await call('get', '/farmer/invoices', undefined, me.session);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.meta).toMatchObject({ page: 1, total: 2 });
    const list = res.body.data as Data[];
    expect(list.map((i) => i.invoiceId)).toEqual([second.invoice.invoiceId, first.invoice.invoiceId]);
    expect(list[0]).toMatchObject({
      billNo: second.invoice.billNo,
      saleNo: second.saleNo,
      seller: { firmName: d2.businessName, name: 'Sunil More' },
      itemCount: 1,
      totalAmount: 200,
      paymentMode: 'CASH',
      paymentStatus: 'PAID',
      invoiceState: 'ACTIVE',
    });
    expect(list[1]).toMatchObject({ billNo: first.invoice.billNo, seller: { firmName: d1.businessName }, totalAmount: 400 });

    const paged = await call('get', '/farmer/invoices?page=2&limit=1', undefined, me.session);
    expect(paged.body.data.map((i: Data) => i.invoiceId)).toEqual([first.invoice.invoiceId]);
    expect(paged.body.meta).toMatchObject({ page: 2, limit: 1, total: 2 });
    expect((await call('get', '/farmer/invoices?limit=101', undefined, me.session)).status).toBe(422);

    const detail = await get(`/farmer/invoices/${first.invoice.invoiceId}`, me.session);
    expect(detail).toMatchObject({
      invoiceId: first.invoice.invoiceId,
      invoiceState: 'ACTIVE',
      cancelledAt: null,
      paymentStatus: 'PAID',
      type: 'FSI',
      billNo: first.invoice.billNo,
      farmerSaleNo: first.saleNo,
      seller: { firmName: d1.businessName },
      soldTo: { farmerName: expect.stringContaining('Ganesh') },
      totalAmount: 400,
      documentLink: { format: 'HTML', expiresInSec: 300 },
    });
    expect(detail.lines).toEqual([expect.objectContaining({ quantity: 2, rate: 200, amount: 400 })]);
    const doc = await api().get(new URL(detail.documentLink.pdfUrl).pathname);
    expect(doc.status).toBe(200);
    expect(doc.text).toContain(first.invoice.billNo);
  });

  it("404 for another farmer's invoice or an unknown id; cancelled bills stay listed next to the reissue; farmers only", async () => {
    const d = await distributor();
    const me = await appFarmer(d);
    const other = await appFarmer(d);
    const mine = await sell(d, me.id, 1);
    const theirs = await sell(d, other.id, 1);

    expect((await call('get', `/farmer/invoices/${theirs.invoice.invoiceId}`, undefined, me.session)).status).toBe(404);
    expect((await call('get', '/farmer/invoices/00000000-0000-4000-8000-000000000000', undefined, me.session)).status).toBe(404);
    expect((await call('get', '/farmer/invoices/not-a-uuid', undefined, me.session)).status).toBe(422);
    const ids = (await get<Data[]>('/farmer/invoices', me.session)).map((i) => i.invoiceId);
    expect(ids).toEqual([mine.invoice.invoiceId]);

    // Cancel & reissue by an admin: both bills are listed, the old one CANCELLED.
    const r = await call('post', `/invoices/${mine.invoice.invoiceId}/cancel-reissue`, { reason: 'Farmer name was spelt wrongly.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const after = await get<Data[]>('/farmer/invoices', me.session);
    expect(after.map((i) => [i.invoiceId, i.invoiceState])).toEqual([
      [r.body.data.reissued.id, 'ACTIVE'],
      [mine.invoice.invoiceId, 'CANCELLED'],
    ]);
    const reissued = await get(`/farmer/invoices/${r.body.data.reissued.id}`, me.session);
    expect(reissued.reissueOf).toBe(mine.invoice.billNo);
    const cancelled = await get(`/farmer/invoices/${mine.invoice.invoiceId}`, me.session);
    expect(cancelled.invoiceState).toBe('CANCELLED');
    expect(cancelled.cancelledAt).toEqual(expect.any(String));

    // Not a farmer → 403; no token → 401.
    expect((await call('get', '/farmer/invoices', undefined, d.session)).status).toBe(403);
    expect((await api().get(`${P}/farmer/invoices`)).status).toBe(401);
  });
});
