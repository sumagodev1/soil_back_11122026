import { expect } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from './api';
import { call, day, mobile, ok } from './meetings';
import { at, officer, upload } from './tasks';

/**
 * Fixtures shared by the step 20 dashboard / reports tests. Each test file builds ONE world (one tier, retired in its
 * afterAll via `retire`), with its own locations so location / tier / officer filters give exact counts.
 */
export type Data = { [k: string]: any };

export async function post(path: string, body: unknown, s?: Session, headers: Record<string, string> = {}) {
  const token = (s ?? (await superAdmin())).token;
  let r = api().post(`${P}${path}`).set(bearer(token));
  for (const [k, v] of Object.entries(headers)) r = r.set(k, v);
  return r.send(body as object);
}

export async function reportWorld(prefix: string) {
  const s = uid();
  const loc = (body: Data) => ok('/locations', body);
  const state = await loc({ level: 'STATE', name: `${prefix}State ${s}` });
  const division = await loc({ parentId: state.id, level: 'DIVISION', name: `${prefix}Division ${s}` });
  const district = await loc({ parentId: division.id, level: 'DISTRICT', name: `${prefix}District ${s}` });
  const taluka = await loc({ parentId: district.id, level: 'TALUKA', name: `${prefix}Taluka ${s}` });
  const village = await loc({ parentId: taluka.id, level: 'VILLAGE', name: `${prefix}Village ${s}` });
  const saleVillage = await loc({ parentId: taluka.id, level: 'VILLAGE', name: `${prefix}SaleVillage ${s}` });
  const district2 = await loc({ parentId: division.id, level: 'DISTRICT', name: `${prefix}DistrictB ${s}` });
  const taluka2 = await loc({ parentId: district2.id, level: 'TALUKA', name: `${prefix}TalukaB ${s}` });
  const village2 = await loc({ parentId: taluka2.id, level: 'VILLAGE', name: `${prefix}VillageB ${s}` });
  const emptyVillage = await loc({ parentId: taluka2.id, level: 'VILLAGE', name: `${prefix}Empty ${s}` });
  const tier = await ok('/tiers', {
    code: `${prefix.toUpperCase()}R_${s.toUpperCase()}`,
    name: `${prefix}Role ${s}`,
    areaLevel: 'DISTRICT',
    canAddFarmers: true,
    canSellToFarmers: true,
  });
  const categoryId = (await ok('/masters/product_category', { name: `${prefix}Cat ${s}` })).id as string;
  const product = await ok<{ id: string; name: string; packs: { id: string }[] }>('/products', {
    name: `${prefix} Soil Mix ${s}`,
    categoryId,
    packs: [{ sizeValue: 1, unit: 'LITRE' }],
    description: 'Organic soil conditioner.',
  });
  await prisma.priceVersion.create({
    data: {
      packId: product.packs[0]!.id,
      effectiveFrom: new Date(`${day()}T00:00:00Z`),
      basePrice: '55.55',
      farmerPrice: '200.00',
      rolePrices: { create: [{ tierId: tier.id, price: '120.00' }] },
    },
  });
  await prisma.product.update({ where: { id: product.id }, data: { isActive: true } });
  const designation = await ok('/designations', { code: `${prefix.toUpperCase()}D_${s.toUpperCase()}`, name: `${prefix}Position ${s}` });
  const priority = await prisma.masterValue.findFirstOrThrow({ where: { type: 'task_priority', isActive: true } });
  const category = await prisma.masterValue.findFirstOrThrow({ where: { type: 'task_category', isActive: true } });
  const distributorRole = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  return {
    s,
    state,
    division,
    district,
    taluka,
    village,
    saleVillage,
    district2,
    taluka2,
    village2,
    emptyVillage,
    tier,
    product,
    designation,
    priority,
    category,
    distributorRole,
  };
}
export type ReportWorld = Awaited<ReturnType<typeof reportWorld>>;

/** Deactivates the file's tier (the products test allows at most 50 active tiers). */
export const retire = (w: ReportWorld) => prisma.tier.update({ where: { id: w.tier.id }, data: { isActive: false } });

export interface Dist {
  id: string;
  code: string;
  businessName: string;
  session: Session;
  userId: string;
}
/** A distributor of the world's tier covering the first district (ACTIVE + APPROVED unless stated), with an app login. */
export async function dist(
  w: ReportWorld,
  opts: { status?: 'ACTIVE' | 'PENDING_ACTIVATION'; verification?: 'APPROVED' | 'PENDING_VERIFICATION'; officerId?: string } = {},
): Promise<Dist> {
  const businessName = `Agro ${uid()}`;
  const d = await ok('/distributors', {
    businessName,
    ownerName: 'Sunil More',
    mobile: mobile(),
    tierId: w.tier.id,
    areaIds: [w.district.id],
    ...(opts.officerId ? { officerId: opts.officerId } : {}),
  });
  await prisma.distributorProfile.update({
    where: { id: d.id },
    data: { accountStatus: opts.status ?? 'ACTIVE', verificationStatus: opts.verification ?? 'APPROVED' },
  });
  const session = await createUser(null, { roleIds: [w.distributorRole.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/distributors/${d.id}/user`, { userId })).status).toBe(200);
  return { id: d.id, code: d.code as string, businessName, session, userId };
}

/** A COMPANY order of `qty` packs (₹120 each) by `d`. */
export async function companyOrder(w: ReportWorld, d: Dist, qty = 2) {
  const res = await post(
    '/distributor/orders',
    {
      supplier: { type: 'COMPANY' },
      items: [{ productId: w.product.id, quantity: qty }],
      expectedTotal: 120 * qty,
      deliveryLocations: [
        {
          locationName: 'Main Godown',
          villageId: w.village.id,
          address: 'Plot 4, MIDC Road',
          contactPerson: 'Anil Kadam',
          contactNumber: '9876501234',
        },
      ],
      payment: { mode: 'CASH' },
    },
    d.session,
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as { orderId: string; orderNo: string; totalAmount: number };
}

/** A farmer of `d` in the world's sale village and a sale of `qty` packs (₹200 each) to them. */
export async function farmerSale(w: ReportWorld, d: Dist, qty = 2) {
  const f = await ok('/farmers', {
    firstName: 'Ganesh',
    lastName: `J${uid()}`,
    mobile: mobile(),
    villageId: w.saleVillage.id,
    distributorId: d.id,
  });
  const res = await post(
    '/distributor/sales',
    { farmerId: f.id, items: [{ productId: w.product.id, quantity: qty }], expectedTotal: 200 * qty, payment: { mode: 'CASH' } },
    d.session,
    { 'Idempotency-Key': `s-${uid()}` },
  );
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { farmer: f, sale: res.body.data as { saleId: string; saleNo: string; invoice: { invoiceId: string; billNo: string } } };
}

/** A farmer (admin-created, MANUAL) in `villageId`. */
export const farmerIn = (villageId: string, extra: Data = {}) =>
  ok('/farmers', { firstName: 'Sita', lastName: `F${uid()}`, mobile: mobile(), villageId, ...extra });

/** Admin-assigned officer tasks (start in 5 minutes, end tomorrow). */
export async function officerTasks(w: ReportWorld, officerIds: string[], extra: Data = {}) {
  return ok<{ taskIds: string[] }>('/officer-tasks', {
    title: `Visit demo plots ${uid()}`,
    description: 'Check the demo plots and meet the farmers.',
    startAt: at(5),
    endAt: at(24 * 60),
    priorityId: w.priority.id,
    categoryId: w.category.id,
    attachmentFileKeys: [],
    audience: { mode: 'SELECTED', officerIds },
    ...extra,
  });
}

/** Sets a setting without the API range check (tests only), or removes it (back to the default). */
export async function rawSetting(key: string, value: unknown | null) {
  if (value === null) await prisma.appSetting.deleteMany({ where: { key } });
  else await prisma.appSetting.upsert({ where: { key }, create: { key, value: value as never }, update: { value: value as never } });
}

/** Downloads a signed file URL (as a Buffer). */
export async function fetchFile(fileUrl: string) {
  const u = new URL(fileUrl);
  const res = await api()
    .get(u.pathname + u.search)
    .buffer(true)
    .parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  expect(res.status).toBe(200);
  return res.body as Buffer;
}

export { officer, upload, day };
