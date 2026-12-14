import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/**
 * Farmer App API group "farm": F5.3 farm details, F5.6 crops for plantation, F6.1 schedule summary, F6.2 paged activity
 * list, the doc request aliases, the additive doc fields on the existing farm / plantation / activity responses, the
 * optional harvest date and the 🔒 Idempotency-Key replay on F5.7 / F6.4.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const mobile = () => `6${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
/** IST date `n` days from today (YYYY-MM-DD). */
const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);

type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Any = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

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
async function get<T = Any>(path: string, s?: Session): Promise<T> {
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

// ── Shared fixtures ───────────────────────────────────────────────────────────
type Ctx = Awaited<ReturnType<typeof makeCtx>>;
async function makeCtx() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `FState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `FDistrict ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `FTaluka ${s}` });
  const village = await ok<Data & { name: string }>('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `FVillage ${s}` });
  const officerMobile = mobile();
  const officer = await ok('/officers', {
    employeeId: `EMP-${uid()}`,
    photoKey: await upload('OFFICER_PHOTO'),
    dateOfBirth: '1988-02-02',
    address: 'Main Road, Pune 411001',
    firstName: 'Ravi',
    lastName: 'Patil',
    mobile: officerMobile,
    districtIds: [district.id],
  });
  const season = await ok<Data & { name: string }>('/masters/season', { name: `Kharif ${s}` });
  const irrigation = await ok<Data & { name: string }>('/masters/irrigation_source', { name: `Drip ${s}` });
  const soil = await ok<Data & { name: string }>('/masters/soil_type', { name: `Black ${s}` });
  const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
  return { village, officer, officerMobile, season, irrigation, soil, acre };
}
let ctxPromise: Promise<Ctx> | undefined;
const ctx = () => (ctxPromise ??= makeCtx());

const act = (dayOffset: number, extra: Record<string, unknown> = {}) => ({
  title: { en: `Task day ${dayOffset} ${uid()}`, mr: `काम ${dayOffset}` },
  instructions: { en: 'Follow these instructions carefully.', mr: 'या सूचना काळजीपूर्वक पाळा.' },
  dayOffset,
  ...extra,
});
/** The worked example: planted 50 days ago → 3 missed, 1 due today, 2 upcoming. */
const WORKED = () => [act(0), act(15, { completionWindow: 1 }), act(30), act(50), act(60), act(75)];

async function scheduledCrop(acts: Record<string, unknown>[] | null, extra: Record<string, unknown> = {}) {
  const crop = await ok<Data & { name: string }>('/crops', { name: `Crop ${uid()}`, ...extra });
  if (!acts) return crop;
  const d = await ok('/crop-schedules', { cropId: crop.id });
  for (const a of acts) await ok(`/crop-schedules/${d.id}/activities`, a);
  expect((await call('post', `/crop-schedules/${d.id}/publish`, {})).status).toBe(200);
  return crop;
}

async function appFarmer(opts: { officer?: boolean } = {}) {
  const c = await ctx();
  const u = await roleUser('FARMER');
  const f = await ok('/farmers', {
    firstName: 'Sita',
    lastName: `F${uid()}`,
    mobile: mobile(),
    villageId: c.village.id,
    ...(opts.officer === false ? {} : { officerId: c.officer.id }),
  });
  expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: f.id, session: u.session, userId: u.userId };
}

async function farm(s: Session, extra: Record<string, unknown> = {}) {
  const c = await ctx();
  return ok<Data & { name: string }>('/farmer/farms', { name: `Farm ${uid()}`, totalArea: 50, areaUnitId: c.acre.id, ...extra }, s);
}
async function plantBody(s: Session, body: Record<string, unknown>) {
  const c = await ctx();
  return { seasonId: c.season.id, area: 1, photoFileKeys: [await upload('PLANTATION_PHOTO', s)], ...body };
}
async function planted(s: Session, body: Record<string, unknown>) {
  const res = await call('post', '/farmer/plantations', await plantBody(s, body), s);
  if (res.status !== 201) throw new Error(`plant: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { plantationId: string };
}

afterAll(async () => {
  await setting('schedule.showOfficerPhone', true);
});

describe('F5.3 GET /farmer/farms/{id}', () => {
  it('own farm with active / past plantations, remaining area, masters, village, location; 404 / 422 / 401 / 403', async () => {
    const c = await ctx();
    const crop = await scheduledCrop(WORKED());
    const crop2 = await scheduledCrop([act(0), act(40)]);
    const f = await appFarmer();
    const fm = await farm(f.session, { irrigationSourceId: c.irrigation.id, soilTypeId: c.soil.id, latitude: 18.52, longitude: 73.85 });
    const p1 = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-50), area: 2, varietyText: 'Co 86032' });
    const p2 = await planted(f.session, { farmId: fm.id, cropId: crop2.id, plantationDate: day(-10), area: 3 });
    expect((await call('patch', `/farmer/plantations/${p2.plantationId}/harvest`, undefined, f.session)).status).toBe(200);

    const d = await get(`/farmer/farms/${fm.id}`, f.session);
    expect(d).toMatchObject({
      id: fm.id,
      farmId: fm.id,
      name: fm.name,
      farmName: fm.name,
      village: { id: c.village.id, name: c.village.name },
      villageText: null,
      totalArea: 50,
      areaUnit: { id: c.acre.id, name: 'Acre' },
      remainingArea: 48,
      irrigationSource: { id: c.irrigation.id, name: c.irrigation.name },
      soilType: { id: c.soil.id, name: c.soil.name },
      location: { latitude: 18.52, longitude: 73.85 },
      latitude: 18.52,
      longitude: 73.85,
      canDelete: false,
    });
    expect(d.village.path).toContain(c.village.name);
    expect(d.activePlantations).toHaveLength(1);
    expect(d.activePlantations[0]).toMatchObject({
      plantationId: p1.plantationId,
      id: p1.plantationId,
      cropId: crop.id,
      cropName: crop.name,
      varietyName: 'Co 86032',
      season: { id: c.season.id, name: c.season.name },
      plantationDate: day(-50),
      area: 2,
      status: 'ACTIVE',
      harvestedAt: null,
      isLateRegistration: true,
      scheduleAssigned: true,
      counts: { upcoming: 2, dueToday: 1, completed: 0, missed: 3 },
    });
    expect(d.pastPlantations).toHaveLength(1);
    expect(d.pastPlantations[0]).toMatchObject({ plantationId: p2.plantationId, status: 'HARVESTED', harvestedAt: day(0) });

    // An empty farm: deletable, no pin, the whole area left.
    const empty = await farm(f.session, { totalArea: 4.5 });
    expect(await get(`/farmer/farms/${empty.id}`, f.session)).toMatchObject({
      canDelete: true,
      location: null,
      latitude: null,
      remainingArea: 4.5,
      irrigationSource: null,
      activePlantations: [],
      pastPlantations: [],
    });
    // Deleted → 404.
    expect((await call('delete', `/farmer/farms/${empty.id}`, undefined, f.session)).status).toBe(200);
    expect((await call('get', `/farmer/farms/${empty.id}`, undefined, f.session)).status).toBe(404);

    // Another farmer's farm → 404 "Farm not found".
    const other = await appFarmer();
    const res = await call('get', `/farmer/farms/${fm.id}`, undefined, other.session);
    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Farm not found' });
    // Bad id → 422; anonymous → 401; not a farmer → 403.
    expect((await call('get', '/farmer/farms/not-a-uuid', undefined, f.session)).status).toBe(422);
    expect((await api().get(`${P}/farmer/farms/${fm.id}`)).status).toBe(401);
    const admin = await createUser({ 'farmers:view': 'ALL' });
    expect((await call('get', `/farmer/farms/${fm.id}`, undefined, admin)).status).toBe(403);
  });
});

describe('F5.6 GET /farmer/plantation-crops', () => {
  it('only crops with a published schedule by default; includeWithoutSchedule; inactive hidden; localName; imageUrl', async () => {
    const withSchedule = await scheduledCrop([act(0)], { translations: { mr: 'ऊस', hi: 'गन्ना' }, isPerennial: true });
    const without = await scheduledCrop(null);
    const inactive = await scheduledCrop([act(0)]);
    await prisma.crop.update({ where: { id: inactive.id }, data: { isActive: false } });
    const f = await appFarmer();

    const list = await get<Any[]>('/farmer/plantation-crops', f.session);
    const mine = list.find((x) => x.id === withSchedule.id);
    expect(mine).toEqual({
      cropId: withSchedule.id,
      id: withSchedule.id,
      name: withSchedule.name,
      localName: 'ऊस',
      imageUrl: null,
      hasSchedule: true,
      isPerennial: true,
    });
    expect(list.some((x) => x.id === without.id)).toBe(false);
    expect(list.some((x) => x.id === inactive.id)).toBe(false);
    expect(list.every((x) => x.hasSchedule === true)).toBe(true);

    const all = await get<Any[]>('/farmer/plantation-crops?includeWithoutSchedule=true', f.session);
    expect(all.find((x) => x.id === without.id)).toMatchObject({ hasSchedule: false, localName: null, isPerennial: false });
    expect(all.some((x) => x.id === inactive.id)).toBe(false);

    // The farmer's language decides the local name.
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { language: 'hi' } });
    expect((await get<Any[]>('/farmer/plantation-crops', f.session)).find((x) => x.id === withSchedule.id)?.localName).toBe('गन्ना');

    const bad = await call('get', '/farmer/plantation-crops?includeWithoutSchedule=yes', undefined, f.session);
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0].field).toBe('query.includeWithoutSchedule');
    expect((await api().get(`${P}/farmer/plantation-crops`)).status).toBe(401);
  });
});

describe('F6.1 GET /farmer/schedule/summary and F6.2 GET /farmer/schedule/activities', () => {
  it('counts equal the paged totals; plantation filter; status tabs and order; paging; superseded / deleted left out', async () => {
    const crop = await scheduledCrop(WORKED());
    const crop2 = await scheduledCrop([act(0), act(5)]);
    const crop3 = await scheduledCrop([act(0)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const fm2 = await farm(f.session);
    const p1 = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-50) });
    const p2 = await planted(f.session, { farmId: fm2.id, cropId: crop2.id, plantationDate: day(0) });
    // A deleted plantation's activities never count.
    const p3 = await planted(f.session, { farmId: fm2.id, cropId: crop3.id, plantationDate: day(0) });
    expect((await call('delete', `/farmer/plantations/${p3.plantationId}`, undefined, f.session)).status).toBe(200);
    // Complete p2's activity due today.
    const p2Rows = await prisma.plantationActivity.findMany({ where: { plantationId: p2.plantationId }, orderBy: { dayOffset: 'asc' } });
    expect((await call('post', `/farmer/schedule/activities/${p2Rows[0]!.id}/complete`, {}, f.session)).status).toBe(200);

    const sum = await get('/farmer/schedule/summary', f.session);
    expect(sum).toEqual({ upcoming: 3, dueToday: 1, completed: 1, missed: 3, total: 8 });
    for (const [status, key] of [
      ['UPCOMING', 'upcoming'],
      ['DUE_TODAY', 'dueToday'],
      ['COMPLETED', 'completed'],
      ['MISSED', 'missed'],
    ] as const) {
      const res = await call('get', `/farmer/schedule/activities?status=${status}`, undefined, f.session);
      expect(res.status).toBe(200);
      expect(res.body.meta.total, status).toBe(sum[key]);
    }
    expect(await get(`/farmer/schedule/summary?plantationId=${p1.plantationId}`, f.session)).toEqual({
      upcoming: 2,
      dueToday: 1,
      completed: 0,
      missed: 3,
      total: 6,
    });

    // MISSED (history tab): newest due date first.
    const missed = await call('get', '/farmer/schedule/activities?status=MISSED', undefined, f.session);
    expect(missed.body.data.map((x: Any) => x.dueDate)).toEqual([day(-20), day(-35), day(-50)]);
    expect(missed.body.data[0]).toMatchObject({
      status: 'MISSED',
      dayOffset: 30,
      dayNumber: 30,
      missedBeforeRegistration: true,
      cropName: crop.name,
      plantationName: `${crop.name} – ${fm.name}`,
      plantation: {
        id: p1.plantationId,
        name: `${crop.name} – ${fm.name}`,
        cropName: crop.name,
        crop: { id: crop.id },
        farm: { id: fm.id },
      },
    });
    // UPCOMING + DUE_TODAY: oldest due first.
    const open = await call('get', '/farmer/schedule/activities?status=UPCOMING,DUE_TODAY', undefined, f.session);
    expect(open.body.data.map((x: Any) => x.dueDate)).toEqual([day(0), day(5), day(10), day(25)]);
    expect(open.body.meta).toMatchObject({ page: 1, limit: 20, total: 4 });

    // Paging.
    const page2 = await call('get', '/farmer/schedule/activities?page=2&limit=3', undefined, f.session);
    expect(page2.body.meta).toMatchObject({ page: 2, limit: 3, total: 8 });
    expect(page2.body.data).toHaveLength(3);
    const allRes = await call('get', '/farmer/schedule/activities', undefined, f.session);
    expect(allRes.body.data.slice(3, 6).map((x: Any) => x.id)).toEqual(page2.body.data.map((x: Any) => x.id));

    // Harvest supersedes p2's activity not yet due: no longer listed or counted.
    expect((await call('patch', `/farmer/plantations/${p2.plantationId}/harvest`, undefined, f.session)).status).toBe(200);
    expect(await get('/farmer/schedule/summary', f.session)).toEqual({ upcoming: 2, dueToday: 1, completed: 1, missed: 3, total: 7 });
    // Harvested plantations are still a valid filter.
    expect((await get(`/farmer/schedule/summary?plantationId=${p2.plantationId}`, f.session)).completed).toBe(1);

    // Errors.
    const other = await appFarmer();
    for (const path of ['/farmer/schedule/summary', '/farmer/schedule/activities']) {
      const foreign = await call('get', `${path}?plantationId=${p1.plantationId}`, undefined, other.session);
      expect(foreign.status).toBe(404);
      expect(foreign.body.error.message).toBe('Plantation not found');
      expect((await call('get', `${path}?plantationId=${p3.plantationId}`, undefined, f.session)).status).toBe(404);
      const badId = await call('get', `${path}?plantationId=nope`, undefined, f.session);
      expect(badId.status).toBe(422);
      expect(badId.body.error.details[0].field).toBe('query.plantationId');
      expect((await api().get(`${P}${path}`)).status).toBe(401);
    }
    const badStatus = await call('get', '/farmer/schedule/activities?status=UPCOMING,LATE', undefined, f.session);
    expect(badStatus.status).toBe(422);
    expect(badStatus.body.error.details[0].field).toMatch(/^query\.status/);
    expect((await call('get', '/farmer/schedule/activities?limit=101', undefined, f.session)).status).toBe(422);
    expect((await call('get', '/farmer/schedule/activities?page=0', undefined, f.session)).status).toBe(422);
    expect((await get<Any[]>('/farmer/schedule/activities', other.session)).length).toBe(0);
  });
});

describe('Doc request aliases (F5.2 / F5.4 / F5.7)', () => {
  it('farmName, location, villageText on farms; plantationArea, otherDetails on plantations; both names → 422', async () => {
    const c = await ctx();
    const f = await appFarmer();
    const name = `Doc Farm ${uid()}`;
    const res = await call(
      'post',
      '/farmer/farms',
      { farmName: name, location: { latitude: 18.5, longitude: 73.8 }, villageText: 'Other place', totalArea: 3.5, areaUnitId: c.acre.id },
      f.session,
    );
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ name, farmName: name, location: { latitude: 18.5, longitude: 73.8 }, villageText: null });
    const id = res.body.data.farmId as string;
    const row = await prisma.farm.findUniqueOrThrow({ where: { id } });
    expect([Number(row.latitude), Number(row.longitude), row.villageId]).toEqual([18.5, 73.8, c.village.id]);

    const both = await call(
      'post',
      '/farmer/farms',
      { name: 'A farm', farmName: 'B farm', totalArea: 1, areaUnitId: c.acre.id },
      f.session,
    );
    expect(both.status).toBe(422);
    const badLoc = await call('post', '/farmer/farms', { name: 'Loc farm', location: 'x', totalArea: 1, areaUnitId: c.acre.id }, f.session);
    expect(badLoc.status).toBe(422);

    const renamed = await call('put', `/farmer/farms/${id}`, { farmName: `${name} 2`, location: null }, f.session);
    expect(renamed.status).toBe(200);
    expect(renamed.body.data).toMatchObject({ name: `${name} 2`, latitude: null, longitude: null, location: null });

    const crop = await scheduledCrop([act(0)]);
    const body = await plantBody(f.session, { farmId: id, cropId: crop.id, plantationDate: day(0), otherDetails: 'Drip installed' });
    delete (body as Record<string, unknown>).area;
    const both2 = await call('post', '/farmer/plantations', { ...body, plantationArea: 1.5, area: 1.5 }, f.session);
    expect(both2.status).toBe(422);
    const p = await call('post', '/farmer/plantations', { ...body, plantationArea: 1.5 }, f.session);
    expect(p.status).toBe(201);
    const pr = await prisma.plantation.findUniqueOrThrow({ where: { id: p.body.data.plantationId } });
    expect([Number(pr.area), pr.remarks]).toEqual([1.5, 'Drip installed']);
  });
});

describe('Additive doc fields on the existing responses (F5.1, F5.8, F6.3)', () => {
  it('farms list, plantation details (photos, progress, canDelete), activity details (i18n, completion, missedOn, officer phone)', async () => {
    const c = await ctx();
    const crop = await scheduledCrop(WORKED());
    const f = await appFarmer();
    const fm = await farm(f.session, { totalArea: 10, irrigationSourceId: c.irrigation.id });
    const p = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-50), area: 4, varietyText: 'Local' });

    const farms = await get<Any[]>('/farmer/farms', f.session);
    expect(farms[0]).toMatchObject({
      farmId: fm.id,
      farmName: fm.name,
      village: { id: c.village.id, name: c.village.name },
      villageText: null,
      location: null,
      activePlantations: 1,
      remainingArea: 6,
      areaUnitId: c.acre.id,
      irrigationSourceId: c.irrigation.id,
      soilTypeId: null,
    });
    expect(farms[0]!.plantations[0]).toMatchObject({ plantationId: p.plantationId, canDelete: true, canHarvest: true });
    expect(farms[0]!.plantations[0].photos[0]).toMatchObject({ url: null });

    const detail = await get(`/farmer/plantations/${p.plantationId}`, f.session);
    expect(detail).toMatchObject({
      plantationId: p.plantationId,
      varietyId: null,
      varietyText: 'Local',
      otherDetails: null,
      scheduleAssigned: true,
      scheduleVersion: 1,
      scheduleProgress: { upcoming: 2, dueToday: 1, completed: 0, missed: 3, total: 6 },
      canDelete: true,
      canHarvest: true,
    });
    expect(detail.photos).toHaveLength(1);
    expect(detail.photos[0].fileKey).toBe(detail.photoKeys[0]);
    expect(detail.photos[0].url).toContain('/files/download/');
    const listed = await get<Any[]>('/farmer/plantations', f.session);
    expect(listed[0]).toMatchObject({ plantationId: p.plantationId, scheduleProgress: { total: 6 } });

    // Activity details: a missed one, then complete the one due today.
    const rows = await prisma.plantationActivity.findMany({ where: { plantationId: p.plantationId }, orderBy: { dayOffset: 'asc' } });
    const missed = await get(`/farmer/schedule/activities/${rows[0]!.id}`, f.session);
    expect(missed).toMatchObject({
      status: 'MISSED',
      dayNumber: 0,
      cropName: crop.name,
      plantationName: `${crop.name} – ${fm.name}`,
      missedOn: day(0),
      completion: null,
      attachments: [],
      linkedProducts: [],
      instructionsI18n: { en: 'Follow these instructions carefully.', mr: 'या सूचना काळजीपूर्वक पाळा.' },
      officer: { name: 'Ravi Patil', mobile: c.officerMobile, phone: c.officerMobile },
    });
    expect(missed.titleI18n.mr).toBe('काम 0');
    const due = rows.find((r) => r.dayOffset === 50)!;
    const proof = await upload('ACTIVITY_PROOF_PHOTO', f.session);
    expect(
      (await call('post', `/farmer/schedule/activities/${due.id}/complete`, { photoFileKeys: [proof], note: 'Done' }, f.session)).status,
    ).toBe(200);
    const done = await get(`/farmer/schedule/activities/${due.id}`, f.session);
    expect(done).toMatchObject({ status: 'COMPLETED', missedOn: null, completion: { note: 'Done', completedLate: false } });
    expect(done.completion.photos).toEqual([{ fileKey: proof, url: expect.stringContaining('/files/download/') }]);
    expect((await get(`/farmer/plantations/${p.plantationId}`, f.session)).canDelete).toBe(false);

    // The Officer phone can be hidden by a setting.
    await setting('schedule.showOfficerPhone', false);
    expect((await get(`/farmer/schedule/activities/${due.id}`, f.session)).officer).toEqual({
      name: 'Ravi Patil',
      mobile: null,
      phone: null,
    });
    await setting('schedule.showOfficerPhone', true);
  });
});

describe('F5.9 harvest date', () => {
  it('future / before plantation / malformed → 422; an earlier date sets harvestedAt and supersedes activities due after it', async () => {
    const crop = await scheduledCrop([act(0), act(10), act(20), act(30)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const p = await planted(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-20) });
    const path = `/farmer/plantations/${p.plantationId}/harvest`;
    for (const [harvestDate, message] of [
      [day(1), 'The harvest date cannot be in the future'],
      [day(-21), 'The harvest date cannot be before the plantation date'],
      ['2026-02-30', 'Use YYYY-MM-DD'],
      [20261201, 'Use YYYY-MM-DD'],
    ] as const) {
      const res = await call('patch', path, { harvestDate }, f.session);
      expect(res.status, String(harvestDate)).toBe(422);
      expect(res.body.error.details[0]).toEqual({ field: 'body.harvestDate', message });
    }
    const res = await call('patch', path, { harvestDate: day(-5) }, f.session);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ plantationId: p.plantationId, status: 'HARVESTED', canHarvest: false });
    expect(res.body.data.harvestedAt).toBe(new Date(`${day(-5)}T00:00:00+05:30`).toISOString());
    const rows = await prisma.plantationActivity.findMany({ where: { plantationId: p.plantationId }, orderBy: { dayOffset: 'asc' } });
    expect(rows.map((r) => !!r.supersededAt)).toEqual([false, false, true, true]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'PLANTATION_HARVESTED', entityId: p.plantationId } });
    expect(audit.newValues).toMatchObject({ harvestDate: day(-5), notDueSuperseded: 2 });
    expect((await call('patch', path, { harvestDate: day(-5) }, f.session)).status).toBe(409);
    // Farm details show the IST harvest date.
    expect((await get(`/farmer/farms/${fm.id}`, f.session)).pastPlantations[0].harvestedAt).toBe(day(-5));
  });
});

describe('🔒 Idempotency-Key on F5.7 and F6.4', () => {
  it('replays the same request, refuses another body, frees the key after a failure, validates the header', async () => {
    const crop = await scheduledCrop(WORKED());
    const crop2 = await scheduledCrop([act(0)]);
    const f = await appFarmer();
    const fm = await farm(f.session);
    const key = `k-${uid()}`;
    const body = await plantBody(f.session, { farmId: fm.id, cropId: crop.id, plantationDate: day(-50) });
    const first = await call('post', '/farmer/plantations', body, f.session, { 'Idempotency-Key': key });
    expect(first.status).toBe(201);
    const again = await call('post', '/farmer/plantations', body, f.session, { 'Idempotency-Key': key });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await prisma.plantation.count({ where: { farmId: fm.id } })).toBe(1);
    // Same key, other body.
    const changed = await call('post', '/farmer/plantations', { ...body, area: 2 }, f.session, { 'Idempotency-Key': key });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('DUPLICATE_SUBMISSION');
    // A failed attempt frees its key.
    const key2 = `k-${uid()}`;
    const body2 = await plantBody(f.session, { farmId: fm.id, cropId: crop2.id, plantationDate: day(0) });
    expect((await call('post', '/farmer/plantations', { ...body2, area: 0 }, f.session, { 'Idempotency-Key': key2 })).status).toBe(422);
    expect((await call('post', '/farmer/plantations', body2, f.session, { 'Idempotency-Key': key2 })).status).toBe(201);
    // A request still running (PENDING) blocks the key.
    const key3 = `k-${uid()}`;
    await prisma.idempotencyRecord.create({
      data: { userId: f.userId, scope: 'POST /farmer/plantations', key: key3, requestHash: '0'.repeat(64) },
    });
    const busy = await call('post', '/farmer/plantations', body2, f.session, { 'Idempotency-Key': key3 });
    expect(busy.status).toBe(409);
    expect(busy.body.error.code).toBe('CONFLICT');
    // Header checks; anonymous.
    const long = await call('post', '/farmer/plantations', body2, f.session, { 'Idempotency-Key': 'x'.repeat(65) });
    expect(long.status).toBe(422);
    expect(long.body.error.details[0].field).toBe('headers.Idempotency-Key');
    expect((await api().post(`${P}/farmer/plantations`).set('Idempotency-Key', key).send(body)).status).toBe(401);

    // F6.4: the same completion replayed answers 200 again (not 409 already completed).
    const due = (await prisma.plantationActivity.findMany({ where: { plantationId: first.body.data.plantationId } })).find(
      (r) => r.dayOffset === 50,
    )!;
    const ck = `c-${uid()}`;
    const done = await call('post', `/farmer/schedule/activities/${due.id}/complete`, { note: 'ok' }, f.session, { 'Idempotency-Key': ck });
    expect(done.status).toBe(200);
    const replay = await call('post', `/farmer/schedule/activities/${due.id}/complete`, { note: 'ok' }, f.session, {
      'Idempotency-Key': ck,
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(done.body);
    expect((await call('post', `/farmer/schedule/activities/${due.id}/complete`, { note: 'ok' }, f.session)).status).toBe(409);
    const rec = await prisma.idempotencyRecord.findFirstOrThrow({ where: { userId: f.userId, key: ck } });
    expect(rec).toMatchObject({ status: 'DONE', responseStatus: 200, scope: `POST /farmer/schedule/activities/${due.id}/complete` });

    // The farmer guard runs before the replay: login off / suspended → 403 even for a stored key.
    const replays = async () => [
      await call('post', '/farmer/plantations', body, f.session, { 'Idempotency-Key': key }),
      await call('post', `/farmer/schedule/activities/${due.id}/complete`, { note: 'ok' }, f.session, { 'Idempotency-Key': ck }),
    ];
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { loginEnabled: false } });
    for (const r of await replays()) {
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('Login is turned off for your farmer account');
    }
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { loginEnabled: true, status: 'SUSPENDED' } });
    for (const r of await replays()) {
      expect(r.status).toBe(403);
      expect(r.body.error.message).toBe('Your farmer account is suspended');
    }
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { status: 'ACTIVE' } });
    for (const r of await replays()) expect(r.status).toBeLessThan(300);
  });
});
