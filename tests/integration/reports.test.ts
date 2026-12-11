import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expireExports, processQueued, recoverStuck } from '../../src/modules/reports/reports.jobs';
import { api, bearer, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { call, get, mobile, ok } from '../helpers/meetings';
import {
  companyOrder,
  day,
  dist,
  farmerIn,
  farmerSale,
  fetchFile,
  officer,
  officerTasks,
  post,
  rawSetting,
  reportWorld,
  retire,
  upload,
  type Data,
  type Dist,
  type ReportWorld,
} from '../helpers/reports';
import { adminUser, notes } from '../helpers/tasks';

/**
 * Step 20: Reports & Downloads (Admin Panel §10.3, DA31, A17): report types filtered by section permissions, access
 * (report key + section keys, OWN), every type with default filters, exact rows for FARMERS / SCHEDULE_ACTIVITIES /
 * FARMER_SALES / ORDERS / OFFICER_TASKS, range rules per family, exports (immediate CSV / XLSX, background job,
 * limits, downloads, expiry) and the server-only REPORT_EXPORT upload purpose. One tier for the whole file.
 */
let w: ReportWorld;
let o1: Awaited<ReturnType<typeof officer>>;
let d1: Dist;
let farmers: Data[];
beforeAll(async () => {
  w = await reportWorld('Rp');
  o1 = await officer([w.district.id], { designationId: w.designation.id, login: false });
  d1 = await dist(w, { officerId: o1.id });
  farmers = [await farmerIn(w.village.id, { officerId: o1.id }), await farmerIn(w.village.id), await farmerIn(w.village.id)];
  await farmerIn(w.village2.id);
});
afterAll(async () => {
  await rawSetting('reports.backgroundAboveRows', null);
  await rawSetting('reports.maxExportRows', null);
  if (w) await retire(w);
});

const view = (type: string, query: Record<string, string>, s?: Session) =>
  call('get', `/reports/${type}?${new URLSearchParams(query).toString()}`, undefined, s);
const details = (res: { body: Data }) => res.body.error?.details as { field: string; message: string }[];

describe('Report types and access', () => {
  it('lists the 36 types for a Super Admin with their filters, columns and export flag', async () => {
    const farmer = await get<Data[]>('/reports/types?app=farmer');
    const distributor = await get<Data[]>('/reports/types?app=distributor');
    const officerTypes = await get<Data[]>('/reports/types?app=officer');
    expect([farmer.length, distributor.length, officerTypes.length]).toEqual([14, 12, 10]);
    expect(distributor.map((t) => t.type)).not.toContain('PAYMENTS');
    const farmersType = farmer.find((t) => t.type === 'FARMERS')!;
    expect(farmersType).toMatchObject({
      app: 'farmer',
      title: 'Farmers',
      sectionKeys: ['farmers:list'],
      date: { label: 'Registered on', required: false },
      maxRangeMonths: 12,
      formats: ['csv', 'xlsx'],
      canExport: true,
    });
    expect(farmersType.columns.map((c: Data) => c.label)).toEqual([
      'Farmer ID',
      'Name',
      'Mobile',
      'Village',
      'Taluka',
      'District',
      'Officer',
      'Distributor',
      'Source',
      'Status',
      'Registered on',
    ]);
    expect(officerTypes.find((t) => t.type === 'OFFICER_TASKS')).toMatchObject({ maxRangeMonths: null, date: { required: true } });
    expect(distributor.find((t) => t.type === 'FARMER_SALES')!.filters[0]).toMatchObject({
      key: 'groupBy',
      kind: 'select',
      required: true,
      defaultValue: 'none',
    });
    expect((await call('get', '/reports/types?app=nope')).status).toBe(422);
  });

  it('types are filtered by the section permissions; 403 without the report or a section key; 404 unknown type', async () => {
    const none = await adminUser({ 'reports_farmer:list': 'ALL' });
    expect(await get<Data[]>('/reports/types?app=farmer', none.session)).toEqual([]);
    const some = await adminUser({ 'reports_farmer:list': 'ALL', 'farmers:list': 'ALL' });
    const types = (await get<Data[]>('/reports/types?app=farmer', some.session)).map((t) => t.type);
    expect(types).toEqual(expect.arrayContaining(['FARMERS', 'FARMER_REGISTRATIONS']));
    expect(types).not.toContain('TICKETS');
    expect(types).not.toContain('DISTRIBUTOR_CONTACTS'); // also needs distributors:list
    expect((await get<Data[]>('/reports/types?app=farmer', some.session)).every((t) => t.canExport === false)).toBe(true);
    expect((await call('get', '/reports/types?app=distributor', undefined, some.session)).status).toBe(403);

    let res = await view('TICKETS', {}, some.session);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Missing permission: support_tickets:list');
    const sectionOnly = await adminUser({ 'farmers:list': 'ALL' });
    res = await view('FARMERS', {}, sectionOnly.session);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Missing permission: reports_farmer:list');
    res = await post('/reports/FARMERS/export', { format: 'csv', filters: {} }, some.session);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Missing permission: reports_farmer:export');
    res = await view('NOPE', {});
    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('Report not found.');
  });

  it('options need any reports list permission', async () => {
    const plain = await adminUser({ 'farmers:list': 'ALL' });
    expect((await call('get', '/reports/options', undefined, plain.session)).status).toBe(403);
    expect((await call('get', '/reports/lookup?kind=officer', undefined, plain.session)).status).toBe(403);
    const reader = await adminUser({ 'reports_officer:list': 'ALL' });
    const opts = await get<Data>('/reports/options', reader.session);
    expect(opts.tiers.some((t: Data) => t.id === w.tier.id && t.isActive)).toBe(true);
    expect(opts.designations.some((t: Data) => t.id === w.designation.id)).toBe(true);
    expect(opts.masters.task_priority.length).toBeGreaterThan(0);
    expect((await call('get', '/reports/lookup?kind=farmer', undefined, reader.session)).status).toBe(422);
  });

  it('lookup needs a usable report with that filter; the mobile match follows the section permission scope', async () => {
    const lookup = (kind: string, search: string, s: Session) =>
      call('get', `/reports/lookup?kind=${kind}&search=${encodeURIComponent(search)}`, undefined, s);
    const oRef = { id: o1.id, code: o1.code, name: o1.name, detail: w.designation.name };
    const dRef = { id: d1.id, code: d1.code, name: d1.businessName, detail: w.tier.name };
    const oMobile = (await prisma.officerProfile.findUniqueOrThrow({ where: { id: o1.id } })).mobile;
    const dMobile = (await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d1.id } })).mobile;

    // A report permission without any section permission: no report with an Officer / Distributor filter is usable.
    const bare = await adminUser({ 'reports_officer:list': 'ALL' });
    let res = await lookup('officer', o1.code, bare.session);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('No report you can use filters by Officer.');
    expect((await lookup('distributor', d1.code, bare.session)).status).toBe(403);

    // Officer reports (officer_tasks) + officers:list ALL: name / code / mobile; no Officer report filters by Distributor.
    const officerReader = await adminUser({ 'reports_officer:list': 'ALL', 'officer_tasks:list': 'ALL', 'officers:list': 'ALL' });
    expect(await get<Data[]>(`/reports/lookup?kind=officer&search=${o1.code}`, officerReader.session)).toEqual([oRef]);
    expect((await lookup('officer', oMobile, officerReader.session)).body.data).toEqual([oRef]);
    expect((await lookup('distributor', d1.code, officerReader.session)).status).toBe(403);

    // FARMERS (officer + distributor filters) with farmers:list OWN only: name / code match, never the mobile match.
    const farmerReader = await adminUser({ 'reports_farmer:list': 'ALL', 'farmers:list': 'OWN' });
    expect((await lookup('officer', o1.code, farmerReader.session)).body.data).toEqual([oRef]);
    expect((await lookup('distributor', d1.businessName, farmerReader.session)).body.data).toEqual([dRef]);
    res = await lookup('officer', oMobile, farmerReader.session);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect((await lookup('distributor', dMobile, farmerReader.session)).body.data).toEqual([]);

    // Section permission OWN: the mobile match covers only the profiles the caller created (o1 / d1 are not theirs).
    const ownSections = await adminUser({
      'reports_farmer:list': 'ALL',
      'farmers:list': 'ALL',
      'officers:list': 'OWN',
      'distributors:list': 'OWN',
    });
    expect((await lookup('officer', oMobile, ownSections.session)).body.data).toEqual([]);
    expect((await lookup('distributor', dMobile, ownSections.session)).body.data).toEqual([]);
    expect((await lookup('officer', o1.code, ownSections.session)).body.data).toEqual([oRef]);
    // A Super Admin matches by mobile.
    expect(await get<Data[]>(`/reports/lookup?kind=distributor&search=${dMobile}`)).toEqual([dRef]);
  });
});

describe('Every report type views with its default filters', () => {
  it('200 with columns, summary, rows and pagination meta', async () => {
    for (const app of ['farmer', 'distributor', 'officer']) {
      for (const t of await get<Data[]>(`/reports/types?app=${app}`)) {
        const q: Record<string, string> = t.date?.required ? { from: day(-30), to: day() } : {};
        const res = await view(t.type, q);
        expect(res.status, `${t.type} ${JSON.stringify(res.body)}`).toBe(200);
        expect(res.body.data).toMatchObject({ type: t.type, app, title: t.title });
        expect(res.body.data.columns.length).toBeGreaterThan(0);
        expect(Array.isArray(res.body.data.summary)).toBe(true);
        expect(Array.isArray(res.body.data.rows)).toBe(true);
        expect(res.body.meta).toMatchObject({ page: 1, limit: 20 });
      }
    }
  });
});

describe('Farmers report and filter / range rules', () => {
  it('exact rows and summary for a village; location, officer and status filters; pagination', async () => {
    const res = await view('FARMERS', { locationId: w.village.id });
    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.period).toEqual({ from: null, to: null });
    expect(data.rows.map((r: Data) => r.id).sort()).toEqual(farmers.map((f) => f.id).sort());
    const first = data.rows.find((r: Data) => r.id === farmers[0]!.id);
    expect(first).toMatchObject({
      code: farmers[0]!.code,
      village: w.village.name,
      taluka: w.taluka.name,
      district: w.district.name,
      officer: o1.name,
      distributor: null,
      source: 'MANUAL',
      status: 'ACTIVE',
      registeredOn: day(),
    });
    expect(data.summary).toEqual([
      { key: 'total', label: 'Total', value: 3, kind: 'number' },
      { key: 'active', label: 'Active', value: 3, kind: 'number' },
      { key: 'app', label: 'App', value: 0, kind: 'number' },
      { key: 'manual', label: 'Manual', value: 3, kind: 'number' },
    ]);
    expect((await view('FARMERS', { locationId: w.district.id })).body.data.rows).toHaveLength(3);
    expect((await view('FARMERS', { locationId: w.district2.id })).body.data.rows).toHaveLength(1);
    expect((await view('FARMERS', { locationId: w.state.id })).body.data.rows).toHaveLength(4);
    expect((await view('FARMERS', { locationId: w.village.id, officerId: o1.id })).body.data.rows).toHaveLength(1);
    expect((await view('FARMERS', { locationId: w.village.id, status: 'SUSPENDED,DEACTIVATED' })).body.data.rows).toHaveLength(0);
    expect((await view('FARMERS', { locationId: w.village.id, from: day(), to: day() })).body.data.rows).toHaveLength(3);
    expect((await view('FARMERS', { locationId: w.village.id, from: day(-10), to: day(-1) })).body.data.rows).toHaveLength(0);
    const paged = await view('FARMERS', { locationId: w.village.id, page: '2', limit: '2' });
    expect(paged.body.data.rows).toHaveLength(1);
    expect(paged.body.meta).toMatchObject({ page: 2, limit: 2, total: 3, totalPages: 2 });
    expect(paged.body.data.summary[0].value).toBe(3);
  });

  it('OWN scope: only farmers the caller created', async () => {
    const own = await adminUser({ 'reports_farmer:list': 'ALL', 'farmers:list': 'OWN' });
    expect((await view('FARMERS', { locationId: w.village.id }, own.session)).body.data.rows).toHaveLength(0);
    await prisma.farmerProfile.update({ where: { id: farmers[1]!.id }, data: { createdById: own.userId } });
    const rows = (await view('FARMERS', { locationId: w.village.id }, own.session)).body.data.rows;
    expect(rows.map((r: Data) => r.id)).toEqual([farmers[1]!.id]);
    // OWN on the report permission itself also limits the rows.
    const ownReport = await adminUser({ 'reports_farmer:list': 'OWN', 'farmers:list': 'ALL' });
    expect((await view('FARMERS', { locationId: w.village.id }, ownReport.session)).body.data.rows).toHaveLength(0);
  });

  it('filter validation and the date-range rules per family', async () => {
    let res = await view('FARMERS', {
      source: 'XYZ',
      status: 'ACTIVE,BAD',
      locationId: '00000000-0000-4000-8000-000000000000',
      officerId: 'x',
    });
    expect(res.status).toBe(422);
    expect(details(res)).toEqual(
      expect.arrayContaining([
        { field: 'query.source', message: 'Choose one of the options.' },
        { field: 'query.status', message: 'Choose one of the options.' },
        { field: 'query.locationId', message: 'Choose a location.' },
        { field: 'query.officerId', message: 'Invalid id' },
      ]),
    );
    res = await view('SCHEDULE_ACTIVITIES', {});
    expect(details(res)).toEqual([{ field: 'query.from', message: 'Choose a date range.' }]);
    res = await view('FARMERS', { from: day(), to: day(-1) });
    expect(details(res)).toEqual([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
    res = await view('FARMERS', { from: '2025-01-01', to: '2026-01-01' });
    expect(details(res)).toEqual([{ field: 'query.to', message: 'Date range cannot be more than 12 months.' }]);
    expect((await view('FARMERS', { from: '2025-01-01', to: '2025-12-31' })).status).toBe(200);
    res = await view('ORDERS', { from: '2025-01-01', to: '2026-01-01' });
    expect(details(res)).toEqual([{ field: 'query.to', message: 'Date range cannot be more than 12 months.' }]);
    expect((await view('OFFICER_TASKS', { from: '2023-01-01', to: day() })).status).toBe(200);
    expect((await view('FARMERS', { from: '2025-13-01' })).status).toBe(422);
    expect((await view('FARMERS', { limit: '101' })).status).toBe(422);
  });
});

describe('Schedule activities report', () => {
  it('detail rows, summary with compliance %, grouped by crop and officer', async () => {
    const s = uid();
    const crop = await ok('/crops', { name: `RCrop ${s}` });
    const draft = await ok('/crop-schedules', { cropId: crop.id });
    for (const offset of [0, 15, 30, 50, 60, 75])
      await ok(`/crop-schedules/${draft.id}/activities`, {
        title: { en: `Step ${offset} ${s}` },
        instructions: { en: 'Follow these instructions carefully.' },
        dayOffset: offset,
      });
    expect((await call('post', `/crop-schedules/${draft.id}/publish`, {})).status).toBe(200);
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    const { createUser } = await import('../helpers/api');
    const fs = await createUser(null, { roleIds: [role.id] });
    const fUserId = (await prisma.user.findFirstOrThrow({ where: { email: fs.user.email } })).id;
    const f = await ok('/farmers', { firstName: 'Sched', lastName: `F${s}`, mobile: mobile(), villageId: w.village2.id });
    expect((await call('put', `/farmers/${f.id}/user`, { userId: fUserId })).status).toBe(200);
    const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
    const season = await ok('/masters/season', { name: `RSeason ${s}` });
    const farm = await ok('/farmer/farms', { name: `Farm ${s}`, totalArea: 10, areaUnitId: acre.id }, fs);
    const photo = await upload('PLANTATION_PHOTO', fs);
    const pl = await ok<{ plantationId: string }>(
      '/farmer/plantations',
      { farmId: farm.id, cropId: crop.id, seasonId: season.id, plantationDate: day(-50), area: 1, photoFileKeys: [photo] },
      fs,
    );
    const acts = await prisma.plantationActivity.findMany({ where: { plantationId: pl.plantationId }, orderBy: { dayOffset: 'asc' } });
    const dueToday = acts.find((a) => a.dayOffset === 50)!;
    await prisma.plantationActivity.update({ where: { id: dueToday.id }, data: { status: 'COMPLETED', completedAt: new Date() } });

    const q = { from: day(-60), to: day(30), cropId: crop.id };
    const detail = (await view('SCHEDULE_ACTIVITIES', q)).body.data;
    expect(detail.rows.map((r: Data) => [r.dueDate, r.status])).toEqual([
      [day(-50), 'MISSED'],
      [day(-35), 'MISSED'],
      [day(-20), 'MISSED'],
      [day(), 'COMPLETED'],
      [day(10), 'UPCOMING'],
      [day(25), 'UPCOMING'],
    ]);
    expect(detail.rows[0]).toMatchObject({ farmerCode: f.code, crop: crop.name, plantationDate: day(-50), village: w.village2.name });
    expect(detail.summary).toEqual([
      { key: 'due', label: 'Due', value: 6, kind: 'number' },
      { key: 'completed', label: 'Completed', value: 1, kind: 'number' },
      { key: 'missed', label: 'Missed', value: 3, kind: 'number' },
      { key: 'compliance', label: 'Compliance %', value: 25, kind: 'percent' },
    ]);
    const byCrop = (await view('SCHEDULE_ACTIVITIES', { ...q, groupBy: 'crop' })).body.data;
    expect(byCrop.columns.map((c: Data) => c.key)).toEqual([
      'group',
      'due',
      'completed',
      'completedLate',
      'upcoming',
      'missed',
      'compliance',
    ]);
    expect(byCrop.rows).toEqual([
      { id: crop.id, group: crop.name, due: 6, completed: 1, completedLate: 0, upcoming: 2, missed: 3, compliance: 25 },
    ]);
    const byOfficer = (await view('SCHEDULE_ACTIVITIES', { ...q, groupBy: 'officer' })).body.data;
    expect(byOfficer.rows).toHaveLength(1);
    expect(byOfficer.rows[0]).toMatchObject({ due: 6, missed: 3 });
    expect((await view('SCHEDULE_ACTIVITIES', { ...q, status: 'MISSED' })).body.data.rows).toHaveLength(3);
    expect(details(await view('SCHEDULE_ACTIVITIES', { ...q, groupBy: 'farmer' }))).toEqual([
      { field: 'query.groupBy', message: 'Choose one of the options.' },
    ]);
  });
});

describe('Orders, sales and officer task reports', () => {
  let order: { orderId: string; orderNo: string };
  let sale: Awaited<ReturnType<typeof farmerSale>>;
  beforeAll(async () => {
    order = await companyOrder(w, d1, 2);
    sale = await farmerSale(w, d1, 2);
  });

  it('ORDERS: exact row and summary; filters; OWN = buyer or supplier created by the caller', async () => {
    const q = { from: day(-1), to: day(), distributorId: d1.id };
    const data = (await view('ORDERS', q)).body.data;
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]).toMatchObject({
      id: order.orderId,
      orderNo: order.orderNo,
      buyer: d1.businessName,
      buyerRole: w.tier.name,
      supplier: 'SCT Vedic',
      items: 1,
      amount: 240,
      status: 'SUBMITTED',
      processedAt: null,
    });
    expect(data.summary.slice(0, 3)).toEqual([
      { key: 'orders', label: 'Orders', value: 1, kind: 'number' },
      { key: 'value', label: 'Value', value: 240, kind: 'money' },
      { key: 'SUBMITTED', label: 'Submitted', value: 1, kind: 'number' },
    ]);
    expect((await view('ORDERS', { ...q, status: 'ACCEPTED' })).body.data.rows).toHaveLength(0);
    expect(
      (await view('ORDERS', { ...q, productId: w.product.id, tierId: w.tier.id, supplierType: 'COMPANY' })).body.data.rows,
    ).toHaveLength(1);
    expect(
      (await view('ORDERS', { from: day(-1), to: day(), locationId: w.district2.id, distributorId: d1.id })).body.data.rows,
    ).toHaveLength(0);
    const text = JSON.stringify(data);
    expect(text).not.toContain('55.55');

    const own = await adminUser({ 'reports_distributor:list': 'ALL', 'orders:list': 'OWN' });
    expect((await view('ORDERS', { from: day(-1), to: day() }, own.session)).body.data.rows).toHaveLength(0);
    const mine = await dist(w);
    await prisma.distributorProfile.update({ where: { id: mine.id }, data: { createdById: own.userId } });
    const mineOrder = await companyOrder(w, mine, 1);
    const rows = (await view('ORDERS', { from: day(-1), to: day() }, own.session)).body.data.rows;
    expect(rows.map((r: Data) => r.id)).toEqual([mineOrder.orderId]);
  });

  it('FARMER_SALES: per sale, per Distributor and per product', async () => {
    const q = { from: day(-1), to: day(), distributorId: d1.id };
    const none = (await view('FARMER_SALES', q)).body.data;
    expect(none.rows).toHaveLength(1);
    expect(none.rows[0]).toMatchObject({
      id: sale.sale.saleId,
      saleNo: sale.sale.saleNo,
      distributor: d1.businessName,
      role: w.tier.name,
      village: w.saleVillage.name,
      billNo: sale.sale.invoice.billNo,
      items: 1,
      amount: 400,
      area: 'WITHIN_AREA',
    });
    expect(none.summary).toEqual([
      { key: 'sales', label: 'Sales', value: 1, kind: 'number' },
      { key: 'amount', label: 'Amount', value: 400, kind: 'money' },
    ]);
    const byDist = (await view('FARMER_SALES', { ...q, groupBy: 'distributor' })).body.data;
    expect(byDist.rows).toEqual([{ id: d1.id, group: d1.businessName, role: w.tier.name, sales: 1, amount: 400 }]);
    const byProduct = (await view('FARMER_SALES', { ...q, groupBy: 'product' })).body.data;
    expect(byProduct.columns.map((c: Data) => c.label)).toEqual(['Product', 'Pack', 'Quantity', 'Amount']);
    expect(byProduct.rows).toHaveLength(1);
    expect(byProduct.rows[0]).toMatchObject({ product: w.product.name, quantity: 2, amount: 400 });
    expect((await view('FARMER_SALES', { ...q, areaResult: 'OUTSIDE_AREA' })).body.data.rows).toHaveLength(0);
  });

  it('OFFICER_TASKS: end and completion date-times in separate columns; status summary; OWN = officers you created', async () => {
    const o = await officer([w.district.id], { designationId: w.designation.id, login: false });
    const r = await officerTasks(w, [o.id]);
    const r2 = await officerTasks(w, [o.id]);
    const done = new Date();
    await prisma.officerTask.update({ where: { id: r.taskIds[0]! }, data: { status: 'COMPLETED', completedAt: done } });
    const q = { from: day(-1), to: day(3), officerId: o.id };
    const data = (await view('OFFICER_TASKS', q)).body.data;
    expect(data.columns.map((c: Data) => c.label)).toEqual([
      'Title',
      'Officer',
      'Position',
      'Source',
      'Priority',
      'Category',
      'Start',
      'End date-time',
      'Completion date-time',
      'Status',
    ]);
    expect(data.rows).toHaveLength(2);
    const completed = data.rows.find((x: Data) => x.id === r.taskIds[0]);
    const task = await prisma.officerTask.findUniqueOrThrow({ where: { id: r.taskIds[0]! } });
    expect(completed).toMatchObject({
      officer: o.name,
      position: w.designation.name,
      source: 'ADMIN_ASSIGNED',
      priority: w.priority.name,
      category: w.category.name,
      status: 'COMPLETED',
      endAt: task.endAt.toISOString(),
      completedAt: done.toISOString(),
    });
    expect(data.rows.find((x: Data) => x.id === r2.taskIds[0])).toMatchObject({ status: 'PENDING', completedAt: null });
    expect(data.summary.find((x: Data) => x.key === 'total').value).toBe(2);
    expect(data.summary.find((x: Data) => x.key === 'COMPLETED').value).toBe(1);
    expect(data.summary.find((x: Data) => x.key === 'PENDING').value).toBe(1);
    expect((await view('OFFICER_TASKS', { ...q, status: 'COMPLETED' })).body.data.rows).toHaveLength(1);
    expect((await view('OFFICER_TASKS', { ...q, designationId: w.designation.id, locationId: w.district.id })).body.data.rows).toHaveLength(
      2,
    );
    expect((await view('OFFICER_TASKS', { ...q, locationId: w.district2.id })).body.data.rows).toHaveLength(0);

    await prisma.officerTask.update({ where: { id: r2.taskIds[0]! }, data: { status: 'OVERDUE' } });
    const late = (await view('OVERDUE_LATE_TASKS', q)).body.data;
    expect(late.rows.map((x: Data) => x.id)).toEqual([r2.taskIds[0]]);
    expect(late.columns.at(-1)).toMatchObject({ key: 'delay', label: 'Delay (h)' });

    const own = await adminUser({ 'reports_officer:list': 'ALL', 'officer_tasks:list': 'OWN' });
    expect((await view('OFFICER_TASKS', q, own.session)).body.data.rows).toHaveLength(0);
    await prisma.officerProfile.update({ where: { id: o.id }, data: { createdById: own.userId } });
    expect((await view('OFFICER_TASKS', q, own.session)).body.data.rows).toHaveLength(2);
  });
});

describe('Exports', () => {
  let exporter: Awaited<ReturnType<typeof adminUser>>;
  beforeAll(async () => {
    exporter = await adminUser({ 'reports_farmer:list': 'ALL', 'reports_farmer:export': 'ALL', 'farmers:list': 'ALL' });
  });
  const exportAs = (s: Session, body: Data, type = 'FARMERS') => post(`/reports/${type}/export`, body, s);

  it('immediate CSV: READY with the file (BOM, labels, formatted cells), audited; download link; my downloads', async () => {
    const res = await exportAs(exporter.session, { format: 'csv', filters: { locationId: w.village.id } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const e = res.body.data;
    const today = day().replace(/-/g, '');
    expect(e).toMatchObject({
      app: 'farmer',
      type: 'FARMERS',
      title: 'Farmers',
      format: 'csv',
      status: 'READY',
      rowCount: 3,
      fileName: `farmers-${today}.csv`,
      error: null,
    });
    expect(e.filters).toEqual({ locationId: w.village.id });
    expect(e.expiresAt).not.toBeNull();
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'REPORT_EXPORTED', entityId: e.id } });
    expect(audit).toMatchObject({ actorId: exporter.userId, entityType: 'report_export' });
    expect(await notes(exporter.userId, 'REPORT_EXPORT_READY_ADMIN')).toHaveLength(0); // immediate: no bell

    const dl = await post(`/reports/exports/${e.id}/download`, {}, exporter.session);
    expect(dl.status).toBe(200);
    expect(dl.body.data.expiresInSec).toBe(300);
    const bytes = await fetchFile(dl.body.data.fileUrl);
    const text = bytes.toString('utf8');
    expect(text.charCodeAt(0)).toBe(0xfeff);
    const lines = text.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('Farmer ID,Name,Mobile,Village,Taluka,District,Officer,Distributor,Source,Status,Registered on');
    expect(lines).toHaveLength(4);
    const d = day();
    expect(
      lines.some(
        (l) =>
          l.includes(`${farmers[0]!.code},`) &&
          l.includes(',Manual,Active,') &&
          l.endsWith(`${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`),
      ),
    ).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'REPORT_EXPORT_DOWNLOADED', entityId: e.id } })).toBe(1);
    expect((await prisma.reportExport.findUniqueOrThrow({ where: { id: e.id } })).lastDownloadedAt).not.toBeNull();

    const mine = await call('get', '/reports/exports?app=farmer', undefined, exporter.session);
    expect(mine.status).toBe(200);
    expect(mine.body.data.map((x: Data) => x.id)).toContain(e.id);
    expect(mine.body.meta).toMatchObject({ page: 1, limit: 10 });
    expect((await get(`/reports/exports/${e.id}`, exporter.session)).id).toBe(e.id);
    // Only the requester: another user (even a Super Admin) does not see it.
    const other = await adminUser({ 'reports_farmer:export': 'ALL', 'farmers:list': 'ALL' });
    expect((await call('get', `/reports/exports/${e.id}`, undefined, other.session)).status).toBe(404);
    const otherDl = await post(`/reports/exports/${e.id}/download`, {}, other.session);
    expect(otherDl.status).toBe(404);
    expect(otherDl.body.error.message).toBe('Export not found.');
    expect((await call('get', '/reports/exports')).body.data.map((x: Data) => x.id)).not.toContain(e.id);
    expect((await call('get', '/reports/exports/not-a-uuid', undefined, exporter.session)).status).toBe(404);
    expect((await call('get', '/reports/exports', undefined, (await adminUser({ 'reports_farmer:list': 'ALL' })).session)).status).toBe(
      403,
    );
  });

  it('immediate XLSX: Report sheet (header, numbers, dates) and Summary sheet', async () => {
    const res = await exportAs(exporter.session, { format: 'xlsx', filters: { locationId: w.village.id, from: day(-1), to: day() } });
    expect(res.status).toBe(200);
    expect(res.body.data.fileName).toBe(`farmers-${day(-1).replace(/-/g, '')}-${day().replace(/-/g, '')}.xlsx`);
    const dl = await post(`/reports/exports/${res.body.data.id}/download`, {}, exporter.session);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await fetchFile(dl.body.data.fileUrl)) as never);
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Report', 'Summary']);
    const sheet = wb.getWorksheet('Report')!;
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual([
      'Farmer ID',
      'Name',
      'Mobile',
      'Village',
      'Taluka',
      'District',
      'Officer',
      'Distributor',
      'Source',
      'Status',
      'Registered on',
    ]);
    expect(sheet.rowCount).toBe(4);
    expect(sheet.getRow(2).getCell(11).value).toBeInstanceOf(Date);
    const summary = wb.getWorksheet('Summary')!;
    const pairs = Object.fromEntries(
      Array.from({ length: summary.rowCount }, (_, i) => summary.getRow(i + 1).values as unknown[]).map((v) => [v[1], v[2]]),
    );
    expect(pairs).toMatchObject({ Title: 'Farmers', Rows: 3, Total: 3, Manual: 3 });
    expect(String(pairs.Filters)).toContain(`Location: ${w.village.name}`);
  });

  it('nothing to export → 422; too many rows → 422; filter errors as body.filters.<key>; bad format', async () => {
    let res = await exportAs(exporter.session, { format: 'csv', filters: { locationId: w.emptyVillage.id } });
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('There is nothing to export for these filters.');
    await rawSetting('reports.maxExportRows', 2);
    res = await exportAs(exporter.session, { format: 'csv', filters: { locationId: w.village.id } });
    await rawSetting('reports.maxExportRows', null);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('Too many rows to export (3). Narrow the filters to 2 or fewer.');
    res = await exportAs(exporter.session, { format: 'csv', filters: { from: day(), to: day(-1) } });
    expect(details(res)).toEqual([{ field: 'body.filters.to', message: 'End date cannot be earlier than start date.' }]);
    res = await exportAs(exporter.session, { format: 'pdf', filters: {} });
    expect(details(res)).toEqual([{ field: 'body.format', message: 'Choose CSV or Excel.' }]);
  });

  it('background: QUEUED (202) → job → READY + bell with deep link; 3 in preparation → 409; not ready → 409', async () => {
    await rawSetting('reports.backgroundAboveRows', 1);
    const user = await adminUser({ 'reports_farmer:list': 'ALL', 'reports_farmer:export': 'ALL', 'farmers:list': 'ALL' });
    const res = await exportAs(user.session, { format: 'xlsx', filters: { locationId: w.village.id } });
    expect(res.status).toBe(202);
    expect(res.body.message).toBe('Your report is being prepared. You will be notified when it is ready.');
    expect(res.body.data).toMatchObject({ status: 'QUEUED', rowCount: null, fileName: null });
    const id = res.body.data.id as string;
    const notReady = await post(`/reports/exports/${id}/download`, {}, user.session);
    expect(notReady.status).toBe(409);
    expect(notReady.body.error.message).toBe('This file is not ready yet.');

    const done = await processQueued();
    expect(done.map((x) => x.id)).toContain(id);
    const e = await get(`/reports/exports/${id}`, user.session);
    expect(e).toMatchObject({ status: 'READY', rowCount: 3, format: 'xlsx' });
    const bell = await notes(user.userId, 'REPORT_EXPORT_READY_ADMIN');
    expect(bell).toHaveLength(1);
    expect(bell[0]!.title).toBe('Your report is ready');
    expect(bell[0]!.message).toBe(`Farmers (${e.fileName}) is ready to download.`);
    expect(bell[0]!.deepLink).toEqual({ screen: 'REPORT_EXPORT', params: { exportId: id, app: 'farmer' } });
    expect((await post(`/reports/exports/${id}/download`, {}, user.session)).status).toBe(200);

    for (let i = 0; i < 3; i++)
      expect((await exportAs(user.session, { format: 'csv', filters: { locationId: w.village.id } })).status).toBe(202);
    const full = await exportAs(user.session, { format: 'csv', filters: { locationId: w.village.id } });
    expect(full.status).toBe(409);
    expect(full.body.error.message).toBe('You already have 3 reports being prepared. Please wait until one is ready.');
    await processQueued();
    await processQueued();
    expect(await prisma.reportExport.count({ where: { requestedById: user.userId, status: { in: ['QUEUED', 'PROCESSING'] } } })).toBe(0);
    await rawSetting('reports.backgroundAboveRows', null);
  });

  it('the 3-in-preparation limit also holds for simultaneous requests', async () => {
    await rawSetting('reports.backgroundAboveRows', 1);
    const user = await adminUser({ 'reports_farmer:list': 'ALL', 'reports_farmer:export': 'ALL', 'farmers:list': 'ALL' });
    const body = { format: 'csv', filters: { locationId: w.village.id } };
    for (let i = 0; i < 2; i++) expect((await exportAs(user.session, body)).status).toBe(202);
    const both = await Promise.all([exportAs(user.session, body), exportAs(user.session, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    const pending = { requestedById: user.userId, status: { in: ['QUEUED' as const, 'PROCESSING' as const] } };
    expect(await prisma.reportExport.count({ where: pending })).toBe(3);
    for (let i = 0; i < 10 && (await prisma.reportExport.count({ where: pending })) > 0; i++) await processQueued();
    expect(await prisma.reportExport.count({ where: pending })).toBe(0);
    await rawSetting('reports.backgroundAboveRows', null);
  });

  it('background access re-check, stuck exports and the failure notification', async () => {
    await rawSetting('reports.backgroundAboveRows', 1);
    const user = await adminUser({ 'reports_farmer:list': 'ALL', 'reports_farmer:export': 'ALL', 'farmers:list': 'ALL' });
    const res = await exportAs(user.session, { format: 'csv', filters: { locationId: w.village.id } });
    expect(res.status).toBe(202);
    await prisma.user.update({ where: { id: user.userId }, data: { isActive: false } });
    await processQueued();
    const failed = await prisma.reportExport.findUniqueOrThrow({ where: { id: res.body.data.id } });
    expect(failed).toMatchObject({ status: 'FAILED', error: 'You no longer have access to this report.' });
    await prisma.user.update({ where: { id: user.userId }, data: { isActive: true } });
    await rawSetting('reports.backgroundAboveRows', null);

    const stuck = await prisma.reportExport.create({
      data: {
        requesterKind: 'ADMIN',
        requestedById: user.userId,
        reportApp: 'farmer',
        reportType: 'FARMERS',
        title: 'Farmers',
        format: 'CSV',
        filters: {},
        status: 'PROCESSING',
        attempts: 3,
        startedAt: new Date(Date.now() - 31 * 60_000),
      },
    });
    const again = await prisma.reportExport.create({
      data: {
        ...{
          requesterKind: 'ADMIN' as const,
          requestedById: user.userId,
          reportApp: 'farmer',
          reportType: 'FARMERS',
          title: 'Farmers',
          format: 'CSV' as const,
          filters: {},
        },
        status: 'PROCESSING',
        attempts: 1,
        startedAt: new Date(Date.now() - 31 * 60_000),
      },
    });
    await recoverStuck();
    expect(await prisma.reportExport.findUniqueOrThrow({ where: { id: stuck.id } })).toMatchObject({
      status: 'FAILED',
      error: 'The report could not be prepared. Please try again.',
    });
    expect((await prisma.reportExport.findUniqueOrThrow({ where: { id: again.id } })).status).toBe('QUEUED');
    const bell = await notes(user.userId, 'REPORT_EXPORT_FAILED_ADMIN');
    expect(bell.map((n) => n.message)).toContain('Farmers could not be prepared. Please try again.');
    expect(bell[0]!.deepLink).toEqual({ screen: 'REPORT_EXPORT', params: { exportId: stuck.id, app: 'farmer' } });
    await prisma.reportExport.update({ where: { id: again.id }, data: { status: 'FAILED', error: 'test', completedAt: new Date() } });
  });

  it('download re-checks the report and section permissions', async () => {
    const lost = await adminUser({ 'reports_farmer:export': 'ALL' });
    const e = await prisma.reportExport.create({
      data: {
        requesterKind: 'ADMIN',
        requestedById: lost.userId,
        reportApp: 'farmer',
        reportType: 'FARMERS',
        title: 'Farmers',
        format: 'CSV',
        filters: {},
        status: 'READY',
        rowCount: 1,
        fileKey: `reports/test/${uid()}.csv`,
        fileName: 'farmers.csv',
        sizeBytes: 10,
        completedAt: new Date(),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const res = await post(`/reports/exports/${e.id}/download`, {}, lost.session);
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Missing permission: farmers:list');
    await prisma.reportExport.update({ where: { id: e.id }, data: { status: 'EXPIRED', fileKey: null } });
  });

  it('expiry job: READY past expires_at → EXPIRED, file and StoredFile removed; download → 409', async () => {
    const res = await exportAs(exporter.session, { format: 'csv', filters: { locationId: w.village.id } });
    expect(res.status).toBe(200);
    const row = await prisma.reportExport.findUniqueOrThrow({ where: { id: res.body.data.id } });
    expect(await prisma.storedFile.count({ where: { key: row.fileKey! } })).toBe(1);
    const r = await expireExports(new Date(row.expiresAt!.getTime() + 1000));
    expect(r.expired).toBeGreaterThanOrEqual(1);
    expect(await prisma.reportExport.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: 'EXPIRED', fileKey: null });
    expect(await prisma.storedFile.count({ where: { key: row.fileKey! } })).toBe(0);
    const dl = await post(`/reports/exports/${row.id}/download`, {}, exporter.session);
    expect(dl.status).toBe(409);
    expect(dl.body.error.message).toBe('This file has expired. Prepare the report again.');
    const expired = await call('get', '/reports/exports?status=EXPIRED&app=farmer', undefined, exporter.session);
    expect(expired.body.data.every((x: Data) => x.status === 'EXPIRED')).toBe(true);
  });

  it('report files cannot be uploaded (server-only purpose)', async () => {
    const res = await api()
      .post(`${P}/uploads/presign`)
      .set(bearer((await superAdmin()).token))
      .send({ purpose: 'REPORT_EXPORT', fileName: 'a.csv', mimeType: 'text/csv', sizeBytes: 10 });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Files for Report export are created by the server.');
  });
});
