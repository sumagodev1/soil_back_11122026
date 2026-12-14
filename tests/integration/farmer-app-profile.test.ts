import { afterAll, describe, expect, it } from 'vitest';
import { setGeocoderForTests } from '../../src/modules/common-app/common-app.geocode';
import { withoutPushOptOut } from '../../src/modules/farmer-app/profile.prefs';
import { capturePushes, device } from '../helpers/push';
import { api, bearer, createUser, P, prisma, superAdmin, uid } from '../helpers/api';
import { call, day, farmer, get, mobile, notes, ok, setting, upload, type TestFarmer } from '../helpers/meetings';
import { officer, roleUser } from '../helpers/tasks';

/**
 * Farmer App API group "profile" (F2.1–F2.7, F2.10–F2.18): profile, Officer / Distributor change, language,
 * notification preferences, My Videos and My Documents. One world (locations, tier, crop) for the whole file.
 */
type Data = { [k: string]: any };

async function makeEnv() {
  const s = uid();
  const loc = (body: Data) => ok('/locations', body);
  const state = await loc({ level: 'STATE', name: `PState ${s}` });
  const dA = await loc({ parentId: state.id, level: 'DISTRICT', name: `PDistA ${s}` });
  const dB = await loc({ parentId: state.id, level: 'DISTRICT', name: `PDistB ${s}` });
  const dC = await loc({ parentId: state.id, level: 'DISTRICT', name: `PDistC ${s}` }); // nobody covers it
  const tA1 = await loc({ parentId: dA.id, level: 'TALUKA', name: `PTalA1 ${s}` });
  const tA2 = await loc({ parentId: dA.id, level: 'TALUKA', name: `PTalA2 ${s}` });
  const tB1 = await loc({ parentId: dB.id, level: 'TALUKA', name: `PTalB1 ${s}` });
  const tC1 = await loc({ parentId: dC.id, level: 'TALUKA', name: `PTalC1 ${s}` });
  const tC2 = await loc({ parentId: dC.id, level: 'TALUKA', name: `PTalC2 ${s}` });
  const vA1 = await loc({ parentId: tA1.id, level: 'VILLAGE', name: `PVilA1 ${s}` });
  const vA1b = await loc({ parentId: tA1.id, level: 'VILLAGE', name: `PVilA1b ${s}` });
  const vA2 = await loc({ parentId: tA2.id, level: 'VILLAGE', name: `PVilA2 ${s}` });
  const vB1 = await loc({ parentId: tB1.id, level: 'VILLAGE', name: `PVilB1 ${s}` });
  const vC1 = await loc({ parentId: tC1.id, level: 'VILLAGE', name: `PVilC1 ${s}` });
  const vC2 = await loc({ parentId: tC2.id, level: 'VILLAGE', name: `PVilC2 ${s}` });
  const tier = await ok('/tiers', { code: `PT_${s.toUpperCase()}`, name: `PRole ${s}`, areaLevel: 'DISTRICT', canAddFarmers: true });
  const crop = await ok('/crops', { name: `PCrop ${s}` });
  const season = await ok('/masters/season', { name: `PSeason ${s}` });
  const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
  const category = await ok('/masters/product_category', { name: `PCat ${s}` });
  const offA = await officer([dA.id]);
  const offB = await officer([dB.id]);
  const admin = await superAdmin();
  return {
    s,
    state,
    dA,
    dB,
    dC,
    tA1,
    tA2,
    tB1,
    tC1,
    tC2,
    vA1,
    vA1b,
    vA2,
    vB1,
    vC1,
    vC2,
    tier,
    crop,
    season,
    acre,
    category,
    offA,
    offB,
    admin,
  };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());
// The products test allows at most 50 active tiers: retire this file's tier when done.
afterAll(async () => {
  if (envPromise) await prisma.tier.update({ where: { id: (await envPromise).tier.id }, data: { isActive: false } });
});

/** An ACTIVE distributor covering `districtId` (APPROVED unless `approved: false`), with an app login. */
async function dist(districtId: string, opts: { approved?: boolean } = {}) {
  const e = await env();
  const businessName = `PAgro ${uid()}`;
  const d = await ok('/distributors', { businessName, ownerName: 'Anil Kale', mobile: mobile(), tierId: e.tier.id, areaIds: [districtId] });
  await prisma.distributorProfile.update({
    where: { id: d.id },
    data: { accountStatus: 'ACTIVE', verificationStatus: opts.approved === false ? 'NOT_STARTED' : 'APPROVED' },
  });
  const u = await roleUser('DISTRIBUTOR');
  expect((await call('put', `/distributors/${d.id}/user`, { userId: u.userId })).status).toBe(200);
  return { id: d.id as string, code: d.code as string, businessName, userId: u.userId };
}
/** A farmer with an app login, optionally assigned (directly in the DB). */
async function appFarmer(villageId: string, to: { officerId?: string; distributorId?: string } = {}) {
  const f = await farmer(villageId, { firstName: 'Ramesh' });
  if (to.officerId || to.distributorId) await prisma.farmerProfile.update({ where: { id: f.id }, data: to });
  return f;
}
const as = (f: TestFarmer) => f.session!;
const fields = (r: { body: Data }) => (r.body.error?.details ?? []) as { field: string; message: string }[];
const fieldsOf = (r: { body: Data }) => fields(r).map((d) => d.field);
/** A DOB `years` years ago that is NOT today's month/day. */
const dob = (years = 30) => `${Number(day(0).slice(0, 4)) - years}${day(-40).slice(4)}`;
/** The profile form for the farmer's current location (as the app would send it). */
async function form(f: TestFarmer, extra: Data = {}) {
  const p = await get<Data>('/farmer/profile', as(f));
  return {
    farmerName: 'Ramesh Shinde',
    dateOfBirth: p.dateOfBirth ?? dob(),
    countryId: 'IN',
    stateId: p.state.id,
    districtId: p.district.id,
    talukaId: p.taluka.id,
    villageId: p.village?.id ?? null,
    otherVillageName: p.otherVillageName,
    ...extra,
  };
}
const putProfile = (f: TestFarmer, body: Data) => call('put', '/farmer/profile', body, as(f));
const scheduledVisit = (farmerId: string, distributorId: string) =>
  prisma.farmVisitRequest.create({ data: { farmerId, distributorId, visitDate: new Date(`${day(3)}T00:00:00Z`) } });

describe('Farmer App profile: access', () => {
  it('401 anonymous, 403 for a user who is not a farmer', async () => {
    expect((await api().get(`${P}/farmer/profile`)).status).toBe(401);
    expect((await api().put(`${P}/farmer/profile/language`).send({ language: 'hi' })).status).toBe(401);
    const plain = await createUser(null);
    expect((await call('get', '/farmer/profile', undefined, plain)).status).toBe(403);
    expect((await call('get', '/farmer/soil-reports', undefined, plain)).status).toBe(403);
  });
});

describe('F2.1 GET /farmer/profile', () => {
  it('shape: masked mobile, location chain, assignees, contact setting, education', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const p = await get<Data>('/farmer/profile', as(f));
    const row = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    expect(p).toMatchObject({
      farmerId: f.id,
      farmerCode: f.code,
      farmerName: f.name,
      dateOfBirth: null,
      mobileMasked: `${row.mobile.slice(0, 2)}XXXXXX${row.mobile.slice(-2)}`,
      isWhatsappNumber: null,
      photoUrl: null,
      language: null,
      country: { id: 'IN', name: 'India' },
      state: { id: e.state.id, name: e.state.name },
      district: { id: e.dA.id, name: e.dA.name },
      taluka: { id: e.tA1.id, name: e.tA1.name },
      village: { id: e.vA1.id, name: e.vA1.name },
      otherVillageName: null,
      addressLandmark: null,
      farmLocation: null,
      officer: null,
      distributor: null,
      assignmentStatus: 'UNASSIGNED',
      registeredAt: row.createdAt.toISOString(),
    });
    expect(p.education).toMatchObject({ videosCompleted: 0, articlesRead: 0 });
    expect(Object.keys(p)).not.toContain('statusReason');

    const d = await dist(e.dA.id);
    await prisma.distributorProfile.update({ where: { id: d.id }, data: { addressLine: 'Shop 4', pinCode: '412207' } });
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { officerId: e.offA.id, distributorId: d.id } });
    const o = await prisma.officerProfile.findUniqueOrThrow({ where: { id: e.offA.id } });
    const dd = await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id } });
    const p2 = await get<Data>('/farmer/profile', as(f));
    expect(p2.officer).toEqual({ id: e.offA.id, name: e.offA.name, officialContact: null });
    expect(p2.distributor).toEqual({
      id: d.id,
      name: 'Anil Kale',
      firmName: d.businessName,
      phone: `+91${dd.mobile}`,
      address: 'Shop 4, 412207',
    });
    expect(p2.assignmentStatus).toBe('ASSIGNED');
    try {
      await setting('farmer.showOfficerContact', true);
      expect((await get<Data>('/farmer/profile', as(f))).officer.officialContact).toBe(`+91${o.mobile}`);
    } finally {
      await setting('farmer.showOfficerContact', false);
    }
  });
});

describe('F2.2 PUT /farmer/profile', () => {
  it('validation: name, DOB, age, country, village / other, strict body', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const base = await form(f);
    const bad = async (extra: Data, field: string, message?: string) => {
      const r = await putProfile(f, { ...base, ...extra });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(fieldsOf(r)).toContain(field);
      if (message) expect(fields(r).find((d) => d.field === field)!.message).toBe(message);
    };
    await bad({ farmerName: 'Ab' }, 'body.farmerName', 'Name must be 3–60 characters (letters and spaces only).');
    await bad({ farmerName: 'Ramesh 007' }, 'body.farmerName');
    await bad({ dateOfBirth: day(2) }, 'body.dateOfBirth', 'Date of birth cannot be in the future.');
    await bad({ dateOfBirth: dob(10) }, 'body.dateOfBirth', 'You must be at least 18 years old.');
    await bad({ countryId: 'US' }, 'body.countryId', 'Choose a country from the list.');
    await bad({ otherVillageName: 'Navagaon' }, 'body.villageId', 'Choose your village or type its name.');
    await bad({ villageId: null, otherVillageName: null }, 'body.villageId');
    await bad({ villageId: e.vB1.id }, 'body.villageId', 'Choose a Village from the list.');
    await bad({ stateId: e.dA.id }, 'body.stateId', 'Choose a State from the list.');
    await bad({ talukaId: e.tB1.id }, 'body.talukaId', 'Choose a Taluka from the list.');
    await bad({ farmLatitude: 18.5 }, 'body');
    // Hindi name, collapsed spaces, first word = first name.
    const okR = await putProfile(f, {
      ...base,
      farmerName: '  रमेश   Kumar  Shinde ',
      isWhatsappNumber: true,
      addressLandmark: 'Near temple',
    });
    expect(okR.status, JSON.stringify(okR.body)).toBe(200);
    expect(okR.body).toMatchObject({
      message: 'Profile updated.',
      data: { farmerId: f.id, officerChanged: false, distributorChanged: false, cancelledVisitId: null },
    });
    const row = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    expect([row.firstName, row.lastName, row.address, row.whatsappConfirmed]).toEqual(['रमेश', 'Kumar Shinde', 'Near temple', true]);
    expect(row.whatsappConfirmedAt).not.toBeNull();
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: f.id, action: 'FARMER_UPDATED' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.newValues).toMatchObject({ firstName: 'रमेश', lastName: 'Kumar Shinde', address: 'Near temple', via: 'FARMER_APP' });
    // Same form again: nothing changes.
    const again = await putProfile(
      f,
      await form(f, { farmerName: 'रमेश Kumar Shinde', isWhatsappNumber: true, addressLandmark: 'Near temple' }),
    );
    expect(again.body.data).toEqual({ farmerId: f.id, officerChanged: false, distributorChanged: false, cancelledVisitId: null });
    expect(await prisma.auditLog.count({ where: { entityId: f.id, action: 'FARMER_UPDATED' } })).toBe(1);
  });

  it('District / Taluka change needs Officer / Distributor; success moves both and cancels the Scheduled visit', async () => {
    const e = await env();
    const dA = await dist(e.dA.id);
    const dB = await dist(e.dB.id);
    const f = await appFarmer(e.vA1.id, { officerId: e.offA.id, distributorId: dA.id });
    const visit = await scheduledVisit(f.id, dA.id);
    const to = { districtId: e.dB.id, talukaId: e.tB1.id, villageId: e.vB1.id };

    const missing = await putProfile(f, await form(f, to));
    expect(missing.status).toBe(422);
    expect(fields(missing)).toEqual([
      { field: 'body.officerId', message: 'Please select an Officer for your District.' },
      { field: 'body.distributorId', message: 'Please select a Distributor for your Taluka.' },
    ]);
    // null only when none is eligible (district B has an officer and a distributor).
    expect(fieldsOf(await putProfile(f, await form(f, { ...to, officerId: null, distributorId: null })))).toEqual([
      'body.officerId',
      'body.distributorId',
    ]);
    // Ineligible: the district A officer / distributor do not cover district B.
    expect(fieldsOf(await putProfile(f, await form(f, { ...to, officerId: e.offA.id, distributorId: dA.id })))).toEqual([
      'body.officerId',
      'body.distributorId',
    ]);

    const r = await putProfile(f, await form(f, { ...to, officerId: e.offB.id, distributorId: dB.id }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({ farmerId: f.id, officerChanged: true, distributorChanged: true, cancelledVisitId: visit.id });
    const row = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    expect([row.villageId, row.officerId, row.distributorId]).toEqual([e.vB1.id, e.offB.id, dB.id]);
    const moves = await prisma.farmerAssignment.findMany({ where: { farmerId: f.id }, orderBy: { kind: 'asc' } });
    expect(moves.map((m) => [m.kind, m.fromId, m.toId, m.source])).toEqual(
      expect.arrayContaining([
        ['OFFICER', e.offA.id, e.offB.id, 'FARMER_APP'],
        ['DISTRIBUTOR', dA.id, dB.id, 'FARMER_APP'],
      ]),
    );
    expect(await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: visit.id } })).toMatchObject({
      status: 'CANCELLED',
      cancelSource: 'DISTRIBUTOR_CHANGE',
    });
    expect(await notes(e.offB.userId!, 'NEW_FARMER_OFFICER')).toHaveLength(1);
    expect(await notes(dB.userId, 'NEW_FARMER_DISTRIBUTOR')).toHaveLength(1);
    const adminNotes = (await notes(e.admin.user.id, 'FARMER_ASSIGNMENT_CHANGED_ADMIN')).filter((n) => n.message.includes(f.code));
    expect(adminNotes).toHaveLength(2);
    expect(adminNotes.map((n) => n.deepLink)).toEqual([
      { screen: 'FARMER', params: { farmerId: f.id } },
      { screen: 'FARMER', params: { farmerId: f.id } },
    ]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: f.id, action: 'FARMER_UPDATED' } });
    expect(audit.newValues).toMatchObject({ villageId: e.vB1.id, officerId: e.offB.id, distributorId: dB.id, via: 'FARMER_APP' });
  });

  it('Village-only change keeps both; null allowed when nobody is eligible; "Other" village', async () => {
    const e = await env();
    const d = await dist(e.dA.id);
    const f = await appFarmer(e.vA1.id, { officerId: e.offA.id, distributorId: d.id });
    // Village only (same Taluka): no re-selection, both kept even when the distributor no longer covers it.
    await prisma.distributorProfile.update({ where: { id: d.id }, data: { verificationStatus: 'NOT_STARTED' } });
    const v = await putProfile(f, await form(f, { villageId: e.vA1b.id }));
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.data).toMatchObject({ officerChanged: false, distributorChanged: false });
    expect(await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).toMatchObject({
      villageId: e.vA1b.id,
      officerId: e.offA.id,
      distributorId: d.id,
    });

    // District C has no Officer / Distributor: null is accepted (farmer goes Unassigned).
    const c = await putProfile(
      f,
      await form(f, { districtId: e.dC.id, talukaId: e.tC1.id, villageId: e.vC1.id, officerId: null, distributorId: null }),
    );
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    expect(c.body.data).toMatchObject({ officerChanged: true, distributorChanged: true });
    expect((await get<Data>('/farmer/profile', as(f))).assignmentStatus).toBe('UNASSIGNED');
    expect((await prisma.farmerAssignment.findMany({ where: { farmerId: f.id, source: 'FARMER_APP' } })).map((m) => m.toId).sort()).toEqual(
      [null, null],
    );
    // Taluka change in the same District: distributorId required (null ok here, nobody covers C2).
    expect(fieldsOf(await putProfile(f, await form(f, { talukaId: e.tC2.id, villageId: e.vC2.id })))).toEqual(['body.distributorId']);
    expect((await putProfile(f, await form(f, { talukaId: e.tC2.id, villageId: e.vC2.id, distributorId: null }))).status).toBe(200);

    // "Other" village: hidden placeholder village of the Taluka + a pending request waiting for this farmer.
    const listed = await putProfile(f, await form(f, { villageId: null, otherVillageName: String(e.vC2.name).toUpperCase() }));
    expect(fields(listed)).toEqual([{ field: 'body.otherVillageName', message: 'This village is in the list. Please select it.' }]);
    const o = await putProfile(f, await form(f, { villageId: null, otherVillageName: 'Navagaon' }));
    expect(o.status, JSON.stringify(o.body)).toBe(200);
    const p = await get<Data>('/farmer/profile', as(f));
    expect(p).toMatchObject({ taluka: { id: e.tC2.id }, village: null, otherVillageName: 'Navagaon' });
    const row = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id }, include: { village: true } });
    expect(row.village).toMatchObject({ parentId: e.tC2.id, name: '[Other village]', isActive: false, level: 'VILLAGE' });
    const req = await prisma.otherVillageRequest.findFirstOrThrow({ where: { farmerId: f.id, status: 'PENDING' } });
    expect(req).toMatchObject({ talukaId: e.tC2.id, name: 'Navagaon' });
    // Same form again: no change; then a listed village releases the request.
    expect((await putProfile(f, await form(f))).body.data.officerChanged).toBe(false);
    expect(await prisma.otherVillageRequest.count({ where: { talukaId: e.tC2.id, name: 'Navagaon' } })).toBe(1);
    expect((await putProfile(f, await form(f, { villageId: e.vC2.id, otherVillageName: null }))).status).toBe(200);
    expect(await prisma.otherVillageRequest.findUniqueOrThrow({ where: { id: req.id } })).toMatchObject({
      farmerId: null,
      status: 'PENDING',
    });
    expect((await get<Data>('/farmer/profile', as(f))).village).toEqual({ id: e.vC2.id, name: e.vC2.name });
  });

  it('DOB moved onto today after the birthday job ran → wish sent at once (once)', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const today = day(0);
    await prisma.jobRun.createMany({ data: [{ key: `birthday-farmer:${today}` }], skipDuplicates: true });
    try {
      await setting('birthday.farmerSendTime', '00:00');
      expect((await putProfile(f, await form(f, { dateOfBirth: dob(30) }))).status).toBe(200);
      expect(await notes(f.userId!, 'BIRTHDAY_FARMER')).toHaveLength(0);
      const bday = `${Number(today.slice(0, 4)) - 30}${today.slice(4)}`;
      if (bday.slice(5) !== '02-29') {
        expect((await putProfile(f, await form(f, { dateOfBirth: bday }))).status).toBe(200);
        const sent = await notes(f.userId!, 'BIRTHDAY_FARMER');
        expect(sent).toHaveLength(1);
        expect(sent[0]!.title).toBe('Happy Birthday, Ramesh!');
      }
    } finally {
      await setting('birthday.farmerSendTime', '08:00');
    }
  });
});

describe('F2.3 / F2.4 / F2.7 photo, farm location, language', () => {
  it('photo: wrong purpose, someone else’s, reused → 422; success with url and audit', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const other = await appFarmer(e.vA1.id);
    const put = (photoFileKey: string) => call('put', '/farmer/profile/photo', { photoFileKey }, as(f));
    const wrong = await put(await upload('FARM_PHOTO', as(f)));
    expect(fields(wrong)).toEqual([{ field: 'body.photoFileKey', message: 'This file was uploaded for another purpose.' }]);
    expect(fields(await put(await upload('FARMER_PHOTO', as(other))))).toEqual([
      { field: 'body.photoFileKey', message: 'This file was not found among your uploads.' },
    ]);
    expect((await put('')).status).toBe(422);
    const key = await upload('FARMER_PHOTO', as(f));
    const r = await put(key);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.message).toBe('Photo updated.');
    expect(r.body.data.photoUrl).toMatch(/\/files\/download\//);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).photoKey).toBe(key);
    expect(fields(await put(key))[0]!.message).toBe('This file is already used.');
    const key2 = await upload('FARMER_PHOTO', as(f));
    expect((await put(key2)).status).toBe(200);
    const audits = await prisma.auditLog.findMany({ where: { entityId: f.id, action: 'FARMER_UPDATED' }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => [a.oldValues, a.newValues])).toEqual([
      [{ photoKey: null }, { photoKey: key, via: 'FARMER_APP' }],
      [{ photoKey: key }, { photoKey: key2, via: 'FARMER_APP' }],
    ]);
    expect((await get<Data>('/farmer/profile', as(f))).photoUrl).toMatch(/\/files\/download\//);
  });

  it('farm location: India only, rounded, null address geocoded best-effort', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const put = (body: Data) => call('put', '/farmer/profile/farm-location', body, as(f));
    const out = await put({ latitude: 51.5, longitude: -0.12 });
    expect(fields(out)).toEqual([{ field: 'body.latitude', message: 'Please select the farm location on the map.' }]);
    expect((await put({ latitude: '18.5', longitude: 73.8 })).status).toBe(422);
    // address null: the server geocodes it (best-effort); a failing geocoder keeps null.
    setGeocoderForTests({
      reverse: async () => {
        throw new Error('down');
      },
    });
    let r;
    try {
      r = await put({ latitude: 18.123456789, longitude: 73.8567412, address: null });
    } finally {
      setGeocoderForTests(null);
    }
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      message: 'Farm location updated.',
      data: { farmLocation: { latitude: 18.123457, longitude: 73.856741, address: null } },
    });
    expect((await get<Data>('/farmer/profile', as(f))).farmLocation).toEqual({ latitude: 18.123457, longitude: 73.856741, address: null });
    setGeocoderForTests({ reverse: async () => ({ address: 'Haveli, Pune' }) as never });
    try {
      const geo = await put({ latitude: 18.2, longitude: 73.9 });
      expect(geo.body.data.farmLocation).toEqual({ latitude: 18.2, longitude: 73.9, address: 'Haveli, Pune' });
    } finally {
      setGeocoderForTests(null);
    }
    const withAddress = await put({ latitude: 18.2, longitude: 73.9, address: 'Wagholi, Pune' });
    expect(withAddress.body.data.farmLocation.address).toBe('Wagholi, Pune');
    const audits = await prisma.auditLog.findMany({ where: { entityId: f.id, action: 'FARMER_UPDATED' }, orderBy: { createdAt: 'asc' } });
    expect(audits).toHaveLength(3);
    expect(audits[2]!.newValues).toEqual({ farmAddress: 'Wagholi, Pune', via: 'FARMER_APP' });
  });

  it('language: bad value 422; success; unchanged writes nothing', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const put = (language: unknown) => call('put', '/farmer/profile/language', { language }, as(f));
    expect(fields(await put('fr'))).toEqual([{ field: 'body.language', message: 'Choose Marathi, Hindi or English.' }]);
    const r = await put('hi');
    expect(r.status).toBe(200);
    expect(r.body.data).toEqual({ language: 'hi' });
    expect((await put('hi')).status).toBe(200);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).language).toBe('hi');
    expect(await prisma.auditLog.count({ where: { entityId: f.id, action: 'FARMER_UPDATED' } })).toBe(1);
    expect((await get<Data>('/farmer/profile', as(f))).language).toBe('hi');
  });
});

describe('F2.5 / F2.6 change Officer / Distributor', () => {
  it('Officer: ineligible / inactive / no areas → 422; same → 409; success moves, records and notifies', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id, { officerId: e.offA.id });
    const put = (officerId: string) => call('put', '/farmer/profile/officer', { officerId }, as(f));
    const msg = [{ field: 'body.officerId', message: 'Please select an Officer for your District.' }];
    expect(fields(await put(e.offB.id))).toEqual(msg); // other district
    const inactive = await officer([e.dA.id], { login: false });
    await prisma.officerProfile.update({ where: { id: inactive.id }, data: { status: 'SUSPENDED' } });
    expect(fields(await put(inactive.id))).toEqual(msg);
    const noAreas = await officer([e.dA.id], { login: false });
    await prisma.officerArea.deleteMany({ where: { officerId: noAreas.id } });
    expect(fields(await put(noAreas.id))).toEqual(msg);
    expect(fields(await put('00000000-0000-4000-8000-000000000000'))).toEqual(msg);
    expect(fields(await call('put', '/farmer/profile/officer', { officerId: 'x' }, as(f)))).toEqual(msg);
    const same = await put(e.offA.id);
    expect(same.status).toBe(409);
    expect(same.body.error.message).toBe('This Officer is already assigned to you.');

    const next = await officer([e.dA.id], { name: 'Kavita' });
    const r = await put(next.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      message: 'Officer changed.',
      data: { officer: { id: next.id, name: next.name, officialContact: null } },
    });
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).officerId).toBe(next.id);
    const h = await prisma.farmerAssignment.findFirstOrThrow({ where: { farmerId: f.id } });
    expect([h.kind, h.fromId, h.toId, h.source, h.changedById]).toEqual(['OFFICER', e.offA.id, next.id, 'FARMER_APP', f.userId]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: f.id, action: 'FARMER_REASSIGNED' } });
    expect([audit.oldValues, audit.newValues]).toEqual([{ officerId: e.offA.id }, { officerId: next.id, source: 'FARMER_APP' }]);
    expect(await notes(next.userId!, 'NEW_FARMER_OFFICER')).toHaveLength(1);
    const admin = (await notes(e.admin.user.id, 'FARMER_ASSIGNMENT_CHANGED_ADMIN')).find((n) => n.message.includes(f.code))!;
    expect(admin.title).toBe(`${f.code} changed Officer`);
    expect(admin.message).toContain(`from ${e.offA.name} (${e.offA.code}) to ${next.name} (${next.code})`);
  });

  it('Distributor: not verified → 422; success cancels the Scheduled visit', async () => {
    const e = await env();
    const d1 = await dist(e.dA.id);
    const f = await appFarmer(e.vA1.id, { distributorId: d1.id });
    const put = (distributorId: string) => call('put', '/farmer/profile/distributor', { distributorId }, as(f));
    const msg = [{ field: 'body.distributorId', message: 'Please select a Distributor for your Taluka.' }];
    expect(fields(await put((await dist(e.dA.id, { approved: false })).id))).toEqual(msg);
    expect(fields(await put((await dist(e.dB.id)).id))).toEqual(msg);
    expect((await put(d1.id)).body.error.message).toBe('This Distributor is already assigned to you.');
    const visit = await scheduledVisit(f.id, d1.id);
    const d2 = await dist(e.dA.id);
    const r = await put(d2.id);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({
      message: 'Distributor changed.',
      data: { distributor: { id: d2.id, name: 'Anil Kale', firmName: d2.businessName }, cancelledVisitId: visit.id },
    });
    expect(await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: visit.id } })).toMatchObject({
      status: 'CANCELLED',
      cancelSource: 'DISTRIBUTOR_CHANGE',
    });
    expect(await notes(d2.userId, 'NEW_FARMER_DISTRIBUTOR')).toHaveLength(1);
    expect((await prisma.farmerAssignment.findFirstOrThrow({ where: { farmerId: f.id } })).source).toBe('FARMER_APP');
    // No Scheduled visit now: null.
    const d3 = await dist(e.dA.id);
    expect((await put(d3.id)).body.data.cancelledVisitId).toBeNull();
  });
});

describe('F2.10 notification preferences', () => {
  it('defaults, locked / unknown / duplicate → 422, ANNOUNCEMENTS off stops push only', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const other = await appFarmer(e.vA1.id);
    const defaults = [
      { key: 'ANNOUNCEMENTS', enabled: true, locked: false },
      { key: 'ACTIVITY_REMINDERS', enabled: true, locked: true },
      { key: 'EDUCATION_REMINDERS', enabled: true, locked: true },
    ];
    expect(await get<Data>('/farmer/profile/notification-preferences', as(f))).toEqual({ preferences: defaults });
    const put = (preferences: Data[]) => call('put', '/farmer/profile/notification-preferences', { preferences }, as(f));
    expect(fields(await put([{ key: 'ACTIVITY_REMINDERS', enabled: false }]))).toEqual([
      { field: 'body.preferences.0.key', message: 'This notification cannot be turned off.' },
    ]);
    expect(fields(await put([{ key: 'PROMOS', enabled: false }]))).toEqual([
      { field: 'body.preferences.0.key', message: 'Unknown notification preference.' },
    ]);
    expect(
      fields(
        await put([
          { key: 'ANNOUNCEMENTS', enabled: false },
          { key: 'ANNOUNCEMENTS', enabled: true },
        ]),
      ),
    ).toEqual([{ field: 'body.preferences', message: 'Each preference may appear only once.' }]);
    expect((await put([])).status).toBe(422);
    const r = await put([{ key: 'ANNOUNCEMENTS', enabled: false }]);
    expect(r.status).toBe(200);
    expect(r.body.data.preferences[0]).toEqual({ key: 'ANNOUNCEMENTS', enabled: false, locked: false });
    expect(r.body.data.preferences).toHaveLength(3);
    expect((await get<Data>('/farmer/profile/notification-preferences', as(f))).preferences[0].enabled).toBe(false);
    expect(await withoutPushOptOut([f.userId!, other.userId!])).toEqual([other.userId]);

    // A campaign to both: both get the in-app message; only the other farmer gets the push.
    await device(f.userId!);
    await device(other.userId!);
    const pushed = capturePushes();
    try {
      const sent = await call('post', '/notifications', {
        app: 'FARMER',
        audience: { mode: 'SELECTED', profileIds: [f.id, other.id] },
        title: 'Rain alert',
        message: 'Heavy rain expected tomorrow.',
      });
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      await pushed.settle();
    } finally {
      pushed.restore();
    }
    expect(await notes(f.userId!, 'ADMIN_MESSAGE')).toHaveLength(1);
    expect(await notes(other.userId!, 'ADMIN_MESSAGE')).toHaveLength(1);
    expect(pushed.users()).toEqual([other.userId]);
    // Back on.
    await put([{ key: 'ANNOUNCEMENTS', enabled: true }]);
    expect(await withoutPushOptOut([f.userId!])).toEqual([f.userId]);
  });
});

describe('F2.11 my videos', () => {
  it('own, live videos only, newest first, paged', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const other = await appFarmer(e.vA1.id);
    expect((await call('get', '/farmer/my-videos', undefined, as(f))).body).toMatchObject({ data: [], meta: { total: 0, limit: 20 } });
    const video = (farmerId: string, n: number, extra: Data = {}) =>
      prisma.farmerVideo.create({
        data: {
          farmerId,
          url: `https://www.youtube.com/watch?v=abcdefghij${n}`,
          videoId: `abcdefghij${n}`,
          title: `Video ${n}`,
          thumbnailUrl: `https://img.youtube.com/vi/abcdefghij${n}/hqdefault.jpg`,
          createdAt: new Date(Date.now() - (10 - n) * 60_000),
          ...extra,
        },
      });
    const v1 = await video(f.id, 1);
    const v2 = await video(f.id, 2);
    await video(f.id, 3, { deletedAt: new Date() });
    await video(other.id, 4);
    const r = await call('get', '/farmer/my-videos?limit=1', undefined, as(f));
    expect(r.body.meta).toMatchObject({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(r.body.data).toEqual([
      { id: v2.id, title: 'Video 2', youtubeUrl: v2.url, thumbnailUrl: v2.thumbnailUrl, addedAt: v2.createdAt.toISOString() },
    ]);
    expect((await get<Data[]>('/farmer/my-videos?page=2&limit=1', as(f))).map((v) => v.id)).toEqual([v1.id]);
    expect((await call('get', '/farmer/my-videos?limit=101', undefined, as(f))).status).toBe(422);
  });
});

describe('F2.12–F2.18 my documents', () => {
  async function farmAndPlantation(f: TestFarmer) {
    const e = await env();
    const farm = await ok('/farmer/farms', { name: `Farm ${uid()}`, totalArea: 5, areaUnitId: e.acre.id }, as(f));
    const photo = await upload('PLANTATION_PHOTO', as(f));
    const p = await ok<{ plantationId: string }>(
      '/farmer/plantations',
      { farmId: farm.id, cropId: e.crop.id, seasonId: e.season.id, plantationDate: day(-5), area: 1, photoFileKeys: [photo] },
      as(f),
    );
    return { farm, plantationId: p.plantationId };
  }

  it('soil reports: validation, one item per upload, links, hide the batch (admin still sees it)', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const other = await appFarmer(e.vA1.id);
    const mine = await farmAndPlantation(f);
    const second = await farmAndPlantation(f);
    const foreign = await farmAndPlantation(other);
    const post = (body: Data) => call('post', '/farmer/soil-reports', body, as(f));
    const six = Array.from({ length: 6 }, (_, i) => `k${i}`);
    expect(fields(await post({ fileKeys: six }))).toEqual([{ field: 'body.fileKeys', message: 'Up to 5 files per upload' }]);
    expect(fields(await post({ fileKeys: [] }))).toEqual([{ field: 'body.fileKeys', message: 'Add at least one file' }]);
    expect(fields(await post({ fileKeys: ['a', 'a'] }))).toEqual([{ field: 'body.fileKeys', message: 'Each file may appear only once' }]);
    const k1 = await upload('SOIL_REPORT', as(f));
    const k2 = await upload('SOIL_REPORT', as(f));
    expect(fields(await post({ fileKeys: [k1], reportDate: day(1) }))).toEqual([
      { field: 'body.reportDate', message: 'The date cannot be in the future' },
    ]);
    const bad = await post({
      fileKeys: [k1, await upload('FARM_PHOTO', as(f))],
      farmId: foreign.farm.id,
      plantationId: foreign.plantationId,
    });
    expect(fields(bad)).toEqual([
      { field: 'body.fileKeys.1', message: 'This file was uploaded for another purpose.' },
      { field: 'body.farmId', message: 'Choose one of your farms.' },
      { field: 'body.plantationId', message: 'Choose one of your plantations.' },
    ]);
    expect(fields(await post({ fileKeys: [k1], farmId: second.farm.id, plantationId: mine.plantationId }))).toEqual([
      { field: 'body.plantationId', message: 'This plantation is not on the selected farm.' },
    ]);

    const r = await post({ fileKeys: [k1, k2], reportDate: day(-2), labName: 'Krishi Lab', plantationId: mine.plantationId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ message: 'Document uploaded.', data: { id: expect.any(String), uploadDate: day(0) } });
    const rows = await prisma.farmerDocument.findMany({ where: { farmerId: f.id } });
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((x) => x.batchId))).toEqual(new Set([r.body.data.id]));
    expect(
      rows.every((x) => x.uploadedByFarmer && x.farmId === mine.farm.id && x.createdAt.getTime() === rows[0]!.createdAt.getTime()),
    ).toBe(true);
    expect(await prisma.auditLog.findFirstOrThrow({ where: { entityId: f.id, action: 'FARMER_DOCUMENTS_ADDED' } })).toMatchObject({
      newValues: { type: 'SOIL_REPORT', count: 2, batchId: r.body.data.id, via: 'FARMER_APP' },
    });
    // A second upload (one file) is a second item, listed first.
    const k3 = await upload('SOIL_REPORT', as(f));
    const r2 = await post({ fileKeys: [k3] });
    const list = await call('get', '/farmer/soil-reports', undefined, as(f));
    expect(list.body.meta).toMatchObject({ total: 2, page: 1, limit: 20 });
    expect(list.body.data.map((x: Data) => x.id)).toEqual([r2.body.data.id, r.body.data.id]);
    const item = list.body.data[1];
    expect(item).toMatchObject({
      reportDate: day(-2),
      labName: 'Krishi Lab',
      farm: { id: mine.farm.id, name: mine.farm.name },
      plantation: { id: mine.plantationId, name: e.crop.name },
      uploadDate: day(0),
    });
    expect(item.files).toHaveLength(2);
    expect(item.files[0]).toMatchObject({ mimeType: 'image/png', url: expect.stringMatching(/\/files\/download\//) });
    expect((await call('get', '/farmer/soil-reports?limit=1&page=2', undefined, as(f))).body.data.map((x: Data) => x.id)).toEqual([
      r.body.data.id,
    ]);
    // The farmer can open the file; the other farmer cannot.
    expect(
      (
        await api()
          .get(`${P}/files/url`)
          .query({ fileKey: k1 })
          .set(bearer(as(f).token))
      ).status,
    ).toBe(200);
    expect(
      (
        await api()
          .get(`${P}/files/url`)
          .query({ fileKey: k1 })
          .set(bearer(as(other).token))
      ).status,
    ).toBe(404);

    // Delete hides the whole upload; the admin still sees it.
    expect((await call('delete', `/farmer/soil-reports/${r.body.data.id}`, undefined, as(other))).status).toBe(404);
    const del = await call('delete', `/farmer/soil-reports/${r.body.data.id}`, undefined, as(f));
    expect(del.status).toBe(200);
    expect(del.body).toMatchObject({ message: 'Deleted.', data: { id: r.body.data.id } });
    expect((await get<Data[]>('/farmer/soil-reports', as(f))).map((x) => x.id)).toEqual([r2.body.data.id]);
    expect((await call('delete', `/farmer/soil-reports/${r.body.data.id}`, undefined, as(f))).status).toBe(404);
    expect((await call('delete', '/farmer/soil-reports/not-a-uuid', undefined, as(f))).status).toBe(422);
    const adminDocs = await get<Data[]>(`/farmers/${f.id}/documents`);
    expect(adminDocs).toHaveLength(3);
    expect(
      adminDocs
        .filter((x) => x.hiddenByFarmerAt)
        .map((x) => x.fileKey)
        .sort(),
    ).toEqual([k1, k2].sort());
    expect(await prisma.auditLog.findFirstOrThrow({ where: { entityId: f.id, action: 'FARMER_DOCUMENT_HIDDEN' } })).toMatchObject({
      newValues: { type: 'SOIL_REPORT', batchId: r.body.data.id },
    });
  });

  it('product bills: inactive product → 422; products listed; admin uploads shown; delete', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const product = (isActive: boolean) =>
      prisma.product.create({ data: { code: `PB${uid()}`.toUpperCase(), name: `Prod ${uid()}`, categoryId: e.category.id, isActive } });
    const active = await product(true);
    const inactive = await product(false);
    const post = (body: Data) => call('post', '/farmer/product-bills', body, as(f));
    const k1 = await upload('PRODUCT_BILL', as(f));
    expect(fields(await post({ fileKeys: [k1], productIds: [active.id, inactive.id] }))).toEqual([
      { field: 'body.productIds', message: 'Choose products from the list.' },
    ]);
    expect(fields(await post({ fileKeys: Array.from({ length: 11 }, (_, i) => `b${i}`) }))[0]!.field).toBe('body.fileKeys');
    expect((await post({ fileKeys: [k1], purchaseDate: day(1) })).status).toBe(422);
    const r = await post({ fileKeys: [k1], productIds: [active.id], purchaseDate: day(-1) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    // An admin upload for the farmer is shown too (its own item).
    const adminKey = await upload('PRODUCT_BILL', e.admin);
    expect((await call('post', `/farmers/${f.id}/documents`, { type: 'PRODUCT_BILL', fileKeys: [adminKey] })).status).toBe(201);
    const list = await get<Data[]>('/farmer/product-bills', as(f));
    expect(list).toHaveLength(2);
    const mine = list.find((x) => x.id === r.body.data.id)!;
    expect(mine).toMatchObject({ products: [{ id: active.id, name: active.name }], purchaseDate: day(-1), uploadDate: day(0) });
    expect(mine.photos).toEqual([{ fileKey: k1, url: expect.stringMatching(/\/files\/download\//) }]);
    expect((await call('delete', `/farmer/product-bills/${r.body.data.id}`, undefined, as(f))).status).toBe(200);
    expect(await get<Data[]>('/farmer/product-bills', as(f))).toHaveLength(1);
    // The admin-uploaded bill can be hidden too.
    expect((await call('delete', `/farmer/product-bills/${list.find((x) => x.id !== r.body.data.id)!.id}`, undefined, as(f))).status).toBe(
      200,
    );
    expect(await get<Data[]>('/farmer/product-bills', as(f))).toEqual([]);
  });

  it('farm photos: > 10 → 422; grouped by upload date; delete one photo', async () => {
    const e = await env();
    const f = await appFarmer(e.vA1.id);
    const other = await appFarmer(e.vA1.id);
    const mine = await farmAndPlantation(f);
    const post = (body: Data) => call('post', '/farmer/farm-photos', body, as(f));
    expect(fields(await post({ fileKeys: Array.from({ length: 11 }, (_, i) => `p${i}`) }))).toEqual([
      { field: 'body.fileKeys', message: 'Up to 10 files per upload' },
    ]);
    const old = await post({ fileKeys: [await upload('FARM_PHOTO', as(f))] });
    expect(old.status).toBe(201);
    await prisma.farmerDocument.updateMany({
      where: { farmerId: f.id },
      data: { uploadDate: new Date(`${day(-3)}T00:00:00Z`), createdAt: new Date(Date.now() - 3 * 86_400_000) },
    });
    const keys = [await upload('FARM_PHOTO', as(f)), await upload('FARM_PHOTO', as(f))];
    const r = await post({ fileKeys: keys, plantationId: mine.plantationId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ message: 'Photos uploaded.', data: { uploadDate: day(0), count: 2 } });
    const groups = await call('get', '/farmer/farm-photos', undefined, as(f));
    expect(groups.body.meta).toBeUndefined();
    expect(groups.body.data.map((g: Data) => [g.uploadDate, g.photos.length])).toEqual([
      [day(0), 2],
      [day(-3), 1],
    ]);
    expect(groups.body.data[0].photos[0]).toMatchObject({ farmId: mine.farm.id, plantationId: mine.plantationId, url: expect.any(String) });
    const photoId = groups.body.data[0].photos[0].id as string;
    expect((await call('delete', `/farmer/farm-photos/${photoId}`, undefined, as(other))).status).toBe(404);
    expect((await call('delete', `/farmer/farm-photos/${photoId}`, undefined, as(f))).body.data).toEqual({ id: photoId });
    const after = await get<Data[]>('/farmer/farm-photos', as(f));
    expect(after.map((g) => [g.uploadDate, g.photos.length])).toEqual([
      [day(0), 1],
      [day(-3), 1],
    ]);
    const gone = await call('delete', `/farmer/farm-photos/${photoId}`, undefined, as(f));
    expect([gone.status, gone.body.error.message]).toEqual([404, 'Photo not found']);
    expect(await get<Data[]>('/farmer/farm-photos', as(other))).toEqual([]);
  });
});
