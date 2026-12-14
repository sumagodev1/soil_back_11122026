import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** POST /locations/path: one Village with its whole path by names, with the same rules as one import row. */

async function post(path: string, body: Record<string, unknown>, token?: string) {
  const t = token ?? (await superAdmin()).token;
  return api().post(`${P}${path}`).set(bearer(t)).send(body);
}

async function createOk(body: Record<string, unknown>) {
  const res = await post('/locations', body);
  if (res.status !== 201) throw new Error(`create location: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as { id: string; name: string };
}

/** State → Division → District → Taluka that already exist, with unique names. */
async function existingChain() {
  const s = uid();
  const state = await createOk({ level: 'STATE', name: `PState ${s}` });
  const division = await createOk({ parentId: state.id, level: 'DIVISION', name: `PDivision ${s}` });
  const district = await createOk({ parentId: division.id, level: 'DISTRICT', name: `PDistrict ${s}` });
  const taluka = await createOk({ parentId: district.id, level: 'TALUKA', name: `PTaluka ${s}` });
  return { s, state, division, district, taluka };
}

const digits = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '1');
const fieldsOf = (res: { body: { error?: { details?: { field: string }[] } } }) => (res.body.error?.details ?? []).map((d) => d.field);

describe('Add a village with its path (SCT)', () => {
  it('reuses existing levels (ignoring case) and creates only the village', async () => {
    const { s, state, division, district, taluka } = await existingChain();
    const code = digits();
    const res = await post('/locations/path', {
      state: `pstate ${s}`,
      division: `PDIVISION ${s}`,
      district: `  PDistrict ${s} `,
      taluka: `PTaluka ${s}`,
      village: `PVillage ${s}`,
      villageCode: code,
      latitude: 18.5808,
      longitude: 73.9787,
    });
    expect(res.status).toBe(201);
    expect(res.body.message).toBe('Village added');
    const { village, created } = res.body.data;
    expect(created).toEqual({ state: false, division: false, district: false, taluka: false });
    expect(village).toMatchObject({
      level: 'VILLAGE',
      name: `PVillage ${s}`,
      code,
      latitude: 18.5808,
      longitude: 73.9787,
      isActive: true,
      parentId: taluka.id,
    });
    expect(village.path.map((p: { id: string }) => p.id)).toEqual([state.id, division.id, district.id, taluka.id]);
    expect(village.path.map((p: { level: string }) => p.level)).toEqual(['STATE', 'DIVISION', 'DISTRICT', 'TALUKA']);
    // Nothing else was created; one audit entry for the village.
    expect(await prisma.location.count({ where: { name: { contains: s }, deletedAt: null } })).toBe(5);
    expect(await prisma.auditLog.count({ where: { action: 'LOCATION_CREATED', entityId: village.id } })).toBe(1);
  });

  it('creates every missing level along the path, active, with one audit entry each', async () => {
    const s = uid();
    const res = await post('/locations/path', {
      state: `NState ${s}`,
      division: `NDivision ${s}`,
      district: `NDistrict ${s}`,
      taluka: `NTaluka ${s}`,
      village: `NVillage ${s}`,
    });
    expect(res.status).toBe(201);
    expect(res.body.data.created).toEqual({ state: true, division: true, district: true, taluka: true });
    expect(res.body.data.village.path.map((p: { name: string }) => p.name)).toEqual([
      `NState ${s}`,
      `NDivision ${s}`,
      `NDistrict ${s}`,
      `NTaluka ${s}`,
    ]);
    const rows = await prisma.location.findMany({
      where: { name: { endsWith: s }, deletedAt: null },
      select: { id: true, isActive: true },
    });
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.isActive)).toBe(true);
    expect(await prisma.auditLog.count({ where: { action: 'LOCATION_CREATED', entityId: { in: rows.map((r) => r.id) } } })).toBe(5);
  });

  it('adds a new Taluka (or District) under existing parents', async () => {
    const { s, district } = await existingChain();
    const res = await post('/locations/path', {
      state: `PState ${s}`,
      division: `PDivision ${s}`,
      district: `PDistrict ${s}`,
      taluka: `Second Taluka ${s}`,
      village: `TVillage ${s}`,
    });
    expect(res.status).toBe(201);
    expect(res.body.data.created).toEqual({ state: false, division: false, district: false, taluka: true });
    expect(res.body.data.village.path[3]).toMatchObject({ name: `Second Taluka ${s}`, level: 'TALUKA' });
    expect(res.body.data.village.path[2].id).toBe(district.id);
  });

  it('Division empty: the District sits directly under the State', async () => {
    const { s, state } = await existingChain();
    for (const division of [undefined, null, '', '  ']) {
      const v = uid();
      const res = await post('/locations/path', {
        state: `PState ${s}`,
        ...(division === undefined ? {} : { division }),
        district: `Direct District ${s}`,
        taluka: `Direct Taluka ${s}`,
        village: `DVillage ${v}`,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const path = res.body.data.village.path as { id: string; level: string; name: string }[];
      expect(path.map((p) => p.level)).toEqual(['STATE', 'DISTRICT', 'TALUKA']);
      expect(path[0]!.id).toBe(state.id);
      expect(res.body.data.created.division).toBe(false);
    }
    // The first call created the District and Taluka, the later ones reused them.
    expect(await prisma.location.count({ where: { name: `Direct District ${s}`, deletedAt: null } })).toBe(1);
  });

  it('refuses a village that already exists under that Taluka (409 on village) and writes nothing', async () => {
    const { s, taluka } = await existingChain();
    await createOk({ parentId: taluka.id, level: 'VILLAGE', name: `Old Village ${s}` });
    const before = await prisma.location.count({ where: { name: { contains: s } } });
    const res = await post('/locations/path', {
      state: `PState ${s}`,
      division: `PDivision ${s}`,
      district: `PDistrict ${s}`,
      taluka: `PTaluka ${s}`,
      village: `old village ${s}`,
      latitude: 10,
      longitude: 20,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual([{ field: 'body.village', message: `This village already exists in PTaluka ${s}.` }]);
    expect(await prisma.location.count({ where: { name: { contains: s } } })).toBe(before);
  });

  it('validates the fields and maps errors to them', async () => {
    const s = uid();
    const base = { state: `VState ${s}`, district: `VDistrict ${s}`, taluka: `VTaluka ${s}`, village: `VVillage ${s}` };
    const missing = await post('/locations/path', { district: 'X1', taluka: 'X2', village: 'X3' });
    expect(missing.status).toBe(422);
    expect(fieldsOf(missing)).toContain('body.state');
    const short = await post('/locations/path', { ...base, division: 'A', taluka: 'B', village: '' });
    expect(short.status).toBe(422);
    expect(fieldsOf(short)).toEqual(expect.arrayContaining(['body.division', 'body.taluka', 'body.village']));
    const halfPair = await post('/locations/path', { ...base, latitude: 18.5 });
    expect(halfPair.status).toBe(422);
    expect(fieldsOf(halfPair)).toEqual(['body.latitude']);
    const range = await post('/locations/path', { ...base, latitude: 91, longitude: 181 });
    expect(fieldsOf(range)).toEqual(expect.arrayContaining(['body.latitude', 'body.longitude']));
    const badCode = await post('/locations/path', { ...base, villageCode: '12a' });
    expect(fieldsOf(badCode)).toEqual(['body.villageCode']);
    const longCode = await post('/locations/path', { ...base, villageCode: '1'.repeat(21) });
    expect(fieldsOf(longCode)).toEqual(['body.villageCode']);
    const unknown = await post('/locations/path', { ...base, parentId: null });
    expect(unknown.status).toBe(422);
    // None of these created anything.
    expect(await prisma.location.count({ where: { name: { endsWith: s } } })).toBe(0);
  });

  it('refuses an LGD code another village has (409 on villageCode)', async () => {
    const { s, taluka } = await existingChain();
    const code = digits();
    await createOk({ parentId: taluka.id, level: 'VILLAGE', name: `Coded ${s}`, code });
    const res = await post('/locations/path', {
      state: `PState ${s}`,
      division: `PDivision ${s}`,
      district: `PDistrict ${s}`,
      taluka: `New Taluka ${s}`,
      village: `Other ${s}`,
      villageCode: code,
    });
    expect(res.status).toBe(409);
    expect(fieldsOf(res)).toEqual(['body.villageCode']);
    expect(await prisma.location.count({ where: { name: `New Taluka ${s}` } })).toBe(0);
  });

  it('refuses an inactive parent level (422 on that field), like the import', async () => {
    const { s, district } = await existingChain();
    await api()
      .patch(`${P}/locations/${district.id}/status`)
      .set(bearer((await superAdmin()).token))
      .send({ isActive: false });
    const res = await post('/locations/path', {
      state: `PState ${s}`,
      division: `PDivision ${s}`,
      district: `PDistrict ${s}`,
      taluka: `PTaluka ${s}`,
      village: `Any ${s}`,
    });
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'body.district', message: `District "PDistrict ${s}" is inactive. Activate it first.` },
    ]);
  });

  it('refuses a name that already exists at that place as another level (409 on that field)', async () => {
    const { s } = await existingChain();
    // Division left empty, but the District name is the State's Division.
    const res = await post('/locations/path', {
      state: `PState ${s}`,
      district: `PDivision ${s}`,
      taluka: `T ${s}`,
      village: `V ${s}`,
    });
    expect(res.status).toBe(409);
    expect(fieldsOf(res)).toEqual(['body.district']);
  });

  it('needs locations:create', async () => {
    const s = uid();
    const body = { state: `RState ${s}`, district: `RDistrict ${s}`, taluka: `RTaluka ${s}`, village: `RVillage ${s}` };
    const reader = await createUser({ 'locations:list': 'ALL', 'locations:view': 'ALL', 'locations:edit': 'ALL' });
    expect((await post('/locations/path', body, reader.token)).status).toBe(403);
    expect((await api().post(`${P}/locations/path`).send(body)).status).toBe(401);
    const creator = await createUser({ 'locations:create': 'ALL' });
    const ok = await post('/locations/path', body, creator.token);
    expect(ok.status).toBe(201);
    expect(ok.body.data.created).toEqual({ state: true, division: false, district: true, taluka: true });
  });
});
