import { describe, expect, it } from 'vitest';
import { api, bearer, P, prisma, superAdmin, uid } from '../helpers/api';

/** Steps 6–8: Change Parent, area assignment with history, map, Officer deactivation with reassignment. */

const mobile = () => `8${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function call(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, body?: unknown) {
  const { token } = await superAdmin();
  const r = api()[method](`${P}${path}`).set(bearer(token));
  return body === undefined ? r : r.send(body as object);
}
async function ok<T = { id: string; code: string; [k: string]: unknown }>(path: string, body: unknown): Promise<T> {
  const res = await call('post', path, body);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}

async function setup() {
  const s = uid();
  const t = s.toUpperCase();
  const state = await ok('/locations', { level: 'STATE', name: `HS ${s}` });
  const d1 = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `HD1 ${s}` });
  const d2 = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `HD2 ${s}` });
  const top = await ok('/tiers', { code: `HT_${t}`, name: `Top ${t}`, areaLevel: 'DISTRICT', canAddSubordinates: true });
  const mid = await ok('/tiers', { code: `HM_${t}`, name: `Mid ${t}`, parentId: top.id, areaLevel: 'DISTRICT', canAddSubordinates: true });
  const low = await ok('/tiers', { code: `HL_${t}`, name: `Low ${t}`, parentId: mid.id, areaLevel: 'DISTRICT', canAddFarmers: true });
  const make = async (tierId: string, parentId: string | null, areaIds: string[]) => {
    const d = await ok('/distributors', { businessName: `B ${uid()}`, ownerName: 'Owner', mobile: mobile(), tierId, parentId, areaIds });
    expect((await call('patch', `/distributors/${d.id}/account-status`, { status: 'ACTIVE' })).status).toBe(200);
    return d;
  };
  return { d1, d2, top, mid, low, make };
}

describe('Change Parent (SCT)', () => {
  it('moves one Distributor, re-parents its direct subordinates and records history', async () => {
    const { d1, top, mid, low, make } = await setup();
    const a = await make(top.id, null, [d1.id]);
    const b = await make(top.id, null, [d1.id]);
    const m = await make(mid.id, a.id, [d1.id]);
    const l = await make(low.id, m.id, [d1.id]);
    const m2 = await make(mid.id, a.id, [d1.id]);

    const eligible = await call('get', `/distributors/eligible-parents?tierId=${mid.id}&excludeId=${m.id}`);
    expect(eligible.body.data.map((x: { id: string }) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    expect(eligible.body.data[0].path).toMatch(/^SCT Vedic Main Company › /);

    const pre = await call('post', `/distributors/${m.id}/change-parent/preview`, { newParentId: b.id });
    expect(pre.status).toBe(200);
    expect(pre.body.data.subordinates.map((x: { id: string }) => x.id)).toEqual([l.id]);
    expect((await call('post', `/distributors/${m.id}/change-parent/preview`, { newParentId: a.id })).status).toBe(400);

    const body = { newParentId: b.id, effectiveFrom: '2026-01-01', reason: 'Territory restructure' };
    expect((await call('post', `/distributors/${m.id}/change-parent`, body)).status).toBe(400); // subordinate needs a parent
    expect(
      (await call('post', `/distributors/${m.id}/change-parent`, { ...body, replacements: [{ subordinateId: l.id, newParentId: m.id }] }))
        .status,
    ).toBe(400); // not the moving Distributor
    expect((await call('post', `/distributors/${m.id}/change-parent`, { ...body, effectiveFrom: '2099-01-01' })).status).toBe(400);
    const done = await call('post', `/distributors/${m.id}/change-parent`, {
      ...body,
      replacements: [{ subordinateId: l.id, newParentId: m2.id }],
    });
    expect(done.status).toBe(200);
    expect(done.body.data.moved).toBe(2);
    expect((await prisma.distributorProfile.findUniqueOrThrow({ where: { id: m.id } })).parentId).toBe(b.id);
    expect((await prisma.distributorProfile.findUniqueOrThrow({ where: { id: l.id } })).parentId).toBe(m2.id);
    const hist = await call('get', `/distributors/hierarchy-history?distributorId=${m.id}`);
    expect(hist.body.data).toHaveLength(2);
    expect(await prisma.auditLog.count({ where: { action: 'DISTRIBUTOR_PARENT_CHANGED', entityId: { in: [m.id, l.id] } } })).toBe(2);
    const tree = await call('get', '/distributors/hierarchy-tree');
    expect(tree.body.data.nodes.find((n: { id: string }) => n.id === m.id).parentId).toBe(b.id);
  });
});

describe('Area assignment (SCT)', () => {
  it('adds areas with Assigned From, removes with a reason, keeps history; map shows pins', async () => {
    const { d1, d2, top, make } = await setup();
    const a = await make(top.id, null, [d1.id]);
    expect((await call('post', `/distributors/${a.id}/areas`, { locationIds: [d1.id] })).status).toBe(409);
    expect((await call('post', `/distributors/${a.id}/areas`, { locationIds: [d2.id], assignedFrom: '2099-01-01' })).status).toBe(400);
    const added = await call('post', `/distributors/${a.id}/areas`, { locationIds: [d2.id], assignedFrom: '2026-06-01' });
    expect(added.status).toBe(200);
    expect(added.body.data.areas).toHaveLength(2);
    expect(added.body.data.areas.find((x: { location: { id: string } }) => x.location.id === d2.id).assignedFrom).toMatch(/^2026-06-01/);
    expect((await call('delete', `/distributors/${a.id}/areas/${d1.id}`, {})).status).toBe(422);
    const removed = await call('delete', `/distributors/${a.id}/areas/${d1.id}`, { reason: 'Handed over' });
    expect(removed.body.data.areas).toHaveLength(1);
    expect(removed.body.data.history.map((h: { action: string }) => h.action)).toEqual(['REMOVED', 'ADDED', 'ADDED']);
    expect((await call('delete', `/distributors/${a.id}/areas/${d2.id}`, { reason: 'Last one' })).status).toBe(400);

    expect((await call('put', `/distributors/${a.id}`, { latitude: 18.5 })).status).toBe(422);
    expect((await call('put', `/distributors/${a.id}`, { latitude: 18.5204, longitude: 73.8567 })).body.data.latitude).toBe(18.5204);
    const map = await call('get', `/distributors/map?tierId=${top.id}`);
    expect(map.body.data.markers.map((x: { id: string }) => x.id)).toEqual([a.id]);
  });
});

describe('Officer deactivation (SCT)', () => {
  async function officer(districtIds: string[]) {
    const { token } = await superAdmin();
    const pre = await api()
      .post(`${P}/uploads/presign`)
      .set(bearer(token))
      .send({ purpose: 'OFFICER_PHOTO', fileName: 'o.png', mimeType: 'image/png', sizeBytes: PNG.length });
    await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'image/png').send(PNG);
    return ok('/officers', {
      employeeId: `E-${uid()}`,
      photoKey: pre.body.data.fileKey,
      dateOfBirth: '1988-02-02',
      address: 'Main Road, Nashik 422001',
      firstName: 'Off',
      mobile: mobile(),
      districtIds,
    });
  }

  it('checks mandatory fields and 18+', async () => {
    const r = await call('post', '/officers', { firstName: 'X', mobile: mobile() });
    expect(r.status).toBe(422);
    const o = await officer([]);
    expect(o.employeeId).toBeTruthy();
    expect((await call('put', `/officers/${o.id}`, { dateOfBirth: '2020-01-01' })).status).toBe(422);
    expect((await call('get', `/officers/${o.id}/activity`)).body.data.profile.id).toBe(o.id);
  });

  it('blocks when the replacement does not cover a farmer District, then moves everything', async () => {
    const s = uid();
    const state = await ok('/locations', { level: 'STATE', name: `OS ${s}` });
    const dist = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `OD ${s}` });
    const other = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `OO ${s}` });
    const tal = await ok('/locations', { parentId: dist.id, level: 'TALUKA', name: `OT ${s}` });
    const vil = await ok('/locations', { parentId: tal.id, level: 'VILLAGE', name: `OV ${s}` });
    const leaving = await officer([dist.id]);
    const replacement = await officer([other.id]);
    await ok('/farmers', { firstName: 'Far', mobile: mobile(), villageId: vil.id, officerId: leaving.id });
    const pre = await call('post', `/officers/${leaving.id}/deactivate/preview`, { replacementOfficerId: replacement.id });
    expect(pre.body.data.counts.farmers).toBe(1);
    expect(pre.body.data.conflicts).toEqual([expect.objectContaining({ locationId: dist.id, farmers: 1 })]);
    const body = { replacementOfficerId: replacement.id, reason: 'Resigned from SCT' };
    expect((await call('post', `/officers/${leaving.id}/deactivate`, body)).status).toBe(409);
    await call('put', `/officers/${replacement.id}`, { districtIds: [other.id, dist.id] });
    const done = await call('post', `/officers/${leaving.id}/deactivate`, body);
    expect(done.body.data).toMatchObject({ status: 'DEACTIVATED', loginEnabled: false, farmerCount: 0 });
    expect(await prisma.farmerProfile.count({ where: { officerId: replacement.id } })).toBe(1);
    const act = await call('get', `/officers/${replacement.id}/activity`);
    expect(act.body.data.reassignments[0]).toMatchObject({ direction: 'IN', farmers: 1 });
    expect((await call('patch', `/officers/${leaving.id}/status`, { status: 'ACTIVE', reason: 'Rejoined' })).body.data.status).toBe(
      'ACTIVE',
    );
  });
});
