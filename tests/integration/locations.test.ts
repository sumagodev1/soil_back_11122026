import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** SCT location master, protected by the RBAC permissions locations:* (set up by the SCT seeder). */

async function create(body: Record<string, unknown>, token?: string) {
  const t = token ?? (await superAdmin()).token;
  return api().post(`${P}/locations`).set(bearer(t)).send(body);
}

async function createOk(body: Record<string, unknown>) {
  const res = await create(body);
  if (res.status !== 201) throw new Error(`create location: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; name: string; level: string; isActive: boolean };
}

/** State → District → Taluka → Village, with unique names. */
async function chain() {
  const s = uid();
  const state = await createOk({ level: 'STATE', name: `State ${s}` });
  const district = await createOk({ parentId: state.id, level: 'DISTRICT', name: `District ${s}` });
  const taluka = await createOk({ parentId: district.id, level: 'TALUKA', name: `Taluka ${s}` });
  const village = await createOk({ parentId: taluka.id, level: 'VILLAGE', name: `Village ${s}` });
  return { state, district, taluka, village };
}

describe('Locations API (SCT)', () => {
  it('the SCT seeder set up the module, its permissions and the Masters menu', async () => {
    const keys = (await prisma.permission.findMany({ where: { key: { startsWith: 'locations:' } }, select: { key: true } })).map(
      (p) => p.key,
    );
    expect(keys.sort()).toEqual(['locations:create', 'locations:delete', 'locations:edit', 'locations:list', 'locations:view']);
    const menu = await prisma.menu.findFirst({ where: { route: '/masters/locations', deletedAt: null } });
    expect(menu).not.toBeNull();
    // Level-wise masters: same module and permission as Locations, in the Masters group.
    const levelMenus = await prisma.menu.findMany({
      where: { route: { in: ['/masters/divisions', '/masters/districts', '/masters/talukas', '/masters/villages'] }, deletedAt: null },
      select: {
        title: true,
        parentId: true,
        module: { select: { code: true } },
        permissions: { select: { permission: { select: { key: true } } } },
      },
      orderBy: { sortOrder: 'asc' },
    });
    expect(levelMenus.map((m) => m.title)).toEqual(['Divisions', 'Districts', 'Talukas', 'Villages']);
    for (const m of levelMenus) {
      expect(m.parentId).toBe(menu!.parentId);
      expect(m.module?.code).toBe('locations');
      expect(m.permissions.map((p) => p.permission.key)).toEqual(['locations:list']);
    }
  });

  it('builds the hierarchy and returns the path with allowed child levels', async () => {
    const { state, district, village } = await chain();
    const admin = await superAdmin();
    const res = await api().get(`${P}/locations/${village.id}`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    expect(res.body.data.path.map((p: { level: string }) => p.level)).toEqual(['STATE', 'DISTRICT', 'TALUKA']);
    expect(res.body.data.childLevels).toEqual([]);

    const st = await api().get(`${P}/locations/${state.id}`).set(bearer(admin.token));
    expect(st.body.data.childLevels).toEqual(['DIVISION', 'DISTRICT']);
    expect(st.body.data.childCount).toBe(1);

    const list = await api().get(`${P}/locations`).query({ parentId: district.id }).set(bearer(admin.token));
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(1);
    expect(list.body.data[0].level).toBe('TALUKA');

    const options = await api().get(`${P}/locations/options`).query({ parentId: state.id }).set(bearer(admin.token));
    expect(options.body.data.map((o: { id: string }) => o.id)).toEqual([district.id]);
  });

  it('enforces the level rules', async () => {
    const { state, taluka } = await chain();
    expect((await create({ level: 'DISTRICT', name: `Orphan ${uid()}` })).status).toBe(400);
    expect((await create({ parentId: state.id, level: 'VILLAGE', name: `Skip ${uid()}` })).status).toBe(400);
    expect((await create({ parentId: taluka.id, level: 'TALUKA', name: `Same ${uid()}` })).status).toBe(400);
    // Division is optional but allowed between State and District.
    const division = await createOk({ parentId: state.id, level: 'DIVISION', name: `Division ${uid()}` });
    expect((await create({ parentId: division.id, level: 'DISTRICT', name: `D ${uid()}` })).status).toBe(201);
  });

  it('keeps names unique among live siblings (any case) and LGD codes unique per level', async () => {
    const { district, taluka } = await chain();
    const dup = await create({ parentId: district.id, level: 'TALUKA', name: taluka.name.toUpperCase() });
    expect(dup.status).toBe(409);
    const code = String(Math.floor(Math.random() * 1e9));
    await createOk({ parentId: taluka.id, level: 'VILLAGE', name: `V1 ${uid()}`, code });
    expect((await create({ parentId: taluka.id, level: 'VILLAGE', name: `V2 ${uid()}`, code })).status).toBe(409);
    expect((await create({ parentId: taluka.id, level: 'VILLAGE', name: `V3 ${uid()}`, code: 'AB12' })).status).toBe(422);
  });

  it('deactivating cascades down; activating needs an active parent', async () => {
    const { district, taluka, village } = await chain();
    const admin = await superAdmin();
    const off = await api().patch(`${P}/locations/${district.id}/status`).set(bearer(admin.token)).send({ isActive: false });
    expect(off.status).toBe(200);
    expect(off.body.data.alsoDeactivated).toBe(2);
    expect((await prisma.location.findUniqueOrThrow({ where: { id: village.id } })).isActive).toBe(false);

    const onChild = await api().patch(`${P}/locations/${taluka.id}/status`).set(bearer(admin.token)).send({ isActive: true });
    expect(onChild.status).toBe(400);
    expect((await create({ parentId: district.id, level: 'TALUKA', name: `New ${uid()}` })).status).toBe(400);
  });

  it('soft-deletes only leaves, and restores them inactive', async () => {
    const { taluka, village } = await chain();
    const admin = await superAdmin();
    expect((await api().delete(`${P}/locations/${taluka.id}`).set(bearer(admin.token))).status).toBe(409);
    expect((await api().delete(`${P}/locations/${village.id}`).set(bearer(admin.token))).status).toBe(200);
    const row = await prisma.location.findUniqueOrThrow({ where: { id: village.id } });
    expect(row.deletedAt).not.toBeNull();

    const deleted = await api().get(`${P}/locations`).query({ parentId: taluka.id, deleted: 'true' }).set(bearer(admin.token));
    expect(deleted.body.data.map((l: { id: string }) => l.id)).toEqual([village.id]);

    const restored = await api().post(`${P}/locations/${village.id}/restore`).set(bearer(admin.token));
    expect(restored.status).toBe(200);
    expect(restored.body.data.isActive).toBe(false);
    expect(
      await prisma.auditLog.count({ where: { entityId: village.id, action: { in: ['LOCATION_DELETED', 'LOCATION_RESTORED'] } } }),
    ).toBe(2);
  });

  it('uses the RBAC permissions: list-only users can read but not write', async () => {
    const { state } = await chain();
    const reader = await createUser({ 'locations:list': 'ALL', 'locations:view': 'ALL' });
    expect((await api().get(`${P}/locations`).set(bearer(reader.token))).status).toBe(200);
    expect((await api().get(`${P}/locations/${state.id}`).set(bearer(reader.token))).status).toBe(200);
    expect((await create({ level: 'STATE', name: `Nope ${uid()}` }, reader.token)).status).toBe(403);
    expect((await api().get(`${P}/locations`).query({ deleted: 'true' }).set(bearer(reader.token))).status).toBe(403);

    const nobody = await createUser({ 'users:list': 'ALL' });
    expect((await api().get(`${P}/locations`).set(bearer(nobody.token))).status).toBe(403);
  });

  it("lists everything below an ancestor at any depth, with each row's path", async () => {
    const s = uid();
    const admin = await superAdmin();
    const state = await createOk({ level: 'STATE', name: `AState ${s}` });
    const division = await createOk({ parentId: state.id, level: 'DIVISION', name: `ADivision ${s}` });
    // District A sits under the Division, District B directly under the State.
    const dA = await createOk({ parentId: division.id, level: 'DISTRICT', name: `District A ${s}` });
    const dB = await createOk({ parentId: state.id, level: 'DISTRICT', name: `District B ${s}` });
    const tA = await createOk({ parentId: dA.id, level: 'TALUKA', name: `Taluka A ${s}` });
    const tB = await createOk({ parentId: dB.id, level: 'TALUKA', name: `Taluka B ${s}` });
    const vA = await createOk({ parentId: tA.id, level: 'VILLAGE', name: `Village A ${s}`, latitude: 18.5, longitude: 73.8 });
    const vB = await createOk({ parentId: tB.id, level: 'VILLAGE', name: `Village B ${s}` });
    type Row = { id: string; path: { id: string; name: string; level: string }[] };
    const list = async (query: Record<string, string>) => {
      const res = await api()
        .get(`${P}/locations`)
        .query({ sortBy: 'name', sortOrder: 'asc', ...query })
        .set(bearer(admin.token));
      expect(res.status).toBe(200);
      return { rows: res.body.data as Row[], total: res.body.meta.total as number };
    };
    const ids = (rows: Row[]) => rows.map((r) => r.id);

    // Districts of the State, under the Division or not; the ancestor itself is not listed.
    const districts = await list({ ancestorId: state.id, level: 'DISTRICT' });
    expect(ids(districts.rows)).toEqual([dA.id, dB.id]);
    expect(districts.rows[0]!.path).toEqual([
      { id: state.id, name: state.name, level: 'STATE' },
      { id: division.id, name: division.name, level: 'DIVISION' },
    ]);
    expect(districts.rows[1]!.path.map((p) => p.id)).toEqual([state.id]);
    expect((await list({ ancestorId: state.id })).total).toBe(7);

    // Villages: full path, State first, excluding the row.
    const villages = await list({ ancestorId: state.id, level: 'VILLAGE' });
    expect(ids(villages.rows)).toEqual([vA.id, vB.id]);
    expect(villages.rows[0]!.path.map((p) => p.level)).toEqual(['STATE', 'DIVISION', 'DISTRICT', 'TALUKA']);
    expect(villages.rows[1]!.path.map((p) => p.id)).toEqual([state.id, dB.id, tB.id]);

    // A deeper ancestor narrows it down; combines with search.
    expect(ids((await list({ ancestorId: division.id })).rows).sort()).toEqual([dA.id, tA.id, vA.id].sort());
    expect(ids((await list({ ancestorId: dB.id, level: 'VILLAGE' })).rows)).toEqual([vB.id]);
    expect(ids((await list({ ancestorId: state.id, level: 'VILLAGE', search: 'village b' })).rows)).toEqual([vB.id]);

    // Combines with status: deactivating Taluka B also deactivates Village B.
    const off = await api().patch(`${P}/locations/${tB.id}/status`).set(bearer(admin.token)).send({ isActive: false });
    expect(off.status).toBe(200);
    expect(ids((await list({ ancestorId: state.id, level: 'VILLAGE', status: 'inactive' })).rows)).toEqual([vB.id]);
    expect(ids((await list({ ancestorId: state.id, level: 'VILLAGE', status: 'active' })).rows)).toEqual([vA.id]);

    // Paging keeps the total.
    const page = await list({ ancestorId: state.id, level: 'VILLAGE', limit: '1', page: '2' });
    expect(page.total).toBe(2);
    expect(ids(page.rows)).toEqual([vB.id]);

    // Combines with deleted.
    expect((await api().delete(`${P}/locations/${vA.id}`).set(bearer(admin.token))).status).toBe(200);
    expect(ids((await list({ ancestorId: state.id, level: 'VILLAGE', deleted: 'true' })).rows)).toEqual([vA.id]);
    expect(ids((await list({ ancestorId: state.id, level: 'VILLAGE' })).rows)).toEqual([vB.id]);

    // Default order: newest first (District B was created after District A).
    const byDefault = await api().get(`${P}/locations`).query({ ancestorId: state.id, level: 'DISTRICT' }).set(bearer(admin.token));
    expect(byDefault.body.data.map((r: Row) => r.id)).toEqual([dB.id, dA.id]);

    // Unknown or malformed ancestor: an empty list, not an error.
    expect(await list({ ancestorId: '00000000-0000-4000-8000-000000000000' })).toEqual({ rows: [], total: 0 });
    expect(await list({ ancestorId: 'not-a-uuid' })).toEqual({ rows: [], total: 0 });

    // A State row has an empty path.
    const states = await list({ parentId: 'root', search: state.name });
    expect(states.rows.find((r) => r.id === state.id)!.path).toEqual([]);
  });

  it('allows an LGD code at every level and coordinates only for villages', async () => {
    const s = uid();
    const n = () => String(Math.floor(Math.random() * 1e9));
    const state = await createOk({ level: 'STATE', name: `CState ${s}`, code: n() });
    const division = await createOk({ parentId: state.id, level: 'DIVISION', name: `CDivision ${s}`, code: n() });
    const district = await createOk({ parentId: division.id, level: 'DISTRICT', name: `CDistrict ${s}`, code: n() });
    const taluka = await createOk({ parentId: district.id, level: 'TALUKA', name: `CTaluka ${s}`, code: n() });
    const village = await createOk({
      parentId: taluka.id,
      level: 'VILLAGE',
      name: `CVillage ${s}`,
      code: n(),
      latitude: 19,
      longitude: 74,
    });
    expect(village).toMatchObject({ latitude: 19, longitude: 74 });

    const admin = await superAdmin();
    expect((await create({ parentId: district.id, level: 'TALUKA', name: `CT2 ${s}`, latitude: 19, longitude: 74 })).status).toBe(400);
    expect((await api().put(`${P}/locations/${taluka.id}`).set(bearer(admin.token)).send({ latitude: 1, longitude: 2 })).status).toBe(400);
    expect((await create({ parentId: taluka.id, level: 'VILLAGE', name: `CV2 ${s}`, latitude: 19 })).status).toBe(422);
    const upd = await api().put(`${P}/locations/${village.id}`).set(bearer(admin.token)).send({ latitude: 20.5, longitude: 75.25 });
    expect(upd.status).toBe(200);
    expect(upd.body.data).toMatchObject({ latitude: 20.5, longitude: 75.25 });
  });
});
