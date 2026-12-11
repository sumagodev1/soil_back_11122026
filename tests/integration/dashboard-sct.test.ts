import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUser, prisma, uid } from '../helpers/api';
import { call, get, mobile, ok } from '../helpers/meetings';
import {
  companyOrder,
  day,
  dist,
  farmerIn,
  officer,
  officerTasks,
  reportWorld,
  retire,
  upload,
  type Data,
  type ReportWorld,
} from '../helpers/reports';
import { adminUser } from '../helpers/tasks';

/**
 * Step 20: Dashboard views (DA01 / A01): Farmers, Distributors and Officers. Shape and default periods, period /
 * filter validation, widgets null without their section permission, OWN counts, exact counts on this file's data
 * (location / role filters), compliance %, unassigned reasons and trend buckets. One tier for the whole file.
 */
let w: ReportWorld;
let o1: Awaited<ReturnType<typeof officer>>;
beforeAll(async () => {
  w = await reportWorld('Db');
  o1 = await officer([w.district.id], { designationId: w.designation.id, login: false });
});
afterAll(async () => {
  if (w) await retire(w);
});

const dash = (view: string, query: Record<string, string> = {}, s?: Awaited<ReturnType<typeof adminUser>>['session']) =>
  call('get', `/dashboard/${view}?${new URLSearchParams(query).toString()}`, undefined, s);
const details = (res: { body: Data }) => res.body.error?.details as { field: string; message: string }[];
const monday = (d: string) => {
  const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
  return new Date(Date.parse(`${d}T00:00:00Z`) - ((dow + 6) % 7) * 86_400_000).toISOString().slice(0, 10);
};

describe('Dashboard views: shape, defaults and validation', () => {
  it('Super Admin: every widget present; default periods (month, Officers this week)', async () => {
    const f = await get<Data>('/dashboard/farmers');
    expect(f.period).toEqual({ from: `${day().slice(0, 8)}01`, to: day(), today: day() });
    for (const k of [
      'farmers',
      'registrations',
      'unassigned',
      'byDistrict',
      'pendingContent',
      'schedule',
      'lateRegistrations',
      'tickets',
      'visitRequests',
      'cropResults',
      'dealerEnquiries',
      'topFarmers',
    ])
      expect(f[k], k).not.toBeNull();
    expect(f.network.activeOfficers).toEqual(expect.any(Number));
    expect(f.filters).toEqual({ locationId: null });
    const d = await get<Data>('/dashboard/distributors');
    for (const k of [
      'network',
      'verification',
      'farmersLinked',
      'products',
      'orders',
      'farmerSales',
      'invoices',
      'payments',
      'tasks',
      'farmVisits',
      'visitRequests',
      'learning',
      'meetings',
      'queries',
      'areaAlerts',
    ])
      expect(d[k], k).not.toBeNull();
    expect(d.filters).toEqual({ tierId: null, locationId: null });
    const o = await get<Data>('/dashboard/officers');
    expect(o.period).toEqual({ from: monday(day()), to: day(), today: day() });
    for (const k of ['officers', 'tasksToday', 'taskReports', 'visits', 'criticalFarmers', 'distributors', 'weeklyReports', 'recognitions'])
      expect(o[k], k).not.toBeNull();
  });

  it('period and filter validation (422 query.*)', async () => {
    let res = await dash('farmers', { from: day(), to: day(-1) });
    expect(details(res)).toEqual([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
    res = await dash('officers', { from: '2025-01-01', to: '2026-01-02' });
    expect(details(res)).toEqual([{ field: 'query.to', message: 'Choose a period of at most 12 months.' }]);
    res = await dash('farmers', { locationId: '00000000-0000-4000-8000-000000000000' });
    expect(details(res)).toEqual([{ field: 'query.locationId', message: 'Choose a location.' }]);
    res = await dash('distributors', { tierId: '00000000-0000-4000-8000-000000000000' });
    expect(details(res)).toEqual([{ field: 'query.tierId', message: 'Choose a role.' }]);
    expect((await dash('farmers', { from: 'x' })).status).toBe(422);
  });

  it('dashboard:view is required; each widget is null without its section permission', async () => {
    const none = await adminUser({ 'farmers:list': 'ALL' });
    expect((await dash('farmers', {}, none.session)).status).toBe(403);
    const viewOnly = await adminUser({ 'dashboard:view': 'ALL' });
    const f = (await dash('farmers', {}, viewOnly.session)).body.data;
    expect(f.farmers).toBeNull();
    expect(f.schedule).toBeNull();
    expect(f.topFarmers).toBeNull();
    expect(f.network).toEqual({ activeOfficers: null, activeDistributors: null });
    const d = (await dash('distributors', {}, viewOnly.session)).body.data;
    expect(Object.entries(d).filter(([k, v]) => !['period', 'generatedAt', 'filters'].includes(k) && v !== null)).toEqual([]);
    const o = (await dash('officers', {}, viewOnly.session)).body.data;
    expect(o.officers).toBeNull();
    expect(o.recognitions).toBeNull();

    const some = await adminUser({ 'dashboard:view': 'ALL', 'farmers:list': 'ALL', 'orders:list': 'ALL', 'officers:list': 'ALL' });
    const f2 = (await dash('farmers', {}, some.session)).body.data;
    expect(f2.farmers).not.toBeNull();
    expect(f2.schedule).toBeNull();
    expect(f2.network.activeOfficers).toEqual(expect.any(Number));
    expect(f2.network.activeDistributors).toBeNull();
    const d2 = (await dash('distributors', {}, some.session)).body.data;
    expect(d2.orders).not.toBeNull();
    expect(d2.network).toBeNull();
    expect(d2.farmersLinked).toBeNull(); // needs distributors:list and farmers:list
  });
});

describe('Farmers view: exact counts for a location', () => {
  let farmers: Data[];
  beforeAll(async () => {
    farmers = [await farmerIn(w.village.id, { officerId: o1.id }), await farmerIn(w.village.id), await farmerIn(w.village.id)];
    await farmerIn(w.village2.id);
  });

  it('farmers, unassigned reasons, by district and the registration trend (day / month buckets)', async () => {
    const q = { from: day(-6), to: day(), locationId: w.district.id };
    const f = (await dash('farmers', q)).body.data;
    expect(f.filters).toEqual({ locationId: w.district.id });
    expect(f.farmers).toMatchObject({ total: 3, active: 3, inactive: 0, newInPeriod: 3 });
    expect(f.unassigned).toEqual({ total: 3, noOfficer: 2, noDistributor: 3 });
    expect(f.byDistrict).toEqual({ top: [{ district: { id: w.district.id, name: w.district.name }, count: 3 }], others: 0 });
    expect(f.registrations.bucket).toBe('day');
    expect(f.registrations.points).toHaveLength(7);
    expect(f.registrations.points.at(-1)).toEqual({ label: day(), count: 3 });
    const all = (await dash('farmers', { from: day(-100), to: day(), locationId: w.state.id })).body.data;
    expect(all.registrations.bucket).toBe('month');
    expect(all.registrations.points.at(-1)).toEqual({ label: day().slice(0, 7), count: 4 });
    expect(all.farmers.total).toBe(4);
    expect(all.byDistrict.top.map((r: Data) => [r.district.id, r.count])).toEqual([
      [w.district.id, 3],
      [w.district2.id, 1],
    ]);
    const past = (await dash('farmers', { from: day(-10), to: day(-1), locationId: w.district.id })).body.data;
    expect(past.farmers).toMatchObject({ total: 3, newInPeriod: 0 });
  });

  it('OWN: counts only farmers the caller created', async () => {
    const own = await adminUser({ 'dashboard:view': 'ALL', 'farmers:list': 'OWN' });
    expect((await dash('farmers', { locationId: w.district.id }, own.session)).body.data.farmers.total).toBe(0);
    await prisma.farmerProfile.update({ where: { id: farmers[2]!.id }, data: { createdById: own.userId } });
    const f = (await dash('farmers', { locationId: w.district.id }, own.session)).body.data;
    expect(f.farmers.total).toBe(1);
    expect(f.unassigned).toEqual({ total: 1, noOfficer: 1, noDistributor: 1 });
  });

  it('schedule: due / completed / missed / upcoming, compliance %, due and completed today', async () => {
    const s = uid();
    const crop = await ok('/crops', { name: `DbCrop ${s}` });
    const draft = await ok('/crop-schedules', { cropId: crop.id });
    for (const offset of [0, 15, 30, 50, 60, 75])
      await ok(`/crop-schedules/${draft.id}/activities`, {
        title: { en: `Step ${offset} ${s}` },
        instructions: { en: 'Follow these instructions carefully.' },
        dayOffset: offset,
      });
    expect((await call('post', `/crop-schedules/${draft.id}/publish`, {})).status).toBe(200);
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
    const fs = await createUser(null, { roleIds: [role.id] });
    const fUserId = (await prisma.user.findFirstOrThrow({ where: { email: fs.user.email } })).id;
    const f = await ok('/farmers', { firstName: 'Sched', lastName: `F${s}`, mobile: mobile(), villageId: w.village2.id });
    expect((await call('put', `/farmers/${f.id}/user`, { userId: fUserId })).status).toBe(200);
    const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
    const season = await ok('/masters/season', { name: `DbSeason ${s}` });
    const farm = await ok('/farmer/farms', { name: `Farm ${s}`, totalArea: 10, areaUnitId: acre.id }, fs);
    const photo = await upload('PLANTATION_PHOTO', fs);
    const pl = await ok<{ plantationId: string }>(
      '/farmer/plantations',
      { farmId: farm.id, cropId: crop.id, seasonId: season.id, plantationDate: day(-50), area: 1, photoFileKeys: [photo] },
      fs,
    );
    const q = { from: day(-60), to: day(), locationId: w.district2.id };
    let sch = (await dash('farmers', q)).body.data.schedule;
    expect(sch).toEqual({
      dueInPeriod: 4,
      completed: 0,
      completedLate: 0,
      missed: 3,
      upcoming: 1,
      compliancePercent: 0,
      dueToday: 1,
      completedToday: 0,
      missedToday: 3,
    });
    const today = await prisma.plantationActivity.findFirstOrThrow({ where: { plantationId: pl.plantationId, dayOffset: 50 } });
    await prisma.plantationActivity.update({ where: { id: today.id }, data: { status: 'COMPLETED', completedAt: new Date() } });
    sch = (await dash('farmers', q)).body.data.schedule;
    expect(sch).toMatchObject({
      dueInPeriod: 4,
      completed: 1,
      missed: 3,
      upcoming: 0,
      compliancePercent: 25,
      dueToday: 0,
      completedToday: 1,
    });
    const late = (await dash('farmers', q)).body.data.lateRegistrations;
    expect(late).toEqual({ open: 1, inPeriod: 1 });
  });
});

describe('Distributors view: role filter, orders and OWN', () => {
  it('network by role and status, verification, orders for the role', async () => {
    const a = await dist(w);
    await dist(w);
    await dist(w, { status: 'PENDING_ACTIVATION', verification: 'PENDING_VERIFICATION' });
    const order = await companyOrder(w, a, 2);
    const q = { tierId: w.tier.id, from: day(-1), to: day() };
    const d = (await dash('distributors', q)).body.data;
    expect(d.filters).toEqual({ tierId: w.tier.id, locationId: null });
    const totals = { total: 3, active: 2, pendingActivation: 1, suspended: 0, deactivated: 0 };
    expect(d.network.totals).toEqual(totals);
    expect(d.network.byTier.find((r: Data) => r.tier.id === w.tier.id)).toEqual({ tier: { id: w.tier.id, name: w.tier.name }, ...totals });
    expect(d.verification.pendingVerification).toBeGreaterThanOrEqual(1);
    expect(d.orders).toMatchObject({ count: 1, value: 240 });
    expect(d.orders.byStatus.SUBMITTED).toBe(1);
    expect(d.farmersLinked).toMatchObject({ totalFarmers: 0 });
    const byArea = (await dash('distributors', { ...q, locationId: w.district2.id })).body.data;
    expect(byArea.network.totals.total).toBe(0);
    expect(byArea.orders.count).toBe(0);
    const inVillage = (await dash('distributors', { ...q, locationId: w.village.id })).body.data;
    expect(inVillage.network.totals.total).toBe(3);
    expect(order.totalAmount).toBe(240);
  });

  it('OWN: Distributors the caller created', async () => {
    const own = await adminUser({ 'dashboard:view': 'ALL', 'distributors:list': 'OWN' });
    const q = { tierId: w.tier.id };
    expect((await dash('distributors', q, own.session)).body.data.network.totals.total).toBe(0);
    const mine = await dist(w);
    await prisma.distributorProfile.update({ where: { id: mine.id }, data: { createdById: own.userId } });
    const d = (await dash('distributors', q, own.session)).body.data;
    expect(d.network.totals).toEqual({ total: 1, active: 1, pendingActivation: 0, suspended: 0, deactivated: 0 });
    expect(d.orders).toBeNull();
  });
});

describe('Officers view: OWN counts, tasks today', () => {
  it('officers by status and position, tasks today; no scores', async () => {
    const own = await adminUser({ 'dashboard:view': 'ALL', 'officers:list': 'OWN', 'officer_tasks:list': 'OWN' });
    let o = (await dash('officers', {}, own.session)).body.data;
    expect(o.officers).toEqual({ total: 0, byStatus: { ACTIVE: 0, SUSPENDED: 0, DEACTIVATED: 0 }, byDesignation: [] });
    const mine = await officer([w.district.id], { designationId: w.designation.id, login: false });
    await prisma.officerProfile.update({ where: { id: mine.id }, data: { createdById: own.userId } });
    await officerTasks(w, [mine.id]);
    const r = await officerTasks(w, [mine.id]);
    await prisma.officerTask.update({ where: { id: r.taskIds[0]! }, data: { status: 'COMPLETED', completedAt: new Date() } });
    o = (await dash('officers', {}, own.session)).body.data;
    expect(o.officers).toEqual({
      total: 1,
      byStatus: { ACTIVE: 1, SUSPENDED: 0, DEACTIVATED: 0 },
      byDesignation: [{ designation: { id: w.designation.id, name: w.designation.name }, count: 1 }],
    });
    expect(o.tasksToday).toEqual({ pending: 1, inProgress: 0, completed: 1, completedLate: 0, overdue: 0 });
    expect(o.visits).toBeNull();
    expect(JSON.stringify(o)).not.toMatch(/score|rank/i);
  });
});
