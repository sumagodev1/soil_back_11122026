import type { Prisma } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { once } from '../../src/jobs/dailyJobs';
import { afterCommitPushes, notify } from '../../src/modules/notifications/notifications.engine';
import { applyPendingSchedules } from '../../src/modules/schedules/schedules.engine';
import { markMissedActivities, runScheduleJobs, sendScheduleReminders } from '../../src/modules/schedules/schedules.jobs';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { capturePushes, device } from '../helpers/push';

/**
 * Step 14: the schedule engine (Farmer App farms, plantations, generated activities, completion, jobs),
 * Schedule Monitoring, the Missed & Late Registration queue, corrections and the farmer record tabs.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const mobile = () => `6${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
/** IST date `n` days from today (YYYY-MM-DD). */
const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);
/** An instant at HH:MM IST on the IST date `n` days from today. */
const istAt = (n: number, hhmm: string) => new Date(`${day(n)}T${hhmm}:00+05:30`);
/** YYYY-MM-DD as DD/MM/YYYY (texts people read). */
const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;

type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

async function call(method: Method, path: string, body?: unknown, s?: Session) {
  const token = (s ?? (await superAdmin())).token;
  const r = api()[method](`${P}${path}`).set(bearer(token));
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
async function upload(purpose: string, s?: Session) {
  const session = s ?? (await superAdmin());
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(session.token))
    .send({ purpose, fileName: 'p.png', mimeType: 'image/png', sizeBytes: PNG.length });
  expect(pre.status).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'image/png').send(PNG)).status).toBe(200);
  return pre.body.data.fileKey as string;
}
async function roleUser(code: 'FARMER' | 'OFFICER') {
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}
async function setting(key: string, value: unknown) {
  expect((await call('put', `/settings/${key}`, { value })).status).toBe(200);
}

// ── Shared fixtures (once per file; no tiers are created) ────────────────────
type Ctx = Awaited<ReturnType<typeof makeCtx>>;
async function makeCtx() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `SState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `SDistrict ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `STaluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `SVillage ${s}` });
  const otherDistrict = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `SOther ${s}` });
  const otherTaluka = await ok('/locations', { parentId: otherDistrict.id, level: 'TALUKA', name: `SOTaluka ${s}` });
  const farVillage = await ok('/locations', { parentId: otherTaluka.id, level: 'VILLAGE', name: `SFar ${s}` });
  const officer = await ok('/officers', {
    employeeId: `EMP-${uid()}`,
    photoKey: await upload('OFFICER_PHOTO'),
    dateOfBirth: '1988-02-02',
    address: 'Main Road, Pune 411001',
    firstName: 'Ravi',
    lastName: 'Patil',
    mobile: mobile(),
    districtIds: [district.id],
  });
  const officerUser = await roleUser('OFFICER');
  expect((await call('put', `/officers/${officer.id}/user`, { userId: officerUser.userId })).status).toBe(200);
  const season = await ok('/masters/season', { name: `Kharif ${s}` });
  const season2 = await ok('/masters/season', { name: `Rabi ${s}` });
  const irrigation = await ok('/masters/irrigation_source', { name: `Well ${s}` });
  const soil = await ok('/masters/soil_type', { name: `Black ${s}` });
  const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
  return { state, district, village, farVillage, officer, officerUser, season, season2, irrigation, soil, acre };
}
let ctxPromise: Promise<Ctx> | undefined;
const ctx = () => (ctxPromise ??= makeCtx());

const act = (dayOffset: number, extra: Record<string, unknown> = {}) => ({
  title: { en: `Task day ${dayOffset} ${uid()}`, mr: `काम ${dayOffset}` },
  instructions: { en: 'Follow these instructions carefully.' },
  dayOffset,
  ...extra,
});
/** A crop; with activities, a published schedule (version 1). */
async function scheduledCrop(acts: Record<string, unknown>[] | null) {
  const crop = await ok('/crops', { name: `Crop ${uid()}` });
  if (!acts) return { crop, scheduleId: null as string | null };
  const d = await ok('/crop-schedules', { cropId: crop.id });
  for (const a of acts) await ok(`/crop-schedules/${d.id}/activities`, a);
  expect((await call('post', `/crop-schedules/${d.id}/publish`, {})).status).toBe(200);
  return { crop, scheduleId: d.id as string | null };
}

/** A farmer profile (Officer by default) linked to a signed-in FARMER user. */
async function appFarmer(opts: { officerId?: string | null; creator?: Session; villageId?: string } = {}) {
  const c = await ctx();
  const u = await roleUser('FARMER');
  const officerId = opts.officerId === undefined ? c.officer.id : opts.officerId;
  const f = await ok(
    '/farmers',
    {
      firstName: 'Sita',
      lastName: `F${uid()}`,
      mobile: mobile(),
      villageId: opts.villageId ?? c.village.id,
      ...(officerId ? { officerId } : {}),
    },
    opts.creator,
  );
  expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: f.id, code: f.code as string, session: u.session, userId: u.userId };
}
type AppFarmer = Awaited<ReturnType<typeof appFarmer>>;

async function farm(s: Session, extra: Record<string, unknown> = {}) {
  const c = await ctx();
  return ok<Data & { name: string }>('/farmer/farms', { name: `Farm ${uid()}`, totalArea: 50, areaUnitId: c.acre.id, ...extra }, s);
}
async function plant(s: Session, body: Record<string, unknown>) {
  const c = await ctx();
  const photo = await upload('PLANTATION_PHOTO', s);
  return call('post', '/farmer/plantations', { seasonId: c.season.id, area: 1, photoFileKeys: [photo], ...body }, s);
}
async function planted(s: Session, body: Record<string, unknown>) {
  const res = await plant(s, body);
  if (res.status !== 201) throw new Error(`plant: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as {
    plantationId: string;
    scheduleAssigned: boolean;
    scheduleVersion: number | null;
    isLateRegistration: boolean;
    missedBeforeRegistration: number;
    dueToday: number;
    upcomingActivities: number;
  };
}
const rowsOf = (plantationId: string) =>
  prisma.plantationActivity.findMany({
    where: { plantationId },
    orderBy: [{ dayOffset: 'asc' }, { createdAt: 'asc' }],
    include: { scheduleActivity: true },
  });

afterAll(async () => {
  // Leave the settings as the other test files expect them.
  await setting('schedule.allowEarlyCompletion', false);
  await setting('schedule.allowLateSubmission', false);
  await setting('farms.maxPerFarmer', 0);
});

describe('Schedule engine: plantation registration and generation', () => {
  it('worked example: a plantation 50 days ago → missed before registration, due today, upcoming, late alert, notifications', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop([act(0), act(15, { completionWindow: 1 }), act(30), act(50), act(60), act(75)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-50), varietyText: 'Local' });
    expect(r).toMatchObject({
      scheduleAssigned: true,
      scheduleVersion: 1,
      isLateRegistration: true,
      missedBeforeRegistration: 3,
      dueToday: 1,
      upcomingActivities: 2,
    });
    const rows = await rowsOf(r.plantationId);
    expect(rows.map((x) => [x.dayOffset, x.status, x.missedBeforeRegistration])).toEqual([
      [0, 'MISSED', true],
      [15, 'MISSED', true],
      [30, 'MISSED', true],
      [50, 'PENDING', false],
      [60, 'PENDING', false],
      [75, 'PENDING', false],
    ]);
    expect(rows[1]!.windowEndDate.toISOString().slice(0, 10)).toBe(day(-34));
    expect(rows[0]!.missedOn?.toISOString().slice(0, 10)).toBe(day());
    const alert = await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: r.plantationId } });
    expect(alert).toMatchObject({ type: 'LATE_REGISTRATION', status: 'OPEN', missedCount: 3, farmerId: f.id });
    const officerNote = await prisma.notification.findFirstOrThrow({
      where: { userId: c.officerUser.userId, type: 'LATE_REGISTRATION_OFFICER' },
      orderBy: { createdAt: 'desc' },
    });
    expect(officerNote.deepLink).toEqual({ screen: 'FARMER_DETAILS', params: { farmerId: f.id } });
    expect(officerNote.message).toContain('3 activities');
    const farmerNote = await prisma.notification.findFirstOrThrow({ where: { userId: f.userId, type: 'SCHEDULE_CREATED' } });
    expect(farmerNote.deepLink).toEqual({ screen: 'PLANTATION_DETAILS', params: { plantationId: r.plantationId } });
    expect(farmerNote.message).toContain('6 activities');
    expect(await prisma.auditLog.count({ where: { action: 'PLANTATION_REGISTERED', entityId: r.plantationId } })).toBe(1);

    // The farmer's own views: statuses from today, no remarks / alerts.
    const schedule = await get<{ status: string; title: string }[]>('/farmer/schedule', f.session);
    expect(schedule.map((x) => x.status)).toEqual(['MISSED', 'MISSED', 'MISSED', 'DUE_TODAY', 'UPCOMING', 'UPCOMING']);
    expect(schedule[0]!.title).toMatch(/^Task day 0 /);
    expect(schedule[0]).not.toHaveProperty('remarkCount');
    const upcoming = await get<unknown[]>('/farmer/schedule?status=UPCOMING,DUE_TODAY', f.session);
    expect(upcoming).toHaveLength(3);
    const p = await get<Record<string, unknown>>(`/farmer/plantations/${r.plantationId}`, f.session);
    expect(p).toMatchObject({
      variety: 'Local',
      area: 1,
      areaUnit: 'Acre',
      schedule: { version: 1 },
      isLateRegistration: true,
      missedBeforeRegistration: 3,
      counts: { upcoming: 2, dueToday: 1, completed: 0, missed: 3 },
      compliancePercent: null,
    });
    expect(p.photoKeys).toHaveLength(1);
    const options = await get<{ crops: { id: string; hasSchedule: boolean }[]; seasons: { id: string }[] }>(
      '/farmer/plantation-options',
      f.session,
    );
    expect(options.crops.find((x) => x.id === crop.id)?.hasSchedule).toBe(true);
    expect(options.seasons.map((x) => x.id)).toContain(c.season.id);
  });

  it('only a FARMER linked to a live, active profile with login on may use the farmer app (403)', async () => {
    const admin = await createUser({ 'farmers:view': 'ALL' });
    expect((await call('get', '/farmer/farms', undefined, admin)).status).toBe(403);
    const lonely = await roleUser('FARMER');
    expect((await call('get', '/farmer/farms', undefined, lonely.session)).status).toBe(403);
    const f = await appFarmer();
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { status: 'SUSPENDED' } });
    expect((await call('get', '/farmer/schedule', undefined, f.session)).status).toBe(403);
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { status: 'ACTIVE', loginEnabled: false } });
    expect((await call('get', '/farmer/schedule', undefined, f.session)).status).toBe(403);
  });

  it('a crop without a schedule → NO_SCHEDULE alert; publishing one generates the schedule and closes the alert', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop(null);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-10) });
    expect(r).toMatchObject({
      scheduleAssigned: false,
      scheduleVersion: null,
      isLateRegistration: false,
      missedBeforeRegistration: 0,
      dueToday: 0,
      upcomingActivities: 0,
    });
    const noSchedule = await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: r.plantationId } });
    expect(noSchedule).toMatchObject({ type: 'NO_SCHEDULE', status: 'OPEN', missedCount: 0 });
    const options = await get<{ crops: { id: string; hasSchedule: boolean }[] }>('/farmer/plantation-options', f.session);
    expect(options.crops.find((x) => x.id === crop.id)?.hasSchedule).toBe(false);

    const d = await ok('/crop-schedules', { cropId: crop.id });
    for (const a of [act(0), act(5), act(20)]) await ok(`/crop-schedules/${d.id}/activities`, a);
    expect((await call('post', `/crop-schedules/${d.id}/publish`, {})).status).toBe(200);
    const rows = await rowsOf(r.plantationId);
    expect(rows.map((x) => [x.status, x.missedBeforeRegistration])).toEqual([
      ['MISSED', true],
      ['MISSED', true],
      ['PENDING', false],
    ]);
    expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: noSchedule.id } })).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Schedule published',
    });
    expect(
      await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: r.plantationId, type: 'LATE_REGISTRATION' } }),
    ).toMatchObject({
      status: 'OPEN',
      missedCount: 2,
    });
    expect(await prisma.plantation.findUniqueOrThrow({ where: { id: r.plantationId } })).toMatchObject({
      scheduleId: d.id,
      isLateRegistration: true,
      missedBeforeRegistration: 2,
    });
    expect(await prisma.notification.count({ where: { userId: f.userId, type: 'SCHEDULE_CREATED' } })).toBe(1);
    const applied = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PLANTATION_SCHEDULE_APPLIED', entityId: d.id } });
    expect(applied.newValues).toMatchObject({ attached: 1, generated: 3 });
    expect(c.season.id).toBeTruthy();
  });

  it('applyToExisting moves plantations: completed / missed rows stay, future pending rows regenerated by origin', async () => {
    const { crop, scheduleId: v1 } = await scheduledCrop([act(0), act(10), act(20), act(40), act(60)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-20) });
    const other = await appFarmer();
    const ofm = await farm(other.session);
    const r2 = await planted(other.session, { farmId: ofm.id, cropId: crop.id, plantationDate: day(-20) });
    const before = await rowsOf(r.plantationId);
    const due = before.find((x) => x.dayOffset === 20)!;
    expect((await call('post', `/farmer/schedule/activities/${due.id}/complete`, {}, f.session)).status).toBe(200);

    // v2: day 40 moves to 45, a new activity at 50, day 60 removed.
    const v2 = await ok<{ id: string; activities: { id: string; dayOffset: number; originId: string | null }[] }>('/crop-schedules', {
      cropId: crop.id,
    });
    const v1Acts = await prisma.scheduleActivity.findMany({ where: { scheduleId: v1! } });
    for (const a of v2.activities) expect(v1Acts.map((x) => x.id)).toContain(a.originId);
    const d40 = v2.activities.find((a) => a.dayOffset === 40)!;
    const d60 = v2.activities.find((a) => a.dayOffset === 60)!;
    expect((await call('put', `/crop-schedules/${v2.id}/activities/${d40.id}`, { dayOffset: 45 })).status).toBe(200);
    expect((await call('delete', `/crop-schedules/${v2.id}/activities/${d60.id}`)).status).toBe(200);
    await ok(`/crop-schedules/${v2.id}/activities`, act(50));
    expect((await call('post', `/crop-schedules/${v2.id}/publish`, { applyToExisting: true })).status).toBe(200);

    const all = await rowsOf(r.plantationId);
    // The replaced PENDING rows (days 40 and 60 of v1) are superseded, not deleted.
    expect(all.filter((x) => x.supersededAt).map((x) => [x.dayOffset, x.status, x.scheduleActivity.scheduleId === v1])).toEqual([
      [40, 'PENDING', true],
      [60, 'PENDING', true],
    ]);
    const after = all.filter((x) => !x.supersededAt);
    expect(after.map((x) => [x.dayOffset, x.status, x.scheduleActivity.scheduleId === v2.id])).toEqual([
      [0, 'MISSED', false],
      [10, 'MISSED', false],
      [20, 'COMPLETED', false],
      [45, 'PENDING', true],
      [50, 'PENDING', true],
    ]);
    expect(
      after
        .find((x) => x.dayOffset === 45)!
        .dueDate.toISOString()
        .slice(0, 10),
    ).toBe(day(25));
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: r.plantationId } })).scheduleId).toBe(v2.id);
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: r2.plantationId } })).scheduleId).toBe(v2.id);
    expect(await prisma.notification.count({ where: { userId: f.userId, type: 'SCHEDULE_UPDATED' } })).toBe(1);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PLANTATION_SCHEDULE_APPLIED', entityId: v2.id } });
    expect(log.newValues).toMatchObject({ moved: 2 });

    // applyToExisting false leaves them on v2.
    const v3 = await ok<{ id: string }>('/crop-schedules', { cropId: crop.id });
    await ok(`/crop-schedules/${v3.id}/activities`, act(70));
    expect((await call('post', `/crop-schedules/${v3.id}/publish`, { applyToExisting: false })).status).toBe(200);
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: r.plantationId } })).scheduleId).toBe(v2.id);
  });
});

describe('Farmer app: farm and plantation rules', () => {
  it('farms: validation, max per farmer, duplicate names, delete blocked by plantations', async () => {
    const c = await ctx();
    const f = await appFarmer();
    expect((await call('post', '/farmer/farms', { name: 'A', totalArea: 1, areaUnitId: c.acre.id }, f.session)).status).toBe(422);
    expect(
      (await call('post', '/farmer/farms', { name: 'Gps', totalArea: 1, areaUnitId: c.acre.id, latitude: 18.5 }, f.session)).status,
    ).toBe(422);
    expect((await call('post', '/farmer/farms', { name: 'Big', totalArea: 10000, areaUnitId: c.acre.id }, f.session)).status).toBe(422);
    expect((await call('post', '/farmer/farms', { name: 'Dec', totalArea: 1.234, areaUnitId: c.acre.id }, f.session)).status).toBe(422);
    const bad = await call('post', '/farmer/farms', { name: 'Soil', totalArea: 1, areaUnitId: c.season.id }, f.session);
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0].field).toBe('body.areaUnitId');

    const a = await farm(f.session, {
      name: 'North Field',
      latitude: 18.52,
      longitude: 73.85,
      irrigationSourceId: c.irrigation.id,
      soilTypeId: c.soil.id,
      totalArea: 2.5,
    });
    expect(a).toMatchObject({
      name: 'North Field',
      village: { id: c.village.id },
      latitude: 18.52,
      totalArea: 2.5,
      areaUnit: 'Acre',
      irrigationSource: c.irrigation.name,
      soilType: c.soil.name,
      plantations: [],
    });
    expect((await call('post', '/farmer/farms', { name: 'north field', totalArea: 1, areaUnitId: c.acre.id }, f.session)).status).toBe(409);
    await setting('farms.maxPerFarmer', 2);
    const b = await farm(f.session, { name: 'South Field' });
    const third = await call('post', '/farmer/farms', { name: 'East Field', totalArea: 1, areaUnitId: c.acre.id }, f.session);
    expect(third.status).toBe(422);
    expect(third.body.error.details[0]).toMatchObject({ field: 'body', message: 'You can add up to 2 farms' });
    // 0 = no limit (SCT Q108, the default).
    await setting('farms.maxPerFarmer', 0);
    const unlimited = await call('post', '/farmer/farms', { name: 'East Field', totalArea: 1, areaUnitId: c.acre.id }, f.session);
    expect(unlimited.status, JSON.stringify(unlimited.body)).toBe(201);
    expect((await call('put', `/farmer/farms/${b.id}`, { name: 'NORTH FIELD' }, f.session)).status).toBe(409);
    const upd = await call('put', `/farmer/farms/${b.id}`, { totalArea: 4 }, f.session);
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.data.totalArea).toBe(4);

    const { crop } = await scheduledCrop([act(0), act(30)]);
    await planted(f.session, { farmId: a.id, cropId: crop.id, plantationDate: day(), area: 2 });
    expect((await call('put', `/farmer/farms/${a.id}`, { totalArea: 1 }, f.session)).status).toBe(422);
    expect((await call('delete', `/farmer/farms/${a.id}`, undefined, f.session)).status).toBe(409);
    const delFarm = await call('delete', `/farmer/farms/${b.id}`, undefined, f.session);
    expect(delFarm.status).toBe(200);
    expect(delFarm.body.data).toEqual({ farmId: b.id });
    // A deleted farm's name is free again; another farmer's farm is not found.
    await farm(f.session, { name: 'South Field' });
    const someone = await appFarmer();
    expect((await call('delete', `/farmer/farms/${a.id}`, undefined, someone.session)).status).toBe(404);
    const farms = await get<{ name: string; plantations: unknown[] }[]>('/farmer/farms', f.session);
    expect(farms.map((x) => x.name)).toEqual(['North Field', 'East Field', 'South Field']);
    expect(farms[0]!.plantations).toHaveLength(1);
  });

  it('plantations: area vs farm, date limits, duplicate, photos 1–3, harvest, delete blocked once completed', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const fm = await farm(f.session, { totalArea: 5 });
    const { crop } = await scheduledCrop([act(0), act(40)]);
    const variety = await ok<{ varieties: { id: string }[] }>(`/crops/${crop.id}/varieties`, { name: `Var ${uid()}` });
    const varietyId = variety.varieties[0]!.id;

    const first = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(), area: 3, varietyId });
    const over = await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(), area: 2.5, seasonId: c.season2.id });
    expect(over.status).toBe(422);
    expect(over.body.error.details[0]).toMatchObject({ field: 'body.area', message: 'Plantation area exceeds available farm area' });
    const dup = await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-1), area: 1, varietyId });
    expect(dup.status).toBe(409);
    // Another season (or variety) is fine.
    await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(), area: 1, seasonId: c.season2.id });

    const future = await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(31), area: 0.5, varietyText: 'X' });
    expect(future.body.error.details[0].field).toBe('body.plantationDate');
    const old = await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-41), area: 0.5, varietyText: 'X' });
    expect(old.status).toBe(422);
    expect((await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(30), area: 0.5, varietyText: 'Y' })).status).toBe(
      201,
    );
    const both = await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(), area: 0.1, varietyId, varietyText: 'Z' });
    expect(both.status).toBe(422);
    const noPhoto = await call(
      'post',
      '/farmer/plantations',
      { farmId: fm.id, cropId: crop.id, seasonId: c.season.id, plantationDate: day(), area: 0.1, varietyText: 'P', photoFileKeys: [] },
      f.session,
    );
    expect(noPhoto.body.error.details[0].field).toBe('body.photoFileKeys');
    const four = await Promise.all([1, 2, 3, 4].map(() => upload('PLANTATION_PHOTO', f.session)));
    const tooMany = await call(
      'post',
      '/farmer/plantations',
      { farmId: fm.id, cropId: crop.id, seasonId: c.season.id, plantationDate: day(), area: 0.1, varietyText: 'P', photoFileKeys: four },
      f.session,
    );
    expect(tooMany.status).toBe(422);
    const someoneElses = await appFarmer();
    expect((await plant(someoneElses.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() })).status).toBe(422);

    // Complete the due-today activity → delete refused; harvest works once.
    const rows = await rowsOf(first.plantationId);
    expect((await call('post', `/farmer/schedule/activities/${rows[0]!.id}/complete`, {}, f.session)).status).toBe(200);
    const del = await call('delete', `/farmer/plantations/${first.plantationId}`, undefined, f.session);
    expect(del.status).toBe(409);
    expect(del.body.error.message).toBe('This plantation has schedule records. Please contact your Officer.');
    const h = await call('patch', `/farmer/plantations/${first.plantationId}/harvest`, undefined, f.session);
    expect(h.body.data).toMatchObject({ status: 'HARVESTED' });
    expect(h.body.data.harvestedAt).toBeTruthy();
    expect((await call('patch', `/farmer/plantations/${first.plantationId}/harvest`, undefined, f.session)).status).toBe(409);
    expect((await call('post', `/farmer/schedule/activities/${rows[1]!.id}/complete`, {}, f.session)).status).toBe(409);
    expect((await get<unknown[]>('/farmer/plantations?status=HARVESTED', f.session)).length).toBe(1);

    // A plantation without completions is soft deleted and its open alerts close.
    const late = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-5), area: 0.5, varietyText: 'Late' });
    expect(late.isLateRegistration).toBe(true);
    const delPlantation = await call('delete', `/farmer/plantations/${late.plantationId}`, undefined, f.session);
    expect(delPlantation.status).toBe(200);
    expect(delPlantation.body.data).toEqual({ plantationId: late.plantationId });
    expect(await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: late.plantationId } })).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Plantation deleted',
    });
    expect((await call('get', `/farmer/plantations/${late.plantationId}`, undefined, f.session)).status).toBe(404);
  });
});

/** The completion flow's farmer, reused by the summary and file access tests. */
let done: { f: AppFarmer; plantationId: string; proofKey: string; onTimeId: string } | undefined;

describe('Farmer app: completing activities', () => {
  it('early (409 / allowed by setting), window ended (409 / late allowed), form validation, photos, double completion', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop([
      act(0),
      act(1, {
        photoRequired: true,
        formFields: [
          { label: { en: 'Quantity (L)', mr: 'प्रमाण' }, type: 'NUMBER', required: true },
          {
            label: { en: 'Method' },
            type: 'DROPDOWN',
            options: [
              { value: 'spray', label: 'Spray' },
              { value: 'drip', label: 'Drip' },
            ],
          },
          { label: { en: 'Comment' }, type: 'TEXT' },
        ],
      }),
      act(1, { title: { en: `Second task ${uid()}` } }),
      act(3),
    ]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-1) });
    expect(r).toMatchObject({ missedBeforeRegistration: 1, dueToday: 2, upcomingActivities: 1 });
    const rows = await rowsOf(r.plantationId);
    const [missed, form, second, early] = [
      rows[0]!,
      rows.find((x) => x.scheduleActivity.photoRequired)!,
      rows.find((x) => x.dayOffset === 1 && !x.scheduleActivity.photoRequired)!,
      rows[3]!,
    ];
    const complete = (id: string, body: unknown = {}) => call('post', `/farmer/schedule/activities/${id}/complete`, body, f.session);

    // Early: refused unless Settings allow it.
    const tooEarly = await complete(early.id);
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.error.message).toBe(`This activity is scheduled for ${dmy(day(2))}. You can complete it on or after that date.`);
    expect((await get<{ canComplete: boolean }>(`/farmer/schedule/activities/${early.id}`, f.session)).canComplete).toBe(false);
    await setting('schedule.allowEarlyCompletion', true);
    expect((await complete(early.id)).body.data).toMatchObject({ status: 'COMPLETED', completedLate: false });
    await setting('schedule.allowEarlyCompletion', false);

    // Missed before registration: the window has ended.
    const ended = await complete(missed.id);
    expect(ended.status).toBe(409);
    expect(ended.body.error.message).toBe('The completion window for this activity has ended.');

    // The form: labels in the farmer's language, validation per field.
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { language: 'mr' } });
    const detail = await get<Record<string, unknown> & { formFields: { key: string; label: string; options?: unknown[] }[] }>(
      `/farmer/schedule/activities/${form.id}`,
      f.session,
    );
    expect(detail).toMatchObject({ status: 'DUE_TODAY', photoRequired: true, minPhotos: 1, maxPhotos: 3, canComplete: true });
    expect(detail.formFields.map((x) => [x.key, x.label])).toEqual([
      ['quantity_l', 'प्रमाण'],
      ['method', 'Method'],
      ['comment', 'Comment'],
    ]);
    expect(detail).not.toHaveProperty('remarks');
    const fields = async (body: unknown) => (await complete(form.id, body)).body.error?.details?.map((d: { field: string }) => d.field);
    const photo = await upload('ACTIVITY_PROOF_PHOTO', f.session);
    expect(await fields({ formData: {}, photoFileKeys: [photo] })).toEqual(['body.formData.quantity_l']);
    expect(await fields({ formData: { quantity_l: 'abc' }, photoFileKeys: [photo] })).toEqual(['body.formData.quantity_l']);
    expect(await fields({ formData: { quantity_l: 2, method: 'flood' }, photoFileKeys: [photo] })).toEqual(['body.formData.method']);
    expect(await fields({ formData: { quantity_l: 2, extra: 'x' }, photoFileKeys: [photo] })).toEqual(['body.formData.extra']);
    expect(await fields({ formData: { quantity_l: 2 }, photoFileKeys: [] })).toEqual(['body.photoFileKeys']);
    const okRes = await complete(form.id, {
      formData: { quantity_l: '2.5', method: 'spray' },
      photoFileKeys: [photo],
      note: 'Done early morning',
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data).toMatchObject({ status: 'COMPLETED', completedLate: false });
    const stored = await prisma.plantationActivity.findUniqueOrThrow({ where: { id: form.id } });
    expect(stored).toMatchObject({
      status: 'COMPLETED',
      formData: { quantity_l: 2.5, method: 'spray' },
      note: 'Done early morning',
      submittedById: f.userId,
    });
    expect(await prisma.storedFile.findUniqueOrThrow({ where: { key: photo } })).toMatchObject({
      refType: 'plantation_activity',
      refId: form.id,
    });
    expect((await complete(form.id, { formData: { quantity_l: 2 }, photoFileKeys: [photo] })).status).toBe(409);
    const officerNote = await prisma.notification.findFirstOrThrow({
      where: { userId: c.officerUser.userId, type: 'ACTIVITY_COMPLETED_OFFICER' },
      orderBy: { createdAt: 'desc' },
    });
    expect(officerNote.message).toContain(crop.name as string);

    // A pending activity whose window ended (the clock moved on): refused; the Missed job marks it and raises an
    // alert; with late submission allowed it is completed late and the alert closes.
    await prisma.plantationActivity.update({
      where: { id: second.id },
      data: { dueDate: new Date(`${day(-1)}T00:00:00Z`), windowEndDate: new Date(`${day(-1)}T00:00:00Z`) },
    });
    expect((await complete(second.id)).status).toBe(409);
    const job = await markMissedActivities(new Date());
    expect(job.missed).toBeGreaterThanOrEqual(1);
    expect(await prisma.plantationActivity.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
      status: 'MISSED',
      missedBeforeRegistration: false,
    });
    const alert = await prisma.scheduleAlert.findFirstOrThrow({ where: { activityId: second.id } });
    expect(alert).toMatchObject({ type: 'MISSED_ACTIVITY', status: 'OPEN', missedCount: 1 });
    expect(
      await prisma.notification.count({
        where: { userId: c.officerUser.userId, type: 'ACTIVITY_MISSED_OFFICER', message: { contains: dmy(day(-1)) } },
      }),
    ).toBeGreaterThanOrEqual(1);
    await setting('schedule.allowLateSubmission', true);
    expect((await get<{ canComplete: boolean }>(`/farmer/schedule/activities/${second.id}`, f.session)).canComplete).toBe(true);
    expect((await complete(second.id)).body.data).toMatchObject({ status: 'COMPLETED', completedLate: true });
    await setting('schedule.allowLateSubmission', false);
    expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Completed late',
    });
    // Another farmer's activity is not found.
    const other = await appFarmer();
    expect((await call('post', `/farmer/schedule/activities/${missed.id}/complete`, {}, other.session)).status).toBe(404);

    done = { f, plantationId: r.plantationId, proofKey: photo, onTimeId: form.id };
  });
});

describe('Schedule Monitoring (admin)', () => {
  it('lists with filters (status from today, missed before registration, officer none, location, dates, search), OWN scope', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop([act(0), act(10, { title: { en: `Weeding round ${uid()}` } }), act(20), act(40)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-20) });
    const list = async (q: string, s?: Session) => {
      const res = await call('get', `/schedule-monitoring?${q}`, undefined, s);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as { data: Record<string, unknown>[] & { status: string; dayOffset: number }[]; meta: { total: number } };
    };
    const mine = `farmerId=${f.id}`;
    const all = await list(mine);
    expect(all.meta.total).toBe(4);
    expect(all.data.map((x) => x.status)).toEqual(['MISSED', 'MISSED', 'DUE_TODAY', 'UPCOMING']);
    expect(all.data[0]).toMatchObject({
      dayOffset: 0,
      missedBeforeRegistration: true,
      superseded: false,
      remarkCount: 0,
      farmer: { id: f.id, code: f.code },
      officer: { id: c.officer.id },
      distributor: null,
      plantation: { id: r.plantationId, crop: { id: crop.id }, plantationDate: day(-20), status: 'ACTIVE' },
    });
    expect((all.data[0]!.farmer as { villagePath: string }).villagePath).toContain('SVillage');
    expect((await list(`${mine}&status=MISSED`)).meta.total).toBe(2);
    expect((await list(`${mine}&status=UPCOMING,DUE_TODAY`)).meta.total).toBe(2);
    expect((await list(`${mine}&status=DUE_TODAY`)).data.map((x) => x.dayOffset)).toEqual([20]);
    expect((await list(`${mine}&missedBeforeRegistration=true`)).meta.total).toBe(2);
    expect((await list(`${mine}&completedLate=true`)).meta.total).toBe(0);
    expect((await list(`${mine}&from=${day(-10)}&to=${day()}`)).data.map((x) => x.dayOffset)).toEqual([10, 20]);
    expect((await list(`${mine}&sortOrder=desc`)).data.map((x) => x.dayOffset)).toEqual([40, 20, 10, 0]);
    expect((await list(`${mine}&locationId=${c.district.id}`)).meta.total).toBe(4);
    expect((await list(`${mine}&locationId=${c.farVillage.id}`)).meta.total).toBe(0);
    expect((await list(`${mine}&officerId=none`)).meta.total).toBe(0);
    expect((await list(`${mine}&cropId=${crop.id}&plantationId=${r.plantationId}`)).meta.total).toBe(4);
    expect((await list(`search=weeding round&cropId=${crop.id}`)).data.map((x) => x.dayOffset)).toEqual([10]);
    expect((await list(`search=${f.code}`)).meta.total).toBe(4);
    expect((await call('get', '/schedule-monitoring?status=LATE')).status).toBe(422);
    expect((await call('get', `/schedule-monitoring?from=${day()}&to=${day(-1)}`)).status).toBe(422);
    const lonely = await appFarmer({ officerId: null });
    const lfm = await farm(lonely.session);
    await planted(lonely.session, { farmId: lfm.id, cropId: crop.id, plantationDate: day() });
    expect((await list(`officerId=none&cropId=${crop.id}`)).data.every((x) => (x.farmer as { id: string }).id === lonely.id)).toBe(true);

    // OWN scope: only farmers the caller created.
    const own = await createUser({
      'farmers:create': 'ALL',
      'schedule_monitoring:list': 'OWN',
      'schedule_monitoring:view': 'OWN',
      'schedule_monitoring:create': 'OWN',
    });
    const ownFarmer = await appFarmer({ creator: own });
    const ofm = await farm(ownFarmer.session);
    await planted(ownFarmer.session, { farmId: ofm.id, cropId: crop.id, plantationDate: day() });
    const seen = await list(`cropId=${crop.id}`, own);
    expect(seen.meta.total).toBe(4);
    expect(seen.data.every((x) => (x.farmer as { id: string }).id === ownFarmer.id)).toBe(true);
    expect((await call('get', `/schedule-monitoring/activities/${all.data[0]!.id}`, undefined, own)).status).toBe(403);
    expect((await call('get', `/schedule-monitoring/activities/${seen.data[0]!.id}`, undefined, own)).status).toBe(200);
    expect(
      (await call('post', `/schedule-monitoring/activities/${all.data[0]!.id}/remarks`, { body: 'Called, no answer today.' }, own)).status,
    ).toBe(403);
    expect((await call('get', '/schedule-monitoring/export?format=csv', undefined, own)).status).toBe(403);
  });

  it('exports CSV with the filters (BOM, filename, audit)', async () => {
    const { crop } = await scheduledCrop([act(0), act(5)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const res = await call('get', `/schedule-monitoring/export?format=csv&cropId=${crop.id}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain(`schedule-activities-${day().replace(/-/g, '')}.csv`);
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    const lines = res.text.trim().split('\r\n');
    expect(lines[0]).toContain('Missed before registration');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(f.code);
    expect(lines[1]).toContain('DUE_TODAY');
    expect((await call('get', '/schedule-monitoring/export?format=xlsx')).status).toBe(422);
    const log = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SCHEDULE_ACTIVITIES_EXPORTED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log.newValues).toMatchObject({ count: 2, filters: { cropId: crop.id } });
  });

  it('activity detail and follow-up remarks (10–500, alert FOLLOWED_UP); remarks never reach the farmer', async () => {
    expect(done).toBeDefined();
    const { f, onTimeId } = done!;
    const d = await get<Record<string, unknown> & { form: { key: string; value: unknown }[] }>(
      `/schedule-monitoring/activities/${onTimeId}`,
    );
    expect(d).toMatchObject({
      status: 'COMPLETED',
      completedLate: false,
      note: 'Done early morning',
      photoRequired: true,
      remarks: [],
      alerts: [],
    });
    expect(d.form).toEqual([
      { key: 'quantity_l', label: 'Quantity (L)', type: 'NUMBER', required: true, value: 2.5 },
      { key: 'method', label: 'Method', type: 'DROPDOWN', required: false, value: 'spray' },
      { key: 'comment', label: 'Comment', type: 'TEXT', required: false, value: null },
    ]);
    expect(d.photoKeys).toEqual([done!.proofKey]);
    expect((d.titleI18n as { mr: string }).mr).toBe('काम 1');
    expect(d.instructions).toBe('Follow these instructions carefully.');

    // A missed activity with an open alert: the remark follows it up.
    const { crop } = await scheduledCrop([act(0), act(3)]);
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const target = (await rowsOf(r.plantationId))[1]!;
    await prisma.plantationActivity.update({
      where: { id: target.id },
      data: { dueDate: new Date(`${day(-2)}T00:00:00Z`), windowEndDate: new Date(`${day(-2)}T00:00:00Z`) },
    });
    await markMissedActivities(new Date());
    const alert = await prisma.scheduleAlert.findFirstOrThrow({ where: { activityId: target.id } });
    expect((await call('post', `/schedule-monitoring/activities/${target.id}/remarks`, { body: '  short  ' })).status).toBe(422);
    expect((await call('post', `/schedule-monitoring/activities/${target.id}/remarks`, { body: 'x'.repeat(501) })).status).toBe(422);
    const remark = await call('post', `/schedule-monitoring/activities/${target.id}/remarks`, {
      body: 'Called the farmer: rain delayed the spraying.',
    });
    expect(remark.status).toBe(201);
    expect(remark.body.data).toMatchObject({
      body: 'Called the farmer: rain delayed the spraying.',
      authorKind: 'ADMIN',
      alertId: alert.id,
    });
    expect(remark.body.data.author.id).toBe((await superAdmin()).user.id);
    expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({ status: 'FOLLOWED_UP' });
    expect(await prisma.auditLog.count({ where: { action: 'ACTIVITY_REMARK_ADDED', entityId: target.id } })).toBe(1);
    // The farmer-record alias checks the activity belongs to the farmer.
    const other = await appFarmer();
    expect((await call('post', `/farmers/${other.id}/activities/${target.id}/remarks`, { body: 'Wrong farmer remark here.' })).status).toBe(
      404,
    );
    expect(
      (await call('post', `/farmers/${f.id}/activities/${target.id}/remarks`, { body: 'Second call: will spray tomorrow.' })).status,
    ).toBe(201);
    const after = await get<{ remarkCount: number; remarks: { body: string }[]; alerts: { status: string }[] }>(
      `/schedule-monitoring/activities/${target.id}`,
    );
    expect(after.remarkCount).toBe(2);
    expect(after.remarks.map((x) => x.body)).toEqual([
      'Called the farmer: rain delayed the spraying.',
      'Second call: will spray tomorrow.',
    ]);
    expect(after.alerts).toEqual([expect.objectContaining({ status: 'FOLLOWED_UP' })]);

    // Never in the farmer app.
    const farmerView = await call('get', `/farmer/schedule/activities/${target.id}`, undefined, f.session);
    const farmerList = await call('get', '/farmer/schedule', undefined, f.session);
    const farmerPlantations = await call('get', '/farmer/plantations', undefined, f.session);
    for (const res of [farmerView, farmerList, farmerPlantations]) {
      expect(JSON.stringify(res.body)).not.toContain('rain delayed');
      expect(JSON.stringify(res.body)).not.toContain('FOLLOWED_UP');
    }
  });
});

describe('Missed & Late Registration queue', () => {
  it('lists, filters, shows, follows up and closes alerts', async () => {
    const { crop } = await scheduledCrop([act(0), act(5), act(8), act(30)]);
    const f = await appFarmer({ officerId: null });
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-10) });
    expect(r.missedBeforeRegistration).toBe(3);
    const list = async (q: string, s?: Session) => {
      const res = await call('get', `/schedule-alerts?${q}`, undefined, s);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as { data: Record<string, unknown>[]; meta: { total: number } };
    };
    const open = await list(`cropId=${crop.id}`);
    expect(open.meta.total).toBe(1);
    const a = open.data[0]!;
    expect(a).toMatchObject({
      type: 'LATE_REGISTRATION',
      status: 'OPEN',
      missedCount: 3,
      activity: null,
      officer: null,
      remarkCount: 0,
      lastRemark: null,
      farmer: { id: f.id },
      plantation: { id: r.plantationId, crop: { id: crop.id } },
    });
    expect((await list(`cropId=${crop.id}&type=MISSED_ACTIVITY`)).meta.total).toBe(0);
    expect((await list(`cropId=${crop.id}&officerId=none&from=${day()}&to=${day()}`)).meta.total).toBe(1);
    expect((await list(`cropId=${crop.id}&from=${day(1)}`)).meta.total).toBe(0);
    expect((await list(`search=${f.code}&type=LATE_REGISTRATION`)).meta.total).toBe(1);

    const detail = await get<{ missedActivities: { dueDate: string }[]; remarks: unknown[] }>(`/schedule-alerts/${a.id}`);
    expect(detail.missedActivities.map((x) => x.dueDate)).toEqual([day(-10), day(-5), day(-2)]);
    expect(detail.remarks).toEqual([]);

    const viewer = await createUser({ 'schedule_alerts:list': 'ALL', 'schedule_alerts:view': 'ALL' });
    expect((await call('post', `/schedule-alerts/${a.id}/close`, {}, viewer)).status).toBe(403);
    expect((await call('post', `/schedule-alerts/${a.id}/remarks`, { body: 'Viewer cannot write this.' }, viewer)).status).toBe(403);
    const rem = await call('post', `/schedule-alerts/${a.id}/remarks`, { body: 'Farmer registered late; explained the schedule.' });
    expect(rem.status).toBe(201);
    expect(rem.body.data.alertId).toBe(a.id);
    const followed = (await list(`cropId=${crop.id}`)).data[0]!;
    expect(followed).toMatchObject({
      status: 'FOLLOWED_UP',
      remarkCount: 1,
      lastRemark: { body: 'Farmer registered late; explained the schedule.' },
    });
    expect(followed.followedUpAt).toBeTruthy();
    const closed = await call('post', `/schedule-alerts/${a.id}/close`, { reason: 'Farmer contacted' });
    expect(closed.body.data).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Farmer contacted',
      closedBy: { id: (await superAdmin()).user.id },
    });
    expect((await call('post', `/schedule-alerts/${a.id}/close`, {})).status).toBe(409);
    expect((await call('post', `/schedule-alerts/${a.id}/remarks`, { body: 'Too late for this one.' })).status).toBe(409);
    expect((await list(`cropId=${crop.id}`)).meta.total).toBe(0);
    expect((await list(`cropId=${crop.id}&status=CLOSED`)).meta.total).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'SCHEDULE_ALERT_CLOSED', entityId: a.id as string } })).toBe(1);
    expect((await call('get', `/schedule-alerts/${crypto.randomUUID()}`)).status).toBe(404);
    expect((await call('get', '/schedule-alerts?type=OTHER')).status).toBe(422);
  });

  it('lists the newest alert first by default; sortOrder=asc gives the oldest first', async () => {
    const { crop } = await scheduledCrop([act(0), act(5), act(30)]);
    const lateAlert = async () => {
      const f = await appFarmer({ officerId: null });
      const r = await planted(f.session, { farmId: (await farm(f.session)).id, cropId: crop.id, plantationDate: day(-10) });
      return r.plantationId;
    };
    const first = await lateAlert();
    const second = await lateAlert();
    const plantations = async (q: string) =>
      (await call('get', `/schedule-alerts?cropId=${crop.id}&type=LATE_REGISTRATION${q}`)).body.data.map(
        (a: { plantation: { id: string } }) => a.plantation.id,
      );
    expect(await plantations('')).toEqual([second, first]);
    expect(await plantations('&sortOrder=asc')).toEqual([first, second]);
  });
});

describe('Plantation correction', () => {
  it('date only: completed rows stay, the rest recomputed from today, alerts closed, late flag recomputed; 409 / 422 / 403', async () => {
    const { crop } = await scheduledCrop([act(0), act(10), act(20), act(25), act(40)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-20) });
    expect(r).toMatchObject({ missedBeforeRegistration: 2, dueToday: 1 });
    const rows = await rowsOf(r.plantationId);
    const completed = rows.find((x) => x.dayOffset === 20)!;
    expect((await call('post', `/farmer/schedule/activities/${completed.id}/complete`, {}, f.session)).status).toBe(200);
    // Day 25 became overdue (simulated) and the Missed job raised its alert.
    const d25 = rows.find((x) => x.dayOffset === 25)!;
    await prisma.plantationActivity.update({
      where: { id: d25.id },
      data: { dueDate: new Date(`${day(-2)}T00:00:00Z`), windowEndDate: new Date(`${day(-2)}T00:00:00Z`) },
    });
    await markMissedActivities(new Date());
    const missedAlert = await prisma.scheduleAlert.findFirstOrThrow({ where: { activityId: d25.id } });
    const plantation = await get<{ updatedAt: string }>(`/farmer/plantations/${r.plantationId}`, f.session);

    const path = `/plantations/${r.plantationId}/correction`;
    expect((await call('post', path, { plantationDate: day(-3), reason: 'short' })).status).toBe(422);
    expect((await call('post', path, { reason: 'Nothing changes here at all' })).status).toBe(422);
    expect((await call('post', path, { plantationDate: day(31), reason: 'Too far ahead for a plantation' })).status).toBe(422);
    expect((await call('post', path, { plantationDate: day(-20), reason: 'Same date as already stored' })).status).toBe(400);
    const lister = await createUser({ 'schedule_monitoring:list': 'ALL' });
    expect((await call('post', path, { plantationDate: day(-3), reason: 'Farmer typed the wrong date' }, lister)).status).toBe(403);
    expect(
      (
        await call('post', path, {
          plantationDate: day(-3),
          reason: 'Farmer typed the wrong date',
          expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
        })
      ).status,
    ).toBe(409);

    const res = await call('post', path, {
      plantationDate: day(-3),
      reason: 'Farmer typed the wrong date',
      expectedUpdatedAt: plantation.updatedAt,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ moved: 4, generated: 0, superseded: 0, alertsClosed: 1 });
    expect(res.body.data.plantation).toMatchObject({ plantationDate: day(-3), isLateRegistration: true, missedBeforeRegistration: 1 });
    const after = await rowsOf(r.plantationId);
    expect(after.map((x) => [x.dayOffset, x.status, x.missedBeforeRegistration, x.dueDate.toISOString().slice(0, 10)])).toEqual([
      [0, 'MISSED', true, day(-3)],
      [10, 'PENDING', false, day(7)],
      [20, 'COMPLETED', false, day()],
      [25, 'PENDING', false, day(22)],
      [40, 'PENDING', false, day(37)],
    ]);
    expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: missedAlert.id } })).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Plantation corrected',
    });
    expect(
      await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: r.plantationId, type: 'LATE_REGISTRATION' } }),
    ).toMatchObject({
      status: 'OPEN',
      missedCount: 1,
    });
    // Stale copy now: 409. A date in the future closes the late registration.
    expect(
      (await call('post', path, { plantationDate: day(1), reason: 'Second fix of the date', expectedUpdatedAt: plantation.updatedAt }))
        .status,
    ).toBe(409);
    const again = await call('post', path, { plantationDate: day(1), reason: 'Second fix of the date' });
    expect(again.body.data).toMatchObject({ alertsClosed: 1, plantation: { isLateRegistration: false, missedBeforeRegistration: 0 } });
    expect(await prisma.notification.count({ where: { userId: f.userId, type: 'SCHEDULE_UPDATED' } })).toBe(2);
    const log = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'PLANTATION_CORRECTED', entityId: r.plantationId },
      orderBy: { createdAt: 'asc' },
    });
    expect(log.oldValues).toMatchObject({ plantationDate: day(-20) });
    expect(log.newValues).toMatchObject({ plantationDate: day(-3), reason: 'Farmer typed the wrong date', moved: 4 });
  });

  it('crop change: rows superseded (kept as history), the new schedule generated; duplicate 409; superseded rows refuse remarks', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop([act(0), act(10), act(30)]);
    const { crop: crop2 } = await scheduledCrop([act(0), act(5), act(30)]);
    const { crop: crop3 } = await scheduledCrop([act(0), act(10)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-3) });
    await planted(f.session, { farmId: fm.id, cropId: crop3.id, plantationDate: day() });
    const old = await rowsOf(r.plantationId);
    const path = `/plantations/${r.plantationId}/correction`;
    expect((await call('post', path, { cropId: crop3.id, reason: 'Wrong crop was selected' })).status).toBe(409);
    expect((await call('post', path, { cropId: crop2.id, varietyId: crypto.randomUUID(), reason: 'Wrong crop was selected' })).status).toBe(
      422,
    );

    const res = await call('post', path, { cropId: crop2.id, reason: 'Wrong crop was selected' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ moved: 0, generated: 3, superseded: 3, alertsClosed: 1 });
    expect(res.body.data.plantation).toMatchObject({
      crop: { id: crop2.id },
      isLateRegistration: true,
      missedBeforeRegistration: 1,
      counts: { missed: 1, dueToday: 0, upcoming: 2 },
    });
    const late = await prisma.scheduleAlert.findMany({
      where: { plantationId: r.plantationId, type: 'LATE_REGISTRATION' },
      orderBy: { createdAt: 'asc' },
    });
    expect(late.map((a) => [a.status, a.closeReason])).toEqual([
      ['CLOSED', 'Crop corrected'],
      ['OPEN', null],
    ]);
    const superseded = await prisma.plantationActivity.findMany({ where: { id: { in: old.map((o) => o.id) } } });
    expect(superseded.every((x) => x.supersededAt)).toBe(true);

    const tab = await get<{ superseded: boolean }[]>(`/farmers/${f.id}/schedule?plantationId=${r.plantationId}`);
    expect(tab).toHaveLength(3);
    const withOld = await get<{ superseded: boolean; plantation: { crop: { id: string }; variety: string | null } }[]>(
      `/farmers/${f.id}/schedule?includeSuperseded=true&plantationId=${r.plantationId}`,
    );
    expect(withOld.filter((x) => x.superseded)).toHaveLength(3);
    // Replaced rows report the crop they belonged to; the current rows the corrected crop.
    expect(withOld.filter((x) => x.superseded).every((x) => x.plantation.crop.id === crop.id && x.plantation.variety === null)).toBe(true);
    expect(withOld.filter((x) => !x.superseded).every((x) => x.plantation.crop.id === crop2.id)).toBe(true);
    const oldDetail = await get<{ plantation: { crop: { id: string } } }>(`/schedule-monitoring/activities/${old[0]!.id}`);
    expect(oldDetail.plantation.crop.id).toBe(crop.id);
    expect(
      (await call('post', `/schedule-monitoring/activities/${old[0]!.id}/remarks`, { body: 'Remark on a superseded row' })).status,
    ).toBe(409);
    expect((await call('get', `/farmer/schedule/activities/${old[0]!.id}`, undefined, f.session)).status).toBe(404);
    const monitoring = await call('get', `/schedule-monitoring?plantationId=${r.plantationId}`);
    expect(monitoring.body.meta.total).toBe(3);
    expect(c.season.id).toBeTruthy();
  });
});

describe('Farmer record: Farms & Plantations, Schedules, Journey summary, file access', () => {
  it('tabs, journey summary numbers (compliance formula) and timeline events', async () => {
    expect(done).toBeDefined();
    const { f, plantationId } = done!;
    const farms = await get<{ plantations: { id: string; counts: Record<string, number>; compliancePercent: number | null }[] }[]>(
      `/farmers/${f.id}/farms`,
    );
    const p = farms.flatMap((x) => x.plantations).find((x) => x.id === plantationId)!;
    // 1 missed before registration, 2 on time (one early), 1 late → 2 ÷ (2 + 1 + 0) = 67 %.
    expect(p.counts).toEqual({ upcoming: 0, dueToday: 0, completed: 3, missed: 1 });
    expect(p.compliancePercent).toBe(67);

    const schedule = await get<{ id: string; status: string }[]>(`/farmers/${f.id}/schedule?plantationId=${plantationId}&status=COMPLETED`);
    expect(schedule).toHaveLength(3);
    expect((await call('get', `/farmers/${f.id}/schedule/activities/${schedule[0]!.id}`)).status).toBe(200);
    const stranger = await appFarmer();
    expect((await call('get', `/farmers/${stranger.id}/schedule/activities/${schedule[0]!.id}`)).status).toBe(404);
    const ownViewer = await createUser({ 'farmers:view': 'OWN' });
    expect((await call('get', `/farmers/${f.id}/farms`, undefined, ownViewer)).status).toBe(403);

    // Harvest one plantation for the timeline; the summary counts every live plantation.
    expect((await call('patch', `/farmer/plantations/${plantationId}/harvest`, undefined, f.session)).status).toBe(200);
    const activity = await get<{ summary: Record<string, unknown>; events: { type: string; title: string }[] }>(
      `/farmers/${f.id}/activity?limit=200`,
    );
    const plantations = await prisma.plantation.findMany({ where: { farmerId: f.id, deletedAt: null } });
    const activeDates = plantations
      .filter((x) => x.status === 'ACTIVE')
      .map((x) => x.plantationDate.toISOString().slice(0, 10))
      .sort();
    expect(activity.summary.plantationDate).toBe(activeDates[0] ?? null);
    const rows = await prisma.plantationActivity.findMany({ where: { farmerId: f.id, supersededAt: null } });
    const completed = rows.filter((x) => x.status === 'COMPLETED').length;
    const missed = rows.filter((x) => x.status === 'MISSED').length;
    const onTime = rows.filter((x) => x.status === 'COMPLETED' && !x.completedLate).length;
    const lateDone = rows.filter((x) => x.status === 'COMPLETED' && x.completedLate).length;
    const missedAfter = rows.filter((x) => x.status === 'MISSED' && !x.missedBeforeRegistration).length;
    expect(activity.summary.schedule).toEqual({
      completed,
      missed,
      upcoming: rows.length - completed - missed,
      compliancePercent: Math.round((100 * onTime) / (onTime + lateDone + missedAfter)),
    });
    const types = new Set(activity.events.map((e) => e.type));
    for (const t of [
      'PLANTATION_REGISTERED',
      'PLANTATION_HARVESTED',
      'ACTIVITY_COMPLETED',
      'ACTIVITY_MISSED',
      'LATE_REGISTRATION',
      'FOLLOW_UP_REMARK',
    ])
      expect(types, t).toContain(t);
    expect(activity.events.find((e) => e.type === 'ACTIVITY_COMPLETED' && e.title.includes('late'))).toBeTruthy();

    // Paging through the timeline never repeats an event.
    const seen = new Set<string>();
    let before: string | null = null;
    for (let i = 0; i < 50; i++) {
      const page: { events: { id: string }[]; nextBefore: string | null } = await get(
        `/farmers/${f.id}/activity?limit=3${before ? `&before=${encodeURIComponent(before)}` : ''}`,
      );
      for (const e of page.events) {
        expect(seen.has(e.id), e.id).toBe(false);
        seen.add(e.id);
      }
      before = page.nextBefore;
      if (!before) break;
    }
    expect(seen.size).toBe(activity.events.length);

    // A farmer without plantations: no plantation date, no schedule summary.
    const none = await appFarmer();
    expect((await get<{ summary: Record<string, unknown> }>(`/farmers/${none.id}/activity`)).summary).toMatchObject({
      plantationDate: null,
      schedule: null,
    });
  });

  it('proof photos and plantation photos open for the farmer, farmers:view / schedule_monitoring:view ALL, or OWN creators only', async () => {
    expect(done).toBeDefined();
    const { f, proofKey, plantationId } = done!;
    const open = (key: string, s?: Session) => call('get', `/files/url?fileKey=${encodeURIComponent(key)}`, undefined, s);
    const plantationPhoto = (await prisma.storedFile.findFirstOrThrow({ where: { refType: 'plantation', refId: plantationId } })).key;
    for (const key of [proofKey, plantationPhoto]) {
      expect((await open(key, f.session)).status).toBe(200);
      expect((await open(key, await createUser({ 'farmers:view': 'ALL' }))).status).toBe(200);
      expect((await open(key, await createUser({ 'schedule_monitoring:view': 'ALL' }))).status).toBe(200);
      expect((await open(key, await createUser({ 'farmers:view': 'OWN' }))).status).toBe(404);
      expect((await open(key, (await appFarmer()).session)).status).toBe(404);
    }
    // OWN: the creator of the farmer may open it.
    const creator = await createUser({ 'farmers:create': 'ALL', 'farmers:view': 'OWN' });
    const own = await appFarmer({ creator });
    const ofm = await farm(own.session);
    const { crop } = await scheduledCrop([act(0)]);
    const r = await planted(own.session, { farmId: ofm.id, cropId: crop.id, plantationDate: day() });
    const key = (await prisma.storedFile.findFirstOrThrow({ where: { refType: 'plantation', refId: r.plantationId } })).key;
    expect((await open(key, creator)).status).toBe(200);
  });
});

describe('Schedule jobs (explicit now)', () => {
  it('reminders: due tomorrow / today, reachable farmers and ACTIVE plantations only', async () => {
    const { crop } = await scheduledCrop([act(1), act(2), act(10)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const off = await appFarmer();
    const ofm = await farm(off.session);
    await planted(off.session, { farmId: ofm.id, cropId: crop.id, plantationDate: day() });
    await prisma.farmerProfile.update({ where: { id: off.id }, data: { loginEnabled: false } });
    const harvested = await appFarmer();
    const hfm = await farm(harvested.session);
    const hr = await planted(harvested.session, { farmId: hfm.id, cropId: crop.id, plantationDate: day() });
    expect((await call('patch', `/farmer/plantations/${hr.plantationId}/harvest`, undefined, harvested.session)).status).toBe(200);

    await sendScheduleReminders(istAt(0, '07:05'));
    const mine = (type: string, userId = f.userId) => prisma.notification.findMany({ where: { userId, type } });
    const tomorrow = await mine('ACTIVITY_REMINDER_TOMORROW');
    expect(tomorrow).toHaveLength(1);
    const first = (await rowsOf(r.plantationId))[0]!;
    expect(tomorrow[0]!.deepLink).toEqual({ screen: 'ACTIVITY_DETAILS', params: { activityId: first.id } });
    expect(tomorrow[0]!.message).toContain(dmy(day(1)));
    await sendScheduleReminders(istAt(1, '07:05'));
    expect(await mine('ACTIVITY_DUE_TODAY')).toHaveLength(1);
    expect(await mine('ACTIVITY_REMINDER_TOMORROW')).toHaveLength(2);
    expect(await mine('ACTIVITY_REMINDER_TOMORROW', off.userId)).toHaveLength(0);
    expect(await mine('ACTIVITY_REMINDER_TOMORROW', harvested.userId)).toHaveLength(0);
  });

  it('Missed marking: once per IST day, alerts + officer notification, skips harvested and superseded rows', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop([act(1), act(2), act(10)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const harvested = await appFarmer();
    const hfm = await farm(harvested.session);
    const hr = await planted(harvested.session, { farmId: hfm.id, cropId: crop.id, plantationDate: day() });
    expect((await call('patch', `/farmer/plantations/${hr.plantationId}/harvest`, undefined, harvested.session)).status).toBe(200);
    const rows = await rowsOf(r.plantationId);
    const kept = rows[1]!;
    await prisma.plantationActivity.update({ where: { id: kept.id }, data: { supersededAt: new Date() } });
    const notesBefore = await prisma.notification.count({ where: { userId: c.officerUser.userId, type: 'ACTIVITY_MISSED_OFFICER' } });

    // 00:30 IST three days on: the first tick of that day marks; a second tick does nothing; no reminders yet.
    const now = istAt(3, '00:30');
    expect(await runScheduleJobs(now)).toEqual({ missed: true, reminders: false });
    expect(await runScheduleJobs(now)).toEqual({ missed: false, reminders: false });
    const after = await rowsOf(r.plantationId);
    expect(after.map((x) => x.status)).toEqual(['MISSED', 'PENDING', 'PENDING']);
    expect(after[0]!.missedOn?.toISOString().slice(0, 10)).toBe(day(3));
    expect(after[0]!.missedBeforeRegistration).toBe(false);
    expect((await rowsOf(hr.plantationId)).map((x) => x.status)).toEqual(['PENDING', 'PENDING', 'PENDING']);
    const alerts = await prisma.scheduleAlert.findMany({ where: { plantationId: r.plantationId } });
    expect(alerts).toEqual([
      expect.objectContaining({ type: 'MISSED_ACTIVITY', activityId: after[0]!.id, status: 'OPEN', missedCount: 1 }),
    ]);
    expect(await prisma.notification.count({ where: { userId: c.officerUser.userId, type: 'ACTIVITY_MISSED_OFFICER' } })).toBeGreaterThan(
      notesBefore,
    );
    const run = await prisma.jobRun.findUniqueOrThrow({ where: { key: `schedule-missed:${day(3)}` } });
    expect((run.result as { missed: number }).missed).toBeGreaterThanOrEqual(1);
    // Marking again (another tick, same rows) creates nothing new.
    expect(await markMissedActivities(now)).toEqual({ missed: 0, alerts: 0, notified: 0 });
    expect(await prisma.scheduleAlert.count({ where: { plantationId: r.plantationId } })).toBe(1);
    // At/after the reminder time the reminders run once.
    expect((await runScheduleJobs(istAt(3, '07:30'))).reminders).toBe(true);
    expect((await runScheduleJobs(istAt(3, '08:30'))).reminders).toBe(false);
  });
});

// ── Step 14 review fixes ─────────────────────────────────────────────────────
type Raw = { sql: string; values: unknown[] };
/**
 * Spies on prisma.$transaction: records every row-lock statement (FOR UPDATE / NO KEY UPDATE / SHARE) in order
 * and runs `beforeLock` just before each one (inside the transaction, with the real client).
 */
function interceptTransactions(beforeLock: (q: Raw, tx: Prisma.TransactionClient) => Promise<void> = async () => {}) {
  const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>;
  const locks: Raw[] = [];
  const spy = vi.spyOn(prisma, '$transaction').mockImplementation(((arg: unknown, opts?: unknown) => {
    if (typeof arg !== 'function') return original(arg, opts);
    return original(async (tx: Prisma.TransactionClient) => {
      const proxy = new Proxy(tx, {
        get(target, prop) {
          if (prop === '$queryRaw')
            return async (strings: TemplateStringsArray, ...values: unknown[]) => {
              const q = { sql: strings.join('?').replace(/\s+/g, ' ').trim(), values };
              if (/FOR (NO KEY )?(UPDATE|SHARE)/.test(q.sql)) {
                locks.push(q);
                await beforeLock(q, target);
              }
              return target.$queryRaw(strings, ...values);
            };
          const v = Reflect.get(target, prop) as unknown;
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      return (arg as (t: unknown) => unknown)(proxy);
    }, opts);
  }) as never);
  /** "table:id:mode" of each lock statement, in order. */
  const order = () =>
    locks.map((l) => `${/FROM (\w+)/.exec(l.sql)![1]}:${String(l.values[0])}:${/FOR ((NO KEY )?(UPDATE|SHARE))/.exec(l.sql)![1]}`);
  return { locks, order, restore: () => spy.mockRestore() };
}
const isLockOf = (q: Raw, table: string, id: string) => q.sql.includes(`FROM ${table} `) && q.values[0] === id;

/** Moves an activity's due date and window end (both) to `n` days from today, as if time passed. */
const moveRow = (id: string, n: number) =>
  prisma.plantationActivity.update({
    where: { id },
    data: { dueDate: new Date(`${day(n)}T00:00:00Z`), windowEndDate: new Date(`${day(n)}T00:00:00Z`) },
  });
const complete = (id: string, s: Session, body: unknown = {}) => call('post', `/farmer/schedule/activities/${id}/complete`, body, s);
/** Publishes a new version of the crop (a copy of the published one, or the first one with `acts`). */
async function publishVersion(cropId: string, acts: Record<string, unknown>[], applyToExisting?: boolean) {
  const d = await ok<{ id: string; activities: { id: string }[] }>('/crop-schedules', { cropId });
  for (const a of acts) await ok(`/crop-schedules/${d.id}/activities`, a);
  const res = await call('post', `/crop-schedules/${d.id}/publish`, applyToExisting === undefined ? {} : { applyToExisting });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return d.id;
}

describe('Step 14 review fixes', () => {
  it('(a) an activity remark can name an alert of the same plantation: linked, FOLLOWED_UP; 422 other plantation, 409 closed', async () => {
    const { crop } = await scheduledCrop([act(0), act(5), act(30)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-10) });
    const late = await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: r.plantationId, type: 'LATE_REGISTRATION' } });
    const before = (await rowsOf(r.plantationId))[0]!;
    expect(before.missedBeforeRegistration).toBe(true);
    const other = await planted(f.session, {
      farmId: fm.id,
      cropId: crop.id,
      plantationDate: day(-10),
      seasonId: (await ctx()).season2.id,
    });
    const otherAlert = await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: other.plantationId } });
    const path = `/schedule-monitoring/activities/${before.id}/remarks`;

    const wrong = await call('post', path, { body: 'Linked to the wrong plantation', alertId: otherAlert.id });
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details[0].field).toBe('body.alertId');
    expect((await call('post', path, { body: 'Linked to a missing alert', alertId: crypto.randomUUID() })).status).toBe(422);
    const res = await call('post', path, { body: 'Called: registered late, schedule explained.', alertId: late.id });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.data.alertId).toBe(late.id);
    expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ status: 'FOLLOWED_UP' });
    const detail = await get<{ remarks: { body: string }[] }>(`/schedule-alerts/${late.id}`);
    expect(detail.remarks.map((x) => x.body)).toEqual(['Called: registered late, schedule explained.']);
    // The farmer-record alias takes the same body.
    const alias = await call('post', `/farmers/${f.id}/activities/${before.id}/remarks`, {
      body: 'Second call via the farmer record',
      alertId: late.id,
    });
    expect(alias.status).toBe(201);
    expect(alias.body.data.alertId).toBe(late.id);
    // Without alertId (opened from Schedule Monitoring): an activity missed before registration goes to its
    // plantation's open Late Registration alert.
    expect((await call('post', path, { body: 'A remark from Schedule Monitoring' })).body.data.alertId).toBe(late.id);
    expect((await call('post', `/schedule-alerts/${late.id}/close`, {})).status).toBe(200);
    expect((await call('post', path, { body: 'Too late, the alert is closed', alertId: late.id })).status).toBe(409);
    // Once that alert is closed, a remark links to no alert.
    expect((await call('post', path, { body: 'A remark after the alert closed' })).body.data.alertId).toBeNull();
  });

  it('(b) a PENDING row whose window ended is MISSED everywhere (never DUE_TODAY); harvest supersedes activities not yet due', async () => {
    const { crop } = await scheduledCrop([act(0), act(2), act(30)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const [d0, d2, d30] = await rowsOf(r.plantationId);
    // An ACTIVE plantation before the Missed job ran: reported MISSED, not DUE_TODAY.
    await moveRow(d0!.id, -2);
    const list = async (q: string) => (await call('get', `/schedule-monitoring?plantationId=${r.plantationId}&${q}`)).body;
    expect((await list('status=DUE_TODAY')).meta.total).toBe(0);
    expect((await list('status=MISSED')).data.map((x: { id: string; status: string }) => [x.id, x.status])).toEqual([[d0!.id, 'MISSED']]);
    expect((await get<{ status: string }>(`/schedule-monitoring/activities/${d0!.id}`)).status).toBe('MISSED');
    expect((await get<{ status: string }[]>(`/farmer/schedule?status=DUE_TODAY&plantationId=${r.plantationId}`, f.session)).length).toBe(0);
    expect((await get<{ status: string }>(`/farmer/schedule/activities/${d0!.id}`, f.session)).status).toBe('MISSED');

    // Harvest: d2 and d30 (not yet due) are superseded; d0 (due before) stays PENDING and shows MISSED.
    await moveRow(d0!.id, 0);
    expect((await call('patch', `/farmer/plantations/${r.plantationId}/harvest`, undefined, f.session)).status).toBe(200);
    const rows = await prisma.plantationActivity.findMany({ where: { id: { in: [d0!.id, d2!.id, d30!.id] } } });
    expect(rows.find((x) => x.id === d0!.id)).toMatchObject({ status: 'PENDING', supersededAt: null });
    expect(
      rows
        .filter((x) => x.supersededAt)
        .map((x) => x.id)
        .sort(),
    ).toEqual([d2!.id, d30!.id].sort());
    expect((await get<{ counts: Record<string, number> }>(`/farmer/plantations/${r.plantationId}`, f.session)).counts).toEqual({
      upcoming: 0,
      dueToday: 1,
      completed: 0,
      missed: 0,
    });
    // Days later the job skips the harvested plantation; its ended row is still reported MISSED.
    await moveRow(d0!.id, -3);
    await markMissedActivities(new Date());
    expect((await prisma.plantationActivity.findUniqueOrThrow({ where: { id: d0!.id } })).status).toBe('PENDING');
    const p = await get<{ counts: Record<string, number>; compliancePercent: number | null }>(
      `/farmer/plantations/${r.plantationId}`,
      f.session,
    );
    expect(p.counts).toEqual({ upcoming: 0, dueToday: 0, completed: 0, missed: 1 });
    expect(p.compliancePercent).toBe(0);
    expect((await list('status=MISSED')).meta.total).toBe(1);
    expect((await list('status=UPCOMING,DUE_TODAY')).meta.total).toBe(0);
  });

  it('(c) SCT Q140: completion always uses the server time; submittedAtDevice is accepted and ignored', async () => {
    const { crop } = await scheduledCrop([act(0), act(10), act(20)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    await prisma.plantation.update({ where: { id: r.plantationId }, data: { registeredAt: istAt(-20, '09:00') } });
    const [d0, d10, d20] = await rowsOf(r.plantationId);
    // d0: due yesterday (window 0), the device says Submit was tapped yesterday evening; the Missed job ran at midnight.
    await moveRow(d0!.id, -1);
    await markMissedActivities(new Date());
    const alert = await prisma.scheduleAlert.findFirstOrThrow({ where: { activityId: d0!.id, type: 'MISSED_ACTIVITY' } });
    const tapped = istAt(-1, '18:00').toISOString();
    const closed = await complete(d0!.id, f.session, { submittedAtDevice: tapped });
    expect(closed.status).toBe(409);
    expect(closed.body.error.message).toBe('The completion window for this activity has ended.');
    // Late submission allowed: completed late at the server time, not at the device time.
    await setting('schedule.allowLateSubmission', true);
    try {
      const started = Date.now();
      const res = await complete(d0!.id, f.session, { submittedAtDevice: tapped });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toMatchObject({ status: 'COMPLETED', completedLate: true });
      expect(new Date(res.body.data.completedAt).getTime()).toBeGreaterThanOrEqual(started - 1000);
      expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: alert.id } })).toMatchObject({
        status: 'CLOSED',
        closeReason: 'Completed late',
      });
    } finally {
      await setting('schedule.allowLateSubmission', false);
    }
    // Not due yet: a device time inside a past window does not make it completable.
    await moveRow(d10!.id, 3);
    const early = await complete(d10!.id, f.session, { submittedAtDevice: istAt(-1, '10:00').toISOString() });
    expect(early.status).toBe(409);
    expect(early.body.error.message).toMatch(/^This activity is scheduled for /);
    // An open activity: the server time is the completion time, whatever the device sends (past or future).
    await moveRow(d20!.id, 0);
    const before = Date.now();
    const now = await complete(d20!.id, f.session, { submittedAtDevice: new Date(Date.now() + 60 * 60_000).toISOString() });
    expect(now.status, JSON.stringify(now.body)).toBe(200);
    expect(now.body.data.completedLate).toBe(false);
    const at = new Date(now.body.data.completedAt).getTime();
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
    // Still a strict body: an invalid submittedAtDevice is a 422.
    expect((await complete(d10!.id, f.session, { submittedAtDevice: 'yesterday' })).status).toBe(422);
  });

  it('1, 8: a date correction closes Missed alerts of rows now missed before registration; a reopened row missed again gets a new alert', async () => {
    const { crop } = await scheduledCrop([act(0), act(3), act(40)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const [d0, d3] = await rowsOf(r.plantationId);
    await moveRow(d0!.id, -2);
    await moveRow(d3!.id, -1);
    await markMissedActivities(new Date());
    const a0 = await prisma.scheduleAlert.findFirstOrThrow({ where: { activityId: d0!.id, type: 'MISSED_ACTIVITY' } });
    const a3 = await prisma.scheduleAlert.findFirstOrThrow({ where: { activityId: d3!.id, type: 'MISSED_ACTIVITY' } });
    // Plantation date 2 days back: d0 (due then, window 0) ends before registration → missed before registration;
    // d3 is due tomorrow → pending again.
    const res = await call('post', `/plantations/${r.plantationId}/correction`, {
      plantationDate: day(-2),
      reason: 'Farmer planted two days earlier',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await prisma.plantationActivity.findUniqueOrThrow({ where: { id: d0!.id } })).toMatchObject({
      status: 'MISSED',
      missedBeforeRegistration: true,
    });
    for (const id of [a0.id, a3.id])
      expect(await prisma.scheduleAlert.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'CLOSED',
        closeReason: 'Plantation corrected',
      });
    expect(
      await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: r.plantationId, type: 'LATE_REGISTRATION' } }),
    ).toMatchObject({
      status: 'OPEN',
      missedCount: 1,
    });
    // d3 is pending again; once its window ends, the job raises a new alert (the closed one stays as history).
    expect((await prisma.plantationActivity.findUniqueOrThrow({ where: { id: d3!.id } })).status).toBe('PENDING');
    await moveRow(d3!.id, -1);
    expect((await markMissedActivities(new Date())).alerts).toBeGreaterThanOrEqual(1);
    const alerts = await prisma.scheduleAlert.findMany({ where: { activityId: d3!.id }, orderBy: { createdAt: 'asc' } });
    expect(alerts.map((a) => a.status)).toEqual(['CLOSED', 'OPEN']);
    expect(
      (await call('get', `/schedule-alerts?type=MISSED_ACTIVITY&cropId=${crop.id}`)).body.data.map(
        (a: { activity: { id: string } }) => a.activity.id,
      ),
    ).toEqual([d3!.id]);
  });

  it('7, 12: a recalculation never re-raises (or re-notifies) a Late Registration alert the admin closed, unless more activities are missed', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop([act(0), act(5), act(8), act(30), act(40)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-10) });
    expect(r.missedBeforeRegistration).toBe(3);
    const notes = () => prisma.notification.count({ where: { userId: c.officerUser.userId, type: 'LATE_REGISTRATION_OFFICER' } });
    const lateAlerts = () =>
      prisma.scheduleAlert.findMany({ where: { plantationId: r.plantationId, type: 'LATE_REGISTRATION' }, orderBy: { createdAt: 'asc' } });
    const [first] = await lateAlerts();
    expect((await call('post', `/schedule-alerts/${first!.id}/close`, { reason: 'Farmer contacted' })).status).toBe(200);
    const n0 = await notes();
    const path = `/plantations/${r.plantationId}/correction`;
    // One day earlier: still 3 missed before registration → nothing new.
    expect((await call('post', path, { plantationDate: day(-11), reason: 'Planted one day earlier' })).status).toBe(200);
    expect((await lateAlerts()).map((a) => a.status)).toEqual(['CLOSED']);
    expect(await notes()).toBe(n0);
    // 31 days back: day 30 also ended before registration → 4 > 3: a new alert, the Officer is told.
    expect((await call('post', path, { plantationDate: day(-31), reason: 'Planted a month earlier' })).status).toBe(200);
    expect((await lateAlerts()).map((a) => [a.status, a.missedCount])).toEqual([
      ['CLOSED', 3],
      ['OPEN', 4],
    ]);
    expect(await notes()).toBe(n0 + 1);
  });

  it('19, 16: plantation dates older than the schedule duration are refused (correction too); perennial crops may be older', async () => {
    const { crop } = await scheduledCrop([act(0), act(40)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-10) });
    const bad = await call('post', `/plantations/${r.plantationId}/correction`, {
      plantationDate: day(-41),
      reason: 'Typed the wrong year here',
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0]).toMatchObject({
      field: 'body.plantationDate',
      message: 'The plantation date can be at most 40 days ago for this crop',
    });
    expect(
      (await call('post', `/plantations/${r.plantationId}/correction`, { plantationDate: day(-40), reason: 'Planted forty days ago' }))
        .status,
    ).toBe(200);
    // A crop change checks the date against the new crop's schedule (here 5 days).
    const { crop: short } = await scheduledCrop([act(0), act(5)]);
    const shortRes = await call('post', `/plantations/${r.plantationId}/correction`, {
      cropId: short.id,
      reason: 'Other crop with a short schedule',
    });
    expect(shortRes.status).toBe(422);
    expect(shortRes.body.error.details[0].field).toBe('body.plantationDate');

    const perennial = await ok('/crops', { name: `Mango ${uid()}`, isPerennial: true });
    const d = await ok('/crop-schedules', { cropId: perennial.id });
    for (const a of [act(0), act(365)]) await ok(`/crop-schedules/${d.id}/activities`, a);
    expect((await call('post', `/crop-schedules/${d.id}/publish`, {})).status).toBe(200);
    const orchard = await planted(f.session, { farmId: fm.id, cropId: perennial.id, plantationDate: day(-1000), area: 1 });
    expect(orchard.missedBeforeRegistration).toBe(2);
    expect(
      (
        await plant(f.session, {
          farmId: fm.id,
          cropId: perennial.id,
          plantationDate: day(-1096),
          area: 1,
          seasonId: (await ctx()).season2.id,
        })
      ).status,
    ).toBe(422);
  });

  it('17: registering a plantation answers with the schedule message', async () => {
    const f = await appFarmer();
    const fm = await farm(f.session);
    const { crop: none } = await scheduledCrop(null);
    const a = await plant(f.session, { farmId: fm.id, cropId: none.id, plantationDate: day() });
    expect(a.status).toBe(201);
    expect(a.body.message).toBe('Schedule for this crop will be available soon.');
    expect(a.body.data).toMatchObject({ scheduleAssigned: false, message: 'Schedule for this crop will be available soon.' });
    const { crop } = await scheduledCrop([act(0)]);
    const b = await plant(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    expect(b.body.message).toBe('Plantation registered successfully. Your crop schedule has been created.');
  });

  it('18: late-submitting an activity missed before registration leaves the compliance % unchanged', async () => {
    const { crop } = await scheduledCrop([act(0), act(10), act(30)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-10) });
    const [d0, d10] = await rowsOf(r.plantationId);
    expect((await complete(d10!.id, f.session)).status).toBe(200);
    const pct = async () =>
      (await get<{ compliancePercent: number | null }>(`/farmer/plantations/${r.plantationId}`, f.session)).compliancePercent;
    expect(await pct()).toBe(100);
    await setting('schedule.allowLateSubmission', true);
    try {
      expect((await complete(d0!.id, f.session)).body.data).toMatchObject({ completedLate: true });
    } finally {
      await setting('schedule.allowLateSubmission', false);
    }
    expect(await pct()).toBe(100);
  });

  it('15: the farmer activity detail lists linked products (farmer language) and the Officer contact', async () => {
    const c = await ctx();
    const { crop, scheduleId } = await scheduledCrop([act(0)]);
    const category = await ok('/masters/product_category', { name: `Cat ${uid()}` });
    const product = await prisma.product.create({
      data: { code: `T${uid()}`, name: 'Soil Charger 1L', categoryId: category.id, translations: { mr: { name: 'सॉइल चार्जर' } } },
    });
    await prisma.scheduleActivity.updateMany({ where: { scheduleId: scheduleId! }, data: { productIds: [product.id] } });
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const row = (await rowsOf(r.plantationId))[0]!;
    const officer = await prisma.officerProfile.findUniqueOrThrow({ where: { id: c.officer.id } });
    const en = await get<{ products: unknown[]; officer: unknown }>(`/farmer/schedule/activities/${row.id}`, f.session);
    expect(en.products).toEqual([{ id: product.id, name: 'Soil Charger 1L' }]);
    expect(en.officer).toEqual({ name: 'Ravi Patil', mobile: officer.mobile, phone: officer.mobile });
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { language: 'mr' } });
    expect((await get<{ products: { name: string }[] }>(`/farmer/schedule/activities/${row.id}`, f.session)).products[0]!.name).toBe(
      'सॉइल चार्जर',
    );
    const lonely = await appFarmer({ officerId: null });
    const lfm = await farm(lonely.session);
    const lr = await planted(lonely.session, { farmId: lfm.id, cropId: crop.id, plantationDate: day() });
    const lrow = (await rowsOf(lr.plantationId))[0]!;
    expect((await get<{ officer: unknown }>(`/farmer/schedule/activities/${lrow.id}`, lonely.session)).officer).toBeNull();
  });

  it('3, 9, 14, 2: applyToExisting supersedes open PENDING rows (remarks stay linked) and keeps ended ones for the Missed job', async () => {
    const { crop, scheduleId: v1 } = await scheduledCrop([act(0), act(5), act(20)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const [d0, d5, d20] = await rowsOf(r.plantationId);
    await moveRow(d0!.id, -1); // its window ended; the Missed job has not run yet
    expect(
      (await call('post', `/schedule-monitoring/activities/${d5!.id}/remarks`, { body: 'Reminded the farmer about this one' })).status,
    ).toBe(201);
    const draft = await ok<{ id: string }>('/crop-schedules', { cropId: crop.id });
    const v2 = draft.id;
    const t = interceptTransactions();
    try {
      const pub = await call('post', `/crop-schedules/${v2}/publish`, { applyToExisting: true });
      expect(pub.status, JSON.stringify(pub.body)).toBe(200);
    } finally {
      t.restore();
    }
    // Lock order: the crop (publish), then per batch the crop (shared) and each plantation.
    const order = t.order();
    expect(order[0]).toBe(`sct_crops:${crop.id}:UPDATE`);
    expect(order.indexOf(`sct_crops:${crop.id}:SHARE`)).toBeGreaterThan(0);
    expect(order.indexOf(`sct_plantations:${r.plantationId}:NO KEY UPDATE`)).toBeGreaterThan(order.indexOf(`sct_crops:${crop.id}:SHARE`));
    const rows = await prisma.plantationActivity.findMany({ where: { plantationId: r.plantationId }, include: { scheduleActivity: true } });
    const byId = new Map(rows.map((x) => [x.id, x]));
    expect(byId.get(d0!.id)).toMatchObject({ status: 'PENDING', supersededAt: null, scheduleActivityId: d0!.scheduleActivityId });
    expect(byId.get(d5!.id)!.supersededAt).toBeTruthy();
    expect(byId.get(d20!.id)!.supersededAt).toBeTruthy();
    const live = rows.filter((x) => !x.supersededAt);
    expect(live.map((x) => [x.dayOffset, x.scheduleActivity.scheduleId === v2])).toEqual(
      expect.arrayContaining([
        [0, false],
        [5, true],
        [20, true],
      ]),
    );
    expect(live).toHaveLength(3);
    expect(v1).toBeTruthy();
    // The remark stays on the replaced row and its detail.
    expect(await prisma.activityRemark.count({ where: { activityId: d5!.id } })).toBe(1);
    expect((await get<{ superseded: boolean; remarks: unknown[] }>(`/schedule-monitoring/activities/${d5!.id}`)).remarks).toHaveLength(1);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PLANTATION_SCHEDULE_APPLIED', entityId: v2 } });
    expect(log.newValues).toMatchObject({ moved: 1, supersededPending: 2, generated: 2 });
    // The kept row is marked by the job with its alert.
    await markMissedActivities(new Date());
    expect((await prisma.plantationActivity.findUniqueOrThrow({ where: { id: d0!.id } })).status).toBe('MISSED');
    expect(await prisma.scheduleAlert.count({ where: { activityId: d0!.id, status: 'OPEN' } })).toBe(1);
  });

  it('2: completion locks the plantation, then the activity, and re-checks the row: a correction committed first → 409', async () => {
    const { crop } = await scheduledCrop([act(0), act(1), act(30)]);
    const { crop: crop2 } = await scheduledCrop([act(0), act(30)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const [d0, d1] = await rowsOf(r.plantationId);
    const t = interceptTransactions();
    try {
      expect((await complete(d0!.id, f.session)).status).toBe(200);
    } finally {
      t.restore();
    }
    expect(t.order()).toEqual([`sct_plantations:${r.plantationId}:SHARE`, `sct_plantation_activities:${d0!.id}:UPDATE`]);
    // A date correction commits just before the completion takes its locks: the stale request is refused.
    await setting('schedule.allowEarlyCompletion', true);
    const race = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_plantations', r.plantationId) && q.sql.includes('FOR SHARE'))
        await tx.plantationActivity.update({
          where: { id: d1!.id },
          data: { dueDate: new Date(`${day(5)}T00:00:00Z`), windowEndDate: new Date(`${day(5)}T00:00:00Z`) },
        });
    });
    try {
      const res = await complete(d1!.id, f.session);
      expect(res.status).toBe(409);
      expect(res.body.error.message).toBe('This activity changed. Reload it and try again.');
    } finally {
      race.restore();
      await setting('schedule.allowEarlyCompletion', false);
    }
    // Crop correction: the plantation, then the new crop (shared).
    const c = interceptTransactions();
    try {
      expect(
        (await call('post', `/plantations/${r.plantationId}/correction`, { cropId: crop2.id, reason: 'Wrong crop was chosen' })).status,
      ).toBe(200);
    } finally {
      c.restore();
    }
    expect(c.order().slice(0, 2)).toEqual([`sct_plantations:${r.plantationId}:NO KEY UPDATE`, `sct_crops:${crop2.id}:SHARE`]);
    // The completed row of the old crop stays COMPLETED (superseded as history).
    expect(await prisma.plantationActivity.findUniqueOrThrow({ where: { id: d0!.id } })).toMatchObject({ status: 'COMPLETED' });
  });

  it('5, 10, 4: registration holds the crop; publish skips deleted farmers, notifies reachable ones after the commit; the tick finishes an interrupted apply', async () => {
    const c = await ctx();
    const { crop } = await scheduledCrop(null);
    const gone = await appFarmer();
    const gfm = await farm(gone.session);
    const g = await planted(gone.session, { farmId: gfm.id, cropId: crop.id, plantationDate: day(-1) });
    const silent = await appFarmer();
    const sfm = await farm(silent.session);
    const reg = interceptTransactions();
    let sp: Awaited<ReturnType<typeof planted>>;
    try {
      sp = await planted(silent.session, { farmId: sfm.id, cropId: crop.id, plantationDate: day(-1) });
    } finally {
      reg.restore();
    }
    expect(reg.order()).toEqual([`sct_farms:${sfm.id}:UPDATE`, `sct_crops:${crop.id}:SHARE`]);
    const live = await appFarmer();
    const lfm = await farm(live.session);
    const lp = await planted(live.session, { farmId: lfm.id, cropId: crop.id, plantationDate: day(-1) });
    expect((await call('delete', `/farmers/${gone.id}`)).status).toBe(200);
    await prisma.farmerProfile.update({ where: { id: silent.id }, data: { loginEnabled: false } });
    const lateNotes = () => prisma.notification.count({ where: { userId: c.officerUser.userId, type: 'LATE_REGISTRATION_OFFICER' } });
    const before = await lateNotes();

    await device(live.userId);
    await device(gone.userId);
    const pushed = capturePushes();
    try {
      await publishVersion(crop.id, [act(0), act(10)]);
      await pushed.settle();
    } finally {
      pushed.restore();
    }
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: g.plantationId } })).scheduleId).toBeNull();
    expect(await prisma.notification.count({ where: { userId: gone.userId, type: 'SCHEDULE_CREATED' } })).toBe(0);
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: sp!.plantationId } })).scheduleId).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: silent.userId, type: 'SCHEDULE_CREATED' } })).toBe(0);
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: lp.plantationId } })).scheduleId).not.toBeNull();
    expect(await prisma.notification.count({ where: { userId: live.userId, type: 'SCHEDULE_CREATED' } })).toBe(1);
    expect(pushed.users()).toContain(live.userId);
    expect(pushed.users()).not.toContain(gone.userId);
    expect(await lateNotes()).toBe(before + 2); // the two live plantations, not the deleted farmer's

    // A rolled-back transaction never pushes (and stores nothing).
    const held = capturePushes();
    try {
      await expect(
        afterCommitPushes(() =>
          prisma.$transaction(async (tx) => {
            await notify({ template: 'SCHEDULE_UPDATED', userIds: [live.userId], vars: { crop: 'X' } }, tx);
            throw new Error('rolled back');
          }),
        ),
      ).rejects.toThrow('rolled back');
      await held.settle();
    } finally {
      held.restore();
    }
    expect(held.sent).toEqual([]);
    expect(await prisma.notification.count({ where: { userId: live.userId, type: 'SCHEDULE_UPDATED' } })).toBe(0);

    // A publish whose apply step never ran (crash after the commit): the jobs tick attaches the plantation.
    const { crop: crop2 } = await scheduledCrop(null);
    const w = await planted(live.session, { farmId: lfm.id, cropId: crop2.id, plantationDate: day() });
    const d = await ok('/crop-schedules', { cropId: crop2.id });
    await ok(`/crop-schedules/${d.id}/activities`, act(0));
    await prisma.cropSchedule.update({ where: { id: d.id }, data: { status: 'PUBLISHED', publishedAt: new Date() } });
    expect((await applyPendingSchedules()).plantations).toBeGreaterThanOrEqual(1);
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: w.plantationId } })).scheduleId).toBe(d.id);
    expect(await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: w.plantationId, type: 'NO_SCHEDULE' } })).toMatchObject({
      status: 'CLOSED',
      closeReason: 'Schedule published',
    });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PLANTATION_SCHEDULE_APPLIED', entityId: d.id } });
    expect(log.newValues).toMatchObject({ attached: 1, catchUp: true });

    // Registration and a first publish at the same time: the plantation always ends up with the schedule.
    const { crop: crop3 } = await scheduledCrop(null);
    const d3 = await ok('/crop-schedules', { cropId: crop3.id });
    await ok(`/crop-schedules/${d3.id}/activities`, act(0));
    const [pub, regd] = await Promise.all([
      call('post', `/crop-schedules/${d3.id}/publish`, {}),
      planted(live.session, { farmId: lfm.id, cropId: crop3.id, plantationDate: day() }),
    ]);
    expect(pub.status).toBe(200);
    expect((await prisma.plantation.findUniqueOrThrow({ where: { id: regd.plantationId } })).scheduleId).toBe(d3.id);
  });

  it('0: the Missed job is one transaction (no MISSED row without its alert); a failed day does not stop the tick and is retried by the next one', async () => {
    const { crop } = await scheduledCrop([act(0), act(30)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const r = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day() });
    const row = (await rowsOf(r.plantationId))[0]!;
    await moveRow(row.id, -1);
    // The alert insert fails for this plantation: the status change rolls back with it.
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION test_fail_alert() RETURNS trigger AS $$
      BEGIN IF NEW.plantation_id = '${r.plantationId}' THEN RAISE EXCEPTION 'alert insert failed'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER test_fail_alert BEFORE INSERT ON sct_schedule_alerts FOR EACH ROW EXECUTE FUNCTION test_fail_alert()',
    );
    const now = istAt(6, '00:30');
    try {
      // The failure is logged, not thrown: reminders and the catch-up still run on that tick.
      expect((await runScheduleJobs(now)).missed).toBe(false);
      expect((await prisma.plantationActivity.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('PENDING');
      expect(await prisma.jobRun.findUnique({ where: { key: `schedule-missed:${day(6)}` } })).toBeNull();
    } finally {
      await prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS test_fail_alert ON sct_schedule_alerts');
      await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS test_fail_alert()');
    }
    expect((await runScheduleJobs(now)).missed).toBe(true);
    expect(await prisma.plantationActivity.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: 'MISSED' });
    expect(await prisma.scheduleAlert.count({ where: { activityId: row.id, type: 'MISSED_ACTIVITY', status: 'OPEN' } })).toBe(1);
    // once(): a job that is not safe to retry keeps its key when it fails.
    const key = `test-once:${uid()}`;
    await expect(once(key, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(await once(key, async () => 1)).toBe(false);
    const retry = `test-once:${uid()}`;
    await expect(once(retry, async () => Promise.reject(new Error('boom')), { retryOnError: true })).rejects.toThrow('boom');
    expect(await once(retry, async () => 1, { retryOnError: true })).toBe(true);
  });
});
