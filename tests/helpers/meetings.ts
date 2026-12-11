import { expect } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from './api';

/** Fixtures shared by the step 16 meeting tests (each test file builds its own, once). */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
export const mobile = () => `7${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
/** IST date `n` days from today (YYYY-MM-DD). */
export const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);
/** IST date and HH:mm of an instant (seconds dropped). */
export const istOf = (d: Date) => {
  const t = new Date(d.getTime() + 330 * 60_000).toISOString();
  return { date: t.slice(0, 10), startTime: t.slice(11, 16) };
};
/** A start `minutes` from now, rounded up to the next whole minute. */
export const inMinutes = (minutes: number) => istOf(new Date(Math.ceil(Date.now() / 60_000) * 60_000 + minutes * 60_000));

export type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

export async function call(method: Method, path: string, body?: unknown, s?: Session) {
  const token = (s ?? (await superAdmin())).token;
  const r = api()[method](`${P}${path}`).set(bearer(token));
  return body === undefined ? r : r.send(body as object);
}
export async function ok<T = Data>(path: string, body: unknown, s?: Session): Promise<T> {
  const res = await call('post', path, body, s);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
export async function get<T = Data>(path: string, s?: Session): Promise<T> {
  const res = await call('get', path, undefined, s);
  if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
export async function setting(key: string, value: unknown) {
  const res = await call('put', `/settings/${key}`, { value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
export async function upload(purpose: string, s: Session) {
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(s.token))
    .send({ purpose, fileName: 'p.png', mimeType: 'image/png', sizeBytes: PNG.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'image/png').send(PNG)).status).toBe(200);
  return pre.body.data.fileKey as string;
}
export const notes = (userId: string, type: string) =>
  prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });

async function roleUser(code: 'FARMER' | 'DISTRIBUTOR') {
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}

/** Locations (two villages in one district), a tier (one per file, only when distributors are needed) and a crop. */
export async function makeWorld(opts: { tier?: boolean } = {}) {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `MState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `MDistrict ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `MTaluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `MVillageA ${s}` });
  const village2 = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `MVillageB ${s}` });
  const tier = opts.tier ? await ok('/tiers', { code: `MT_${s.toUpperCase()}`, name: `MRole ${s}`, areaLevel: 'DISTRICT' }) : null;
  const crop = await ok('/crops', { name: `MCrop ${s}` });
  const season = await ok('/masters/season', { name: `MSeason ${s}` });
  const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
  return { s, state, district, taluka, village, village2, tier, crop, season, acre };
}
export type World = Awaited<ReturnType<typeof makeWorld>>;

export interface TestFarmer {
  id: string;
  code: string;
  name: string;
  userId: string | null;
  session: Session | null;
}
/** A farmer in `villageId`; with an app login (FARMER user linked) unless `login: false`. */
export async function farmer(villageId: string, opts: { login?: boolean; firstName?: string } = {}): Promise<TestFarmer> {
  const lastName = `F${uid()}`;
  const firstName = opts.firstName ?? 'Sita';
  const f = await ok('/farmers', { firstName, lastName, mobile: mobile(), villageId });
  if (opts.login === false) return { id: f.id, code: f.code as string, name: `${firstName} ${lastName}`, userId: null, session: null };
  const u = await roleUser('FARMER');
  expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: f.id, code: f.code as string, name: `${firstName} ${lastName}`, userId: u.userId, session: u.session };
}

/** An ACTIVE live plantation of `cropId` for an app farmer. */
export async function plant(w: World, f: TestFarmer, cropId = w.crop.id) {
  const farm = await ok('/farmer/farms', { name: `Farm ${uid()}`, totalArea: 10, areaUnitId: w.acre.id }, f.session!);
  const photo = await upload('PLANTATION_PHOTO', f.session!);
  return ok<{ plantationId: string }>(
    '/farmer/plantations',
    { farmId: farm.id, cropId, seasonId: w.season.id, plantationDate: day(-5), area: 1, photoFileKeys: [photo] },
    f.session!,
  );
}

export interface TestDistributor {
  id: string;
  code: string;
  name: string;
  userId: string;
  session: Session;
}
/** An ACTIVE distributor covering the world's district, with an app login. */
export async function distributor(w: World): Promise<TestDistributor> {
  const businessName = `Agro ${uid()}`;
  const d = await ok('/distributors', {
    businessName,
    ownerName: 'Sunil More',
    mobile: mobile(),
    tierId: w.tier!.id,
    areaIds: [w.district.id],
  });
  await prisma.distributorProfile.update({ where: { id: d.id }, data: { accountStatus: 'ACTIVE' } });
  const u = await roleUser('DISTRIBUTOR');
  expect((await call('put', `/distributors/${d.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: d.id, code: d.code as string, name: `Sunil More – ${businessName}`, userId: u.userId, session: u.session };
}

/** A meeting body; `slot` gives a far-future start (one hour apart per slot, from `baseDay` days ahead). */
export function meetingBody(app: 'FARMER' | 'DISTRIBUTOR', extra: Record<string, unknown> = {}) {
  return {
    app,
    type: 'GROUP',
    title: 'Crop nutrition webinar',
    agenda: 'Fertiliser schedule',
    durationMinutes: app === 'FARMER' ? 40 : 30,
    hostName: app === 'FARMER' ? null : 'Dr. Patil',
    audience: { mode: 'ALL' },
    ...extra,
  };
}
export function slots(baseDay: number) {
  let k = 0;
  return () => {
    const n = k++;
    return { date: day(baseDay + Math.floor(n / 12)), startTime: `${String(8 + (n % 12)).padStart(2, '0')}:00` };
  };
}

export type MeetingDetail = {
  id: string;
  status: string;
  updatedAt: string;
  targetCount: number;
  audienceLabel: string;
  zoomMeetingId: string;
  passcode: string;
  joinUrl: string;
  reminders: { kind: string; sendAt: string; status: string; sentAt: string | null }[];
  [k: string]: unknown;
};
export const createMeeting = (body: Record<string, unknown>, s?: Session) => ok<MeetingDetail>('/meetings', body, s);
