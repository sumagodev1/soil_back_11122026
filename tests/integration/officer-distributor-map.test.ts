import { beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../helpers/api';
import { call, get } from '../helpers/meetings';
import { adminUser, distributor, fieldWorld, notes, officer, type FieldWorld } from '../helpers/tasks';

/** Step 18a: Officer–Distributor Mapping (A07) and its history. ONE tier for the whole file. */
let w: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
});

const save = (body: Record<string, unknown>) => call('post', '/officer-distributor-map', body);
const officerOf = async (id: string) => (await prisma.distributorProfile.findUniqueOrThrow({ where: { id } })).officerId;
const history = (distributorId: string) =>
  prisma.officerDistributorMapHistory.findMany({ where: { distributorId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });

describe('Officer–Distributor mapping', () => {
  it('assign, move only with confirmation, remove; history and one notification per officer', async () => {
    const o1 = await officer([w.district.id], { name: 'First' });
    const o2 = await officer([w.district.id], { name: 'Second' });
    const [a, b, c, d] = [await distributor(w), await distributor(w), await distributor(w), await distributor(w)];

    let res = await save({ officerId: o1.id, assign: [a.id, b.id, c.id, d.id], remove: [] });
    expect(res.body.data).toEqual({ assigned: 4, moved: 0, removed: 0, unchanged: 0 });
    const [n1] = await notes(o1.userId!, 'DISTRIBUTOR_ASSIGNED_OFFICER');
    expect(n1!.title).toBe('Distributor assigned');
    expect(n1!.message).toContain('and 1 more');
    expect(n1!.deepLink).toBeNull();
    expect(await history(a.id)).toEqual([
      expect.objectContaining({ action: 'ASSIGNED', fromOfficerId: null, toOfficerId: o1.id, source: 'MAPPING_SCREEN' }),
    ]);

    // Moving needs confirmation: nothing changes without it.
    res = await save({ officerId: o2.id, assign: [b.id], remove: [] });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'MOVE_CONFIRMATION_REQUIRED',
      message: 'Some distributors are already assigned to another officer.',
      details: [{ field: 'assign.0', message: `${b.businessName} is already assigned to ${o1.name}. Move to ${o2.name}?` }],
    });
    expect(await officerOf(b.id)).toBe(o1.id);
    res = await save({ officerId: o2.id, assign: [b.id], remove: [], confirmMoves: true });
    expect(res.body.data).toEqual({ assigned: 0, moved: 1, removed: 0, unchanged: 0 });
    expect(await officerOf(b.id)).toBe(o2.id);
    const [n2] = await notes(o2.userId!, 'DISTRIBUTOR_ASSIGNED_OFFICER');
    expect(n2!.deepLink).toEqual({ screen: 'DISTRIBUTOR_ACTIVITY', params: { distributorId: b.id } });
    expect(await notes(o1.userId!, 'DISTRIBUTOR_REMOVED_OFFICER')).toHaveLength(1);

    res = await save({ officerId: o1.id, assign: [a.id], remove: [c.id] });
    expect(res.body.data).toEqual({ assigned: 0, moved: 0, removed: 1, unchanged: 1 });
    expect(await officerOf(c.id)).toBeNull();
    expect((await history(c.id)).map((h) => h.action)).toEqual(['ASSIGNED', 'REMOVED']);

    const del = await call('delete', `/officer-distributor-map/${d.id}`);
    expect(del.body.data).toEqual({ distributorId: d.id, removed: true });
    const again = await call('delete', `/officer-distributor-map/${d.id}`);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This distributor is not assigned to an officer.');
    expect(await prisma.auditLog.count({ where: { entityId: d.id, action: 'OFFICER_DISTRIBUTOR_UNMAPPED' } })).toBe(1);
  });

  it('validation: active officer and distributors, remove only own mappings, no id in both lists, something to do', async () => {
    const o = await officer([w.district.id]);
    const off = await officer([w.district.id], { login: false });
    await prisma.officerProfile.update({ where: { id: off.id }, data: { status: 'SUSPENDED' } });
    const ok1 = await distributor(w);
    const suspended = await distributor(w, { status: 'SUSPENDED' });
    let res = await save({ officerId: o.id, assign: [], remove: [] });
    expect(res.body.error.details).toEqual([{ field: 'body.assign', message: 'Choose distributors to assign or remove.' }]);
    res = await save({ officerId: o.id, assign: [ok1.id], remove: [ok1.id] });
    expect(res.body.error.details[0].field).toBe('body.remove.0');
    res = await save({ officerId: o.id, assign: [ok1.id, suspended.id], remove: [] });
    expect(res.body.error.details).toEqual([{ field: 'body.assign.1', message: `${suspended.code} is not an active distributor.` }]);
    res = await save({ officerId: o.id, assign: [], remove: [ok1.id] });
    expect(res.body.error.details).toEqual([{ field: 'body.remove.0', message: `${ok1.code} is not assigned to this officer.` }]);
    res = await save({ officerId: off.id, assign: [ok1.id], remove: [] });
    expect(res.body.error.details).toEqual([{ field: 'body.officerId', message: 'Choose an active officer.' }]);
    expect(await officerOf(ok1.id)).toBeNull();
  });

  it('the distributor form and officer deactivation write the same history', async () => {
    const o1 = await officer([w.district.id], { name: 'Form' });
    const o2 = await officer([w.district.id], { name: 'FormTwo' });
    const replacement = await officer([w.district.id], { name: 'Replacement' });
    const d = await distributor(w, { officerId: o1.id });
    expect(await history(d.id)).toEqual([expect.objectContaining({ action: 'ASSIGNED', toOfficerId: o1.id, source: 'DISTRIBUTOR_FORM' })]);
    expect(await notes(o1.userId!, 'DISTRIBUTOR_ASSIGNED_OFFICER')).toHaveLength(1);
    expect((await call('put', `/distributors/${d.id}`, { officerId: o2.id })).status).toBe(200);
    expect((await history(d.id))[1]).toMatchObject({
      action: 'MOVED',
      fromOfficerId: o1.id,
      toOfficerId: o2.id,
      source: 'DISTRIBUTOR_FORM',
    });

    const res = await call('post', `/officers/${o2.id}/deactivate`, {
      replacementOfficerId: replacement.id,
      reason: 'Moved to head office',
    });
    expect(res.status).toBe(200);
    expect((await history(d.id))[2]).toMatchObject({
      action: 'MOVED',
      fromOfficerId: o2.id,
      toOfficerId: replacement.id,
      source: 'OFFICER_DEACTIVATION',
      reason: 'Moved to head office',
    });
    expect(await notes(replacement.userId!, 'DISTRIBUTOR_ASSIGNED_OFFICER')).toHaveLength(1);

    const rows = await get<{ action: string; source: string; fromOfficer: { id: string } | null; by: { id: string } | null }[]>(
      `/officer-distributor-map/history?distributorId=${d.id}`,
    );
    expect(rows.map((r) => r.source)).toEqual(['OFFICER_DEACTIVATION', 'DISTRIBUTOR_FORM', 'DISTRIBUTOR_FORM']);
    expect(rows[0]!.by).not.toBeNull();
    const bySource = await get<unknown[]>(`/officer-distributor-map/history?distributorId=${d.id}&source=DISTRIBUTOR_FORM&action=MOVED`);
    expect(bySource).toHaveLength(1);
  });

  it('list rows, filters and the officers dropdown', async () => {
    const o = await officer([w.district.id], { name: 'Lister' });
    const mapped = await distributor(w);
    const unmapped = await distributor(w);
    await save({ officerId: o.id, assign: [mapped.id], remove: [] });
    const rows = await get<
      { distributor: { id: string; areaLabel: string }; officer: { id: string } | null; mappedAt: string | null; mappedBy: unknown }[]
    >(`/officer-distributor-map?officerId=${o.id}`);
    expect(rows).toEqual([
      expect.objectContaining({
        distributor: expect.objectContaining({ id: mapped.id, areaLabel: w.district.name }),
        officer: expect.objectContaining({ id: o.id }),
      }),
    ]);
    expect(rows[0]!.mappedAt).not.toBeNull();
    expect(rows[0]!.mappedBy).not.toBeNull();
    const un = await get<{ distributor: { id: string } }[]>(
      `/officer-distributor-map?mapped=unmapped&search=${encodeURIComponent(unmapped.businessName)}`,
    );
    expect(un.map((r) => r.distributor.id)).toEqual([unmapped.id]);
    const byArea = await get<{ distributor: { id: string } }[]>(
      `/officer-distributor-map?locationId=${w.village.id}&search=${encodeURIComponent(mapped.businessName)}&sortBy=mappedAt`,
    );
    expect(byArea.map((r) => r.distributor.id)).toEqual([mapped.id]);
    const officers = await get<{ id: string; distributorCount: number }[]>('/officer-distributor-map/officers');
    expect(officers.find((x) => x.id === o.id)!.distributorCount).toBe(1);
  });

  it('lists the newest distributor first by default; a chosen sort still works', async () => {
    const o = await officer([w.district.id], { name: 'Newest' });
    const older = await distributor(w);
    const newer = await distributor(w);
    await save({ officerId: o.id, assign: [older.id, newer.id], remove: [] });
    const ids = async (q: string) =>
      (await get<{ distributor: { id: string } }[]>(`/officer-distributor-map?officerId=${o.id}${q}`)).map((r) => r.distributor.id);
    expect(await ids('')).toEqual([newer.id, older.id]);
    expect(await ids('&sortBy=createdAt&sortOrder=asc')).toEqual([older.id, newer.id]);
  });

  it('permissions and OWN scope (distributors you created)', async () => {
    const none = await adminUser({ 'officers:list': 'ALL' });
    expect((await call('get', '/officer-distributor-map', undefined, none.session)).status).toBe(403);
    const listOnly = await adminUser({ 'officer_distributor_map:list': 'ALL' });
    const o = await officer([w.district.id]);
    const theirs = await distributor(w);
    expect(
      (await call('post', '/officer-distributor-map', { officerId: o.id, assign: [theirs.id], remove: [] }, listOnly.session)).status,
    ).toBe(403);
    const own = await adminUser({
      'officer_distributor_map:list': 'OWN',
      'officer_distributor_map:edit': 'OWN',
      'distributors:create': 'OWN',
    });
    const mine = await distributor(w, { creator: own.session });
    expect((await call('post', '/officer-distributor-map', { officerId: o.id, assign: [theirs.id], remove: [] }, own.session)).status).toBe(
      403,
    );
    expect(await officerOf(theirs.id)).toBeNull();
    const res = await call('post', '/officer-distributor-map', { officerId: o.id, assign: [mine.id], remove: [] }, own.session);
    expect(res.body.data).toEqual({ assigned: 1, moved: 0, removed: 0, unchanged: 0 });
    const rows = (await call('get', '/officer-distributor-map?accountStatus=ALL&limit=100', undefined, own.session)).body.data;
    expect(rows.map((r: { distributor: { id: string } }) => r.distributor.id)).toEqual([mine.id]);

    // The officers dropdown: OWN scope counts only the caller's distributors; ALL scope counts every one.
    await save({ officerId: o.id, assign: [theirs.id], remove: [] });
    const ownOfficers = (await call('get', '/officer-distributor-map/officers', undefined, own.session)).body.data;
    expect(ownOfficers.find((x: { id: string }) => x.id === o.id).distributorCount).toBe(1);
    const allOfficers = (await call('get', '/officer-distributor-map/officers', undefined, listOnly.session)).body.data;
    expect(allOfficers.find((x: { id: string }) => x.id === o.id).distributorCount).toBe(2);
  });
});
