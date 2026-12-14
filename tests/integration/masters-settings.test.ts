import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';

/** SCT master lists and settings (Admin Panel step 3), protected by masters:* and settings:*. */

describe('Master lists API (SCT)', () => {
  it('lists the master lists, with the PRD starter values seeded', async () => {
    const admin = await superAdmin();
    const types = await api().get(`${P}/masters`).set(bearer(admin.token));
    expect(types.status).toBe(200);
    expect(types.body.data.map((t: { code: string }) => t.code)).toEqual(expect.arrayContaining(['season', 'land_unit', 'app_language']));
    const units = await api().get(`${P}/masters/land_unit`).set(bearer(admin.token));
    expect(units.body.data.map((v: { name: string }) => v.name)).toEqual(expect.arrayContaining(['Acre', 'Bigha', 'Hectare', 'Guntha']));
    expect((await api().get(`${P}/masters/not_a_list`).set(bearer(admin.token))).status).toBe(422);
  });

  it('adds, renames and deactivates a value; names are unique ignoring case; nothing is deleted', async () => {
    const admin = await superAdmin();
    const name = `Kharif ${uid()}`;
    const created = await api()
      .post(`${P}/masters/season`)
      .set(bearer(admin.token))
      .send({ name, translations: { mr: 'खरीप', hi: '' } });
    expect(created.status).toBe(201);
    expect(created.body.data.translations).toEqual({ mr: 'खरीप' });
    const id = created.body.data.id as string;
    expect((await api().post(`${P}/masters/season`).set(bearer(admin.token)).send({ name: name.toUpperCase() })).status).toBe(409);
    // The same name may exist in another list.
    expect((await api().post(`${P}/masters/soil_type`).set(bearer(admin.token)).send({ name })).status).toBe(201);
    const renamed = await api()
      .put(`${P}/masters/season/${id}`)
      .set(bearer(admin.token))
      .send({ name: `${name} season` });
    expect(renamed.body.data.name).toBe(`${name} season`);
    // The id belongs to "season", not to another list.
    expect((await api().put(`${P}/masters/soil_type/${id}`).set(bearer(admin.token)).send({ name: 'x y' })).status).toBe(404);
    const off = await api().patch(`${P}/masters/season/${id}/status`).set(bearer(admin.token)).send({ isActive: false });
    expect(off.body.data.isActive).toBe(false);
    const active = await api().get(`${P}/masters/season`).query({ status: 'active' }).set(bearer(admin.token));
    expect(active.body.data.map((v: { id: string }) => v.id)).not.toContain(id);
    expect(await prisma.auditLog.count({ where: { entityId: id, action: { startsWith: 'MASTER_VALUE_' } } })).toBe(3);
  });

  it('sort=newest lists the newest value first; the default keeps the list order (dropdowns)', async () => {
    const admin = await superAdmin();
    const s = uid();
    const add = async (name: string, sortOrder: number) =>
      (await api().post(`${P}/masters/season`).set(bearer(admin.token)).send({ name, sortOrder })).body.data.id as string;
    const first = await add(`Order A ${s}`, 1);
    const second = await add(`Order B ${s}`, 2);
    const ids = async (query: Record<string, string>) =>
      (
        await api()
          .get(`${P}/masters/season`)
          .query({ search: s, ...query })
          .set(bearer(admin.token))
      ).body.data.map((v: { id: string }) => v.id);
    expect(await ids({ sort: 'newest' })).toEqual([second, first]);
    expect(await ids({})).toEqual([first, second]);
    expect((await api().get(`${P}/masters/season`).query({ sort: 'name' }).set(bearer(admin.token))).status).toBe(422);
  });

  it('uses the RBAC permissions', async () => {
    const reader = await createUser({ 'masters:list': 'ALL' });
    expect((await api().get(`${P}/masters/season`).set(bearer(reader.token))).status).toBe(200);
    expect((await api().post(`${P}/masters/season`).set(bearer(reader.token)).send({ name: 'Nope' })).status).toBe(403);
    expect(
      (
        await api()
          .get(`${P}/masters`)
          .set(bearer((await createUser({ 'users:list': 'ALL' })).token))
      ).status,
    ).toBe(403);
  });
});

describe('Settings API (SCT)', () => {
  it('returns every setting with the PRD defaults', async () => {
    const admin = await superAdmin();
    const res = await api().get(`${P}/settings`).set(bearer(admin.token));
    expect(res.status).toBe(200);
    const byKey = new Map((res.body.data as { key: string; value: unknown }[]).map((s) => [s.key, s.value]));
    expect(byKey.get('otp.validityMinutes')).toBe(5);
    expect(byKey.get('schedule.reminderTime')).toBe('07:00');
    expect(byKey.get('billing.poiPrefix')).toBe('POI');
    // Managed in Masters → Officer Field Permissions: not listed here.
    expect(byKey.has('officer.farmerEditableFields')).toBe(false);
  });

  it('checks type and range, audits with the reason, and goes back to the default', async () => {
    const admin = await superAdmin();
    const put = (value: unknown, reason?: string) =>
      api().put(`${P}/settings/farms.maxPerFarmer`).set(bearer(admin.token)).send({ value, reason });
    expect((await put(-1)).status).toBe(400);
    expect((await put(101)).status).toBe(400);
    expect((await put('12')).status).toBe(400);
    expect((await put(12.5)).status).toBe(400);
    const saved = await put(12, 'Large growers');
    expect(saved.body.data).toMatchObject({ value: 12, default: 0, changed: true });
    const log = await prisma.auditLog.findFirst({
      where: { action: 'SETTING_CHANGED', entityId: 'farms.maxPerFarmer' },
      orderBy: { createdAt: 'desc' },
    });
    expect(log?.newValues).toMatchObject({ value: 12, reason: 'Large growers' });
    const back = await put(0);
    expect(back.body.data).toMatchObject({ value: 0, changed: false });
    expect(await prisma.appSetting.count({ where: { key: 'farms.maxPerFarmer' } })).toBe(0);
    const time = api().put(`${P}/settings/birthday.farmerSendTime`).set(bearer(admin.token));
    expect((await time.send({ value: '25:00' })).status).toBe(400);
    expect((await api().put(`${P}/settings/no.such.key`).set(bearer(admin.token)).send({ value: 1 })).status).toBe(404);
  });

  it('uses the RBAC permissions', async () => {
    const viewer = await createUser({ 'settings:view': 'ALL' });
    expect((await api().get(`${P}/settings`).set(bearer(viewer.token))).status).toBe(200);
    expect((await api().put(`${P}/settings/otp.length`).set(bearer(viewer.token)).send({ value: 6 })).status).toBe(403);
  });
});
