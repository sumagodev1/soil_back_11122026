import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/** Distributor App: My Network & Subordinates (D2.1–D2.4). */

const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '3')}`;
type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'patch';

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
const notes = (userId: string, type: string) => prisma.notification.findMany({ where: { userId, type }, orderBy: { createdAt: 'asc' } });

type Node = {
  distributorId: string;
  name: string;
  firmName: string | null;
  role: string;
  mobile: string;
  villageCity: string | null;
  subordinateCount: number;
  statusBadge: 'INACTIVE' | null;
  children: Node[];
};
type Network = {
  parents: ({ type: 'COMPANY'; name: string } | (Omit<Node, 'children' | 'subordinateCount'> & { distributorId: string }))[];
  self: { distributorId: string; name: string; firmName: string | null; role: string; subordinateCount: number };
  subordinates: Node[];
};
const ids = (list: Node[]) => list.map((n) => n.distributorId).sort();
const flat = (list: Node[]): Node[] => list.flatMap((n) => [n, ...flat(n.children)]);

// ── Fixtures: a tier chain TOP → MID → LOW (+ an inactive child tier of TOP) and one network ──
async function makeEnv() {
  const s = uid();
  const S = s.toUpperCase();
  const state = await ok('/locations', { level: 'STATE', name: `NState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `NDistrict ${s}` });
  const top = await ok('/tiers', { code: `NTOP_${S}`, name: `NTop ${s}`, areaLevel: 'DISTRICT', canAddSubordinates: true });
  const mid = await ok('/tiers', {
    code: `NMID_${S}`,
    name: `NMid ${s}`,
    parentId: top.id,
    areaLevel: 'DISTRICT',
    canAddSubordinates: true,
  });
  const low = await ok('/tiers', { code: `NLOW_${S}`, name: `NLow ${s}`, parentId: mid.id, areaLevel: 'DISTRICT' });
  const midOff = await ok('/tiers', {
    code: `NMIDX_${S}`,
    name: `NMidX ${s}`,
    parentId: top.id,
    areaLevel: 'DISTRICT',
    canAddSubordinates: true,
    isActive: false,
  });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  const tiers = { top, mid, low };

  /** A distributor (ACTIVE, approved unless said otherwise), optionally with an app login. */
  async function distributor(tier: keyof typeof tiers, parentId: string | null, opts: { login?: boolean; approved?: boolean } = {}) {
    const ownerName = `Owner ${uid()}`;
    const businessName = `Firm ${uid()}`;
    const profile = await ok<{ id: string; code: string; mobile: string }>('/distributors', {
      businessName,
      ownerName,
      mobile: mobile(),
      tierId: tiers[tier].id,
      ...(parentId ? { parentId } : {}),
      areaIds: [district.id],
    });
    await prisma.distributorProfile.update({
      where: { id: profile.id },
      data: { accountStatus: 'ACTIVE', verificationStatus: opts.approved === false ? 'NOT_STARTED' : 'APPROVED' },
    });
    let session: Session | undefined;
    let userId: string | undefined;
    if (opts.login !== false) {
      session = await createUser(null, { roleIds: [role.id] });
      userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
      expect((await call('put', `/distributors/${profile.id}/user`, { userId })).status).toBe(200);
    }
    return { id: profile.id, code: profile.code, mobile: profile.mobile, ownerName, businessName, session: session!, userId: userId! };
  }

  // A (top) ─┬─ B (mid) ─┬─ C (low)
  //          │           └─ D (low, SUSPENDED)
  //          ├─ S (mid, sibling of B)
  //          └─ Z (mid, DEACTIVATED) ── F (low)
  // O (top, another branch) ── O1 (mid)
  const A = await distributor('top', null);
  const B = await distributor('mid', A.id);
  const S2 = await distributor('mid', A.id);
  const C = await distributor('low', B.id);
  const D = await distributor('low', B.id, { login: false });
  const Z = await distributor('mid', A.id, { login: false });
  const F = await distributor('low', Z.id, { login: false });
  const O = await distributor('top', null);
  const O1 = await distributor('mid', O.id, { login: false });
  await prisma.distributorProfile.update({ where: { id: D.id }, data: { accountStatus: 'SUSPENDED' } });
  await prisma.distributorProfile.update({ where: { id: Z.id }, data: { accountStatus: 'DEACTIVATED' } });
  return { district, tiers, midOff, distributor, A, B, S: S2, C, D, Z, F, O, O1 };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());

// Retire this file's tiers so they do not pile up in the shared test DB (products' price columns cap at 50).
afterAll(async () => {
  await prisma.tier.updateMany({
    where: { OR: [{ code: { startsWith: 'NTOP_' } }, { code: { startsWith: 'NMID_' } }, { code: { startsWith: 'NLOW_' } }] },
    data: { isActive: false },
  });
});

describe('Distributor app: My Network (D2.1, D2.2)', () => {
  it('D2.1 shows the parent chain, self and the subordinate tree only (no siblings, no other branch, no deactivated)', async () => {
    const e = await env();
    const net = await get<Network>('/distributor/network', e.B.session);
    expect(net.parents).toHaveLength(2);
    expect(net.parents[0]).toMatchObject({ type: 'COMPANY' });
    expect(net.parents[1]).toEqual({
      distributorId: e.A.id,
      name: e.A.ownerName,
      firmName: e.A.businessName,
      role: e.tiers.top.name,
      mobile: e.A.mobile,
      villageCity: null,
      statusBadge: null,
    });
    expect(net.self).toEqual({
      distributorId: e.B.id,
      name: e.B.ownerName,
      firmName: e.B.businessName,
      role: e.tiers.mid.name,
      subordinateCount: 2,
    });
    expect(ids(net.subordinates)).toEqual([e.C.id, e.D.id].sort());
    const d = net.subordinates.find((n) => n.distributorId === e.D.id)!;
    expect(d).toMatchObject({ statusBadge: 'INACTIVE', subordinateCount: 0, children: [], role: e.tiers.low.name });
    expect(net.subordinates.find((n) => n.distributorId === e.C.id)!.statusBadge).toBeNull();
    const all = JSON.stringify(net);
    for (const hiddenId of [e.S.id, e.Z.id, e.F.id, e.O.id, e.O1.id]) expect(all).not.toContain(hiddenId);

    // A (top): B with its subordinates, the sibling S, and F lifted up from under the deactivated Z.
    const top = await get<Network>('/distributor/network', e.A.session);
    expect(top.parents).toEqual([expect.objectContaining({ type: 'COMPANY' })]);
    expect(top.self.subordinateCount).toBe(3);
    expect(ids(top.subordinates)).toEqual([e.B.id, e.S.id, e.F.id].sort());
    expect(ids(top.subordinates.find((n) => n.distributorId === e.B.id)!.children)).toEqual([e.C.id, e.D.id].sort());
    expect(JSON.stringify(top)).not.toContain(e.Z.id);

    // Filters apply to the tree only; the path to a match stays.
    const byName = await get<Network>(`/distributor/network?search=${encodeURIComponent(e.C.ownerName.toLowerCase())}`, e.A.session);
    expect(ids(byName.subordinates)).toEqual([e.B.id]);
    expect(ids(byName.subordinates[0]!.children)).toEqual([e.C.id]);
    expect(byName.subordinates[0]!.subordinateCount).toBe(2);
    expect(byName.parents).toHaveLength(1);
    const byMobile = await get<Network>(`/distributor/network?search=${e.S.mobile}`, e.A.session);
    expect(ids(byMobile.subordinates)).toEqual([e.S.id]);
    const byRole = await get<Network>(`/distributor/network?roleId=${e.tiers.low.id}`, e.A.session);
    expect(ids(flat(byRole.subordinates))).toEqual([e.B.id, e.C.id, e.D.id, e.F.id].sort());
    const none = await get<Network>(`/distributor/network?search=nobody-${uid()}`, e.A.session);
    expect(none.subordinates).toEqual([]);
    expect((await call('get', '/distributor/network?roleId=abc', undefined, e.A.session)).status).toBe(422);
  });

  it('D2.2 opens cards of the connected branch only (IDOR: sibling, other branch, deactivated → 404)', async () => {
    const e = await env();
    const c = await get(`/distributor/network/${e.C.id}`, e.B.session);
    expect(c).toEqual({
      distributorId: e.C.id,
      name: e.C.ownerName,
      firmName: e.C.businessName,
      role: e.tiers.low.name,
      mobile: e.C.mobile,
      villageCity: null,
      parent: { distributorId: e.B.id, name: e.B.ownerName },
      subordinateCount: 0,
      statusBadge: null,
    });
    expect(await get(`/distributor/network/${e.D.id}`, e.B.session)).toMatchObject({ statusBadge: 'INACTIVE' });
    // A parent's card: its parent is SCT Vedic; its subordinates are counted, never listed.
    const a = await get(`/distributor/network/${e.A.id}`, e.B.session);
    expect(a).toMatchObject({ distributorId: e.A.id, parent: { distributorId: null }, subordinateCount: 3 });
    expect(a).not.toHaveProperty('children');
    expect(await get(`/distributor/network/${e.B.id}`, e.B.session)).toMatchObject({
      distributorId: e.B.id,
      parent: { distributorId: e.A.id },
      subordinateCount: 2,
    });
    // F sits under the deactivated Z: A sees A as its parent.
    expect(await get(`/distributor/network/${e.F.id}`, e.A.session)).toMatchObject({
      parent: { distributorId: e.A.id, name: e.A.ownerName },
    });

    for (const other of [e.S.id, e.O.id, e.O1.id, e.Z.id, e.F.id, '00000000-0000-4000-8000-000000000000']) {
      const res = await call('get', `/distributor/network/${other}`, undefined, e.B.session);
      expect(res.status, other).toBe(404);
    }
    // A subordinate cannot open its parent's sibling either.
    expect((await call('get', `/distributor/network/${e.S.id}`, undefined, e.C.session)).status).toBe(404);
    expect((await call('get', `/distributor/network/${e.Z.id}`, undefined, e.A.session)).status).toBe(404);
    expect((await call('get', '/distributor/network/not-a-uuid', undefined, e.B.session)).status).toBe(422);
  });

  it('needs a distributor with an approved profile', async () => {
    const e = await env();
    const pending = await e.distributor('top', null, { approved: false });
    for (const path of ['/distributor/network', '/distributor/network/child-roles', `/distributor/network/${pending.id}`]) {
      const res = await call('get', path, undefined, pending.session);
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe('PROFILE_NOT_APPROVED');
    }
    const add = await call(
      'post',
      '/distributor/network/subordinates',
      { name: 'Ravi Patil', mobile: mobile(), roleId: e.tiers.mid.id },
      pending.session,
    );
    expect(add.status).toBe(403);
    expect(add.body.error.code).toBe('PROFILE_NOT_APPROVED');
    expect((await call('get', '/distributor/network')).status).toBe(403); // admin without a distributor profile
    expect((await api().get(`${P}/distributor/network`)).status).toBe(401);
  });
});

describe('Distributor app: subordinates (D2.3, D2.4)', () => {
  it('D2.4 Idempotency-Key: the same key + body replays the first answer; another body → 409', async () => {
    const e = await env();
    const key = `sub-${uid()}`;
    const body = { name: `Retry ${uid()}`, mobile: mobile(), roleId: e.tiers.mid.id };
    const send = (b: unknown) =>
      api().post(`${P}/distributor/network/subordinates`).set(bearer(e.A.session.token)).set('Idempotency-Key', key).send(b as object);
    const first = await send(body);
    expect(first.status).toBe(201);
    const again = await send(body);
    expect(again.status).toBe(201);
    expect(again.body.data).toEqual(first.body.data);
    const other = await send({ ...body, name: `Other ${uid()}` });
    expect(other.status).toBe(409);
  });

  it('D2.3 lists only the active direct child roles of the own role', async () => {
    const e = await env();
    expect(await get('/distributor/network/child-roles', e.A.session)).toEqual([{ roleId: e.tiers.mid.id, name: e.tiers.mid.name }]);
    expect(await get('/distributor/network/child-roles', e.B.session)).toEqual([{ roleId: e.tiers.low.id, name: e.tiers.low.name }]);
    expect(await get('/distributor/network/child-roles', e.C.session)).toEqual([]);
  });

  it('D2.4 adds a Pending Activation subordinate of an allowed role; admins told; parent told on activation', async () => {
    const e = await env();
    const admin = await superAdmin();
    const lister = await createUser({ 'distributors:list': 'ALL', 'distributors:view': 'ALL', 'distributors:approve': 'ALL' });
    const viewerOnly = await createUser({ 'distributors:list': 'ALL', 'distributors:view': 'ALL' });
    const post = (body: unknown, s: Session) => call('post', '/distributor/network/subordinates', body, s);

    // Child-role rules (server re-check).
    const name = `Sachin ${uid()}`;
    const m = mobile();
    for (const roleId of [e.tiers.top.id, e.tiers.mid.id, e.midOff.id, e.district.id]) {
      const res = await post({ name, mobile: m, roleId }, e.B.session);
      expect(res.status, roleId).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    }
    expect((await post({ name, mobile: m, roleId: e.tiers.low.id }, e.C.session)).status).toBe(403); // LOW cannot add

    // Validation.
    for (const bad of [
      { name: 'A', mobile: m, roleId: e.tiers.low.id },
      { name, mobile: '12345', roleId: e.tiers.low.id },
      { name, mobile: '5890055522', roleId: e.tiers.low.id },
      { name, mobile: m, email: 'not-an-email', roleId: e.tiers.low.id },
      { name, mobile: m, roleId: 'role_jrfsc' },
      { name, mobile: m },
      { name, mobile: m, roleId: e.tiers.low.id, parentId: e.A.id },
    ]) {
      const res = await post(bad, e.B.session);
      expect(res.status, JSON.stringify(bad)).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    const badName = await post({ name: 'A', mobile: m, roleId: e.tiers.low.id }, e.B.session);
    expect(badName.body.error.details[0]).toMatchObject({ field: 'body.name', message: 'Enter a valid name (2–100 characters).' });

    // Duplicate mobile: a live Distributor (any branch, any status).
    for (const taken of [e.O1.id, e.Z.id]) {
      const t = await prisma.distributorProfile.findUniqueOrThrow({ where: { id: taken } });
      const res = await post({ name, mobile: t.mobile, roleId: e.tiers.low.id }, e.B.session);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'CONFLICT', message: 'This mobile number is already registered.' });
    }

    // Created.
    const res = await post({ name, mobile: `+91${m}`, email: 'Sachin@Example.com', roleId: e.tiers.low.id }, e.B.session);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.message).toBe('Sent to SCT Admin for activation.');
    expect(res.body.data).toEqual({ distributorId: expect.any(String), accountStatus: 'PENDING_ACTIVATION', statusBadge: 'INACTIVE' });
    const id = res.body.data.distributorId as string;
    const row = await prisma.distributorProfile.findUniqueOrThrow({ where: { id }, include: { areas: true } });
    expect(row).toMatchObject({
      parentId: e.B.id,
      tierId: e.tiers.low.id,
      mobile: m,
      email: 'sachin@example.com',
      ownerName: name,
      businessName: name,
      accountStatus: 'PENDING_ACTIVATION',
      verificationStatus: 'NOT_STARTED',
      userId: null,
      createdById: e.B.userId,
    });
    expect(row.code).toMatch(/^DST-\d{6}$/);
    expect(row.areas).toHaveLength(0);
    const audit = await prisma.auditLog.findFirst({ where: { action: 'DISTRIBUTOR_CREATED', entityId: id } });
    expect(audit).toMatchObject({ actorId: e.B.userId });
    expect(audit!.newValues).toMatchObject({ parentId: e.B.id, source: 'DISTRIBUTOR_APP', accountStatus: 'PENDING_ACTIVATION' });

    // Same mobile again → 409.
    const again = await post({ name, mobile: m, roleId: e.tiers.low.id }, e.B.session);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This mobile number is already registered.');

    // Admins: list+view+approve holders and Super Admins; not those who cannot activate.
    const told = (await notes(lister.user.id, 'DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN')).find((n) => n.message.includes(row.code))!;
    expect(told).toMatchObject({
      title: `Subordinate added: ${row.code}`,
      message: `${e.B.ownerName} (${e.B.code}) added ${name} as ${e.tiers.low.name} (${row.code}). Assign areas and activate the account.`,
    });
    expect(told.deepLink).toEqual({ screen: 'DISTRIBUTOR', params: { distributorId: id } });
    expect((await notes(admin.user.id, 'DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN')).some((n) => n.message.includes(row.code))).toBe(true);
    expect(await notes(viewerOnly.user.id, 'DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN')).toHaveLength(0);
    expect(await notes(e.B.userId, 'DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN')).toHaveLength(0);

    // Shown in D12 with the Inactive badge and no firm yet; the parent's card counts it; A sees it under B.
    const net = await get<Network>('/distributor/network', e.B.session);
    expect(net.self.subordinateCount).toBe(3);
    expect(net.subordinates.find((n) => n.distributorId === id)).toMatchObject({
      name,
      firmName: null,
      role: e.tiers.low.name,
      mobile: m,
      statusBadge: 'INACTIVE',
      subordinateCount: 0,
    });
    const top = await get<Network>('/distributor/network', e.A.session);
    expect(ids(top.subordinates.find((n) => n.distributorId === e.B.id)!.children)).toContain(id);
    expect((await call('get', `/distributor/network/${id}`, undefined, e.S.session)).status).toBe(404);

    // Activation by the Super Admin → "New subordinate activated" to the parent (deep link MY_NETWORK), once.
    const act = await call('patch', `/distributors/${id}/account-status`, { status: 'ACTIVE' });
    expect(act.status, JSON.stringify(act.body)).toBe(200);
    const parentNotes = await notes(e.B.userId, 'DISTRIBUTOR_SUBORDINATE_ACTIVATED');
    expect(parentNotes).toHaveLength(1);
    expect(parentNotes[0]).toMatchObject({
      title: 'New subordinate activated',
      message: `${name} (${e.tiers.low.name}, ${row.code}) is now active in your network.`,
    });
    expect(parentNotes[0]!.deepLink).toEqual({ screen: 'MY_NETWORK' });
    expect(await get(`/distributor/network/${id}`, e.B.session)).toMatchObject({ statusBadge: null, firmName: null });
    // Suspend + reactivate does not repeat it.
    expect((await call('patch', `/distributors/${id}/account-status`, { status: 'SUSPENDED', reason: 'Testing' })).status).toBe(200);
    expect((await call('patch', `/distributors/${id}/account-status`, { status: 'ACTIVE' })).status).toBe(200);
    expect(await notes(e.B.userId, 'DISTRIBUTOR_SUBORDINATE_ACTIVATED')).toHaveLength(1);
  });

  it('A suspended parent or a role without "can add subordinates" cannot add', async () => {
    const e = await env();
    const p = await e.distributor('top', null);
    expect(await get('/distributor/network/child-roles', p.session)).toHaveLength(1);
    await prisma.tier.update({ where: { id: e.tiers.top.id }, data: { canAddSubordinates: false } });
    try {
      expect(await get('/distributor/network/child-roles', p.session)).toEqual([]);
      const res = await call(
        'post',
        '/distributor/network/subordinates',
        { name: 'Ravi Patil', mobile: mobile(), roleId: e.tiers.mid.id },
        p.session,
      );
      expect(res.status).toBe(403);
    } finally {
      await prisma.tier.update({ where: { id: e.tiers.top.id }, data: { canAddSubordinates: true } });
    }
    await prisma.distributorProfile.update({ where: { id: p.id }, data: { accountStatus: 'SUSPENDED' } });
    expect((await call('get', '/distributor/network/child-roles', undefined, p.session)).status).toBe(403); // suspended account
  });
});
