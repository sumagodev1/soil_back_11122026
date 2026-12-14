import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { mobile, ok } from '../helpers/meetings';
import { fieldWorld, officer, type FieldWorld } from '../helpers/tasks';

/**
 * Admin Panel A19 "Farmer Field-level Permissions" (Masters → Officer Field Permissions): GET / PUT
 * /officer-field-permissions over Settings → officer.farmerEditableFields, and its effect on Officer App O4.5 / O4.6.
 */
const KEY = 'officer.farmerEditableFields';
const URL = `${P}/officer-field-permissions`;
const CATALOG = [
  'firstName',
  'lastName',
  'mobile',
  'dateOfBirth',
  'address',
  'farmAddress',
  'farmLocation',
  'whatsappConfirmed',
  'language',
  'farmName',
  'landArea',
  'landUnitId',
  'cropIds',
];

const get = (s: Session) => api().get(URL).set(bearer(s.token));
const put = (s: Session, body: unknown) =>
  api()
    .put(URL)
    .set(bearer(s.token))
    .send(body as object);
const audits = (action: string) => prisma.auditLog.count({ where: { action, entityId: KEY } });

let admin: Session;
beforeAll(async () => {
  admin = await superAdmin();
  await prisma.appSetting.deleteMany({ where: { key: KEY } });
});
afterAll(async () => {
  await prisma.appSetting.deleteMany({ where: { key: KEY } });
});

describe('Officer Field Permissions API (A19)', () => {
  it('needs masters:list to view and masters:edit to change', async () => {
    expect((await api().get(URL)).status).toBe(401);
    const none = await createUser({ 'settings:view': 'ALL', 'settings:edit': 'ALL' });
    expect((await get(none)).status).toBe(403);
    expect((await put(none, { enabledKeys: [] })).status).toBe(403);
    const viewer = await createUser({ 'masters:list': 'ALL' });
    expect((await get(viewer)).status).toBe(200);
    expect((await put(viewer, { enabledKeys: ['mobile'] })).status).toBe(403);
    const editor = await createUser({ 'masters:list': 'ALL', 'masters:edit': 'ALL' });
    const saved = await put(editor, { enabledKeys: ['mobile'] });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data.updatedBy).toEqual({ id: editor.user.id, name: `Test ${editor.user.username.slice(5)}` });
    expect((await put(editor, { enabledKeys: [] })).status).toBe(200);
  });

  it('GET lists the catalog with groups, enabled flags and the last change', async () => {
    await prisma.appSetting.deleteMany({ where: { key: KEY } });
    await prisma.auditLog.deleteMany({ where: { action: 'SETTING_CHANGED', entityId: KEY } });
    const res = await get(admin);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ enabledKeys: [], updatedAt: null, updatedBy: null });
    const fields = res.body.data.fields as { key: string; group: string; groupLabel: string; enabled: boolean }[];
    expect(fields.map((f) => f.key)).toEqual(CATALOG);
    expect(fields[0]).toEqual({
      key: 'firstName',
      label: 'First Name',
      type: 'TEXT',
      group: 'PERSONAL',
      groupLabel: 'Personal details',
      enabled: false,
    });
    const groupOf = Object.fromEntries(fields.map((f) => [f.key, f.group]));
    expect(groupOf).toMatchObject({
      language: 'PERSONAL',
      whatsappConfirmed: 'PERSONAL',
      address: 'ADDRESS',
      farmLocation: 'ADDRESS',
      farmName: 'FARM',
      cropIds: 'FARM',
    });
    expect(fields.find((f) => f.key === 'farmAddress')!.groupLabel).toBe('Address & location');
    expect(fields.find((f) => f.key === 'landUnitId')!.groupLabel).toBe('Farm details');
    expect(fields.every((f) => !f.enabled)).toBe(true);
  });

  it('PUT validates the keys and the reason', async () => {
    const bad = await put(admin, { enabledKeys: ['mobile', 'privateNotes', 'nope', 'nope'] });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([
      { field: 'body.enabledKeys', message: 'Unknown field: privateNotes' },
      { field: 'body.enabledKeys', message: 'Unknown field: nope' },
    ]);
    expect((await put(admin, {})).status).toBe(422);
    expect((await put(admin, { enabledKeys: 'mobile' })).status).toBe(422);
    expect((await put(admin, { enabledKeys: [1] })).status).toBe(422);
    expect((await put(admin, { enabledKeys: [], extra: true })).status).toBe(422);
    const long = await put(admin, { enabledKeys: ['mobile'], reason: 'x'.repeat(501) });
    expect(long.status).toBe(422);
    expect(long.body.error.details).toEqual([{ field: 'body.reason', message: 'Reason can be up to 500 characters.' }]);
    expect(await prisma.appSetting.count({ where: { key: KEY } })).toBe(0);
  });

  it('PUT stores catalog order without duplicates, audits before / after, and "No changes." writes nothing', async () => {
    const settingAudits = await audits('SETTING_CHANGED');
    const screenAudits = await audits('OFFICER_FIELD_PERMISSIONS_UPDATED');
    const res = await put(admin, { enabledKeys: ['landArea', 'mobile', 'cropIds', 'mobile', ' farmName '], reason: 'Verified on visits' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toBe('Field permissions saved');
    expect(res.body.data.enabledKeys).toEqual(['mobile', 'farmName', 'landArea', 'cropIds']);
    expect(res.body.data.fields.filter((f: { enabled: boolean }) => f.enabled).map((f: { key: string }) => f.key)).toEqual(
      res.body.data.enabledKeys,
    );
    expect(res.body.data.updatedBy).toMatchObject({ id: admin.user.id });
    expect(Date.now() - new Date(res.body.data.updatedAt).getTime()).toBeLessThan(60_000);
    expect((await prisma.appSetting.findUniqueOrThrow({ where: { key: KEY } })).value).toBe('mobile,farmName,landArea,cropIds');

    // Same setting audit as Settings, plus a readable entry with lists.
    const setLog = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'SETTING_CHANGED', entityId: KEY },
      orderBy: { createdAt: 'desc' },
    });
    expect(setLog).toMatchObject({ entityType: 'setting', actorId: admin.user.id });
    expect(setLog.oldValues).toEqual({ value: '' });
    expect(setLog.newValues).toEqual({ value: 'mobile,farmName,landArea,cropIds', reason: 'Verified on visits' });
    const log = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'OFFICER_FIELD_PERMISSIONS_UPDATED', entityId: KEY },
      orderBy: { createdAt: 'desc' },
    });
    expect(log).toMatchObject({ entityType: 'officer_field_permissions', actorId: admin.user.id });
    expect(log.oldValues).toEqual({ enabledKeys: [] });
    expect(log.newValues).toEqual({
      enabledKeys: ['mobile', 'farmName', 'landArea', 'cropIds'],
      added: ['mobile', 'farmName', 'landArea', 'cropIds'],
      removed: [],
      reason: 'Verified on visits',
    });
    expect(await audits('SETTING_CHANGED')).toBe(settingAudits + 1);
    expect(await audits('OFFICER_FIELD_PERMISSIONS_UPDATED')).toBe(screenAudits + 1);

    // Same set in another order → no changes, no audit.
    const same = await put(admin, { enabledKeys: ['cropIds', 'landArea', 'farmName', 'mobile'], reason: 'again' });
    expect(same.status).toBe(200);
    expect(same.body.message).toBe('No changes.');
    expect(same.body.data.enabledKeys).toEqual(['mobile', 'farmName', 'landArea', 'cropIds']);
    expect(await audits('SETTING_CHANGED')).toBe(settingAudits + 1);
    expect(await audits('OFFICER_FIELD_PERMISSIONS_UPDATED')).toBe(screenAudits + 1);

    // GET shows the same state and the last change.
    const now = (await get(admin)).body.data;
    expect(now.enabledKeys).toEqual(['mobile', 'farmName', 'landArea', 'cropIds']);
    expect(now.updatedAt).toBe(res.body.data.updatedAt);

    // Removing some: added / removed lists; [] = none goes back to the default (no stored row).
    const fewer = await put(admin, { enabledKeys: ['farmName', 'firstName'] });
    expect(fewer.body.data.enabledKeys).toEqual(['firstName', 'farmName']);
    const log2 = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'OFFICER_FIELD_PERMISSIONS_UPDATED', entityId: KEY },
      orderBy: { createdAt: 'desc' },
    });
    expect(log2.newValues).toEqual({
      enabledKeys: ['firstName', 'farmName'],
      added: ['firstName'],
      removed: ['mobile', 'landArea', 'cropIds'],
    });
    const none = await put(admin, { enabledKeys: [] });
    expect(none.body).toMatchObject({ message: 'Field permissions saved', data: { enabledKeys: [] } });
    expect(none.body.data.updatedBy).toMatchObject({ id: admin.user.id });
    expect(await prisma.appSetting.count({ where: { key: KEY } })).toBe(0);
  });

  it('hides the raw setting from Settings and refuses PUT /settings/officer.farmerEditableFields', async () => {
    const list = await api().get(`${P}/settings`).set(bearer(admin.token));
    expect(list.status).toBe(200);
    expect((list.body.data as { key: string }[]).some((s) => s.key === KEY)).toBe(false);
    const res = await api().put(`${P}/settings/${KEY}`).set(bearer(admin.token)).send({ value: 'mobile' });
    expect(res.status).toBe(422);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_ERROR', message: 'Managed in Masters → Officer Field Permissions' });
    expect(await prisma.appSetting.count({ where: { key: KEY } })).toBe(0);
  });
});

describe('Officer Field Permissions: effect on the Officer App (O4.5 / O4.6)', () => {
  let w: FieldWorld;
  beforeAll(async () => {
    w = await fieldWorld();
  });

  it('enabling a field shows it in O4.5 at once; disabling it makes O4.6 refuse it with 403', async () => {
    const o = await officer([w.district.id]);
    const f = await ok('/farmers', {
      firstName: 'Sita',
      lastName: `F${uid()}`,
      mobile: mobile(),
      villageId: w.village.id,
      officerId: o.id,
    });
    const editable = async () =>
      (await api().get(`${P}/officer/farmers/${f.id}/editable-fields`).set(bearer(o.session!.token))).body.data.fields.map(
        (x: { fieldKey: string }) => x.fieldKey,
      );
    const patch = (fields: Record<string, unknown>) =>
      api()
        .patch(`${P}/officer/farmers/${f.id}`)
        .set(bearer(o.session!.token))
        .send({ fields, updateRemarks: 'Farmer confirmed the farm name today.' });

    expect((await put(admin, { enabledKeys: [] })).status).toBe(200);
    expect(await editable()).toEqual([]);
    expect((await patch({ farmName: 'Mala' })).status).toBe(403);

    expect((await put(admin, { enabledKeys: ['farmName', 'address'] })).status).toBe(200);
    expect(await editable()).toEqual(['address', 'farmName']);
    const saved = await patch({ farmName: 'Mala' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    expect((await put(admin, { enabledKeys: ['address'] })).status).toBe(200);
    expect(await editable()).toEqual(['address']);
    const refused = await patch({ farmName: 'Mala Shet' });
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot edit these farmer fields: farmName.' });

    expect((await put(admin, { enabledKeys: [] })).status).toBe(200);
  });
});
