import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** SCT Distributor Tiers and Officer Designations, protected by the RBAC permissions tiers:* and designations:*. */

async function post(path: string, body: Record<string, unknown>) {
  const admin = await superAdmin();
  return api().post(`${P}${path}`).set(bearer(admin.token)).send(body);
}

async function tier(body: Record<string, unknown>) {
  const res = await post('/tiers', body);
  if (res.status !== 201) throw new Error(`create tier: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; code: string; name: string };
}

const code = (p: string) => `${p}_${uid()}`.toUpperCase();

describe('Tiers API (SCT)', () => {
  it('the SCT seeder created the default tier chain DSC → BSC → Sr. FSC → Jr. FSC', async () => {
    const admin = await superAdmin();
    const res = await api().get(`${P}/tiers`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    const defaults = (res.body.data as { code: string; depth: number; canAddFarmers: boolean; parent: { code: string } | null }[]).filter(
      (t) => ['DSC', 'BSC', 'SR_FSC', 'JR_FSC'].includes(t.code),
    );
    expect(defaults.map((t) => [t.code, t.depth, t.parent?.code ?? null])).toEqual([
      ['DSC', 0, null],
      ['BSC', 1, 'DSC'],
      ['SR_FSC', 2, 'BSC'],
      ['JR_FSC', 3, 'SR_FSC'],
    ]);
    expect(defaults.find((t) => t.code === 'BSC')!.canAddFarmers).toBe(false);
    expect(defaults.find((t) => t.code === 'JR_FSC')!.canAddFarmers).toBe(true);
  });

  it('creates a tier with its capabilities and normalises the code', async () => {
    const c = `micro fsc ${uid()}`;
    const t = await tier({ code: c, name: `Micro ${uid()}`, areaLevel: 'VILLAGE', canAddFarmers: true, marginPercent: 7.5 });
    const res = await api()
      .get(`${P}/tiers/${t.id}`)
      .set(bearer((await superAdmin()).token));
    expect(res.body.data).toMatchObject({
      code: c.toUpperCase().replace(/ /g, '_'),
      canAddFarmers: true,
      canSellToFarmers: false,
      marginPercent: 7.5,
    });
    expect(await prisma.auditLog.count({ where: { action: 'TIER_CREATED', entityId: t.id } })).toBe(1);
  });

  it('keeps sub-tiers at the same or smaller area level, and refuses cycles', async () => {
    const top = await tier({ code: code('TOP'), name: `Top ${uid()}`, areaLevel: 'TALUKA' });
    expect((await post('/tiers', { code: code('BIG'), name: `Big ${uid()}`, parentId: top.id, areaLevel: 'DIVISION' })).status).toBe(400);
    const child = await tier({ code: code('KID'), name: `Kid ${uid()}`, parentId: top.id, areaLevel: 'VILLAGE' });
    const admin = await superAdmin();
    const cycle = await api().put(`${P}/tiers/${top.id}`).set(bearer(admin.token)).send({ parentId: child.id });
    expect(cycle.status).toBe(400);
    // The parent cannot grow past a sub-tier's level the other way round either.
    const widen = await api().put(`${P}/tiers/${child.id}`).set(bearer(admin.token)).send({ areaLevel: 'DISTRICT' });
    expect(widen.status).toBe(400);
  });

  it('codes and names are unique; the code cannot be changed', async () => {
    const t = await tier({ code: code('UNQ'), name: `Unique ${uid()}`, areaLevel: 'VILLAGE' });
    expect((await post('/tiers', { code: t.code, name: `Other ${uid()}`, areaLevel: 'VILLAGE' })).status).toBe(409);
    expect((await post('/tiers', { code: code('OTH'), name: t.name.toLowerCase(), areaLevel: 'VILLAGE' })).status).toBe(409);
    const admin = await superAdmin();
    expect((await api().put(`${P}/tiers/${t.id}`).set(bearer(admin.token)).send({ code: 'NEW' })).status).toBe(422);
  });

  it('status, delete and restore follow the tree', async () => {
    const admin = await superAdmin();
    const top = await tier({ code: code('PAR'), name: `Parent ${uid()}`, areaLevel: 'TALUKA' });
    const child = await tier({ code: code('CHI'), name: `Child ${uid()}`, parentId: top.id, areaLevel: 'VILLAGE' });

    expect((await api().patch(`${P}/tiers/${top.id}/status`).set(bearer(admin.token)).send({ isActive: false })).status).toBe(409);
    expect((await api().delete(`${P}/tiers/${top.id}`).set(bearer(admin.token))).status).toBe(409);

    expect((await api().patch(`${P}/tiers/${child.id}/status`).set(bearer(admin.token)).send({ isActive: false })).status).toBe(200);
    expect((await api().patch(`${P}/tiers/${top.id}/status`).set(bearer(admin.token)).send({ isActive: false })).status).toBe(200);
    expect((await api().patch(`${P}/tiers/${child.id}/status`).set(bearer(admin.token)).send({ isActive: true })).status).toBe(400);

    expect((await api().delete(`${P}/tiers/${child.id}`).set(bearer(admin.token))).status).toBe(200);
    const deleted = await api().get(`${P}/tiers`).query({ deleted: 'true' }).set(bearer(admin.token));
    expect(deleted.body.data.map((t: { id: string }) => t.id)).toContain(child.id);
    const restored = await api().post(`${P}/tiers/${child.id}/restore`).set(bearer(admin.token));
    expect(restored.status).toBe(200);
    expect(restored.body.data.isActive).toBe(false);
  });

  it('uses the RBAC permissions', async () => {
    const reader = await createUser({ 'tiers:list': 'ALL' });
    expect((await api().get(`${P}/tiers`).set(bearer(reader.token))).status).toBe(200);
    expect(
      (
        await api()
          .post(`${P}/tiers`)
          .set(bearer(reader.token))
          .send({ code: code('NO'), name: 'No', areaLevel: 'VILLAGE' })
      ).status,
    ).toBe(403);
    const nobody = await createUser({ 'users:list': 'ALL' });
    expect((await api().get(`${P}/tiers`).set(bearer(nobody.token))).status).toBe(403);
  });
});

describe('Designations API (SCT)', () => {
  it('the SCT seeder created FCO, BCO, DCO and SCO', async () => {
    const admin = await superAdmin();
    const res = await api().get(`${P}/designations`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.data.map((d: { code: string }) => d.code)).toEqual(expect.arrayContaining(['FCO', 'BCO', 'DCO', 'SCO']));
  });

  it('creates, renames, deactivates, deletes and restores a designation', async () => {
    const admin = await superAdmin();
    const c = code('TCO');
    const created = await post('/designations', { code: c, name: `Taluka Officer ${uid()}` });
    expect(created.status).toBe(201);
    const id = created.body.data.id as string;
    expect((await post('/designations', { code: c, name: `Again ${uid()}` })).status).toBe(409);

    const renamed = await api()
      .put(`${P}/designations/${id}`)
      .set(bearer(admin.token))
      .send({ name: `Renamed ${uid()}` });
    expect(renamed.status).toBe(200);
    expect(
      (await api().patch(`${P}/designations/${id}/status`).set(bearer(admin.token)).send({ isActive: false })).body.data.isActive,
    ).toBe(false);
    expect((await api().delete(`${P}/designations/${id}`).set(bearer(admin.token))).status).toBe(200);
    const restored = await api().post(`${P}/designations/${id}/restore`).set(bearer(admin.token));
    expect(restored.body.data).toMatchObject({ isActive: false, deletedAt: null });
    expect(await prisma.auditLog.count({ where: { entityId: id, action: { startsWith: 'DESIGNATION_' } } })).toBe(5);
  });

  it('sort=newest lists the newest designation first; the default keeps the sort order (pickers)', async () => {
    const admin = await superAdmin();
    const s = uid();
    const first = (await post('/designations', { code: code('NA'), name: `Order A ${s}`, sortOrder: 1 })).body.data.id as string;
    const second = (await post('/designations', { code: code('NB'), name: `Order B ${s}`, sortOrder: 2 })).body.data.id as string;
    const ids = async (query: Record<string, string>) =>
      (
        await api()
          .get(`${P}/designations`)
          .query({ search: s, ...query })
          .set(bearer(admin.token))
      ).body.data.map((d: { id: string }) => d.id);
    expect(await ids({ sort: 'newest' })).toEqual([second, first]);
    expect(await ids({})).toEqual([first, second]);
  });

  it('uses the RBAC permissions', async () => {
    const reader = await createUser({ 'designations:list': 'ALL' });
    expect((await api().get(`${P}/designations`).set(bearer(reader.token))).status).toBe(200);
    expect((await api().get(`${P}/designations`).query({ deleted: 'true' }).set(bearer(reader.token))).status).toBe(403);
    expect(
      (
        await api()
          .post(`${P}/designations`)
          .set(bearer(reader.token))
          .send({ code: code('X'), name: 'Nope' })
      ).status,
    ).toBe(403);
  });
});
