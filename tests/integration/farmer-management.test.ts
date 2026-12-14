import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { capturePushes, device } from '../helpers/push';
import { notify } from '../../src/modules/notifications/notifications.engine';

/** Step 13: Farmer Management (Admin Panel §6.1–6.2): record, Unassigned queue, reassignment, activity, notes, videos, documents. */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const PDF = Buffer.from('%PDF-1.4\n%test\n');
const mobile = () => `7${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() + 330 * 60_000 - n * 86_400_000).toISOString().slice(0, 10);

type Data = { id: string; code: string; [k: string]: unknown };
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
async function upload(purpose: string, fileName: string, mimeType: string, bytes: Buffer, s?: Session) {
  const session = s ?? (await superAdmin());
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(session.token))
    .send({ purpose, fileName, mimeType, sizeBytes: bytes.length });
  expect(pre.status).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', mimeType).send(bytes)).status).toBe(200);
  return pre.body.data.fileKey as string;
}

/** A user holding an app role (no permissions), signed in. */
async function roleUser(code: 'FARMER' | 'OFFICER' | 'DISTRIBUTOR') {
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  return { session, userId };
}

let tierPair:
  Promise<{ tier: { id: string; code: string; name: string }; noFarmers: { id: string; code: string; name: string } }> | undefined;

/** State → District (+ another District) → Taluka → Villages; a tier that may add farmers and one that may not. */
async function places() {
  const s = uid();
  const t = s.toUpperCase();
  const state = await ok('/locations', { level: 'STATE', name: `MState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `MDistrict ${s}` });
  const otherDistrict = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `MOther ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `MTaluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `MVillage ${s}` });
  const village2 = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `MVillage2 ${s}` });
  const otherTaluka = await ok('/locations', { parentId: otherDistrict.id, level: 'TALUKA', name: `MOTaluka ${s}` });
  const farVillage = await ok('/locations', { parentId: otherTaluka.id, level: 'VILLAGE', name: `MFar ${s}` });
  // The tiers are shared by the whole file: every active tier becomes a price column, and the
  // products tests send one price per column (at most 50), so tests must not pile tiers up.
  tierPair ??= (async () => ({
    tier: await ok('/tiers', { code: `MF_${t}`, name: `Farm tier ${t}`, areaLevel: 'DISTRICT', canAddFarmers: true }),
    noFarmers: await ok('/tiers', { code: `MN_${t}`, name: `No farm ${t}`, areaLevel: 'DISTRICT' }),
  }))();
  const { tier, noFarmers } = await tierPair;
  return { state, district, otherDistrict, taluka, village, village2, farVillage, tier, noFarmers };
}
type Places = Awaited<ReturnType<typeof places>>;

async function officer(districtIds: string[], name = 'Ravi') {
  return ok('/officers', {
    employeeId: `EMP-${uid()}`,
    photoKey: await upload('OFFICER_PHOTO', 'o.png', 'image/png', PNG),
    dateOfBirth: '1988-02-02',
    address: 'Main Road, Pune 411001',
    firstName: name,
    lastName: 'Patil',
    mobile: mobile(),
    districtIds,
  });
}
async function distributor(tierId: string, areaIds: string[], active = true) {
  const d = await ok('/distributors', { businessName: `Agro ${uid()}`, ownerName: 'Owner', mobile: mobile(), tierId, areaIds });
  if (active) expect((await call('patch', `/distributors/${d.id}/account-status`, { status: 'ACTIVE' })).status).toBe(200);
  return d;
}
const farmer = (villageId: string, extra: Record<string, unknown> = {}, s?: Session) =>
  ok('/farmers', { firstName: 'Ganesh', lastName: `F${uid()}`, mobile: mobile(), villageId, ...extra }, s);

describe('Farmer Management: list filters, record fields and the farmer rules', () => {
  let p: Places;
  beforeAll(async () => {
    p = await places();
  });

  it('accepts the record fields; WhatsApp date by the server; minAge (422); history + notification on create / edit', async () => {
    const photo = await upload('FARMER_PHOTO', 'me.png', 'image/png', PNG);
    const off = await officer([p.district.id]);
    const offUser = await roleUser('OFFICER');
    expect((await call('put', `/officers/${off.id}/user`, { userId: offUser.userId })).status).toBe(200);
    const created = await call('post', '/farmers', {
      firstName: 'Record',
      mobile: mobile(),
      villageId: p.village.id,
      officerId: off.id,
      dateOfBirth: '1990-01-01',
      photoKey: photo,
      whatsappConfirmed: true,
      address: 'Near temple',
      farmAddress: 'Gat 12',
      language: 'mr',
    });
    expect(created.status).toBe(201);
    const f = created.body.data;
    expect(f).toMatchObject({
      photoKey: photo,
      whatsappConfirmed: true,
      address: 'Near temple',
      language: 'mr',
      isNew: true,
      lastLoginAt: null,
    });
    expect(f.whatsappConfirmedAt).toBeTruthy();
    expect(await prisma.storedFile.findUniqueOrThrow({ where: { key: photo } })).toMatchObject({
      status: 'ATTACHED',
      refType: 'farmer',
      refId: f.id,
    });
    expect(await prisma.farmerAssignment.findMany({ where: { farmerId: f.id } })).toEqual([
      expect.objectContaining({ kind: 'OFFICER', fromId: null, toId: off.id, source: 'CREATE' }),
    ]);
    const note = await prisma.notification.findFirstOrThrow({ where: { userId: offUser.userId, type: 'NEW_FARMER_OFFICER' } });
    expect(note.deepLink).toEqual({ screen: 'FARMER_DETAILS', params: { farmerId: f.id } });
    expect(note.title).toContain('Record');

    // WhatsApp cleared → no date; an invalid language is refused.
    const cleared = await call('put', `/farmers/${f.id}`, { whatsappConfirmed: null });
    expect(cleared.body.data).toMatchObject({ whatsappConfirmed: null, whatsappConfirmedAt: null });
    expect((await call('put', `/farmers/${f.id}`, { language: 'fr' })).status).toBe(422);

    // farmer.minAge (default 18).
    const young = new Date(Date.now() - 10 * 365 * 86_400_000).toISOString().slice(0, 10);
    const r = await call('post', '/farmers', { firstName: 'Young', mobile: mobile(), villageId: p.village.id, dateOfBirth: young });
    expect(r.status).toBe(422);
    expect(r.body.error.details).toEqual([expect.objectContaining({ field: 'body.dateOfBirth' })]);
    const put = await call('put', `/farmers/${f.id}`, { dateOfBirth: young });
    expect(put.status).toBe(422);
    expect(put.body.error.details[0].field).toBe('body.dateOfBirth');

    // Removing the Officer in an edit writes an EDIT row (no notification).
    expect((await call('put', `/farmers/${f.id}`, { officerId: null })).status).toBe(200);
    const rows = await prisma.farmerAssignment.findMany({ where: { farmerId: f.id }, orderBy: { createdAt: 'asc' } });
    expect(rows[1]).toMatchObject({ kind: 'OFFICER', fromId: off.id, toId: null, source: 'EDIT', reason: null });
  });

  it('filters by officerId=none, isNew and registration dates; items carry isNew', async () => {
    const off = await officer([p.district.id]);
    const a = await farmer(p.village2.id);
    const b = await farmer(p.village2.id, { officerId: off.id });
    const old = await farmer(p.village2.id);
    await prisma.farmerProfile.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 30 * 86_400_000) } });
    const list = async (q: Record<string, string>) => {
      const res = await call('get', `/farmers?${new URLSearchParams({ locationId: p.village2.id, limit: '100', ...q })}`);
      expect(res.status).toBe(200);
      return res.body.data as { id: string; isNew: boolean }[];
    };
    const ids = (rows: { id: string }[]) => rows.map((r) => r.id).sort();
    expect(ids(await list({ officerId: 'none' }))).toEqual([a.id, old.id].sort());
    expect(ids(await list({ officerId: off.id }))).toEqual([b.id]);
    expect(ids(await list({ isNew: 'true' }))).toEqual([a.id, b.id].sort());
    expect(ids(await list({ isNew: 'false' }))).toEqual([old.id]);
    expect((await list({})).find((x) => x.id === old.id)!.isNew).toBe(false);
    expect(ids(await list({ registeredFrom: todayIst() }))).toEqual([a.id, b.id].sort());
    expect(ids(await list({ registeredTo: daysAgo(30) }))).toEqual([old.id]);
    expect(ids(await list({ registeredFrom: daysAgo(31), registeredTo: daysAgo(29) }))).toEqual([old.id]);
    expect((await call('get', `/farmers?registeredFrom=${todayIst()}&registeredTo=${daysAgo(3)}`)).status).toBe(422);
    expect((await call('get', `/farmers?registeredFrom=12-01-2026`)).status).toBe(422);
  });

  it('suspend, login off and a new mobile end the farmer’s sessions', async () => {
    const u = await roleUser('FARMER');
    const f = await farmer(p.village.id);
    expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
    const live = () => prisma.refreshToken.count({ where: { userId: u.userId, revokedAt: null } });
    expect(await live()).toBeGreaterThan(0);
    expect((await call('patch', `/farmers/${f.id}/status`, { status: 'SUSPENDED', reason: 'Fraud check' })).status).toBe(200);
    expect(await live()).toBe(0);
    expect((await api().get(`${P}/me`).set(bearer(u.session.token))).status).toBe(401);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: f.id, action: 'FARMER_STATUS_CHANGED' } });
    expect(log.newValues).toMatchObject({ status: 'SUSPENDED', sessionsEnded: 1 });

    expect((await call('patch', `/farmers/${f.id}/status`, { status: 'ACTIVE' })).status).toBe(200);
    const again = await api().post(`${P}/auth/login`).send({ identifier: u.session.user.email, password: u.session.password });
    expect(again.status).toBe(200);
    expect((await call('patch', `/farmers/${f.id}/status`, { loginEnabled: false })).status).toBe(200);
    expect(await live()).toBe(0);

    await api().post(`${P}/auth/login`).send({ identifier: u.session.user.email, password: u.session.password });
    expect(await live()).toBe(1);
    expect((await call('put', `/farmers/${f.id}`, { mobile: mobile() })).status).toBe(200);
    expect(await live()).toBe(0);
  });

  it('ending the sessions also ends the app sessions and stops push to the old phone', async () => {
    const u = await roleUser('FARMER');
    const f = await farmer(p.village.id);
    expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
    const phone = async () => {
      const familyId = randomUUID();
      await prisma.appSession.create({ data: { familyId, userId: u.userId, app: 'FARMER', deviceId: `dev-${familyId}` } });
      await device(u.userId, 'FARMER', { sessionFamilyId: familyId });
      return familyId;
    };
    const endOf = (familyId: string) =>
      prisma.appSession.findUniqueOrThrow({ where: { familyId }, select: { endedAt: true, endReason: true } });
    const tokens = () => prisma.deviceToken.count({ where: { userId: u.userId } });

    const suspended = await phone();
    await device(u.userId); // a token without a session row
    expect(await tokens()).toBe(2);
    expect((await call('patch', `/farmers/${f.id}/status`, { status: 'SUSPENDED', reason: 'Fraud check' })).status).toBe(200);
    expect(await tokens()).toBe(0);
    expect(await endOf(suspended)).toMatchObject({ endedAt: expect.any(Date), endReason: 'INACTIVE' });

    const cap = capturePushes();
    try {
      await notify({ template: 'BIRTHDAY_FARMER', userIds: [u.userId], vars: { name: 'A' } });
      await cap.settle();
      expect(cap.users()).toEqual([]);
    } finally {
      cap.restore();
    }

    expect((await call('patch', `/farmers/${f.id}/status`, { status: 'ACTIVE' })).status).toBe(200);
    const changed = await phone();
    expect((await call('put', `/farmers/${f.id}`, { mobile: mobile() })).status).toBe(200);
    expect(await tokens()).toBe(0);
    expect(await endOf(changed)).toMatchObject({ endedAt: expect.any(Date), endReason: 'MOBILE_CHANGED' });
  });
});

describe('Farmer Management: Unassigned queue, assignment options, reassignment, bulk assign', () => {
  let p: Places;
  let offA: Data, offSusp: Data, offOut: Data, offAny: Data, offFar: Data;
  let dA: Data, dSusp: Data, dOut: Data, dNoFarmers: Data;
  let f: Data[];
  beforeAll(async () => {
    p = await places();
    offA = await officer([p.district.id], 'Asha');
    offSusp = await officer([p.district.id], 'Suresh');
    offOut = await officer([p.district.id], 'Omkar');
    offAny = await officer([], 'Anil');
    offFar = await officer([p.otherDistrict.id], 'Farhan');
    dA = await distributor(p.tier.id, [p.district.id]);
    dSusp = await distributor(p.tier.id, [p.district.id]);
    dOut = await distributor(p.tier.id, [p.district.id]);
    dNoFarmers = await distributor(p.noFarmers.id, [p.district.id]);
    // One farmer per reason, then one fully assigned (f[6]); created in this order.
    f = [];
    f.push(await farmer(p.village.id, { distributorId: dA.id }));
    f.push(await farmer(p.village.id, { officerId: offSusp.id, distributorId: dA.id }));
    f.push(await farmer(p.village.id, { officerId: offOut.id, distributorId: dA.id }));
    f.push(await farmer(p.village.id, { officerId: offA.id }));
    f.push(await farmer(p.village.id, { officerId: offA.id, distributorId: dSusp.id }));
    f.push(await farmer(p.village.id, { officerId: offA.id, distributorId: dOut.id }));
    f.push(await farmer(p.village.id, { officerId: offA.id, distributorId: dA.id }));
    // Later changes that make the assignments unusable.
    expect((await call('patch', `/officers/${offSusp.id}/status`, { status: 'SUSPENDED', reason: 'On leave' })).status).toBe(200);
    await prisma.officerArea.deleteMany({ where: { officerId: offOut.id } });
    await prisma.officerArea.create({ data: { officerId: offOut.id, locationId: p.otherDistrict.id } });
    expect((await call('patch', `/distributors/${dSusp.id}/account-status`, { status: 'SUSPENDED', reason: 'Dues pending' })).status).toBe(
      200,
    );
    await prisma.distributorArea.deleteMany({ where: { distributorId: dOut.id } });
    await prisma.distributorArea.create({ data: { distributorId: dOut.id, locationId: p.otherDistrict.id } });
  });

  const queue = async (q: Record<string, string> = {}, s?: Session) => {
    const res = await call(
      'get',
      `/farmers/unassigned?${new URLSearchParams({ locationId: p.village.id, limit: '100', ...q })}`,
      undefined,
      s,
    );
    expect(res.status).toBe(200);
    return res.body as {
      data: { id: string; reasons: string[]; officer: unknown; distributor: unknown; isNew: boolean }[];
      meta: { total: number };
    };
  };

  it('lists each of the six reasons, newest first; missing=officer / distributor; OWN scope', async () => {
    const all = await queue();
    expect(all.data.map((x) => x.id)).toEqual(
      f
        .slice(0, 6)
        .map((x) => x.id)
        .reverse(),
    );
    expect(all.meta.total).toBe(6);
    expect(all.data.map((x) => x.reasons)).toEqual([
      ['DISTRIBUTOR_OUT_OF_AREA'],
      ['DISTRIBUTOR_INACTIVE'],
      ['NO_DISTRIBUTOR'],
      ['OFFICER_OUT_OF_AREA'],
      ['OFFICER_INACTIVE'],
      ['NO_OFFICER'],
    ]);
    expect(all.data[4]).toMatchObject({
      isNew: true,
      officer: { id: offSusp.id, status: 'SUSPENDED' },
      distributor: { id: dA.id, accountStatus: 'ACTIVE' },
    });
    expect((await queue({ missing: 'officer' })).data.map((x) => x.id)).toEqual(
      f
        .slice(0, 3)
        .map((x) => x.id)
        .reverse(),
    );
    expect((await queue({ missing: 'distributor' })).data.map((x) => x.id)).toEqual(
      f
        .slice(3, 6)
        .map((x) => x.id)
        .reverse(),
    );
    expect((await queue({ sortOrder: 'asc', limit: '2' })).data.map((x) => x.id)).toEqual([f[0]!.id, f[1]!.id]);
    expect((await queue({ search: String(f[2]!.code) })).data.map((x) => x.id)).toEqual([f[2]!.id]);
    expect((await queue({ source: 'APP' })).data).toEqual([]);

    const mine = await createUser({ 'farmers:list': 'OWN', 'farmers:create': 'ALL' });
    const own = await farmer(p.village.id, {}, mine);
    expect((await queue({}, mine)).data.map((x) => x.id)).toEqual([own.id]);
    expect((await call('get', '/farmers/unassigned', undefined, await createUser({ 'farmers:view': 'ALL' }))).status).toBe(403);
    await call('delete', `/farmers/${own.id}`);
  });

  it('assignment options cover the village (Officers without Districts too)', async () => {
    const res = await call('get', `/farmers/${f[3]!.id}/assignment-options`);
    expect(res.status).toBe(200);
    const o = res.body.data;
    expect(o.village).toMatchObject({ id: p.village.id, name: p.village.name });
    expect(o.village.path).toContain(p.district.name);
    const offIds = o.officers.map((x: { id: string }) => x.id);
    expect(offIds).toEqual(expect.arrayContaining([offA.id, offAny.id]));
    expect(offIds).not.toContain(offSusp.id);
    expect(offIds).not.toContain(offOut.id);
    expect(offIds).not.toContain(offFar.id);
    expect(o.officers.find((x: { id: string }) => x.id === offAny.id)).toMatchObject({ anyDistrict: true, districts: [] });
    // No officer mobiles here: this route needs only farmers:edit, not officers:list / officers:view.
    for (const x of o.officers) expect(x).not.toHaveProperty('mobile');
    expect(o.officers.find((x: { id: string }) => x.id === offA.id)).toMatchObject({ anyDistrict: false, districts: [p.district.name] });
    const dIds = o.distributors.map((x: { id: string }) => x.id);
    expect(dIds).toContain(dA.id);
    for (const x of [dSusp, dOut, dNoFarmers]) expect(dIds).not.toContain(x.id);
    expect(o.distributors.find((x: { id: string }) => x.id === dA.id).tier).toEqual({ code: p.tier.code, name: p.tier.name });
    expect(
      (await call('get', `/farmers/${f[3]!.id}/assignment-options`, undefined, await createUser({ 'farmers:view': 'ALL' }))).status,
    ).toBe(403);
  });

  it('reassigns with coverage checks, 409s, history, audit and notifications', async () => {
    const target = f[0]!; // no officer, distributor dA
    const go = (body: Record<string, unknown>) => call('post', `/farmers/${target.id}/reassign`, body);
    expect((await go({ reason: 'Nothing chosen' })).status).toBe(422);
    expect((await go({ officerId: offA.id, reason: 'x' })).status).toBe(422);
    expect((await go({ officerId: offFar.id, reason: 'Wrong District' })).status).toBe(400);
    expect((await go({ officerId: offSusp.id, reason: 'Suspended officer' })).status).toBe(400);
    expect((await go({ distributorId: dOut.id, reason: 'Does not cover' })).status).toBe(400);
    expect((await go({ distributorId: dNoFarmers.id, reason: 'Tier cannot add farmers' })).status).toBe(400);
    expect((await go({ distributorId: dA.id, reason: 'Same distributor' })).status).toBe(409);
    expect((await go({ officerId: offA.id, reason: 'Stale copy', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })).status).toBe(409);

    const offUser = await roleUser('OFFICER');
    const distUser = await roleUser('DISTRIBUTOR');
    const offL = await officer([p.district.id], 'Linked');
    const dL = await distributor(p.tier.id, [p.district.id]);
    expect((await call('put', `/officers/${offL.id}/user`, { userId: offUser.userId })).status).toBe(200);
    expect((await call('put', `/distributors/${dL.id}/user`, { userId: distUser.userId })).status).toBe(200);
    const current = (await call('get', `/farmers/${target.id}`)).body.data;
    const res = await go({
      officerId: offL.id,
      distributorId: dL.id,
      reason: 'Officer covers the District now',
      expectedUpdatedAt: current.updatedAt,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ officer: { id: offL.id }, distributor: { id: dL.id }, isNew: true, lastLoginAt: null });

    const rows = await prisma.farmerAssignment.findMany({ where: { farmerId: target.id, source: 'REASSIGN' } });
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'OFFICER', fromId: null, toId: offL.id, reason: 'Officer covers the District now' }),
        expect.objectContaining({ kind: 'DISTRIBUTOR', fromId: dA.id, toId: dL.id }),
      ]),
    );
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: target.id, action: 'FARMER_REASSIGNED' } });
    expect(audit.oldValues).toEqual({ officerId: null, distributorId: dA.id });
    expect(audit.newValues).toMatchObject({
      officerId: offL.id,
      distributorId: dL.id,
      reason: 'Officer covers the District now',
      source: 'REASSIGN',
    });
    const n1 = await prisma.notification.findFirstOrThrow({ where: { userId: offUser.userId, type: 'NEW_FARMER_OFFICER' } });
    expect(n1.deepLink).toEqual({ screen: 'FARMER_DETAILS', params: { farmerId: target.id } });
    expect(n1.message).toContain(String(target.code));
    expect(n1.message).toContain(p.village.name);
    expect(await prisma.notification.count({ where: { userId: distUser.userId, type: 'NEW_FARMER_DISTRIBUTOR' } })).toBe(1);

    const hist = await call('get', `/farmers/${target.id}/assignments`);
    expect(hist.status).toBe(200);
    expect(hist.body.data[0]).toMatchObject({ source: 'REASSIGN', changedBy: { id: (await superAdmin()).user.id } });
    const officerRow = hist.body.data.find((r: { kind: string; source: string }) => r.kind === 'OFFICER' && r.source === 'REASSIGN');
    expect(officerRow).toMatchObject({ from: null, to: { id: offL.id, code: offL.code, name: 'Linked Patil' } });
    const distRow = hist.body.data.find((r: { kind: string; source: string }) => r.kind === 'DISTRIBUTOR' && r.source === 'REASSIGN');
    expect(distRow.from).toMatchObject({ id: dA.id, code: dA.code });
    // The CREATE row is older.
    expect(hist.body.data.at(-1)).toMatchObject({ source: 'CREATE', kind: 'DISTRIBUTOR', to: { id: dA.id } });
    // OWN scope: someone else's farmer.
    const ownEditor = await createUser({ 'farmers:edit': 'OWN', 'farmers:view': 'OWN' });
    expect((await call('post', `/farmers/${f[3]!.id}/reassign`, { distributorId: dA.id, reason: 'Not mine' }, ownEditor)).status).toBe(403);
    expect((await call('get', `/farmers/${f[3]!.id}/assignments`, undefined, ownEditor)).status).toBe(403);
  });

  it('bulk assign is all or nothing (422 per farmer), skips farmers that already have the value', async () => {
    const far = await farmer(p.farVillage.id);
    const before = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f[1]!.id } });
    const bad = await call('post', '/farmers/assign-bulk', {
      farmerIds: [f[1]!.id, far.id],
      officerId: offA.id,
      reason: 'Assign the queue',
    });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([{ field: 'body.farmerIds.1', message: expect.stringContaining('outside the Districts') }]);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f[1]!.id } })).officerId).toBe(before.officerId);
    expect(
      (await call('post', '/farmers/assign-bulk', { farmerIds: [f[1]!.id, f[1]!.id], officerId: offA.id, reason: 'Twice' })).status,
    ).toBe(422);
    expect((await call('post', '/farmers/assign-bulk', { farmerIds: [f[1]!.id], reason: 'No choice' })).status).toBe(422);
    const ownEditor = await createUser({ 'farmers:edit': 'OWN' });
    const own = await call('post', '/farmers/assign-bulk', { farmerIds: [f[1]!.id], officerId: offA.id, reason: 'Not mine' }, ownEditor);
    expect(own.status).toBe(422);
    expect(own.body.error.details[0].field).toBe('body.farmerIds.0');

    const res = await call('post', '/farmers/assign-bulk', {
      farmerIds: [f[1]!.id, f[2]!.id, f[6]!.id],
      officerId: offA.id,
      reason: 'Assign the queue',
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ updated: 2, skipped: 1 });
    const rows = await prisma.farmerAssignment.findMany({ where: { batchId: res.body.data.batchId } });
    expect(rows.map((r) => r.farmerId).sort()).toEqual([f[1]!.id, f[2]!.id].sort());
    expect(rows.every((r) => r.source === 'BULK_ASSIGN' && r.toId === offA.id && r.reason === 'Assign the queue')).toBe(true);
    expect(await prisma.auditLog.count({ where: { entityId: { in: [f[1]!.id, f[2]!.id] }, action: 'FARMER_REASSIGNED' } })).toBe(2);
    expect((await queue({ missing: 'officer' })).data.map((x) => x.id)).not.toContain(f[1]!.id);
  });
});

describe('Farmer Management: activity history', () => {
  it('builds the timeline from audit, assignments, documents, videos, login and education; never notes', async () => {
    const p = await places();
    const off1 = await officer([p.district.id], 'First');
    const off2 = await officer([p.district.id], 'Second');
    const u = await roleUser('FARMER'); // signs in: first login
    const f = await farmer(p.village.id, { officerId: off1.id });
    expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
    expect((await call('put', `/farmers/${f.id}`, { address: 'Behind school' })).status).toBe(200);
    expect((await call('put', `/farmers/${f.id}`, { officerId: off2.id })).status).toBe(200); // assignment row only
    expect((await call('patch', `/farmers/${f.id}/status`, { status: 'SUSPENDED', reason: 'Check' })).status).toBe(200);
    await ok(`/farmers/${f.id}/videos`, { url: 'https://youtu.be/abcdefghijk', title: 'Mulching' });
    const k1 = await upload('FARM_PHOTO', 'a.png', 'image/png', PNG);
    const k2 = await upload('FARM_PHOTO', 'b.png', 'image/png', PNG);
    await ok(`/farmers/${f.id}/documents`, { type: 'FARM_PHOTO', fileKeys: [k1, k2] });
    await ok(`/farmers/${f.id}/private-notes`, { body: 'SECRET-NOTE-TEXT' });

    const item = await prisma.contentItem.create({
      data: {
        kind: 'FARMER_VIDEO',
        status: 'PUBLISHED',
        title: { en: `Soil basics ${uid()}` },
        isLive: true,
        liveVersion: 1,
        requiredVersion: 1,
      },
    });
    try {
      await prisma.contentProgress.create({
        data: {
          contentId: item.id,
          userId: u.userId,
          version: 1,
          status: 'COMPLETED',
          watchedPercent: 100,
          firstOpenedAt: new Date(),
          completedAt: new Date(Date.now() + 1000),
        },
      });
      const res = await call('get', `/farmers/${f.id}/activity`);
      expect(res.status).toBe(200);
      const { summary, events, nextBefore } = res.body.data;
      expect(nextBefore).toBeNull();
      const types = events.map((e: { type: string }) => e.type);
      expect(types).toEqual(
        expect.arrayContaining([
          'REGISTERED',
          'USER_LINKED',
          'PROFILE_UPDATED',
          'OFFICER_CHANGED',
          'STATUS_CHANGED',
          'VIDEO_ADDED',
          'DOCUMENT_ADDED',
          'FIRST_LOGIN',
          'CONTENT_OPENED',
          'CONTENT_COMPLETED',
        ]),
      );
      // One PROFILE_UPDATED (the officer-only edit is told by the assignment row), one DOCUMENT_ADDED per upload.
      expect(types.filter((t: string) => t === 'PROFILE_UPDATED')).toHaveLength(1);
      expect(events.filter((e: { type: string }) => e.type === 'OFFICER_CHANGED').map((e: { title: string }) => e.title)).toEqual([
        'Officer changed from First Patil to Second Patil',
        'Officer set to First Patil',
      ]);
      const doc = events.find((e: { type: string }) => e.type === 'DOCUMENT_ADDED');
      expect(doc).toMatchObject({ title: '2 farm photos added', data: { type: 'FARM_PHOTO', count: 2 } });
      expect(events.find((e: { type: string }) => e.type === 'STATUS_CHANGED').actor).toMatchObject({ id: (await superAdmin()).user.id });
      expect(JSON.stringify(res.body)).not.toContain('SECRET-NOTE-TEXT');
      const ats = events.map((e: { at: string }) => new Date(e.at).getTime());
      expect([...ats].sort((a, b) => b - a)).toEqual(ats);

      expect(summary).toMatchObject({ source: 'MANUAL', plantationDate: null, schedule: null, registeredAt: f.createdAt });
      expect(summary.firstLoginAt).toBeTruthy();
      expect(summary.lastLoginAt).toBeTruthy();
      const v = summary.education.videos;
      expect(v.completed).toBeGreaterThanOrEqual(1);
      expect(v.total).toBe(v.completed + v.inProgress + v.notStarted);
      expect(summary.education.articles.total).toBeGreaterThanOrEqual(0);

      // Paging with before / limit.
      const page1 = (await call('get', `/farmers/${f.id}/activity?limit=3`)).body.data;
      expect(page1.events).toHaveLength(3);
      expect(page1.nextBefore).toBe(`${page1.events[2].at}|${page1.events[2].id}`); // opaque cursor
      const page2 = (await call('get', `/farmers/${f.id}/activity?limit=200&before=${encodeURIComponent(page1.nextBefore)}`)).body.data;
      expect(page2.events.map((e: { id: string }) => e.id)).toEqual(events.slice(3).map((e: { id: string }) => e.id));
      expect(page2.nextBefore).toBeNull();
      expect((await call('get', `/farmers/${f.id}/activity?limit=0`)).status).toBe(422);
      expect((await call('get', `/farmers/${f.id}/activity?limit=201`)).status).toBe(422);
    } finally {
      await prisma.contentItem.delete({ where: { id: item.id } });
    }

    // No login: education null.
    const plain = await farmer(p.village.id);
    const act = (await call('get', `/farmers/${plain.id}/activity`)).body.data;
    expect(act.summary).toMatchObject({ education: null, firstLoginAt: null, lastLoginAt: null });
    expect(act.events.map((e: { type: string }) => e.type)).toEqual(['REGISTERED']);
    // OWN view of someone else's farmer; deleted farmer.
    expect((await call('get', `/farmers/${plain.id}/activity`, undefined, await createUser({ 'farmers:view': 'OWN' }))).status).toBe(403);
    await call('delete', `/farmers/${plain.id}`);
    expect((await call('get', `/farmers/${plain.id}/activity`)).status).toBe(404);
  });
});

describe('Farmer Management: private notes', () => {
  it('needs farmer_notes permissions, OWN edits only own notes, keeps versions, never shows in farmer APIs', async () => {
    const p = await places();
    const f = await farmer(p.village.id);
    const path = `/farmers/${f.id}/private-notes`;
    const viewer = await createUser({ 'farmer_notes:view': 'ALL' });
    const author = await createUser({ 'farmer_notes:view': 'OWN', 'farmer_notes:create': 'ALL', 'farmer_notes:edit': 'OWN' });
    const farmersOnly = await createUser({ 'farmers:view': 'ALL', 'farmers:list': 'ALL' });
    expect((await call('get', path, undefined, farmersOnly)).status).toBe(403);
    expect((await call('post', path, { body: 'Hello there' }, viewer)).status).toBe(403);
    expect((await call('post', path, { body: '   ' }, author)).status).toBe(422);
    expect((await call('post', path, { body: 'x'.repeat(2001) }, author)).status).toBe(422);

    const mine = await ok<{ id: string; body: string; updatedAt: string; [k: string]: unknown }>(path, { body: '  PRIVATE-ONE  ' }, author);
    expect(mine).toMatchObject({ body: 'PRIVATE-ONE', edited: false, canEdit: true, createdBy: { id: author.user.id } });
    const theirs = await ok<{ id: string }>(path, { body: 'PRIVATE-TWO' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: mine.id, action: 'FARMER_NOTE_ADDED' } });
    expect(audit).toMatchObject({ entityType: 'farmer_note', newValues: { farmerId: f.id, body: 'PRIVATE-ONE' } });

    const asViewer = (await call('get', path, undefined, viewer)).body.data;
    expect(asViewer.map((n: { id: string }) => n.id)).toEqual([theirs.id, mine.id]);
    expect(asViewer.every((n: { canEdit: boolean }) => !n.canEdit)).toBe(true);
    expect((await call('get', path, undefined, author)).body.data.map((n: { id: string }) => n.id)).toEqual([mine.id]);

    const edit = (id: string, body: Record<string, unknown>, s?: Session) => call('put', `${path}/${id}`, body, s);
    expect((await edit(theirs.id, { body: 'Changed' }, author)).status).toBe(403);
    expect((await edit(mine.id, { body: 'Changed' }, viewer)).status).toBe(403);
    expect((await edit(mine.id, { body: 'Changed', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' }, author)).status).toBe(409);
    const changed = await edit(mine.id, { body: 'PRIVATE-ONE-B', expectedUpdatedAt: mine.updatedAt }, author);
    expect(changed.status).toBe(200);
    expect(changed.body.data).toMatchObject({ body: 'PRIVATE-ONE-B', edited: true, updatedBy: { id: author.user.id } });
    expect((await edit(mine.id, { body: 'PRIVATE-ONE-B' }, author)).status).toBe(200); // unchanged: no version
    expect((await edit(mine.id, { body: 'PRIVATE-ONE-C' })).status).toBe(200); // Super Admin edits any note
    const versions = (await call('get', `${path}/${mine.id}/versions`, undefined, viewer)).body.data;
    expect(versions.map((v: { body: string }) => v.body)).toEqual(['PRIVATE-ONE-B', 'PRIVATE-ONE']);
    expect(versions[1].editedBy).toMatchObject({ id: author.user.id });
    const edited = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: mine.id, action: 'FARMER_NOTE_EDITED' },
      orderBy: { createdAt: 'asc' },
    });
    expect(edited.oldValues).toEqual({ body: 'PRIVATE-ONE' });
    expect((await call('get', `${path}/${theirs.id}/versions`, undefined, author)).status).toBe(403);

    // Never part of the farmer record, list or export.
    const record = await call('get', `/farmers/${f.id}`);
    const list = await call('get', `/farmers?locationId=${p.village.id}`);
    const csv = await call('get', `/farmers/export?format=csv&locationId=${p.village.id}`);
    for (const r of [record, list]) expect(JSON.stringify(r.body)).not.toContain('PRIVATE-');
    expect(csv.text).not.toContain('PRIVATE-');

    // Another farmer's note id, a deleted farmer.
    const other = await farmer(p.village.id);
    expect((await call('put', `/farmers/${other.id}/private-notes/${mine.id}`, { body: 'Nope' })).status).toBe(404);
    await call('delete', `/farmers/${other.id}`);
    expect((await call('get', `/farmers/${other.id}/private-notes`)).status).toBe(404);
  });
});

describe('Farmer Management: My Videos', () => {
  it('accepts youtube.com / youtu.be links only, previews, adds, edits and removes (soft)', async () => {
    const p = await places();
    const f = await farmer(p.village.id);
    const preview = (url: string) => call('post', '/farmers/videos/preview', { url });
    const id = 'dQw4w9WgXcQ';
    for (const url of [
      `https://www.youtube.com/watch?v=${id}&t=30s`,
      `https://youtube.com/watch?v=${id}`,
      `http://m.youtube.com/watch?v=${id}`,
      `https://youtu.be/${id}?si=abc`,
      `https://www.youtube.com/shorts/${id}`,
      `https://www.youtube.com/embed/${id}`,
      `https://www.youtube.com/live/${id}`,
    ]) {
      const r = await preview(url);
      expect(r.status, url).toBe(200);
      expect(r.body.data).toEqual({
        videoId: id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: null,
        thumbnailUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      });
    }
    for (const url of [
      `https://vimeo.com/${id}`,
      `https://music.youtube.com/watch?v=${id}`,
      'https://www.youtube.com/watch',
      'https://youtu.be/short',
      `ftp://youtu.be/${id}`,
      `https://www.youtube.com/channel/${id}`,
      'not a link',
    ]) {
      const r = await preview(url);
      expect(r.status, url).toBe(422);
      expect(r.body.error.details).toEqual([{ field: 'body.url', message: 'Enter a youtube.com or youtu.be video link' }]);
    }

    const path = `/farmers/${f.id}/videos`;
    const v1 = await ok<{ id: string; title: string; [k: string]: unknown }>(path, { url: `https://youtu.be/${id}` });
    expect(v1).toMatchObject({ videoId: id, title: `YouTube video ${id}`, url: `https://www.youtube.com/watch?v=${id}` });
    expect((await call('post', path, { url: `https://www.youtube.com/shorts/${id}` })).status).toBe(409);
    const v2 = await ok<{ id: string }>(path, { url: 'https://www.youtube.com/watch?v=abcdefghijk', title: 'Drip irrigation' });
    expect((await call('get', path)).body.data.map((v: { id: string }) => v.id)).toEqual([v2.id, v1.id]);
    expect((await call('post', path, { url: 'https://youtu.be/bbbbbbbbbbb', title: '' })).status).toBe(422);

    const edited = await call('put', `${path}/${v1.id}`, { title: 'Soil health' });
    expect(edited.body.data).toMatchObject({ title: 'Soil health', videoId: id });
    expect((await call('put', `${path}/${v1.id}`, { url: 'https://youtu.be/abcdefghijk' })).status).toBe(409);
    const moved = await call('put', `${path}/${v1.id}`, { url: 'https://youtu.be/ccccccccccc' });
    expect(moved.body.data).toMatchObject({ videoId: 'ccccccccccc', title: 'YouTube video ccccccccccc' });
    expect((await call('put', `${path}/${v1.id}`, {})).status).toBe(422);

    expect((await call('delete', `${path}/${v2.id}`)).status).toBe(200);
    expect((await call('get', path)).body.data.map((v: { id: string }) => v.id)).toEqual([v1.id]);
    expect((await call('delete', `${path}/${v2.id}`)).status).toBe(404);
    expect(await prisma.farmerVideo.findUniqueOrThrow({ where: { id: v2.id } })).toMatchObject({ deletedAt: expect.any(Date) });
    // A removed video may be added again.
    expect((await call('post', path, { url: 'https://www.youtube.com/watch?v=abcdefghijk' })).status).toBe(201);
    const actions = (await prisma.auditLog.findMany({ where: { entityId: f.id, action: { startsWith: 'FARMER_VIDEO_' } } })).map(
      (a) => a.action,
    );
    expect(actions.sort()).toEqual([
      'FARMER_VIDEO_ADDED',
      'FARMER_VIDEO_ADDED',
      'FARMER_VIDEO_ADDED',
      'FARMER_VIDEO_REMOVED',
      'FARMER_VIDEO_UPDATED',
      'FARMER_VIDEO_UPDATED',
    ]);

    // Up to 50 live videos.
    const full = await farmer(p.village.id);
    await prisma.farmerVideo.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        farmerId: full.id,
        url: 'https://www.youtube.com/watch?v=x',
        videoId: `v${String(i).padStart(10, '0')}`,
        title: `V${i}`,
        thumbnailUrl: 'https://i.ytimg.com/x',
      })),
    });
    const over = await call('post', `/farmers/${full.id}/videos`, { url: 'https://youtu.be/ddddddddddd' });
    expect(over.status).toBe(422);
    expect(over.body.error.details[0].field).toBe('body.url');

    // Permissions.
    const viewer = await createUser({ 'farmers:view': 'ALL' });
    expect((await call('get', path, undefined, viewer)).status).toBe(200);
    expect((await call('post', path, { url: 'https://youtu.be/eeeeeeeeeee' }, viewer)).status).toBe(403);
    expect((await call('post', '/farmers/videos/preview', { url: 'https://youtu.be/eeeeeeeeeee' }, viewer)).status).toBe(403);
  });
});

describe('Farmer Management: documents and file access', () => {
  it('checks purpose, counts and fields; groups by IST upload date; files open for ALL / OWN creator / the farmer only', async () => {
    const p = await places();
    const creator = await createUser({ 'farmers:create': 'ALL', 'farmers:view': 'OWN', 'farmers:edit': 'OWN' });
    const f = await farmer(p.village.id, {}, creator);
    const path = `/farmers/${f.id}/documents`;
    const r1 = await upload('SOIL_REPORT', 'r1.pdf', 'application/pdf', PDF);
    const r2 = await upload('SOIL_REPORT', 'r2.pdf', 'application/pdf', PDF);
    const fake = (n: number) => Array.from({ length: n }, (_, i) => `uploads/x/${i}.pdf`);

    const bad = async (body: Record<string, unknown>, field: string) => {
      const r = await call('post', path, body);
      expect(r.status, JSON.stringify(body)).toBe(422);
      expect(r.body.error.details.map((d: { field: string }) => d.field)).toContain(field);
    };
    await bad({ type: 'SOIL_REPORT', fileKeys: fake(6) }, 'body.fileKeys');
    await bad({ type: 'FARM_PHOTO', fileKeys: fake(11) }, 'body.fileKeys');
    await bad({ type: 'SOIL_REPORT', fileKeys: [] }, 'body.fileKeys');
    await bad({ type: 'PRODUCT_BILL', fileKeys: fake(1), reportDate: '2026-01-01' }, 'body.reportDate');
    await bad({ type: 'FARM_PHOTO', fileKeys: fake(1), labName: 'Lab' }, 'body.labName');
    await bad({ type: 'FARM_PHOTO', fileKeys: fake(1), purchaseDate: '2026-01-01' }, 'body.purchaseDate');
    const tomorrow = new Date(Date.now() + 330 * 60_000 + 86_400_000).toISOString().slice(0, 10);
    await bad({ type: 'SOIL_REPORT', fileKeys: fake(1), reportDate: tomorrow }, 'body.reportDate');
    await bad({ type: 'OTHER', fileKeys: fake(1) }, 'body.type');
    // Upload purpose must equal the type.
    expect((await call('post', path, { type: 'PRODUCT_BILL', fileKeys: [r1] })).status).toBe(400);

    const soil = await call('post', path, {
      type: 'SOIL_REPORT',
      fileKeys: [r1, r2],
      reportDate: daysAgo(5),
      labName: 'Krishi Lab',
      note: 'Before sowing',
    });
    expect(soil.status).toBe(201);
    expect(soil.body.data).toHaveLength(2);
    expect(soil.body.data[0]).toMatchObject({
      type: 'SOIL_REPORT',
      fileKey: r1,
      fileName: 'r1.pdf',
      mimeType: 'application/pdf',
      uploadDate: todayIst(),
      reportDate: daysAgo(5),
      labName: 'Krishi Lab',
      purchaseDate: null,
      uploadedByFarmer: false,
      hiddenByFarmerAt: null,
      uploadedBy: { id: (await superAdmin()).user.id },
    });
    expect((await call('post', path, { type: 'SOIL_REPORT', fileKeys: [r1] })).status).toBe(400); // already used
    const bill = await upload('PRODUCT_BILL', 'bill.png', 'image/png', PNG);
    const photo = await upload('FARM_PHOTO', 'farm.png', 'image/png', PNG);
    expect((await call('post', path, { type: 'PRODUCT_BILL', fileKeys: [bill], purchaseDate: daysAgo(1) })).status).toBe(201);
    expect((await call('post', path, { type: 'FARM_PHOTO', fileKeys: [photo] })).status).toBe(201);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: f.id, action: 'FARMER_DOCUMENTS_ADDED' },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.newValues).toMatchObject({ type: 'SOIL_REPORT', count: 2 });

    // A file the farmer hid in the app is still listed.
    await prisma.farmerDocument.updateMany({ where: { fileKey: photo }, data: { hiddenByFarmerAt: new Date() } });
    const all = (await call('get', path)).body.data;
    expect(all.map((d: { type: string }) => d.type)).toEqual(['FARM_PHOTO', 'PRODUCT_BILL', 'SOIL_REPORT', 'SOIL_REPORT']);
    expect(all[0].hiddenByFarmerAt).toBeTruthy();
    expect((await call('get', `${path}?type=SOIL_REPORT`)).body.data).toHaveLength(2);
    expect((await call('get', `${path}?type=NOPE`)).status).toBe(422);

    // File access through GET /files/url.
    const open = (s: Session, key: string) => call('get', `/files/url?fileKey=${encodeURIComponent(key)}`, undefined, s);
    const viewerAll = await createUser({ 'farmers:view': 'ALL' });
    const viewerOwn = await createUser({ 'farmers:view': 'OWN' });
    const stranger = await createUser({ 'users:list': 'ALL' });
    const fu = await roleUser('FARMER');
    expect((await call('put', `/farmers/${f.id}/user`, { userId: fu.userId })).status).toBe(200);
    expect((await open(viewerAll, r1)).status).toBe(200);
    expect((await open(creator, r1)).status).toBe(200); // OWN scope, created the farmer
    expect((await open(fu.session, photo)).status).toBe(200); // the farmer
    expect((await open(viewerOwn, r1)).status).toBe(404);
    expect((await open(stranger, bill)).status).toBe(404);
    // OWN creator may read and add documents of their farmer only.
    expect((await call('get', path, undefined, creator)).status).toBe(200);
    expect((await call('get', path, undefined, viewerOwn)).status).toBe(403);

    // The farmer photo (refType farmer) follows the same rule.
    const fp = await upload('FARMER_PHOTO', 'face.png', 'image/png', PNG);
    expect((await call('put', `/farmers/${f.id}`, { photoKey: fp })).body.data.photoKey).toBe(fp);
    expect((await open(viewerAll, fp)).status).toBe(200);
    expect((await open(viewerOwn, fp)).status).toBe(404);
    // Deleted farmer: no access (except Super Admin / uploader).
    await call('delete', `/farmers/${f.id}`);
    expect((await open(viewerAll, r1)).status).toBe(404);
    expect((await call('get', path)).status).toBe(404);
  });
});

describe('Farmer Management: CSV export', () => {
  it('needs farmers:export, exports the filtered list with a BOM, honours OWN scope and audits', async () => {
    const p = await places();
    const off = await officer([p.district.id]);
    const a = await farmer(p.village.id, { officerId: off.id });
    const exporterOwn = await createUser({ 'farmers:export': 'OWN', 'farmers:create': 'ALL' });
    const own = await farmer(p.village.id, { firstName: 'Mine' }, exporterOwn);
    const csv = (q: string, s?: Session) => call('get', `/farmers/export?${q}`, undefined, s);

    expect((await csv(`format=csv&locationId=${p.village.id}`, await createUser({ 'farmers:list': 'ALL' }))).status).toBe(403);
    expect((await csv(`format=xlsx&locationId=${p.village.id}`)).status).toBe(422);
    expect((await csv(`locationId=${p.village.id}`)).status).toBe(422);

    const res = await csv(`format=csv&locationId=${p.village.id}&sortBy=code&sortOrder=asc`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
    expect(res.headers['content-disposition']).toBe(`attachment; filename="farmers-${todayIst().replace(/-/g, '')}.csv"`);
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    const lines = res.text.slice(1).trim().split('\r\n');
    expect(lines[0]).toBe('Farmer ID,Name,Mobile,Village,Officer,Distributor,Source,Status,Registered,New');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(String(a.code));
    expect(lines[1]).toContain(`${off.code} Ravi Patil`);
    expect(lines[1]).toContain(`,MANUAL,ACTIVE,${todayIst()},Yes`);
    expect((await csv(`format=csv&locationId=${p.village.id}&officerId=none`)).text).not.toContain(String(a.code));

    const mine = await csv(`format=csv&locationId=${p.village.id}`, exporterOwn);
    expect(mine.status).toBe(200);
    const rows = mine.text.slice(1).trim().split('\r\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain(String(own.code));
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: 'FARMER_EXPORTED', actorId: exporterOwn.user.id } });
    expect(log.newValues).toMatchObject({ count: 1, filters: { locationId: p.village.id } });
  });
});

describe('Farmer Management: officer deactivation history', () => {
  it('writes one OFFICER_DEACTIVATION row per moved farmer (one batch) and sends no new-farmer notification', async () => {
    const p = await places();
    const leaving = await officer([p.district.id], 'Leaving');
    const replacement = await officer([p.district.id], 'Replacing');
    const ru = await roleUser('OFFICER');
    expect((await call('put', `/officers/${replacement.id}/user`, { userId: ru.userId })).status).toBe(200);
    const a = await farmer(p.village.id, { officerId: leaving.id });
    const b = await farmer(p.village2.id, { officerId: leaving.id });
    const res = await call('post', `/officers/${leaving.id}/deactivate`, {
      replacementOfficerId: replacement.id,
      reason: 'Resigned from SCT',
    });
    expect(res.status).toBe(200);
    const rows = await prisma.farmerAssignment.findMany({ where: { source: 'OFFICER_DEACTIVATION', fromId: leaving.id } });
    expect(rows.map((r) => r.farmerId).sort()).toEqual([a.id, b.id].sort());
    expect(new Set(rows.map((r) => r.batchId)).size).toBe(1);
    expect(rows[0]).toMatchObject({ kind: 'OFFICER', toId: replacement.id, reason: 'Resigned from SCT', batchId: expect.any(String) });
    expect(await prisma.notification.count({ where: { userId: ru.userId, type: 'NEW_FARMER_OFFICER' } })).toBe(0);
    const hist = (await call('get', `/farmers/${a.id}/assignments`)).body.data;
    expect(hist[0]).toMatchObject({ source: 'OFFICER_DEACTIVATION', from: { id: leaving.id }, to: { id: replacement.id } });
  });
});

// ── Review fixes: concurrency, paging and leaks ─────────────────────────────
/**
 * The test database ("prisma dev") serves one session, so two requests can never really wait on each other's
 * row locks here. Instead, every interactive transaction of the app is wrapped: its row-lock statements
 * ($queryRaw … FOR UPDATE / FOR SHARE) are recorded in order, and `beforeLock` may change data in the same
 * transaction just before a lock is taken — exactly what a concurrent request that committed first looks like.
 */
type Raw = { sql: string; values: unknown[] };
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
              if (/FOR (UPDATE|SHARE)/.test(q.sql)) {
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
  /** The locked table and row id of each lock statement, in order. */
  const order = () => locks.map((l) => `${/FROM (\w+)/.exec(l.sql)![1]}:${String(l.values[0])}`);
  return { locks, order, restore: () => spy.mockRestore() };
}
const isLockOf = (q: Raw, table: string, id: string) => q.sql.includes(`FROM ${table} `) && q.values[0] === id;

describe('Farmer Management: concurrent changes (review fixes)', () => {
  let p: Places;
  beforeAll(async () => {
    p = await places();
  });

  it('bulk assign locks Officer then every farmer in id order before writing or notifying: a stale farmer refuses all, no push', async () => {
    const u = await roleUser('OFFICER');
    const o = await officer([p.district.id], 'Pushed');
    expect((await call('put', `/officers/${o.id}/user`, { userId: u.userId })).status).toBe(200);
    const [f1, f2] = [await farmer(p.village.id), await farmer(p.village.id)].sort((a, b) => (a.id < b.id ? -1 : 1));
    await device(u.userId, 'OFFICER');
    const pushed = capturePushes();
    // f2 (the higher id) is edited by someone else, committed just before the bulk request locks it.
    const t = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_farmer_profiles', f2!.id))
        await tx.farmerProfile.update({ where: { id: f2!.id }, data: { address: 'Changed meanwhile' } });
    });
    try {
      const res = await call('post', '/farmers/assign-bulk', { farmerIds: [f2!.id, f1!.id], officerId: o.id, reason: 'Assign the queue' });
      expect(res.status).toBe(409);
      // One lock order everywhere: the Officer, then farmers by id (whatever the request order).
      expect(t.order()).toEqual([`sct_officer_profiles:${o.id}`, `sct_farmer_profiles:${f1!.id}`, `sct_farmer_profiles:${f2!.id}`]);
      await pushed.settle();
      expect(pushed.users().filter((id) => id === u.userId)).toEqual([]);
    } finally {
      t.restore();
      pushed.restore();
    }
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f1!.id } })).officerId).toBeNull();
    expect(await prisma.notification.count({ where: { userId: u.userId, type: 'NEW_FARMER_OFFICER' } })).toBe(0);

    // Unchanged farmers: same lock order, then all are written and notified.
    const t2 = interceptTransactions();
    try {
      const ok2 = await call('post', '/farmers/assign-bulk', { farmerIds: [f2!.id, f1!.id], officerId: o.id, reason: 'Assign the queue' });
      expect(ok2.status).toBe(200);
      expect(t2.order()).toEqual([`sct_officer_profiles:${o.id}`, `sct_farmer_profiles:${f1!.id}`, `sct_farmer_profiles:${f2!.id}`]);
    } finally {
      t2.restore();
    }
    expect(await prisma.notification.count({ where: { userId: u.userId, type: 'NEW_FARMER_OFFICER' } })).toBe(2);
  });

  it('bulk assign re-checks the Officer under its lock: deactivated meanwhile refuses the whole batch (422 per farmer)', async () => {
    const x = await officer([p.district.id], 'Leaving');
    const f = await farmer(p.village.id);
    const t = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_officer_profiles', x.id))
        await tx.officerProfile.update({ where: { id: x.id }, data: { status: 'DEACTIVATED' } });
    });
    try {
      const res = await call('post', '/farmers/assign-bulk', { farmerIds: [f.id], officerId: x.id, reason: 'Assign the queue' });
      expect(res.status).toBe(422);
      expect(res.body.error.details).toEqual([{ field: 'body.farmerIds.0', message: expect.stringContaining('not active') }]);
    } finally {
      t.restore();
    }
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).officerId).toBeNull();
  });

  it('reassign re-checks Officer / Distributor under their lock (taken before the farmer): changed meanwhile → 400', async () => {
    const x = await officer([p.district.id], 'Leaving');
    const d = await distributor(p.tier.id, [p.district.id]);
    const f = await farmer(p.village.id);
    const t = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_officer_profiles', x.id))
        await tx.officerProfile.update({ where: { id: x.id }, data: { status: 'DEACTIVATED' } });
    });
    try {
      const res = await call('post', `/farmers/${f.id}/reassign`, { officerId: x.id, distributorId: d.id, reason: 'Give to the officer' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('not active');
      expect(t.order()).toEqual([`sct_officer_profiles:${x.id}`, `sct_distributor_profiles:${d.id}`, `sct_farmer_profiles:${f.id}`]);
    } finally {
      t.restore();
    }
    expect(await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({ officerId: null, distributorId: null });
    expect(await prisma.farmerAssignment.count({ where: { farmerId: f.id, source: 'REASSIGN' } })).toBe(0);

    const t2 = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_distributor_profiles', d.id))
        await tx.distributorProfile.update({ where: { id: d.id }, data: { accountStatus: 'SUSPENDED' } });
    });
    try {
      const res = await call('post', `/farmers/${f.id}/reassign`, { distributorId: d.id, reason: 'Give to the distributor' });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('not active');
    } finally {
      t2.restore();
    }
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).distributorId).toBeNull();
  });

  it('officer deactivation locks the officers, then the farmers it moves; history, move and count cover that same set', async () => {
    const leaving = await officer([p.district.id], 'Leaving');
    const replacement = await officer([p.district.id], 'Replacing');
    const other = await officer([p.district.id], 'Other');
    const stays = await farmer(p.village.id, { officerId: leaving.id });
    const moving = await farmer(p.village2.id, { officerId: leaving.id });
    // `moving` is reassigned to another officer, committed just before the deactivation locks the farmers.
    const t = interceptTransactions(async (q, tx) => {
      if (q.sql.includes('FROM sct_farmer_profiles WHERE officer_id'))
        await tx.farmerProfile.update({ where: { id: moving.id }, data: { officerId: other.id } });
    });
    try {
      const res = await call('post', `/officers/${leaving.id}/deactivate`, {
        replacementOfficerId: replacement.id,
        reason: 'Resigned from SCT',
      });
      expect(res.status).toBe(200);
      expect(t.locks.map((l) => /FROM (\w+)/.exec(l.sql)![1])).toEqual([
        'sct_officer_profiles',
        'sct_distributor_profiles',
        'sct_farmer_profiles',
        'sct_officer_tasks', // step 18a: the officer's open tasks move too
      ]);
    } finally {
      t.restore();
    }
    const rows = await prisma.farmerAssignment.findMany({ where: { source: 'OFFICER_DEACTIVATION', fromId: leaving.id } });
    expect(rows.map((r) => r.farmerId)).toEqual([stays.id]);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: moving.id } })).officerId).toBe(other.id);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: stays.id } })).officerId).toBe(replacement.id);
    expect((await prisma.officerReassignment.findFirstOrThrow({ where: { officerId: leaving.id } })).farmers).toBe(1);
  });

  it('officer deactivation re-checks the officer after its lock: deactivated meanwhile → 400, nothing moved', async () => {
    const leaving = await officer([p.district.id], 'Leaving');
    const replacement = await officer([p.district.id], 'Replacing');
    const f = await farmer(p.village.id, { officerId: leaving.id });
    const t = interceptTransactions(async (q, tx) => {
      if (q.sql.includes('FROM sct_officer_profiles WHERE id IN'))
        await tx.officerProfile.update({ where: { id: leaving.id }, data: { status: 'DEACTIVATED' } });
    });
    try {
      const res = await call('post', `/officers/${leaving.id}/deactivate`, {
        replacementOfficerId: replacement.id,
        reason: 'Resigned from SCT',
      });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('already deactivated');
    } finally {
      t.restore();
    }
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).officerId).toBe(leaving.id);
    expect(await prisma.farmerAssignment.count({ where: { source: 'OFFICER_DEACTIVATION', fromId: leaving.id } })).toBe(0);
  });

  it('the 50-video limit and the duplicate check are repeated under the farmer lock', async () => {
    const f = await farmer(p.village.id);
    const vid = (i: number) => `v${String(i).padStart(10, '0')}`;
    const row = (farmerId: string, videoId: string) => ({
      farmerId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      videoId,
      title: `Video ${videoId}`,
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    });
    await prisma.farmerVideo.createMany({ data: Array.from({ length: 49 }, (_, i) => row(f.id, vid(i))) });
    // Another add committed just before this one locks the farmer (this one passed the fast check at 49).
    const t = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_farmer_profiles', f.id)) await tx.farmerVideo.create({ data: row(f.id, vid(49)) });
    });
    try {
      const res = await call('post', `/farmers/${f.id}/videos`, { url: 'https://youtu.be/AAAAAAAAAAA', title: 'One too many' });
      expect(res.status).toBe(422);
      expect(res.body.error.details).toEqual([{ field: 'body.url', message: 'A farmer can have up to 50 videos. Remove one first.' }]);
    } finally {
      t.restore();
    }
    // (The simulated add shared the refused transaction, so it was rolled back with it.)
    expect(await prisma.farmerVideo.count({ where: { farmerId: f.id, deletedAt: null } })).toBe(49);

    // The same video added by someone else meanwhile: 409, one copy.
    const g = await farmer(p.village.id);
    const t2 = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_farmer_profiles', g.id)) await tx.farmerVideo.create({ data: row(g.id, 'CCCCCCCCCCC') });
    });
    try {
      expect((await call('post', `/farmers/${g.id}/videos`, { url: 'https://youtu.be/CCCCCCCCCCC', title: 'Same' })).status).toBe(409);
    } finally {
      t2.restore();
    }
    expect(await prisma.farmerVideo.count({ where: { farmerId: g.id, deletedAt: null } })).toBe(0);
  });

  it('PUT /farmers/:id with expectedUpdatedAt: 409 when the farmer changed since the form loaded it', async () => {
    const o1 = await officer([p.district.id], 'Former');
    const o2 = await officer([p.district.id], 'Newer');
    const f = await farmer(p.village.id, { officerId: o1.id });
    const loaded = (await call('get', `/farmers/${f.id}`)).body.data;
    // Someone reassigns the farmer while the edit form is open.
    expect((await call('post', `/farmers/${f.id}/reassign`, { officerId: o2.id, reason: 'Moved to the new officer' })).status).toBe(200);
    const stale = await call('put', `/farmers/${f.id}`, {
      address: 'Near the temple',
      officerId: o1.id,
      expectedUpdatedAt: loaded.updatedAt,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This farmer was changed by someone else. Reload and try again.');
    // No change at all from a stale copy is refused too.
    expect((await call('put', `/farmers/${f.id}`, { expectedUpdatedAt: loaded.updatedAt })).status).toBe(409);
    expect(await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({ officerId: o2.id, address: null });
    expect(await prisma.farmerAssignment.count({ where: { farmerId: f.id, source: 'EDIT' } })).toBe(0);

    // Changed between the read and the write: caught under the row lock.
    const fresh = (await call('get', `/farmers/${f.id}`)).body.data;
    const t = interceptTransactions(async (q, tx) => {
      if (isLockOf(q, 'sct_farmer_profiles', f.id))
        await tx.farmerProfile.update({ where: { id: f.id }, data: { farmAddress: 'Changed meanwhile' } });
    });
    try {
      const racing = await call('put', `/farmers/${f.id}`, { address: 'Near the temple', expectedUpdatedAt: fresh.updatedAt });
      expect(racing.status).toBe(409);
      expect(racing.body.error.message).toBe('This farmer was changed by someone else. Reload and try again.');
    } finally {
      t.restore();
    }
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).address).toBeNull();

    const latest = (await call('get', `/farmers/${f.id}`)).body.data;
    const saved = await call('put', `/farmers/${f.id}`, { address: 'Near the temple', expectedUpdatedAt: latest.updatedAt });
    expect(saved.status).toBe(200);
    expect(saved.body.data).toMatchObject({ address: 'Near the temple', officer: { id: o2.id } });
    expect((await call('put', `/farmers/${f.id}`, { address: 'x', expectedUpdatedAt: 'yesterday' })).status).toBe(422);
  });
});

describe('Farmer Management: activity paging and content (review fixes)', () => {
  it('pages through ties and sub-millisecond times with the opaque cursor: every event exactly once', async () => {
    const p = await places();
    const f = await farmer(p.village.id);
    const T = '2020-03-01T10:00:00';
    const at = (micros: string) => `${T}.${micros}Z`;
    const assign = (ts: string) =>
      prisma.$executeRaw`INSERT INTO sct_farmer_assignments (farmer_id, kind, to_id, source, created_at)
        VALUES (${f.id}::uuid, 'OFFICER', ${randomUUID()}::uuid, 'OTHER', ${ts}::timestamptz)`;
    // One write: several rows with the very same time; others in the same millisecond, microseconds apart.
    for (let i = 0; i < 3; i++) await assign(at('000100'));
    await assign(at('000700'));
    await assign(at('000300'));
    await prisma.$executeRaw`INSERT INTO sct_farmer_assignments (farmer_id, kind, to_id, source, created_at)
      VALUES (${f.id}::uuid, 'DISTRIBUTOR', ${randomUUID()}::uuid, 'OTHER', ${'2020-03-01T09:59:59.999900Z'}::timestamptz)`;
    for (let i = 0; i < 2; i++)
      await prisma.$executeRaw`INSERT INTO audit_logs (action, entity_type, entity_id, new_values, created_at)
        VALUES ('FARMER_STATUS_CHANGED', 'farmer', ${f.id}, ${JSON.stringify({ status: 'SUSPENDED' })}::jsonb, ${at('000500')}::timestamptz)`;
    // Officer-only profile updates: not shown, but they still take part in paging.
    for (let i = 0; i < 3; i++)
      await prisma.$executeRaw`INSERT INTO audit_logs (action, entity_type, entity_id, new_values, created_at)
        VALUES ('FARMER_UPDATED', 'farmer', ${f.id}, ${JSON.stringify({ officerId: f.id })}::jsonb, ${at('000200')}::timestamptz)`;
    for (const type of ['FARM_PHOTO', 'FARM_PHOTO', 'SOIL_REPORT'])
      await prisma.$executeRaw`INSERT INTO sct_farmer_documents (farmer_id, type, file_key, upload_date, created_at)
        VALUES (${f.id}::uuid, ${type}::farmer_document_type, ${`test/${uid()}`}, '2020-03-01', ${at('000400')}::timestamptz)`;

    type Ev = { id: string; type: string; at: string };
    const get = async (q: string) => {
      const res = await call('get', `/farmers/${f.id}/activity?${q}`);
      expect(res.status, q).toBe(200);
      return res.body.data as { events: Ev[]; nextBefore: string | null };
    };
    const all = await get('limit=200');
    expect(all.nextBefore).toBeNull();
    const ids = all.events.map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    // REGISTERED, 5 assignments + 2 status changes + 2 upload events in the T millisecond, 1 just before it.
    expect(all.events.filter((e) => e.at === `${T}.000Z`)).toHaveLength(9);
    expect(all.events.map((e) => e.type)).toEqual(['REGISTERED', ...all.events.slice(1, 10).map((e) => e.type), 'DISTRIBUTOR_CHANGED']);
    expect(all.events.filter((e) => e.type === 'DOCUMENT_ADDED')).toHaveLength(2);

    for (const limit of [1, 2, 3, 4]) {
      const seen: string[] = [];
      let before: string | null = null;
      for (let i = 0; i < 50; i++) {
        const page = await get(`limit=${limit}${before ? `&before=${encodeURIComponent(before)}` : ''}`);
        expect(page.events.length).toBeLessThanOrEqual(limit);
        seen.push(...page.events.map((e) => e.id));
        before = page.nextBefore;
        if (!before) break;
        expect(before).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z\|[a-z]+:[0-9a-f-]+$/);
      }
      expect(seen, `limit=${limit}`).toEqual(ids);
    }

    // A plain ISO time still works: events strictly before it.
    expect((await get(`limit=200&before=${encodeURIComponent(`${T}.000Z`)}`)).events.map((e) => e.type)).toEqual(['DISTRIBUTOR_CHANGED']);
    expect((await call('get', `/farmers/${f.id}/activity?before=yesterday`)).status).toBe(422);
    expect((await call('get', `/farmers/${f.id}/activity?before=${encodeURIComponent(`${T}.000Z|drop table`)}`)).status).toBe(422);
  });

  it('shows the linked user’s progress on farmer education items only (not Distributor App content)', async () => {
    const p = await places();
    const u = await roleUser('FARMER');
    const f = await farmer(p.village.id);
    expect((await call('put', `/farmers/${f.id}/user`, { userId: u.userId })).status).toBe(200);
    const mk = (kind: 'FARMER_ARTICLE' | 'DIST_VIDEO' | 'KNOWLEDGE_ARTICLE') =>
      prisma.contentItem.create({
        data: { kind, status: 'PUBLISHED', title: { en: `${kind} ${uid()}` }, isLive: true, liveVersion: 1, requiredVersion: 1 },
      });
    const items = [await mk('FARMER_ARTICLE'), await mk('DIST_VIDEO'), await mk('KNOWLEDGE_ARTICLE')];
    try {
      for (const it of items)
        await prisma.contentProgress.create({
          data: { contentId: it.id, userId: u.userId, version: 1, status: 'COMPLETED', firstOpenedAt: new Date(), completedAt: new Date() },
        });
      const { events } = (await call('get', `/farmers/${f.id}/activity?limit=200`)).body.data as {
        events: { type: string; data: { contentId?: string } }[];
      };
      const shown = events.filter((e) => e.type.startsWith('CONTENT_')).map((e) => e.data.contentId);
      expect(shown).toEqual([items[0]!.id, items[0]!.id]);
    } finally {
      await prisma.contentItem.deleteMany({ where: { id: { in: items.map((i) => i.id) } } });
    }
  });
});
