import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, uid, type Session } from '../helpers/api';
import { call, day, get, mobile, ok } from '../helpers/meetings';
import { fieldWorld, officer, upload, type FieldWorld, type TestOfficer } from '../helpers/tasks';

/**
 * Officer App O4.2–O4.6: farmer details (New badge), schedule & Officer remarks, editable fields (Settings →
 * officer.farmerEditableFields, managed in Masters → Officer Field Permissions) and the Officer farmer edit (history
 * entry, validation, IDOR).
 */
let w: FieldWorld;
let acre: { id: string };
beforeAll(async () => {
  w = await fieldWorld();
  acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
});
afterAll(async () => {
  await noEditableFields();
});

/** Masters → Officer Field Permissions: none enabled. */
async function noEditableFields() {
  const res = await call('put', '/officer-field-permissions', { enabledKeys: [] });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
/**
 * Writes the stored setting directly: the admin screen refuses unknown keys, but O4.5 must still ignore unknown keys
 * and spacing in the stored value.
 */
async function storeEditableFields(value: string) {
  const key = 'officer.farmerEditableFields';
  await prisma.appSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

const newOfficer = () => officer([w.district.id]);
const as = (s: Session) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(s.token)),
  post: (path: string, body: unknown) =>
    api()
      .post(`${P}${path}`)
      .set(bearer(s.token))
      .send(body as object),
  patch: (path: string, body: unknown) =>
    api()
      .patch(`${P}${path}`)
      .set(bearer(s.token))
      .send(body as object),
});

async function farmerOf(o: TestOfficer, extra: Record<string, unknown> = {}) {
  const f = await ok('/farmers', {
    firstName: 'Sita',
    lastName: `F${uid()}`,
    mobile: mobile(),
    villageId: w.village.id,
    officerId: o.id,
    farmLatitude: 18.5679,
    farmLongitude: 73.9143,
    ...extra,
  });
  return { id: f.id, code: f.code as string };
}

/** A Farmer App farmer of `o` with one plantation 20 days old: activities on days 0 / 15 (missed before registration), 25, 40. */
async function plantedFarmer(o: TestOfficer) {
  const f = await farmerOf(o);
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  const crop = await ok('/crops', { name: `Crop ${uid()}` });
  const draft = await ok('/crop-schedules', { cropId: crop.id });
  for (const d of [0, 15, 25, 40])
    await ok(`/crop-schedules/${draft.id}/activities`, {
      title: { en: `Task day ${d}`, mr: `काम ${d}` },
      instructions: { en: 'Follow these instructions carefully.' },
      dayOffset: d,
    });
  expect((await call('post', `/crop-schedules/${draft.id}/publish`, {})).status).toBe(200);
  const season = await ok('/masters/season', { name: `Kharif ${uid()}` });
  const farm = await ok('/farmer/farms', { name: `Farm ${uid()}`, totalArea: 10, areaUnitId: acre.id }, session);
  const photo = await upload('PLANTATION_PHOTO', session);
  const p = await call(
    'post',
    '/farmer/plantations',
    { farmId: farm.id, cropId: crop.id, seasonId: season.id, area: 2, plantationDate: day(-20), photoFileKeys: [photo] },
    session,
  );
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  return { ...f, plantationId: p.body.data.plantationId as string, cropName: crop.name as string };
}

describe('Officer app: farmer record (O4.2–O4.4)', () => {
  it('O4.2 details clear the New badge; another officer gets 404, a moved farmer 403 NOT_ASSIGNED', async () => {
    const o = await newOfficer();
    const other = await newOfficer();
    const f = await farmerOf(o);
    const listed = async () =>
      (await as(o.session!).get('/officer/farmers?limit=100')).body.data.find((x: { farmerId: string }) => x.farmerId === f.id);
    expect((await listed()).isNew).toBe(true);

    const r = await as(o.session!).get(`/officer/farmers/${f.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      farmerId: f.id,
      farmerCode: f.code,
      village: w.village.name,
      taluka: w.taluka.name,
      district: w.district.name,
      selectedDistributor: null,
      isNew: true,
      farmLocation: { latitude: 18.5679, longitude: 73.9143 },
      crops: [],
      scheduleSummary: { completed: 0, missed: 0, upcoming: 0, total: 0, compliancePercent: null },
      educationProgress: null,
      priority: null,
      visitHistory: [],
    });
    expect(r.body.data).not.toHaveProperty('privateNotes');
    expect(r.body.data).not.toHaveProperty('dateOfBirth');
    expect((await listed()).isNew).toBe(false);
    expect(
      (await as(o.session!).get('/officer/farmers?isNew=true&limit=100')).body.data.map((x: { farmerId: string }) => x.farmerId),
    ).not.toContain(f.id);
    expect((await as(o.session!).get(`/officer/farmers/${f.id}`)).body.data.isNew).toBe(false);

    // IDOR: never mine → 404; unknown → 404; bad id → 422.
    expect((await as(other.session!).get(`/officer/farmers/${f.id}`)).status).toBe(404);
    expect((await as(o.session!).get(`/officer/farmers/${randomUUID()}`)).status).toBe(404);
    expect((await as(o.session!).get('/officer/farmers/nope')).status).toBe(422);

    // Moved to another officer: 403 NOT_ASSIGNED for me, New for the new officer.
    expect((await call('put', `/farmers/${f.id}`, { officerId: other.id })).status).toBe(200);
    const moved = await as(o.session!).get(`/officer/farmers/${f.id}`);
    expect(moved.status).toBe(403);
    expect(moved.body.error).toMatchObject({ code: 'NOT_ASSIGNED', message: 'This record is no longer assigned to you.' });
    expect((await as(o.session!).get(`/officer/farmers/${f.id}/schedule`)).status).toBe(403);
    expect((await as(o.session!).get(`/officer/farmers/${f.id}/editable-fields`)).status).toBe(403);
    expect((await as(other.session!).get(`/officer/farmers/${f.id}`)).body.data.isNew).toBe(true);

    // Not an officer at all → 403.
    const admin = await createUser({ 'farmers:view': 'ALL' });
    expect((await as(admin).get(`/officer/farmers/${f.id}`)).status).toBe(403);
  });

  it('O4.3 schedule with statuses and filters; O4.4 remark links the open alert; IDOR on activities', async () => {
    const o = await newOfficer();
    const other = await newOfficer();
    const f = await plantedFarmer(o);
    const otherFarmer = await plantedFarmer(other);

    const detail = (await as(o.session!).get(`/officer/farmers/${f.id}`)).body.data;
    expect(detail.crops).toEqual([
      expect.objectContaining({ plantationId: f.plantationId, crop: f.cropName, area: 2, areaUnit: 'Acre', plantingDate: day(-20) }),
    ]);
    expect(detail.scheduleSummary).toMatchObject({ completed: 0, missed: 2, upcoming: 2, total: 4 });
    expect(detail.educationProgress).toEqual({
      videos: { completed: 0, total: expect.any(Number) },
      articles: { read: 0, total: expect.any(Number) },
    });

    const all = await as(o.session!).get(`/officer/farmers/${f.id}/schedule`);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.meta).toMatchObject({ page: 1, limit: 20, total: 4 });
    expect(all.body.data.map((x: { dayNumber: number; status: string }) => [x.dayNumber, x.status])).toEqual([
      [0, 'MISSED'],
      [15, 'MISSED'],
      [25, 'UPCOMING'],
      [40, 'UPCOMING'],
    ]);
    expect(all.body.data[0]).toMatchObject({ title: 'Task day 0', submission: null, officerRemarks: [], plantationId: f.plantationId });
    const mr = await as(o.session!).get(`/officer/farmers/${f.id}/schedule?lang=mr&status=UPCOMING&limit=1`);
    expect(mr.body.meta.total).toBe(2);
    expect(mr.body.data.map((x: { title: string }) => x.title)).toEqual(['काम 25']);
    expect((await as(o.session!).get(`/officer/farmers/${f.id}/schedule?status=LATE`)).status).toBe(422);
    expect((await as(o.session!).get(`/officer/farmers/${f.id}/schedule?plantationId=${otherFarmer.plantationId}`)).body.data).toEqual([]);

    const missed = all.body.data[0].activityId as string;
    const alert = await prisma.scheduleAlert.findFirstOrThrow({ where: { plantationId: f.plantationId, type: 'LATE_REGISTRATION' } });
    expect(alert.status).toBe('OPEN');
    const path = `/officer/farmers/${f.id}/schedule/activities/${missed}/remarks`;
    expect((await as(o.session!).post(path, { remarks: 'short' })).status).toBe(422);
    const saved = await as(o.session!).post(path, { remarks: 'Called farmer; will apply fertilizer on 12 Dec.' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    expect(saved.body.message).toBe('Remark saved.');
    const remark = await prisma.activityRemark.findUniqueOrThrow({ where: { id: saved.body.data.remarkId } });
    expect(remark).toMatchObject({ authorKind: 'OFFICER', authorId: o.userId, alertId: alert.id, farmerId: f.id });
    expect((await prisma.scheduleAlert.findUniqueOrThrow({ where: { id: alert.id } })).status).toBe('FOLLOWED_UP');
    const after = (await as(o.session!).get(`/officer/farmers/${f.id}/schedule?status=MISSED`)).body.data;
    expect(after[0].officerRemarks).toEqual([
      expect.objectContaining({ remarkId: remark.id, remarks: 'Called farmer; will apply fertilizer on 12 Dec.', by: expect.any(String) }),
    ]);
    // The Admin Panel sees it too.
    const adminView = await get<{ remarks: { authorKind: string }[] }>(`/schedule-monitoring/activities/${missed}`);
    expect(adminView.remarks.map((r) => r.authorKind)).toEqual(['OFFICER']);

    // Another farmer's activity through my farmer → 404; through their farmer → 404 for me; unknown → 404.
    const theirs = (await as(other.session!).get(`/officer/farmers/${otherFarmer.id}/schedule`)).body.data[0].activityId;
    expect(
      (await as(o.session!).post(`/officer/farmers/${f.id}/schedule/activities/${theirs}/remarks`, { remarks: 'Trying another farmer.' }))
        .status,
    ).toBe(404);
    expect(
      (
        await as(o.session!).post(`/officer/farmers/${otherFarmer.id}/schedule/activities/${theirs}/remarks`, {
          remarks: 'Trying another farmer.',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await as(o.session!).post(`/officer/farmers/${f.id}/schedule/activities/${randomUUID()}/remarks`, {
          remarks: 'Unknown activity here.',
        })
      ).status,
    ).toBe(404);
    expect((await as(other.session!).get(`/officer/farmers/${f.id}/schedule`)).status).toBe(404);
  });
});

describe('Officer app: editable fields and update (O4.5–O4.6)', () => {
  it('lists only enabled fields; PATCH validates, rejects others with 403 and writes one history entry', async () => {
    const o = await newOfficer();
    const other = await newOfficer();
    const f = await farmerOf(o);
    await noEditableFields();
    expect((await as(o.session!).get(`/officer/farmers/${f.id}/editable-fields`)).body.data).toEqual({ fields: [] });

    await storeEditableFields('landUnitId, landArea,farmName,mobile,unknownKey');
    const ef = await as(o.session!).get(`/officer/farmers/${f.id}/editable-fields`);
    expect(ef.status).toBe(200);
    expect(ef.body.data.fields.map((x: { fieldKey: string }) => x.fieldKey)).toEqual(['mobile', 'farmName', 'landArea', 'landUnitId']);
    expect(ef.body.data.fields[0]).toMatchObject({ type: 'MOBILE', required: true, validation: { pattern: '^[6-9]\\d{9}$' } });
    expect(ef.body.data.fields[3]).toMatchObject({ type: 'MASTER', masterType: 'land-units', currentValue: null });

    const patch = (body: unknown, s = o.session!) => as(s).patch(`/officer/farmers/${f.id}`, body);
    const remarks = 'Farmer leased another plot this season.';
    // Not enabled → 403 FORBIDDEN, nothing saved.
    const forbidden = await patch({ fields: { firstName: 'Ganesh', farmName: 'Mala' }, updateRemarks: remarks });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot edit these farmer fields: firstName.' });
    // Validation.
    const bad = await patch({ fields: { landArea: -1, mobile: '12345' }, updateRemarks: remarks });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([
      { field: 'body.fields.landArea', message: 'Enter a land area greater than 0.' },
      { field: 'body.fields.mobile', message: 'Enter a valid 10-digit mobile number.' },
    ]);
    const noUnit = await patch({ fields: { landArea: 5 }, updateRemarks: remarks });
    expect(noUnit.body.error.details).toEqual([{ field: 'body.fields.landArea', message: 'Select a land area unit.' }]);
    const taken = await farmerOf(o);
    const takenMobile = (await prisma.farmerProfile.findUniqueOrThrow({ where: { id: taken.id } })).mobile;
    const dup = await patch({ fields: { mobile: takenMobile }, updateRemarks: remarks });
    expect(dup.body.error.details).toEqual([
      { field: 'body.fields.mobile', message: 'This mobile number is already registered with SCT Vedic.' },
    ]);
    expect((await patch({ fields: { farmName: 'Mala' }, updateRemarks: 'short' })).status).toBe(422);
    expect((await patch({ fields: {}, updateRemarks: remarks })).status).toBe(422);
    const same = await patch({ fields: { farmName: null }, updateRemarks: remarks });
    expect(same.body.error.details).toEqual([{ field: 'body.fields', message: 'At least one field must change.' }]);
    // IDOR: another officer cannot edit.
    expect((await patch({ fields: { farmName: 'Mala' }, updateRemarks: remarks }, other.session!)).status).toBe(404);

    const before = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    const okRes = await patch({ fields: { landArea: 5.256, landUnitId: acre.id, farmName: 'Mala Shet' }, updateRemarks: remarks });
    expect(okRes.status, JSON.stringify(okRes.body)).toBe(200);
    expect(okRes.body.message).toBe('Farmer details updated.');
    expect(okRes.body.data).toMatchObject({ farmerId: f.id, updatedFields: ['farmName', 'landArea', 'landUnitId'] });
    const after = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    expect([after.farmName, Number(after.landArea), after.landUnitId, after.updatedById]).toEqual(['Mala Shet', 5.26, acre.id, o.userId]);
    expect(after.mobile).toBe(before.mobile);

    // One history entry with old / new values, the Officer's user and the remarks.
    const audit = await prisma.auditLog.findUniqueOrThrow({ where: { id: okRes.body.data.historyId } });
    expect(audit).toMatchObject({ action: 'FARMER_UPDATED', entityId: f.id, actorId: o.userId });
    expect(audit.oldValues).toEqual({ farmName: null, landArea: null, landUnitId: null });
    expect(audit.newValues).toEqual({
      farmName: 'Mala Shet',
      landArea: 5.26,
      landUnitId: acre.id,
      updateRemarks: remarks,
      channel: 'OFFICER_APP',
    });
    const timeline = await get<{ events: { type: string; title: string; actor: { id: string } | null; data: Record<string, unknown> }[] }>(
      `/farmers/${f.id}/activity`,
    );
    const ev = timeline.events.find((e) => e.type === 'PROFILE_UPDATED' && e.data.channel === 'OFFICER_APP')!;
    expect(ev).toMatchObject({
      title: 'Profile updated: farm name, land area, land area unit',
      actor: { id: o.userId },
      data: {
        fields: ['farmName', 'landArea', 'landUnitId'],
        remarks,
        oldValues: { farmName: null, landArea: null, landUnitId: null },
        newValues: { farmName: 'Mala Shet', landArea: 5.26, landUnitId: acre.id },
      },
    });

    // The new values come back in O4.5; a moved farmer → 403 NOT_ASSIGNED.
    const now = (await as(o.session!).get(`/officer/farmers/${f.id}/editable-fields`)).body.data.fields;
    expect(now.find((x: { fieldKey: string }) => x.fieldKey === 'landArea').currentValue).toBe(5.26);
    expect((await call('put', `/farmers/${f.id}`, { officerId: other.id })).status).toBe(200);
    const moved = await patch({ fields: { farmName: 'Other' }, updateRemarks: remarks });
    expect(moved.status).toBe(403);
    expect(moved.body.error.code).toBe('NOT_ASSIGNED');
  });
});
