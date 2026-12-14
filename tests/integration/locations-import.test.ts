import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** Location Master import, village coordinates and "Other" village review (Admin Panel step 4). */

const HEADER = 'State,Division,District,Taluka,Village,Village LGD Code,Latitude,Longitude';
const csv = (...rows: string[]) => Buffer.from([HEADER, ...rows].join('\n'));
const digits = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '1');

async function upload(path: 'preview' | 'commit', file: Buffer, token?: string) {
  const t = token ?? (await superAdmin()).token;
  return api().post(`${P}/locations/import/${path}`).set(bearer(t)).set('Content-Type', 'application/octet-stream').send(file);
}

describe('Location import (SCT)', () => {
  it('serves an .xlsx template with the header row', async () => {
    const admin = await superAdmin();
    const res = await api()
      .get(`${P}/locations/import/template`)
      .set(bearer(admin.token))
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body as ArrayBuffer);
    expect(wb.worksheets[0]!.getRow(1).getCell(1).value).toBe('State');
  });

  it('previews row by row without saving, then imports only the valid rows', async () => {
    const s = uid();
    const code = digits();
    const file = csv(
      `State ${s},,District ${s},Taluka ${s},Village A ${s},${code},18.5,73.9`,
      `State ${s},,District ${s},Taluka ${s},Village B ${s},,,`,
      `State ${s},,District ${s},Taluka ${s},Village A ${s},,,`, // duplicate of row 2
      `,,District ${s},Taluka ${s},Village C ${s},,,`, // no State
      `State ${s},,District ${s},,Village D ${s},,,`, // Village without Taluka
      `State ${s},,District ${s},Taluka ${s},Village E ${s},,18.5,`, // half a coordinate
    );
    const preview = await upload('preview', file);
    expect(preview.status).toBe(200);
    expect(preview.body.data.summary).toMatchObject({
      total: 6,
      valid: 2,
      errors: 4,
      create: { STATE: 1, DISTRICT: 1, TALUKA: 1, VILLAGE: 2 },
    });
    expect(preview.body.data.rows.map((r: { status: string }) => r.status)).toEqual(['new', 'new', 'error', 'error', 'error', 'error']);
    expect(preview.body.data.rows[2].errors[0]).toContain('row 2');
    expect(await prisma.location.count({ where: { name: `State ${s}` } })).toBe(0);

    const commit = await upload('commit', file);
    expect(commit.status).toBe(200);
    const village = await prisma.location.findFirstOrThrow({
      where: { name: `Village A ${s}` },
      include: { parent: { include: { parent: true } } },
    });
    expect(village).toMatchObject({ level: 'VILLAGE', code });
    expect(Number(village.latitude)).toBe(18.5);
    expect(village.parent!.parent!.name).toBe(`District ${s}`);
    expect(
      await prisma.auditLog.count({ where: { action: 'LOCATIONS_IMPORTED', newValues: { path: ['valid'], equals: 2 } } }),
    ).toBeGreaterThan(0);

    // Running the same file again reuses everything: nothing new.
    const again = await upload('preview', file);
    expect(again.body.data.summary.create).toEqual({ STATE: 0, DIVISION: 0, DISTRICT: 0, TALUKA: 0, VILLAGE: 0 });
    expect(again.body.data.rows[0].status).toBe('unchanged');
    // An existing village gets its coordinates updated.
    const update = await upload('preview', csv(`state ${s},,District ${s},Taluka ${s},Village B ${s},,19.1,74.2`));
    expect(update.body.data.rows[0].status).toBe('update');
  });

  it('reads .xlsx files and refuses a wrong header or a non-template file', async () => {
    const s = uid();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Locations');
    ws.addRow(HEADER.split(','));
    ws.addRow([`XState ${s}`, `Div ${s}`, `XDistrict ${s}`]);
    const ok = await upload('preview', Buffer.from(await wb.xlsx.writeBuffer()));
    expect(ok.body.data.summary).toMatchObject({ valid: 1, create: { STATE: 1, DIVISION: 1, DISTRICT: 1 } });
    expect((await upload('preview', Buffer.from('Name,Code\nX,1'))).status).toBe(400);
    expect((await upload('preview', Buffer.alloc(0))).status).toBe(400);
  });

  it('needs locations:create and locations:edit', async () => {
    const reader = await createUser({ 'locations:list': 'ALL', 'locations:create': 'ALL' });
    expect((await upload('preview', csv(`S ${uid()},,,,,,,`), reader.token)).status).toBe(403);
  });
});

describe('Village coordinates (SCT)', () => {
  it('only villages take coordinates, as a pair', async () => {
    const admin = await superAdmin();
    const post = (body: Record<string, unknown>) => api().post(`${P}/locations`).set(bearer(admin.token)).send(body);
    const state = (await post({ level: 'STATE', name: `CState ${uid()}` })).body.data;
    expect((await post({ level: 'STATE', name: `CS2 ${uid()}`, latitude: 1, longitude: 2 })).status).toBe(400);
    const district = (await post({ parentId: state.id, level: 'DISTRICT', name: `CD ${uid()}` })).body.data;
    const taluka = (await post({ parentId: district.id, level: 'TALUKA', name: `CT ${uid()}` })).body.data;
    expect((await post({ parentId: taluka.id, level: 'VILLAGE', name: `CV ${uid()}`, latitude: 18 })).status).toBe(422);
    const v = await post({ parentId: taluka.id, level: 'VILLAGE', name: `CV ${uid()}`, latitude: 18.123456, longitude: 73.5 });
    expect(v.body.data).toMatchObject({ latitude: 18.123456, longitude: 73.5 });
    const cleared = await api().put(`${P}/locations/${v.body.data.id}`).set(bearer(admin.token)).send({ latitude: null, longitude: null });
    expect(cleared.body.data).toMatchObject({ latitude: null, longitude: null });
  });
});

describe('"Other" villages (SCT)', () => {
  async function taluka() {
    const admin = await superAdmin();
    const post = async (body: Record<string, unknown>) =>
      (await api().post(`${P}/locations`).set(bearer(admin.token)).send(body)).body.data;
    const s = uid();
    const state = await post({ level: 'STATE', name: `OState ${s}` });
    const district = await post({ parentId: state.id, level: 'DISTRICT', name: `OD ${s}` });
    const t = await post({ parentId: district.id, level: 'TALUKA', name: `OT ${s}` });
    const v = await post({ parentId: t.id, level: 'VILLAGE', name: `Known ${s}` });
    return { admin, taluka: t, village: v, s };
  }

  it('one decision resolves every request for the same name and gives waiting farmers the village', async () => {
    const { admin, taluka: t, village, s } = await taluka();
    const farmer = await api()
      .post(`${P}/farmers`)
      .set(bearer(admin.token))
      .send({ firstName: 'Waiting', mobile: `9${digits()}`, villageId: village.id });
    const req = (body: Record<string, unknown>) => api().post(`${P}/other-villages`).set(bearer(admin.token)).send(body);
    expect((await req({ talukaId: t.id, name: `known ${s}` })).status).toBe(409);
    const r1 = await req({ talukaId: t.id, name: `New Wadi ${s}`, farmerId: farmer.body.data.id });
    const r2 = await req({ talukaId: t.id, name: `new wadi ${s}` });
    expect([r1.status, r2.status]).toEqual([201, 201]);
    const pending = await api().get(`${P}/other-villages`).query({ talukaId: t.id }).set(bearer(admin.token));
    expect(pending.body.data).toHaveLength(2);
    // Newest first.
    expect(pending.body.data.map((x: { id: string }) => x.id)).toEqual([r2.body.data.id, r1.body.data.id]);

    const added = await api()
      .post(`${P}/other-villages/${r1.body.data.id}/add`)
      .set(bearer(admin.token))
      .send({ latitude: 18, longitude: 74 });
    expect(added.status).toBe(200);
    expect(added.body.data).toMatchObject({ resolved: 2, farmersUpdated: 1 });
    const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: farmer.body.data.id } });
    expect(f.villageId).toBe(added.body.data.villageId);
    expect(
      (await api().post(`${P}/other-villages/${r2.body.data.id}/reject`).set(bearer(admin.token)).send({ reason: 'dup' })).status,
    ).toBe(400);
  });

  it('maps to an existing village or rejects with a reason', async () => {
    const { admin, taluka: t, village, s } = await taluka();
    const r = await api()
      .post(`${P}/other-villages`)
      .set(bearer(admin.token))
      .send({ talukaId: t.id, name: `Typo ${s}` });
    expect((await api().post(`${P}/other-villages/${r.body.data.id}/map`).set(bearer(admin.token)).send({ villageId: t.id })).status).toBe(
      400,
    );
    const mapped = await api().post(`${P}/other-villages/${r.body.data.id}/map`).set(bearer(admin.token)).send({ villageId: village.id });
    expect(mapped.body.data.resolved).toBe(1);
    const r2 = await api()
      .post(`${P}/other-villages`)
      .set(bearer(admin.token))
      .send({ talukaId: t.id, name: `Junk ${s}` });
    expect((await api().post(`${P}/other-villages/${r2.body.data.id}/reject`).set(bearer(admin.token)).send({ reason: '' })).status).toBe(
      422,
    );
    const rejected = await api()
      .post(`${P}/other-villages/${r2.body.data.id}/reject`)
      .set(bearer(admin.token))
      .send({ reason: 'Not a village' });
    expect(rejected.status).toBe(200);
    const list = await api().get(`${P}/other-villages`).query({ status: 'REJECTED', talukaId: t.id }).set(bearer(admin.token));
    expect(list.body.data[0]).toMatchObject({ name: `Junk ${s}`, note: 'Not a village' });
  });
});
