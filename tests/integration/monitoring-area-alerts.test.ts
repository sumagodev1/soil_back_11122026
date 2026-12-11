import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { call, get, mobile, ok, setting } from '../helpers/meetings';
import { adminUser, notes } from '../helpers/tasks';

/**
 * Step 19: Area Alerts (DA13) raised by Farmer Sales (OUTSIDE_AREA / AREA_NOT_VERIFIED / CROSS_AREA), their review,
 * list / export / OWN scope, the migration backfill, and the Distributor Location Map (DA12) location filter and popup
 * fields. One tier for the whole file.
 */
type Data = { [k: string]: any };

async function makeEnv() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `AState ${s}` });
  const division = await ok('/locations', { parentId: state.id, level: 'DIVISION', name: `ADiv ${s}` });
  const tier = await ok('/tiers', {
    code: `AT_${s.toUpperCase()}`,
    name: `ARole ${s}`,
    areaLevel: 'DISTRICT',
    canAddFarmers: true,
    canSellToFarmers: true,
  });
  const categoryId = (await ok('/masters/product_category', { name: `ACat ${s}` })).id as string;
  const product = await ok<{ id: string; packs: { id: string }[] }>('/products', {
    name: `Area Mix ${s}`,
    categoryId,
    packs: [{ sizeValue: 1, unit: 'KG' }],
    description: 'Organic soil conditioner.',
  });
  const today = new Date(`${new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)}T00:00:00Z`);
  await prisma.priceVersion.create({
    data: {
      packId: product.packs[0]!.id,
      effectiveFrom: today,
      basePrice: '50.00',
      farmerPrice: '100.00',
      rolePrices: { create: [{ tierId: tier.id, price: '80.00' }] },
    },
  });
  await prisma.product.update({ where: { id: product.id }, data: { isActive: true } });
  const distributorRole = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  // Admins: the creator of the "A" Distributors (OWN), another OWN admin, an ALL admin with list only.
  const ownAdmin = await adminUser({
    'distributors:create': 'ALL',
    'distributors:list': 'ALL',
    'area_alerts:list': 'OWN',
    'area_alerts:view': 'OWN',
    'area_alerts:approve': 'OWN',
    'area_alerts:export': 'OWN',
  });
  const otherOwn = await adminUser({ 'area_alerts:list': 'OWN', 'area_alerts:view': 'OWN' });
  const listOnly = await adminUser({ 'area_alerts:list': 'ALL' });
  return { s, state, division, tier, product, distributorRole, ownAdmin, otherOwn, listOnly };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());
// The products test allows at most 50 active tiers: retire this file's tier when done.
afterAll(async () => {
  if (envPromise) await prisma.tier.update({ where: { id: (await envPromise).tier.id }, data: { isActive: false } });
});

interface Dist {
  id: string;
  code: string;
  businessName: string;
  session: Session;
}
async function distributor(areaIds: string[], creator?: Session, status: 'ACTIVE' | 'DEACTIVATED' = 'ACTIVE'): Promise<Dist> {
  const e = await env();
  const businessName = `Agro ${uid()}`;
  const d = await ok('/distributors', { businessName, ownerName: 'Sunil More', mobile: mobile(), tierId: e.tier.id, areaIds }, creator);
  await prisma.distributorProfile.update({ where: { id: d.id }, data: { accountStatus: status, verificationStatus: 'APPROVED' } });
  const session = await createUser(null, { roleIds: [e.distributorRole.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/distributors/${d.id}/user`, { userId })).status).toBe(200);
  return { id: d.id, code: d.code as string, businessName, session };
}

/** Two Districts (Taluka → Village each) under the division; A covers X (created by ownAdmin), B covers Y. */
async function pair() {
  const e = await env();
  const s = uid();
  const loc = (body: Data) => ok('/locations', body);
  const distX = await loc({ parentId: e.division.id, level: 'DISTRICT', name: `ADistX ${s}` });
  const talX = await loc({ parentId: distX.id, level: 'TALUKA', name: `ATalX ${s}` });
  const vX = await loc({ parentId: talX.id, level: 'VILLAGE', name: `AVillX ${s}` });
  const distY = await loc({ parentId: e.division.id, level: 'DISTRICT', name: `ADistY ${s}` });
  const talY = await loc({ parentId: distY.id, level: 'TALUKA', name: `ATalY ${s}` });
  const vY = await loc({ parentId: talY.id, level: 'VILLAGE', name: `AVillY ${s}` });
  const A = await distributor([distX.id], e.ownAdmin.session);
  const B = await distributor([distY.id]);
  return { distX, talX, vX, distY, talY, vY, A, B };
}

/** A farmer of `d` in `villageId`, and a confirmed 1-pack sale by `d`. */
async function sell(d: Dist, villageId: string, prep?: (farmerId: string) => Promise<void>) {
  const e = await env();
  const f = await ok('/farmers', { firstName: 'Ganesh', lastName: `J${uid()}`, mobile: mobile(), villageId });
  // Selecting a Distributor outside its areas is refused by the farmer form; set it directly (as a moved farmer).
  await prisma.farmerProfile.update({ where: { id: f.id }, data: { distributorId: d.id } });
  if (prep) await prep(f.id);
  const r = await api()
    .post(`${P}/distributor/sales`)
    .set(bearer(d.session.token))
    .send({ farmerId: f.id, items: [{ productId: e.product.id, quantity: 1 }], expectedTotal: 100, payment: { mode: 'CASH' } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return {
    farmer: f,
    sale: r.body.data as { saleId: string; saleNo: string; areaResult: string; invoice: { invoiceId: string; billNo: string } },
  };
}
const alertsOf = (saleId: string) => prisma.areaAlert.findMany({ where: { saleId }, orderBy: { createdAt: 'asc' } });

describe('Area alerts: raised with the farmer sale', () => {
  it('outside area → OUTSIDE_AREA alert with "Area assigned to", admins (incl. OWN creator) alerted with the AREA_ALERT link', async () => {
    const e = await env();
    const p = await pair();
    // A deactivated Distributor over Y is not "assigned".
    const deact = await distributor([p.distY.id], undefined, 'DEACTIVATED');
    const within = await sell(p.A, p.vX.id);
    expect(within.sale.areaResult).toBe('WITHIN_AREA');
    expect(await alertsOf(within.sale.saleId)).toHaveLength(0);

    const out = await sell(p.A, p.vY.id);
    expect(out.sale.areaResult).toBe('OUTSIDE_AREA');
    const [alert, ...rest] = await alertsOf(out.sale.saleId);
    expect(rest).toHaveLength(0);
    expect(alert).toMatchObject({
      type: 'OUTSIDE_AREA',
      distributorId: p.A.id,
      reviewStatus: 'NEW',
      relatedSaleId: null,
      areaOwnerIds: [p.B.id],
    });
    expect(alert!.areaOwnerIds).not.toContain(deact.id);
    const sale = await prisma.farmerSale.findUniqueOrThrow({ where: { id: out.sale.saleId } });
    expect(alert!.saleAt.toISOString()).toBe(sale.confirmedAt.toISOString());

    const admin = await superAdmin();
    const link = { screen: 'AREA_ALERT', params: { alertId: alert!.id } };
    const mine = (await notes(admin.user.id, 'FARMER_SALE_AREA_ALERT_ADMIN')).filter((n) => n.message.includes(out.sale.invoice.billNo));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.deepLink).toEqual(link);
    expect(
      (await notes(e.ownAdmin.userId, 'FARMER_SALE_AREA_ALERT_ADMIN')).some((n) => (n.deepLink as Data).params.alertId === alert!.id),
    ).toBe(true);
    for (const u of [e.otherOwn.userId, e.listOnly.userId])
      expect((await notes(u, 'FARMER_SALE_AREA_ALERT_ADMIN')).some((n) => (n.deepLink as Data)?.params?.alertId === alert!.id)).toBe(false);
  });

  it('area not verified → AREA_NOT_VERIFIED alert without "Area assigned to"', async () => {
    const p = await pair();
    const nv = await sell(p.A, p.vY.id, async (farmerId) => {
      const s = uid();
      const village = await ok('/locations', { parentId: p.talY.id, level: 'VILLAGE', name: `AVillOff ${s}` });
      await prisma.farmerProfile.update({ where: { id: farmerId }, data: { villageId: village.id } });
      await prisma.location.update({ where: { id: village.id }, data: { isActive: false } });
    });
    expect(nv.sale.areaResult).toBe('AREA_NOT_VERIFIED');
    const alerts = await alertsOf(nv.sale.saleId);
    expect(alerts.map((a) => a.type)).toEqual(['AREA_NOT_VERIFIED']);
    expect(alerts[0]!.areaOwnerIds).toEqual([]);
  });

  it('cross-area: each sold in the other’s area within the window → one CROSS_AREA alert per pair, union recipients', async () => {
    const e = await env();
    const p = await pair();
    const a1 = await sell(p.A, p.vY.id);
    const a2 = await sell(p.A, p.vY.id);
    const b1 = await sell(p.B, p.vX.id);
    expect(b1.sale.areaResult).toBe('OUTSIDE_AREA');
    const alerts = await alertsOf(b1.sale.saleId);
    expect(alerts.map((a) => a.type).sort()).toEqual(['CROSS_AREA', 'OUTSIDE_AREA']);
    const cross = alerts.find((a) => a.type === 'CROSS_AREA')!;
    // One per B per new sale: the latest matching Outside Area sale of A.
    expect(cross).toMatchObject({
      distributorId: p.B.id,
      relatedSaleId: a2.sale.saleId,
      relatedDistributorId: p.A.id,
      areaOwnerIds: [p.A.id],
    });
    expect(await prisma.areaAlert.count({ where: { relatedSaleId: a1.sale.saleId } })).toBe(0);
    const admin = await superAdmin();
    const n = (await notes(admin.user.id, 'CROSS_AREA_SALE_ALERT_ADMIN')).find((x) => (x.deepLink as Data).params.alertId === cross.id);
    expect(n).toBeDefined();
    expect(n!.title).toBe(`Cross-area sales: ${p.B.businessName} and ${p.A.businessName}`);
    expect(n!.message).toBe(
      `${p.B.businessName} (${b1.sale.invoice.billNo}) and ${p.A.businessName} (${a2.sale.invoice.billNo}) sold in each other's areas.`,
    );
    // Union: A's creator (OWN) gets it although B was created by the Super Admin.
    expect(
      (await notes(e.ownAdmin.userId, 'CROSS_AREA_SALE_ALERT_ADMIN')).some((x) => (x.deepLink as Data).params.alertId === cross.id),
    ).toBe(true);
    expect(
      (await notes(e.otherOwn.userId, 'CROSS_AREA_SALE_ALERT_ADMIN')).some((x) => (x.deepLink as Data).params.alertId === cross.id),
    ).toBe(false);

    // Both sales must be Outside Area: a within-area sale of B never pairs.
    const bIn = await sell(p.B, p.vY.id);
    expect(await alertsOf(bIn.sale.saleId)).toHaveLength(0);
  });

  it('cross-area window: older Outside Area sales do not pair (Settings → areaAlerts.crossAreaWindowDays)', async () => {
    const p = await pair();
    const a = await sell(p.A, p.vY.id);
    await prisma.areaAlert.updateMany({ where: { saleId: a.sale.saleId }, data: { saleAt: new Date(Date.now() - 40 * 86_400_000) } });
    const b = await sell(p.B, p.vX.id);
    expect((await alertsOf(b.sale.saleId)).map((x) => x.type)).toEqual(['OUTSIDE_AREA']);
    await setting('areaAlerts.crossAreaWindowDays', 60);
    try {
      const b2 = await sell(p.B, p.vX.id);
      expect((await alertsOf(b2.sale.saleId)).map((x) => x.type).sort()).toEqual(['CROSS_AREA', 'OUTSIDE_AREA']);
    } finally {
      await setting('areaAlerts.crossAreaWindowDays', 30);
    }
  });

  it('migration backfill: one NEW alert per Outside Area / Area Not Verified sale, without owners', async () => {
    const p = await pair();
    const out = await sell(p.A, p.vY.id);
    await prisma.areaAlert.deleteMany({ where: { OR: [{ saleId: out.sale.saleId }, { relatedSaleId: out.sale.saleId }] } });
    const sql = readFileSync(join(__dirname, '../../prisma/migrations/20261210070000_sct_monitoring/migration.sql'), 'utf8');
    const insert = sql.slice(sql.indexOf('INSERT INTO "sct_area_alerts"'));
    const statement = insert.slice(0, insert.indexOf(';'));
    await prisma.$executeRawUnsafe(`${statement} AND s."id" = '${out.sale.saleId}'::uuid`);
    const [alert, ...rest] = await alertsOf(out.sale.saleId);
    expect(rest).toHaveLength(0);
    expect(alert).toMatchObject({ type: 'OUTSIDE_AREA', distributorId: p.A.id, areaOwnerIds: [], reviewStatus: 'NEW' });
    // Every non-within sale has its alert.
    const [row] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT COUNT(*)::int AS n FROM sct_farmer_sales s
       WHERE s.area_result <> 'WITHIN_AREA'
         AND NOT EXISTS (SELECT 1 FROM sct_area_alerts a WHERE a.sale_id = s.id AND a.type::text = s.area_result::text)`;
    expect(row?.n).toBe(0);
  });
});

describe('Area alerts: admin list, detail, review, export', () => {
  it('list filters, counts, detail with sales / invoice / linked alerts, OWN scope incl. the related Distributor', async () => {
    const e = await env();
    const p = await pair();
    const a = await sell(p.A, p.vY.id);
    const b = await sell(p.B, p.vX.id);
    const [aAlert] = await alertsOf(a.sale.saleId);
    const bAlerts = await alertsOf(b.sale.saleId);
    const cross = bAlerts.find((x) => x.type === 'CROSS_AREA')!;
    const bOut = bAlerts.find((x) => x.type === 'OUTSIDE_AREA')!;

    const list = await call('get', `/area-alerts?distributorId=${p.A.id}&limit=100`);
    expect(list.status).toBe(200);
    expect((list.body.data as Data[]).map((x) => x.id).sort()).toEqual([aAlert!.id, cross.id].sort());
    expect(list.body.meta).toMatchObject({ page: 1, total: 2 });
    const row = (list.body.data as Data[]).find((x) => x.id === aAlert!.id)!;
    expect(row).toMatchObject({
      type: 'OUTSIDE_AREA',
      reviewStatus: 'NEW',
      reviewedBy: null,
      relatedSale: null,
      areaAssignedTo: [{ id: p.B.id, code: p.B.code, businessName: p.B.businessName }],
      sale: {
        saleId: a.sale.saleId,
        saleNo: a.sale.saleNo,
        amount: 100,
        areaResult: 'OUTSIDE_AREA',
        distributor: { id: p.A.id, code: p.A.code, businessName: p.A.businessName, ownerName: 'Sunil More', tier: { id: e.tier.id } },
        farmer: { id: a.farmer.id, code: a.farmer.code },
        village: { id: p.vY.id, name: p.vY.name },
        invoice: { id: a.sale.invoice.invoiceId, billNo: a.sale.invoice.billNo, state: 'ACTIVE' },
      },
    });
    expect(row.sale.village.path).toContain(p.vY.name);
    const crossRow = (list.body.data as Data[]).find((x) => x.id === cross.id)!;
    expect(crossRow.relatedSale).toMatchObject({ saleId: a.sale.saleId, distributor: { id: p.A.id } });

    // Filters.
    const ids = async (q: string) => ((await get<Data[]>(`/area-alerts?limit=100&${q}`)) as Data[]).map((x) => x.id).sort();
    expect(await ids(`distributorId=${p.A.id}&type=CROSS_AREA`)).toEqual([cross.id]);
    expect(await ids(`distributorId=${p.B.id}&type=OUTSIDE_AREA,CROSS_AREA`)).toEqual([bOut.id, cross.id].sort());
    expect(await ids(`locationId=${p.distX.id}`)).toEqual([bOut.id, cross.id].sort());
    expect(await ids(`locationId=${p.vY.id}`)).toEqual([aAlert!.id, cross.id].sort());
    expect(await ids(`search=${a.sale.invoice.billNo}`)).toEqual([aAlert!.id, cross.id].sort());
    expect(await ids(`search=${a.sale.saleNo}&reviewStatus=REVIEWED`)).toEqual([]);
    expect((await ids(`tierId=${e.tier.id}&distributorId=${p.A.id}`)).length).toBe(2);
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    expect(await ids(`distributorId=${p.A.id}&from=${day}&to=${day}`)).toHaveLength(2);
    const bad = await call('get', '/area-alerts?from=2026-12-10&to=2026-12-01');
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
    expect((await call('get', '/area-alerts?type=NOPE')).status).toBe(422);

    // Counts.
    const counts = await get<Data>('/area-alerts/counts');
    expect(counts.new + counts.reviewed).toBe(
      counts.byType.OUTSIDE_AREA.total + counts.byType.AREA_NOT_VERIFIED.total + counts.byType.CROSS_AREA.total,
    );
    expect(counts.byType.CROSS_AREA.new).toBeGreaterThan(0);

    // Detail: linked alerts on the same sales.
    const detail = await get<Data>(`/area-alerts/${cross.id}`);
    expect((detail.linkedAlerts as Data[]).map((x) => x.id).sort()).toEqual([aAlert!.id, bOut.id].sort());
    expect((detail.linkedAlerts as Data[]).find((x) => x.id === aAlert!.id)).toMatchObject({ type: 'OUTSIDE_AREA', saleNo: a.sale.saleNo });
    const missing = await call('get', '/area-alerts/00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('Area alert not found.');

    // OWN: A was created by ownAdmin → A's alert and the Cross-Area alert (A related), never B's own alert.
    const own = e.ownAdmin.session;
    const ownIds = ((await get<Data[]>(`/area-alerts?limit=100&locationId=${p.distX.id}`, own)) as Data[]).map((x) => x.id);
    expect(ownIds).toEqual([cross.id]);
    expect((await call('get', `/area-alerts/${cross.id}`, undefined, own)).status).toBe(200);
    expect((await call('get', `/area-alerts/${bOut.id}`, undefined, own)).status).toBe(404);
    expect((await call('get', `/area-alerts/${aAlert!.id}`, undefined, e.otherOwn.session)).status).toBe(404);
    const ownCounts = await get<Data>('/area-alerts/counts', e.otherOwn.session);
    expect(ownCounts).toEqual({
      new: 0,
      reviewed: 0,
      byType: { OUTSIDE_AREA: { new: 0, total: 0 }, AREA_NOT_VERIFIED: { new: 0, total: 0 }, CROSS_AREA: { new: 0, total: 0 } },
    });

    // Permissions.
    expect((await call('get', '/area-alerts', undefined, await createUser({ 'invoices:list': 'ALL' }))).status).toBe(403);
    expect((await call('get', `/area-alerts/${cross.id}`, undefined, e.listOnly.session)).status).toBe(403);
    expect((await call('get', '/area-alerts/counts', undefined, e.listOnly.session)).status).toBe(200);
  });

  it('review: New ↔ Reviewed with remarks, stale 409, audit, OWN, the sale and invoice never change', async () => {
    const e = await env();
    const p = await pair();
    const a = await sell(p.A, p.vY.id);
    const [alert] = await alertsOf(a.sale.saleId);
    const saleBefore = await prisma.farmerSale.findUniqueOrThrow({ where: { id: a.sale.saleId } });
    const invBefore = await prisma.invoice.findUniqueOrThrow({ where: { id: a.sale.invoice.invoiceId } });
    const admin = await superAdmin();
    const path = `/area-alerts/${alert!.id}/review`;
    const before = await get<Data>(`/area-alerts/${alert!.id}`);

    const bad = await call('patch', path, { reviewStatus: 'DONE' });
    expect(bad.status).toBe(422);
    expect((await call('patch', path, { reviewStatus: 'REVIEWED', remarks: 'x'.repeat(501) })).status).toBe(422);

    const r1 = await call('patch', path, {
      reviewStatus: 'REVIEWED',
      remarks: '  Checked with both.  ',
      expectedUpdatedAt: before.updatedAt,
    });
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.data).toMatchObject({ reviewStatus: 'REVIEWED', remarks: 'Checked with both.', reviewedBy: { id: admin.user.id } });
    expect(r1.body.data.reviewedAt).not.toBeNull();
    const audits = () =>
      prisma.auditLog.findMany({ where: { entityId: alert!.id, action: 'AREA_ALERT_REVIEWED' }, orderBy: { createdAt: 'asc' } });
    expect(await audits()).toHaveLength(1);
    expect((await audits())[0]).toMatchObject({
      entityType: 'area_alert',
      oldValues: { reviewStatus: 'NEW', remarks: null },
      newValues: { reviewStatus: 'REVIEWED', remarks: 'Checked with both.' },
    });

    // Stale.
    const stale = await call('patch', path, { reviewStatus: 'NEW', expectedUpdatedAt: before.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This alert was changed by someone else. Reload it and try again.');
    // Nothing changed → 200, no audit.
    expect((await call('patch', path, { reviewStatus: 'REVIEWED' })).status).toBe(200);
    expect(await audits()).toHaveLength(1);
    // Back to New: reviewer cleared, remarks kept.
    const back = await call('patch', path, { reviewStatus: 'NEW' });
    expect(back.body.data).toMatchObject({ reviewStatus: 'NEW', remarks: 'Checked with both.', reviewedBy: null, reviewedAt: null });
    // '' clears the remarks.
    expect((await call('patch', path, { reviewStatus: 'NEW', remarks: '' })).body.data.remarks).toBeNull();
    expect(await audits()).toHaveLength(3);

    // The sale and invoice are untouched.
    expect(await prisma.farmerSale.findUniqueOrThrow({ where: { id: a.sale.saleId } })).toEqual(saleBefore);
    expect(await prisma.invoice.findUniqueOrThrow({ where: { id: a.sale.invoice.invoiceId } })).toEqual(invBefore);

    // OWN approve: the creator of A may review; the other OWN admin cannot see it (404); without approve → 403.
    expect((await call('patch', path, { reviewStatus: 'REVIEWED' }, e.ownAdmin.session)).status).toBe(200);
    const viewOnlyOwn = await adminUser({ 'area_alerts:view': 'OWN', 'area_alerts:approve': 'OWN' });
    expect((await call('patch', path, { reviewStatus: 'NEW' }, viewOnlyOwn.session)).status).toBe(404);
    const viewAllApproveOwn = await adminUser({ 'area_alerts:view': 'ALL', 'area_alerts:approve': 'OWN' });
    expect((await call('patch', path, { reviewStatus: 'NEW' }, viewAllApproveOwn.session)).status).toBe(403);
    expect((await call('patch', path, { reviewStatus: 'NEW' }, e.listOnly.session)).status).toBe(403);
  });

  it('export: csv / xlsx with the contract columns; OWN; needs area_alerts:export', async () => {
    const e = await env();
    const p = await pair();
    const a = await sell(p.A, p.vY.id);
    await sell(p.B, p.vX.id);
    const csv = await call('get', `/area-alerts/export?format=csv&distributorId=${p.A.id}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toMatch(/area-alerts-\d{8}\.csv/);
    const header = csv.text.replace(/^﻿/, '').split(/\r?\n/)[0];
    expect(header).toBe(
      'Alert type,Review status,Sale date (IST),"Distributor (code, name, tier)","Farmer (code, name)",Farmer village,Area assigned to,Sale no,Bill no,Amount,Related distributor,Related sale no,Related bill no,Related amount,Related sale date,Remarks,Reviewed by,Reviewed at',
    );
    expect(csv.text).toContain(a.sale.saleNo);
    expect(csv.text).toContain(p.B.code);
    const xlsx = await call('get', `/area-alerts/export?format=xlsx&distributorId=${p.A.id}`);
    expect(xlsx.status).toBe(200);
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect((await call('get', '/area-alerts/export?format=pdf')).status).toBe(422);
    expect((await call('get', '/area-alerts/export?format=csv', undefined, e.listOnly.session)).status).toBe(403);
    const own = await call('get', `/area-alerts/export?format=csv&locationId=${p.distX.id}`, undefined, e.ownAdmin.session);
    expect(own.status).toBe(200);
    expect(own.text.replace(/^﻿/, '').trim().split(/\r?\n/)).toHaveLength(2); // header + the Cross-Area alert
  });
});

describe('Distributor Location Map (DA12)', () => {
  it('locationId at division / district / taluka / village (areas in it or containing it), popup fields, 422 unknown', async () => {
    const e = await env();
    const p = await pair();
    await prisma.distributorProfile.update({ where: { id: p.A.id }, data: { latitude: 18.52, longitude: 73.85 } });
    await prisma.distributorProfile.update({ where: { id: p.B.id }, data: { latitude: 19.0, longitude: 74.0 } });
    await ok('/farmers', { firstName: 'Map', lastName: 'Farmer', mobile: mobile(), villageId: p.vX.id, distributorId: p.A.id });
    const markers = async (q: string) =>
      ((await get<Data>(`/distributors/map?tierId=${e.tier.id}&${q}`)).markers as Data[]).map((m) => m.id);
    expect(await markers(`locationId=${p.vX.id}`)).toEqual([p.A.id]);
    expect(await markers(`locationId=${p.talX.id}`)).toEqual([p.A.id]);
    expect(await markers(`locationId=${p.distY.id}`)).toEqual([p.B.id]);
    const inDivision = await markers(`locationId=${e.division.id}`);
    expect(inDivision).toEqual(expect.arrayContaining([p.A.id, p.B.id]));
    const state = await get<Data>(`/distributors/map?tierId=${e.tier.id}&locationId=${e.state.id}`);
    expect((state.markers as Data[]).map((m) => m.id)).toEqual(expect.arrayContaining([p.A.id, p.B.id]));

    const map = await get<Data>(`/distributors/map?tierId=${e.tier.id}&locationId=${p.vX.id}`);
    expect(map.markers[0]).toMatchObject({
      id: p.A.id,
      code: p.A.code,
      businessName: p.A.businessName,
      ownerName: 'Sunil More',
      verificationStatus: 'APPROVED',
      accountStatus: 'ACTIVE',
      latitude: 18.52,
      longitude: 73.85,
      tier: { id: e.tier.id },
      farmerCount: 1,
      areas: [{ id: p.distX.id, name: p.distX.name, level: 'DISTRICT' }],
    });
    expect(map.markers[0].mobile).toMatch(/^\d{10}$/);
    expect(map.withoutPin).toBe(0);

    const unknown = await call('get', '/distributors/map?locationId=00000000-0000-4000-8000-000000000000');
    expect(unknown.status).toBe(422);
    expect(unknown.body.error.details).toEqual([{ field: 'query.locationId', message: 'Choose a location.' }]);
    expect((await call('get', '/distributors/map?locationId=nope')).status).toBe(422);
    expect((await call('get', '/distributors/map', undefined, await createUser({ 'farmers:list': 'ALL' }))).status).toBe(403);
  });
});
