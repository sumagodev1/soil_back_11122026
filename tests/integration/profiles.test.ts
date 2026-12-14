import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** SCT Officer, Distributor and Farmer profiles, protected by the RBAC permissions officers:*, distributors:*, farmers:*. */

const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;

async function as(token?: string) {
  return token ?? (await superAdmin()).token;
}
async function post(path: string, body: Record<string, unknown>, token?: string) {
  return api()
    .post(`${P}${path}`)
    .set(bearer(await as(token)))
    .send(body);
}
async function ok<T = { id: string; code: string; status: string; name: string; [k: string]: unknown }>(
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const res = await post(path, body);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function patch(path: string, body: Record<string, unknown>, token?: string) {
  return api()
    .patch(`${P}${path}`)
    .set(bearer(await as(token)))
    .send(body);
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
/** Uploads an officer photo and returns the other mandatory officer fields (A03). */
async function officerFields() {
  const token = await as();
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(token))
    .send({ purpose: 'OFFICER_PHOTO', fileName: 'me.png', mimeType: 'image/png', sizeBytes: PNG.length });
  await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'image/png').send(PNG);
  return {
    employeeId: `EMP-${uid()}`,
    photoKey: pre.body.data.fileKey as string,
    dateOfBirth: '1990-05-01',
    address: 'Shivaji Nagar, Pune 411005',
  };
}

/** State → District → Taluka → two Villages, plus a second District. */
async function places() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `State ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `District ${s}` });
  const otherDistrict = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `Other ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `Taluka ${s}` });
  const village = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `Village ${s}` });
  const village2 = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `Village2 ${s}` });
  const otherTaluka = await ok('/locations', { parentId: otherDistrict.id, level: 'TALUKA', name: `OTaluka ${s}` });
  const farVillage = await ok('/locations', { parentId: otherTaluka.id, level: 'VILLAGE', name: `Far ${s}` });
  return { state, district, otherDistrict, taluka, village, village2, farVillage };
}

/** Own tiers for the test: Head (District level, may add subordinates) → Field (Village level, may add farmers). */
async function tiers() {
  const s = uid().toUpperCase();
  const head = await ok('/tiers', { code: `HEAD_${s}`, name: `Head ${s}`, areaLevel: 'DISTRICT', canAddSubordinates: true });
  const field = await ok('/tiers', {
    code: `FIELD_${s}`,
    name: `Field ${s}`,
    parentId: head.id,
    areaLevel: 'VILLAGE',
    canAddFarmers: true,
  });
  return { head, field };
}

async function userWithRole(code: 'FARMER' | 'DISTRIBUTOR' | 'OFFICER') {
  const u = await createUser(null);
  const role = await prisma.role.findUniqueOrThrow({ where: { code } });
  const row = await prisma.user.findFirstOrThrow({ where: { email: u.user.email } });
  await prisma.userRole.create({ data: { userId: row.id, roleId: role.id } });
  return row.id;
}

describe('Profiles (SCT): setup', () => {
  it('the SCT seeder created the roles, permissions and Profiles menu', async () => {
    const roles = await prisma.role.findMany({ where: { code: { in: ['OFFICER', 'DISTRIBUTOR', 'FARMER'] } } });
    expect(roles).toHaveLength(3);
    const keys = (await prisma.permission.findMany({ where: { key: { startsWith: 'distributors:' } } })).map((p) => p.key);
    expect(keys).toEqual(expect.arrayContaining(['distributors:approve', 'distributors:reject', 'distributors:list']));
    expect(
      await prisma.menu.count({ where: { route: { in: ['/profiles/officers', '/profiles/distributors', '/profiles/farmers'] } } }),
    ).toBe(3);
  });
});

describe('Officers API (SCT)', () => {
  it('creates an officer with a code, designation and Districts', async () => {
    const { district, village } = await places();
    const fco = await prisma.designation.findFirstOrThrow({ where: { code: 'FCO' } });
    const m = mobile();
    const res = await post('/officers', {
      ...(await officerFields()),
      firstName: 'Ravi',
      mobile: `+91 ${m}`,
      designationId: fco.id,
      districtIds: [district.id],
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ mobile: m, status: 'ACTIVE', designation: { code: 'FCO' }, districts: [{ id: district.id }] });
    expect(res.body.data.code).toMatch(/^OFF-\d{6}$/);
    expect((await post('/officers', { ...(await officerFields()), firstName: 'Again', mobile: m })).status).toBe(409);
    expect(
      (await post('/officers', { ...(await officerFields()), firstName: 'Wrong', mobile: mobile(), districtIds: [village.id] })).status,
    ).toBe(400);
    expect((await post('/officers', { ...(await officerFields()), firstName: 'Bad', mobile: '12345' })).status).toBe(422);
  });

  it('suspending needs a reason; only ACTIVE ↔ SUSPENDED', async () => {
    const o = await ok('/officers', { ...(await officerFields()), firstName: 'Sus', mobile: mobile() });
    expect((await patch(`/officers/${o.id}/status`, { status: 'SUSPENDED' })).status).toBe(400);
    const s = await patch(`/officers/${o.id}/status`, { status: 'SUSPENDED', reason: 'On leave' });
    expect(s.body.data).toMatchObject({ status: 'SUSPENDED', statusReason: 'On leave' });
    expect((await patch(`/officers/${o.id}/status`, { status: 'PENDING' })).status).toBe(422);
    expect((await patch(`/officers/${o.id}/status`, { loginEnabled: false })).body.data.loginEnabled).toBe(false);
    expect(await prisma.auditLog.count({ where: { entityId: o.id, action: 'OFFICER_STATUS_CHANGED' } })).toBe(2);
  });

  it('links only a user who holds the OFFICER role', async () => {
    const o = await ok('/officers', { ...(await officerFields()), firstName: 'Link', mobile: mobile() });
    const plain = (await prisma.user.findFirstOrThrow({ where: { email: (await createUser(null)).user.email } })).id;
    const admin = await as();
    expect((await api().put(`${P}/officers/${o.id}/user`).set(bearer(admin)).send({ userId: plain })).status).toBe(400);
    const officerUser = await userWithRole('OFFICER');
    const linkable = await api().get(`${P}/officers/linkable-users`).set(bearer(admin));
    expect(linkable.body.data.map((u: { id: string }) => u.id)).toContain(officerUser);
    const linked = await api().put(`${P}/officers/${o.id}/user`).set(bearer(admin)).send({ userId: officerUser });
    expect(linked.body.data.user.id).toBe(officerUser);
    const other = await ok('/officers', { ...(await officerFields()), firstName: 'Other', mobile: mobile() });
    expect((await api().put(`${P}/officers/${other.id}/user`).set(bearer(admin)).send({ userId: officerUser })).status).toBe(409);
  });
});

describe('Distributors API (SCT)', () => {
  it('places Distributors on the tier tree; accounts start Pending Activation, profiles Not Started', async () => {
    const { district, village, farVillage } = await places();
    const { head, field } = await tiers();
    expect(
      (await post('/distributors', { businessName: 'Bad', ownerName: 'Bad', mobile: mobile(), tierId: head.id, areaIds: [village.id] }))
        .status,
    ).toBe(400);
    const top = await ok<{ id: string; code: string; accountStatus: string; verificationStatus: string }>('/distributors', {
      businessName: `Top ${uid()}`,
      ownerName: 'Owner',
      mobile: mobile(),
      tierId: head.id,
      areaIds: [district.id],
    });
    expect(top).toMatchObject({ accountStatus: 'PENDING_ACTIVATION', verificationStatus: 'NOT_STARTED' });
    expect(top.code).toMatch(/^DST-\d{6}$/);
    // A sub-tier needs a parent, and an active one. Areas are separate from the hierarchy (§8.5).
    const sub = { businessName: `Sub ${uid()}`, ownerName: 'Owner', tierId: field.id, areaIds: [village.id] };
    expect((await post('/distributors', { ...sub, mobile: mobile() })).status).toBe(400);
    expect((await post('/distributors', { ...sub, mobile: mobile(), parentId: top.id })).status).toBe(400);
    expect((await patch(`/distributors/${top.id}/account-status`, { status: 'ACTIVE' })).body.data).toMatchObject({
      accountStatus: 'ACTIVE',
    });
    const child = await ok('/distributors', { ...sub, mobile: mobile(), parentId: top.id, areaIds: [farVillage.id] });
    const admin = await as();
    expect((await api().delete(`${P}/distributors/${top.id}`).set(bearer(admin))).status).toBe(409);
    const list = await api().get(`${P}/distributors`).query({ parentId: top.id }).set(bearer(admin));
    expect(list.body.data.map((d: { id: string }) => d.id)).toEqual([child.id]);
    expect(await prisma.auditLog.count({ where: { entityId: top.id, action: 'DISTRIBUTOR_ACTIVATED' } })).toBe(1);
    // Editing does not move a Distributor or change its areas.
    expect((await api().put(`${P}/distributors/${child.id}`).set(bearer(admin)).send({ parentId: null })).status).toBe(422);
  });

  it('account status: activate needs approve; suspend / deactivate need a reason and end sessions', async () => {
    const { district } = await places();
    const { head } = await tiers();
    const make = () =>
      ok('/distributors', { businessName: `Ap ${uid()}`, ownerName: 'Owner', mobile: mobile(), tierId: head.id, areaIds: [district.id] });
    const editor = await createUser({ 'distributors:edit': 'ALL' });
    const approver = await createUser({ 'distributors:approve': 'ALL', 'distributors:edit': 'ALL' });
    const d1 = await make();
    expect((await patch(`/distributors/${d1.id}/account-status`, { status: 'ACTIVE' }, editor.token)).status).toBe(403);
    expect((await patch(`/distributors/${d1.id}/account-status`, { status: 'ACTIVE' }, approver.token)).status).toBe(200);
    expect((await patch(`/distributors/${d1.id}/account-status`, { status: 'SUSPENDED' })).status).toBe(400);

    // A linked user loses its session when the account is suspended.
    const user = await createUser(null, { roleIds: [(await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } })).id] });
    const userId = (await prisma.user.findFirstOrThrow({ where: { email: user.user.email } })).id;
    const admin = await as();
    expect((await api().put(`${P}/distributors/${d1.id}/user`).set(bearer(admin)).send({ userId })).status).toBe(200);
    expect((await api().get(`${P}/notification-centre/unread-count`).set(bearer(user.token))).status).toBe(200);
    const s = await patch(`/distributors/${d1.id}/account-status`, { status: 'SUSPENDED', reason: 'Dues pending' }, editor.token);
    expect(s.body.data).toMatchObject({ accountStatus: 'SUSPENDED', statusReason: 'Dues pending' });
    expect((await api().get(`${P}/notification-centre/unread-count`).set(bearer(user.token))).status).toBe(401);
    expect(await prisma.notification.count({ where: { userId, type: 'DISTRIBUTOR_SUSPENDED' } })).toBe(1);

    expect(
      (await patch(`/distributors/${d1.id}/account-status`, { status: 'DEACTIVATED', reason: 'Closed' })).body.data.accountStatus,
    ).toBe('DEACTIVATED');
    expect((await patch(`/distributors/${d1.id}/account-status`, { status: 'SUSPENDED', reason: 'x y z' })).status).toBe(400);
    expect((await patch(`/distributors/${d1.id}/login-permission`, { loginEnabled: false })).body.data.loginEnabled).toBe(false);
  });
});

describe('Farmers API (SCT)', () => {
  async function activeField() {
    const p = await places();
    const { head, field } = await tiers();
    const top = await ok('/distributors', {
      businessName: `T ${uid()}`,
      ownerName: 'Owner',
      mobile: mobile(),
      tierId: head.id,
      areaIds: [p.district.id],
    });
    await patch(`/distributors/${top.id}/account-status`, { status: 'ACTIVE' });
    const fsc = await ok('/distributors', {
      businessName: `F ${uid()}`,
      ownerName: 'Owner',
      mobile: mobile(),
      tierId: field.id,
      parentId: top.id,
      areaIds: [p.village.id],
    });
    await patch(`/distributors/${fsc.id}/account-status`, { status: 'ACTIVE' });
    return { ...p, top, fsc };
  }

  it('needs a village, and a Distributor that may add farmers and covers the village', async () => {
    const { taluka, village, village2, top, fsc } = await activeField();
    const base = { firstName: 'Ganesh', lastName: 'Jadhav' };
    expect((await post('/farmers', { ...base, mobile: mobile() })).status).toBe(422);
    expect((await post('/farmers', { ...base, mobile: mobile(), villageId: taluka.id })).status).toBe(400);
    expect((await post('/farmers', { ...base, mobile: mobile(), villageId: village.id, distributorId: top.id })).status).toBe(400);
    expect((await post('/farmers', { ...base, mobile: mobile(), villageId: village2.id, distributorId: fsc.id })).status).toBe(400);
    const f = await post('/farmers', {
      ...base,
      mobile: mobile(),
      villageId: village.id,
      distributorId: fsc.id,
      farmLatitude: 18.52,
      farmLongitude: 73.85,
    });
    expect(f.status).toBe(201);
    expect(f.body.data).toMatchObject({ status: 'ACTIVE', source: 'MANUAL', farmLatitude: 18.52, distributor: { id: fsc.id } });
    expect(f.body.data.code).toMatch(/^FRM-\d{6}$/);
    expect(f.body.data.villagePath).toContain(village.name);
    expect((await post('/farmers', { ...base, mobile: mobile(), villageId: village.id, farmLatitude: 18.5 })).status).toBe(422);
  });

  it('a Farmer may share a Distributor mobile (one person), never an Officer mobile', async () => {
    const { village, fsc } = await activeField();
    const dMobile = (await prisma.distributorProfile.findUniqueOrThrow({ where: { id: fsc.id } })).mobile;
    expect((await post('/farmers', { firstName: 'Same', mobile: dMobile, villageId: village.id })).status).toBe(201);
    const om = mobile();
    await ok('/officers', { ...(await officerFields()), firstName: 'Staff', mobile: om });
    expect((await post('/farmers', { firstName: 'Staff', mobile: om, villageId: village.id })).status).toBe(409);
    expect((await post('/officers', { ...(await officerFields()), firstName: 'Dup', mobile: dMobile })).status).toBe(409);
  });

  it('the Farmer and Distributor of one person link to the same user', async () => {
    const { village, fsc } = await activeField();
    const d = await prisma.distributorProfile.findUniqueOrThrow({ where: { id: fsc.id } });
    const u1 = await userWithRole('DISTRIBUTOR');
    await prisma.userRole.create({ data: { userId: u1, roleId: (await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } })).id } });
    const admin = await as();
    expect((await api().put(`${P}/distributors/${fsc.id}/user`).set(bearer(admin)).send({ userId: u1 })).status).toBe(200);
    const farmer = await ok('/farmers', { firstName: 'Both', mobile: d.mobile, villageId: village.id });
    const u2 = await userWithRole('FARMER');
    expect((await api().put(`${P}/farmers/${farmer.id}/user`).set(bearer(admin)).send({ userId: u2 })).status).toBe(409);
    expect((await api().put(`${P}/farmers/${farmer.id}/user`).set(bearer(admin)).send({ userId: u1 })).status).toBe(200);
  });

  it('delete and restore keep the Farmer ID and come back SUSPENDED', async () => {
    const { village } = await places();
    const f = await ok('/farmers', { firstName: 'Del', mobile: mobile(), villageId: village.id });
    const admin = await as();
    expect((await api().delete(`${P}/farmers/${f.id}`).set(bearer(admin))).status).toBe(200);
    const restored = await api().post(`${P}/farmers/${f.id}/restore`).set(bearer(admin));
    expect(restored.body.data).toMatchObject({ code: f.code, status: 'SUSPENDED', deletedAt: null });
  });

  it('uses the RBAC permissions, including OWN scope', async () => {
    const { village } = await places();
    const mine = await createUser({ 'farmers:list': 'OWN', 'farmers:create': 'ALL' });
    const created = await post('/farmers', { firstName: 'Mine', mobile: mobile(), villageId: village.id }, mine.token);
    expect(created.status).toBe(201);
    await ok('/farmers', { firstName: 'Theirs', mobile: mobile(), villageId: village.id });
    const list = await api().get(`${P}/farmers`).query({ locationId: village.id }).set(bearer(mine.token));
    expect(list.body.data.map((f: { id: string }) => f.id)).toEqual([created.body.data.id]);
    expect(
      (
        await api()
          .get(`${P}/farmers`)
          .set(bearer((await createUser({ 'users:list': 'ALL' })).token))
      ).status,
    ).toBe(403);
  });
});

describe('Profile lists: newest first by default', () => {
  const ids = async (path: string, query: Record<string, string>) => {
    const res = await api()
      .get(`${P}${path}`)
      .query(query)
      .set(bearer(await as()));
    expect(res.status).toBe(200);
    return res.body.data.map((x: { id: string }) => x.id);
  };

  it('officers, distributors and farmers: the record created last comes first; a chosen sort still works', async () => {
    const { district, village } = await places();
    const { head } = await tiers();
    const o1 = await ok('/officers', { ...(await officerFields()), firstName: 'Aaron', mobile: mobile(), districtIds: [district.id] });
    const o2 = await ok('/officers', { ...(await officerFields()), firstName: 'Zubin', mobile: mobile(), districtIds: [district.id] });
    expect(await ids('/officers', { districtId: district.id })).toEqual([o2.id, o1.id]);
    expect(await ids('/officers', { districtId: district.id, sortBy: 'firstName', sortOrder: 'asc' })).toEqual([o1.id, o2.id]);

    const dist = (name: string) =>
      ok('/distributors', {
        businessName: `${name} ${uid()}`,
        ownerName: 'Owner',
        mobile: mobile(),
        tierId: head.id,
        areaIds: [district.id],
      });
    const d1 = await dist('Alpha');
    const d2 = await dist('Zeta');
    expect(await ids('/distributors', { areaId: district.id })).toEqual([d2.id, d1.id]);
    expect(await ids('/distributors', { areaId: district.id, sortBy: 'businessName', sortOrder: 'asc' })).toEqual([d1.id, d2.id]);

    const f1 = await ok('/farmers', { firstName: 'Anil', mobile: mobile(), villageId: village.id });
    const f2 = await ok('/farmers', { firstName: 'Zakir', mobile: mobile(), villageId: village.id });
    expect(await ids('/farmers', { locationId: village.id })).toEqual([f2.id, f1.id]);
    expect(await ids('/farmers', { locationId: village.id, sortBy: 'firstName', sortOrder: 'asc' })).toEqual([f1.id, f2.id]);
  });
});
