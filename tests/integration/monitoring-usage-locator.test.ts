import { afterAll, describe, expect, it } from 'vitest';
import { createUser, prisma, uid, type Session } from '../helpers/api';
import { call, day, distributor, farmer, get, makeWorld, mobile, ok, setting, type TestFarmer } from '../helpers/meetings';
import { adminUser } from '../helpers/tasks';

/**
 * Step 19: app usage sessions (F12.6), Farmer Ranking (Admin §6.9), the farmer record's Usage tab and the Distributor
 * Locator (F9.1–F9.4). One tier for the whole file; each test builds its own locations so lists stay isolated.
 */
type Data = { [k: string]: any };

async function makeEnv() {
  const w = await makeWorld({ tier: true });
  const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const ownAdmin = await adminUser({
    'farmers:create': 'ALL',
    'farmers:view': 'OWN',
    'farmer_ranking:list': 'OWN',
    'farmer_ranking:export': 'OWN',
  });
  return { w, farmerRole, ownAdmin };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());
// The products test allows at most 50 active tiers: retire this file's tier when done.
afterAll(async () => {
  if (envPromise) await prisma.tier.update({ where: { id: (await envPromise).w.tier!.id }, data: { isActive: false } });
});

/** A Taluka with two villages under the world's District. */
async function area() {
  const e = await env();
  const s = uid();
  const taluka = await ok('/locations', { parentId: e.w.district.id, level: 'TALUKA', name: `UTal ${s}` });
  const v1 = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `UVillA ${s}` });
  const v2 = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `UVillB ${s}` });
  return { taluka, v1, v2 };
}
async function farmerBy(creator: Session, villageId: string): Promise<TestFarmer> {
  const e = await env();
  const lastName = `R${uid()}`;
  const f = await ok('/farmers', { firstName: 'Rama', lastName, mobile: mobile(), villageId }, creator);
  const session = await createUser(null, { roleIds: [e.farmerRole.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  return { id: f.id, code: f.code as string, name: `Rama ${lastName}`, userId, session };
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
/** A session starting `startMin` minutes ago lasting `durationSec`, with `fg` foreground seconds (default = duration). */
const session = (startMin: number, durationSec: number, fg = durationSec) => {
  const start = ago(startMin);
  return { startedAt: start.toISOString(), endedAt: new Date(start.getTime() + durationSec * 1000).toISOString(), foregroundSec: fg };
};
async function send(f: TestFarmer, sessions: Data[]) {
  const r = await call('post', '/farmer/usage/sessions', { sessions }, f.session!);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.data as { accepted: number; duplicates: number; rejected: number };
}
const fields = (r: { body: Data }) => r.body.error.details as { field: string; message: string }[];

describe('App usage sessions (F12.6)', () => {
  it('config, 422s, rejected items, duplicates, counted / capped with the settings at receipt', async () => {
    const e = await env();
    const f = await farmer(e.w.village.id);
    expect(await get('/farmer/usage/config', f.session!)).toEqual({
      newVisitGapMinutes: 30,
      minSessionSeconds: 10,
      sessionCapMinutes: 120,
    });
    expect((await call('get', '/farmer/usage/config')).status).toBe(403);

    const post = (body: Data) => call('post', '/farmer/usage/sessions', body, f.session!);
    for (const sessions of [[], Array.from({ length: 101 }, (_, i) => session(1000 + i, 60))]) {
      const r = await post({ sessions });
      expect(r.status).toBe(422);
      expect(fields(r)).toEqual([{ field: 'body.sessions', message: 'Send 1 to 100 sessions.' }]);
    }
    const backwards = await post({ sessions: [{ startedAt: ago(5).toISOString(), endedAt: ago(10).toISOString(), foregroundSec: 0 }] });
    expect(backwards.status).toBe(422);
    expect(fields(backwards)[0]!.field).toBe('body.sessions.0.endedAt');
    expect((await post({ sessions: [{ ...session(10, 60), foregroundSec: -1 }] })).status).toBe(422);
    expect((await post({ sessions: [{ ...session(10, 60), startedAt: 'yesterday' }] })).status).toBe(422);

    const s1 = session(400, 600); // counted (600 s)
    const s2 = session(300, 5); // under the minimum → stored, not counted
    const s3 = session(200, 9000); // capped at 120 min
    const s4 = session(50, 100, 150); // screen time within duration + 60 → stored as 100
    const future = {
      startedAt: new Date(Date.now() + 60_000).toISOString(),
      endedAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      foregroundSec: 60,
    };
    const old = session(91 * 24 * 60, 60);
    const tooMuch = session(40, 60, 121);
    expect(await send(f, [s1, s2, s3, s4, future, old, tooMuch])).toEqual({ accepted: 4, duplicates: 0, rejected: 3 });
    expect(await send(f, [s1, s2])).toEqual({ accepted: 0, duplicates: 2, rejected: 0 });
    const rows = await prisma.appUsageSession.findMany({ where: { farmerId: f.id }, orderBy: { startedAt: 'asc' } });
    expect(rows.map((r) => [r.foregroundSec, r.counted, r.countedSec])).toEqual([
      [600, true, 600],
      [5, false, 0],
      [9000, true, 7200],
      [100, true, 100],
    ]);

    // Settings apply at receipt; later changes never recompute.
    try {
      await setting('ranking.minSessionSeconds', 30);
      await setting('ranking.sessionCapMinutes', 5);
      expect(await get('/farmer/usage/config', f.session!)).toMatchObject({ minSessionSeconds: 30, sessionCapMinutes: 5 });
      expect(await send(f, [session(30, 20), session(20, 600)])).toEqual({ accepted: 2, duplicates: 0, rejected: 0 });
    } finally {
      await setting('ranking.minSessionSeconds', 10);
      await setting('ranking.sessionCapMinutes', 120);
    }
    const later = await prisma.appUsageSession.findMany({ where: { farmerId: f.id }, orderBy: { startedAt: 'asc' } });
    expect(later.slice(-2).map((r) => [r.foregroundSec, r.counted, r.countedSec])).toEqual([
      [20, false, 0],
      [600, true, 300],
    ]);
    expect(later[2]!.countedSec).toBe(7200);
  });
});

describe('Farmer Ranking (§6.9) and the Usage tab', () => {
  it('visits / time, shared ranks, ACTIVE live farmers only, filters, OWN, export', async () => {
    const e = await env();
    const a = await area();
    const f1 = await farmer(a.v1.id);
    const f2 = await farmer(a.v1.id);
    const f3 = await farmer(a.v2.id);
    const f4 = await farmer(a.v1.id); // deactivated
    const f5 = await farmer(a.v1.id); // no counted visit
    const own = await farmerBy(e.ownAdmin.session, a.v2.id);
    await send(f1, [session(300, 100), session(200, 100), session(100, 100)]);
    await send(f2, [session(300, 200), session(200, 200), session(100, 200)]);
    await send(f3, [session(300, 900)]);
    await send(f4, [session(500, 60), session(400, 60), session(300, 60), session(200, 60), session(100, 60)]);
    await send(f5, [session(100, 3)]);
    await send(own, [session(90, 30)]);
    await prisma.farmerProfile.update({ where: { id: f4.id }, data: { status: 'DEACTIVATED' } });
    const d = await distributor(e.w);
    await prisma.farmerProfile.update({ where: { id: f3.id }, data: { distributorId: d.id } });

    const list = await call('get', `/farmer-ranking?locationId=${a.taluka.id}`);
    expect(list.status).toBe(200);
    expect(list.body.meta).toMatchObject({ page: 1, limit: 20, total: 4 });
    const rows = list.body.data as Data[];
    expect(rows.map((r) => [r.farmer.id, r.rank, r.visits, r.totalTimeSec])).toEqual([
      [f2.id, 1, 3, 600],
      [f1.id, 1, 3, 300],
      [f3.id, 3, 1, 900],
      [own.id, 3, 1, 30],
    ]);
    expect(rows[0]).toMatchObject({
      avgTimeSec: 200,
      farmer: { code: f2.code, name: f2.name, photoKey: null },
      officer: null,
      distributor: null,
    });
    const last = await prisma.appUsageSession.aggregate({ where: { farmerId: f2.id }, _max: { endedAt: true } });
    expect(rows[0]!.lastActiveAt).toBe(last._max.endedAt!.toISOString());
    expect(rows[2]!.distributor).toMatchObject({ id: d.id, code: d.code });

    const byTime = (await get<Data[]>(`/farmer-ranking?by=time&locationId=${a.taluka.id}`)).map((r) => [r.farmer.id, r.rank]);
    expect(byTime).toEqual([
      [f3.id, 1],
      [f2.id, 2],
      [f1.id, 3],
      [own.id, 4],
    ]);
    // Filters on current values; pagination after ranking.
    expect((await get<Data[]>(`/farmer-ranking?locationId=${a.v2.id}`)).map((r) => [r.farmer.id, r.rank])).toEqual([
      [f3.id, 1],
      [own.id, 1],
    ]);
    expect((await get<Data[]>(`/farmer-ranking?distributorId=${d.id}`)).map((r) => r.farmer.id)).toEqual([f3.id]);
    expect(await get<Data[]>(`/farmer-ranking?officerId=00000000-0000-4000-8000-000000000000`)).toEqual([]);
    const page2 = await call('get', `/farmer-ranking?locationId=${a.taluka.id}&limit=2&page=2`);
    expect((page2.body.data as Data[]).map((r) => [r.farmer.id, r.rank])).toEqual([
      [f3.id, 3],
      [own.id, 3],
    ]);
    // OWN.
    expect((await get<Data[]>(`/farmer-ranking?locationId=${a.taluka.id}`, e.ownAdmin.session)).map((r) => [r.farmer.id, r.rank])).toEqual([
      [own.id, 1],
    ]);
    expect((await call('get', '/farmer-ranking', undefined, await createUser({ 'farmers:list': 'ALL' }))).status).toBe(403);
    expect((await call('get', '/farmer-ranking?by=money')).status).toBe(422);
    expect((await call('get', '/farmer-ranking?limit=101')).status).toBe(422);

    // Export.
    const csv = await call('get', `/farmer-ranking/export?format=csv&locationId=${a.taluka.id}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toMatch(/farmer-ranking-\d{8}\.csv/);
    const lines = csv.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'Rank,Farmer ID,Name,Mobile,Village,Taluka,District,Officer,Distributor,Visits,Total time (h m),Average per visit (m s),Last active (IST)',
    );
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain(f2.code);
    expect(lines[1]).toContain('0h 10m');
    expect(lines[1]).toContain('3m 20s');
    expect(lines[1]).toContain(a.taluka.name);
    expect((await call('get', '/farmer-ranking/export?format=xlsx')).headers['content-type']).toContain('spreadsheetml');
    expect(
      (await call('get', '/farmer-ranking/export?format=csv', undefined, await createUser({ 'farmer_ranking:list': 'ALL' }))).status,
    ).toBe(403);
    const ownCsv = await call('get', `/farmer-ranking/export?format=csv&locationId=${a.taluka.id}`, undefined, e.ownAdmin.session);
    expect(ownCsv.text.replace(/^﻿/, '').trim().split(/\r?\n/)).toHaveLength(2);
  });

  it('periods: today / last7 / last30 / thisMonth / custom (422 without a range) / all', async () => {
    const a = await area();
    const f = await farmer(a.v1.id);
    const starts = [2, 10 * 24 * 60, 40 * 24 * 60];
    await send(
      f,
      starts.map((m) => session(m, 60)),
    );
    const visits = async (q: string) => {
      const rows = await get<Data[]>(`/farmer-ranking?locationId=${a.v1.id}&${q}`);
      return rows.length ? rows[0]!.visits : 0;
    };
    expect(await visits('period=today')).toBe(1);
    expect(await visits('period=last7')).toBe(1);
    expect(await visits('')).toBe(2); // last30 (default)
    expect(await visits('period=all')).toBe(3);
    const monthStart = `${day(0).slice(0, 8)}01`;
    const inMonth = starts.filter((m) => new Date(ago(m).getTime() + 330 * 60_000).toISOString().slice(0, 10) >= monthStart).length;
    expect(await visits('period=thisMonth')).toBe(inMonth);
    expect(await visits(`period=custom&from=${day(-12)}&to=${day(-8)}`)).toBe(1);
    const missing = await call('get', '/farmer-ranking?period=custom&from=2026-12-01');
    expect(missing.status).toBe(422);
    expect(fields(missing)).toEqual([{ field: 'query.from', message: 'Choose a date range.' }]);
    const reversed = await call('get', `/farmer-ranking?period=custom&from=${day(0)}&to=${day(-1)}`);
    expect(fields(reversed)).toEqual([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
  });

  it('Usage tab: totals, rules, sessions, contact taps; permissions and OWN; deleted farmer → 404', async () => {
    const e = await env();
    const a = await area();
    const f = await farmerBy(e.ownAdmin.session, a.v1.id);
    await send(f, [session(40 * 24 * 60, 120), session(60, 300), session(30, 5)]);
    const d = await distributor(e.w);
    await prisma.distributorProfile.update({ where: { id: d.id }, data: { verificationStatus: 'APPROVED' } });
    expect((await call('post', `/farmer/distributors/${d.id}/contact-log`, { action: 'WHATSAPP' }, f.session!)).body.data).toEqual({
      logged: true,
    });

    const u = await get<Data>(`/farmers/${f.id}/usage`);
    expect(u.allTime).toMatchObject({ visits: 2, totalTimeSec: 420, avgTimeSec: 210 });
    const span = await prisma.appUsageSession.aggregate({ where: { farmerId: f.id }, _min: { startedAt: true }, _max: { endedAt: true } });
    expect(u.allTime.firstSessionAt).toBe(span._min.startedAt!.toISOString());
    expect(u.allTime.lastActiveAt).toBe(span._max.endedAt!.toISOString());
    expect(u.last30Days).toEqual({ visits: 1, totalTimeSec: 300, avgTimeSec: 300 });
    expect(u.rules).toEqual({ newVisitGapMinutes: 30, minSessionSeconds: 10, sessionCapMinutes: 120 });
    expect((u.sessions as Data[]).map((s) => [s.foregroundSec, s.counted, s.countedSec])).toEqual([
      [5, false, 0],
      [300, true, 300],
      [120, true, 120],
    ]);
    expect(u.contacts).toEqual([
      {
        id: expect.any(String),
        at: expect.any(String),
        action: 'WHATSAPP',
        distributor: { id: d.id, code: d.code, businessName: expect.any(String) },
      },
    ]);

    expect((await call('get', `/farmers/${f.id}/usage`, undefined, e.ownAdmin.session)).status).toBe(200);
    const other = await farmer(a.v1.id);
    expect((await call('get', `/farmers/${other.id}/usage`, undefined, e.ownAdmin.session)).status).toBe(403);
    expect((await call('get', `/farmers/${f.id}/usage`, undefined, await createUser({ 'farmers:view': 'ALL' }))).status).toBe(403);
    expect(
      (await call('get', `/farmers/${f.id}/usage`, undefined, await createUser({ 'farmers:view': 'ALL', 'farmer_ranking:list': 'OWN' })))
        .status,
    ).toBe(403);
    // Deactivated farmers keep their tab; deleted → 404.
    await prisma.farmerProfile.update({ where: { id: other.id }, data: { status: 'DEACTIVATED' } });
    expect((await call('get', `/farmers/${other.id}/usage`)).status).toBe(200);
    expect((await call('delete', `/farmers/${other.id}`)).status).toBe(200);
    expect((await call('get', `/farmers/${other.id}/usage`)).status).toBe(404);
  });
});

describe('Distributor Locator (F9.1–F9.4)', () => {
  /** District D (Talukas T1, T2 with villages) under the world's State; Distributors of the file's tier. */
  async function locatorWorld() {
    const e = await env();
    const s = uid();
    const loc = (body: Data) => ok('/locations', body);
    const D = await loc({ parentId: e.w.state.id, level: 'DISTRICT', name: `LDist ${s}` });
    const T1 = await loc({ parentId: D.id, level: 'TALUKA', name: `LTalA ${s}` });
    const V1 = await loc({ parentId: T1.id, level: 'VILLAGE', name: `LVillA ${s}` });
    const T2 = await loc({ parentId: D.id, level: 'TALUKA', name: `LTalB ${s}` });
    const V2 = await loc({ parentId: T2.id, level: 'VILLAGE', name: `LVillB ${s}` });
    const make = async (areaIds: string[], data: Data = {}) => {
      const businessName = `Krishi ${uid()}`;
      const ownerName = `Owner ${uid()}`;
      const r = await ok('/distributors', { businessName, ownerName, mobile: mobile(), tierId: e.w.tier!.id, areaIds });
      await prisma.distributorProfile.update({
        where: { id: r.id },
        data: { accountStatus: 'ACTIVE', verificationStatus: 'APPROVED', ...data },
      });
      return { id: r.id as string, code: r.code as string, businessName, ownerName };
    };
    return { D, T1, V1, T2, V2, make };
  }

  it('search: State + District required, Taluka under the District, listing rule, areas in / containing, shop village, distance sort', async () => {
    const e = await env();
    const L = await locatorWorld();
    const f = await farmer(e.w.village.id);
    // dist: covers D; tal: area = T1 only (inserted at taluka level); shop: areas elsewhere, shop in V2.
    const dist = await L.make([L.D.id], { latitude: 18.6, longitude: 73.9 });
    const tal = await L.make([e.w.district.id], { latitude: 18.5, longitude: 73.8 });
    await prisma.distributorArea.deleteMany({ where: { distributorId: tal.id } });
    await prisma.distributorArea.create({ data: { distributorId: tal.id, locationId: L.T1.id } });
    const shop = await L.make([e.w.district.id], { villageId: L.V2.id });
    const suspended = await L.make([L.D.id], { accountStatus: 'SUSPENDED' });
    const unverified = await L.make([L.D.id], { verificationStatus: 'PENDING_VERIFICATION' });
    const deleted = await L.make([L.D.id], { deletedAt: new Date() });

    const search = (q: string) => call('get', `/farmer/distributors?stateId=${e.w.state.id}&${q}`, undefined, f.session!);
    const ids = async (q: string) => {
      const r = await search(q);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return (r.body.data as Data[]).map((x) => x.id);
    };
    const inD = await ids(`districtId=${L.D.id}&limit=100`);
    expect(inD.sort()).toEqual([dist.id, tal.id, shop.id].sort());
    for (const x of [suspended, unverified, deleted]) expect(inD).not.toContain(x.id);
    expect((await ids(`districtId=${L.D.id}&talukaId=${L.T1.id}`)).sort()).toEqual([dist.id, tal.id].sort());
    expect((await ids(`districtId=${L.D.id}&talukaId=${L.T2.id}`)).sort()).toEqual([dist.id, shop.id].sort());
    // Name order without a location; distance order with one (no pin last).
    const byName = [dist, tal, shop].sort((x, y) => x.ownerName.localeCompare(y.ownerName)).map((x) => x.id);
    expect(await ids(`districtId=${L.D.id}`)).toEqual(byName);
    const near = await search(`districtId=${L.D.id}&lat=18.5&lng=73.8`);
    expect((near.body.data as Data[]).map((x) => x.id)).toEqual([tal.id, dist.id, shop.id]);
    expect(near.body.data[0]).toMatchObject({
      id: tal.id,
      name: tal.ownerName,
      firmName: tal.businessName,
      isVerified: true,
      distanceKm: 0,
      location: { latitude: 18.5, longitude: 73.8 },
    });
    expect(near.body.data[0].phone).toMatch(/^\+91\d{10}$/);
    expect(near.body.data[0].whatsapp).toBe(near.body.data[0].phone);
    expect(near.body.data[1].distanceKm).toBeGreaterThan(10);
    expect(near.body.data[2]).toMatchObject({ distanceKm: null, location: null, town: L.V2.name });
    const paged = await search(`districtId=${L.D.id}&lat=18.5&lng=73.8&limit=1&page=2`);
    expect(paged.body.meta).toMatchObject({ total: 3, page: 2 });
    expect((paged.body.data as Data[]).map((x) => x.id)).toEqual([dist.id]);

    // 422s.
    const none = await call('get', '/farmer/distributors', undefined, f.session!);
    expect(none.status).toBe(422);
    expect(fields(none)).toEqual(
      expect.arrayContaining([
        { field: 'query.stateId', message: 'Choose a State and District.' },
        { field: 'query.districtId', message: 'Choose a State and District.' },
      ]),
    );
    const otherState = await ok('/locations', { level: 'STATE', name: `LState ${uid()}` });
    const wrongState = await call('get', `/farmer/distributors?stateId=${otherState.id}&districtId=${L.D.id}`, undefined, f.session!);
    expect(fields(wrongState)).toEqual([{ field: 'query.districtId', message: 'Choose a State and District.' }]);
    expect(fields(await search(`districtId=${L.T1.id}`))).toEqual([{ field: 'query.districtId', message: 'Choose a State and District.' }]);
    const wrongTaluka = await search(`districtId=${L.D.id}&talukaId=${e.w.taluka.id}`);
    expect(fields(wrongTaluka)).toEqual([{ field: 'query.talukaId', message: 'Choose a taluka of the selected district.' }]);
    const half = await search(`districtId=${L.D.id}&lat=18.5`);
    expect(half.status).toBe(422);
    expect(fields(half)[0]!.field).toBe('query.lat');
    expect((await search(`districtId=${L.D.id}&lat=95&lng=73`)).status).toBe(422);
    expect((await call('get', `/farmer/distributors?stateId=${e.w.state.id}&districtId=${L.D.id}`)).status).toBe(403);
  });

  it('my distributor, details (address, talukas served), contact log; own Distributor always visible; 404s', async () => {
    const e = await env();
    const L = await locatorWorld();
    const f = await farmer(e.w.village.id);
    expect(await get('/farmer/distributors/my', f.session!)).toBeNull();
    const listed = await L.make([L.D.id], {
      addressLine: 'Shop 4, Market Yard',
      villageId: L.V1.id,
      pinCode: '411001',
      latitude: 18.5,
      longitude: 73.8,
    });
    await prisma.distributorArea.create({ data: { distributorId: listed.id, locationId: L.V2.id } });
    await prisma.distributorArea.create({ data: { distributorId: listed.id, locationId: L.T1.id } });
    const mine = await L.make([L.D.id], { accountStatus: 'SUSPENDED', verificationStatus: 'PENDING_VERIFICATION' });
    const hidden = await L.make([L.D.id], { accountStatus: 'SUSPENDED' });
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { distributorId: mine.id } });

    const my = await get<Data>('/farmer/distributors/my', f.session!);
    expect(my).toMatchObject({ id: mine.id, name: mine.ownerName, firmName: mine.businessName, town: null, isVerified: false });
    expect(my.phone).toMatch(/^\+91\d{10}$/);

    const d = await get<Data>(`/farmer/distributors/${listed.id}`, f.session!);
    expect(d).toMatchObject({
      id: listed.id,
      name: listed.ownerName,
      firmName: listed.businessName,
      workingHours: null,
      isVerified: true,
      location: { latitude: 18.5, longitude: 73.8 },
      talukasServed: [L.D.name as string, L.T1.name as string, L.T2.name as string].sort((x, y) => x.localeCompare(y)),
    });
    expect(d.address).toMatch(new RegExp(`^Shop 4, Market Yard, ${L.V1.name}, ${L.T1.name}, ${L.D.name} 411001$`));
    expect(d.whatsapp).toBe(d.phone);
    expect((await get<Data>(`/farmer/distributors/${mine.id}`, f.session!)).id).toBe(mine.id);
    const gone = await call('get', `/farmer/distributors/${hidden.id}`, undefined, f.session!);
    expect(gone.status).toBe(404);
    expect(gone.body.error.message).toBe('Distributor not found.');

    // Contact log.
    const log = (id: string, body: Data) => call('post', `/farmer/distributors/${id}/contact-log`, body, f.session!);
    expect((await log(listed.id, { action: 'CALL' })).body).toMatchObject({ data: { logged: true } });
    expect((await log(mine.id, { action: 'DIRECTIONS' })).status).toBe(200);
    const bad = await log(listed.id, { action: 'SMS' });
    expect(bad.status).toBe(422);
    expect(fields(bad)[0]!.field).toBe('body.action');
    expect((await log(hidden.id, { action: 'CALL' })).status).toBe(404);
    const logs = await prisma.distributorContactLog.findMany({ where: { farmerId: f.id }, orderBy: { at: 'asc' } });
    expect(logs.map((x) => [x.distributorId, x.action])).toEqual([
      [listed.id, 'CALL'],
      [mine.id, 'DIRECTIONS'],
    ]);
    // Nothing of this reaches the farmer's own responses.
    expect(JSON.stringify(await get('/farmer/distributors/my', f.session!))).not.toContain('DIRECTIONS');
    // A deleted own Distributor is no longer shown.
    await prisma.distributorProfile.update({ where: { id: mine.id }, data: { deletedAt: new Date() } });
    expect(await get('/farmer/distributors/my', f.session!)).toBeNull();
    expect((await call('get', `/farmer/distributors/${mine.id}`, undefined, f.session!)).status).toBe(404);
  });
});
