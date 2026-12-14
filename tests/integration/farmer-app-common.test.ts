import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import {
  distributor,
  farmer,
  makeWorld,
  ok,
  setting,
  upload,
  type TestDistributor,
  type TestFarmer,
  type World,
} from '../helpers/meetings';
import { notify } from '../../src/modules/notifications/notifications.engine';

/** Farmer App API: Common APIs C1–C21 (/common) and the Admin Panel legal pages (/legal-pages). */

type Method = 'get' | 'post' | 'patch' | 'put';
function req(method: Method, path: string, s?: Session | null, app?: string) {
  let r = api()[method](`${P}${path}`);
  if (s) r = r.set(bearer(s.token));
  if (app) r = r.set('X-App-Type', app);
  return r;
}

const PDF = Buffer.from('%PDF-1.4\n% test file\n');
let w: World;
let f: TestFarmer;
let f2: TestFarmer;
let d: TestDistributor;
const cleanup: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  w = await makeWorld({ tier: true });
  f = await farmer(w.village.id);
  f2 = await farmer(w.village.id);
  d = await distributor(w);
});
afterAll(async () => {
  for (const c of cleanup.reverse()) await c();
});

describe('C1 app-config (public)', () => {
  it('returns versions, languages, support and the app settings; X-App-Type is required', async () => {
    const res = await req('get', '/common/app-config', null, 'farmer');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({
      appType: 'farmer',
      minVersion: '0.0.0',
      forceUpdate: false,
      storeUrl: { android: null, ios: null },
      languages: [{ code: 'mr' }, { code: 'hi' }, { code: 'en' }],
      settings: { otpLength: 6, maxFarms: null, calculatorMaxQty: expect.any(Number), enabledCountryCodes: ['+91'] },
    });
    expect(res.body.data.settings).toHaveProperty('ticketVoiceNoteEnabled');
    expect(res.body.data.settings).not.toHaveProperty('readingWpm');

    const missing = await req('get', '/common/app-config');
    expect(missing.status).toBe(422);
    expect(missing.body.error.details[0].field).toBe('X-App-Type');
    expect((await req('get', '/common/app-config', null, 'admin')).status).toBe(422);

    const dist = await api().get(`${P}/common/app-config`).query({ app: 'distributor' });
    expect(dist.status).toBe(200);
    expect(dist.body.data.settings).toHaveProperty('readingWpm');
    expect(dist.body.data.settings).not.toHaveProperty('maxFarms');
  });

  it('maxFarms: null when farms.maxPerFarmer is 0 (no limit, the default), else the limit (SCT Q108)', async () => {
    const maxFarms = async () => (await req('get', '/common/app-config', null, 'farmer')).body.data.settings.maxFarms;
    await setting('farms.maxPerFarmer', 0);
    expect(await maxFarms()).toBeNull();
    await setting('farms.maxPerFarmer', 5);
    try {
      expect(await maxFarms()).toBe(5);
    } finally {
      await setting('farms.maxPerFarmer', 0);
    }
  });

  it('forces an update below the minimum version; an unparsable version never forces', async () => {
    await setting('app.farmer.minVersion', '2.0.0');
    try {
      const v = async (version: string) =>
        (await req('get', '/common/app-config', null, 'farmer').set('X-App-Version', version)).body.data.forceUpdate;
      expect(await v('1.9.9')).toBe(true);
      expect(await v('2.0.0')).toBe(false);
      expect(await v('10.0.0')).toBe(false);
      expect(await v('abc')).toBe(false);
      expect((await req('get', '/common/app-config', null, 'farmer')).body.data).toMatchObject({
        minVersion: '2.0.0',
        latestVersion: '2.0.0',
      });
    } finally {
      await setting('app.farmer.minVersion', '');
    }
  });
});

describe('App guard', () => {
  it('requires a token, an app role and a usable profile', async () => {
    expect((await req('get', '/common/masters/countries')).status).toBe(401);
    const admin = await req('get', '/common/masters/countries', await superAdmin());
    expect(admin.status).toBe(403);
    expect(admin.body.error.message).toBe('This API is for the SCT mobile apps only');
    const wrongApp = await req('get', '/common/masters/countries', f.session, 'officer');
    expect(wrongApp.status).toBe(403);
    expect(wrongApp.body.error.message).toBe('This app is not available for your account');
    expect((await req('get', '/common/masters/countries', f.session, 'bogus')).status).toBe(422);
    expect((await req('get', '/common/masters/countries', f.session)).status).toBe(200);
    expect((await req('get', '/common/masters/countries', f.session, 'FARMER')).status).toBe(200);
    expect((await req('get', '/common/masters/countries', d.session)).status).toBe(200);

    const f3 = await farmer(w.village.id);
    await prisma.farmerProfile.update({ where: { id: f3.id }, data: { status: 'SUSPENDED' } });
    expect((await req('get', '/common/masters/countries', f3.session)).status).toBe(403);
  });

  it('countries are localized', async () => {
    const res = await req('get', '/common/masters/countries?lang=mr', f.session);
    expect(res.body.data).toEqual([{ id: 'IN', name: 'भारत', dialCode: '+91' }]);
    const en = await req('get', '/common/masters/countries', f.session).set('Accept-Language', 'en-GB,en;q=0.9');
    expect(en.body.data[0].name).toBe('India');
  });
});

describe('Location masters (C3–C8)', () => {
  it('walks state → division → district → taluka → village → path', async () => {
    const states = await req('get', '/common/masters/states?countryId=in', f.session);
    expect(states.status).toBe(200);
    expect(states.body.data).toContainEqual({ id: w.state.id, name: w.state.name, countryId: 'IN' });
    expect((await req('get', '/common/masters/states', f.session)).status).toBe(422);
    expect((await req('get', '/common/masters/states?countryId=US', f.session)).body.data).toEqual([]);

    const division = await ok('/locations', { parentId: w.state.id, level: 'DIVISION', name: `CDiv ${w.s}` });
    const divDistrict = await ok('/locations', { parentId: division.id, level: 'DISTRICT', name: `CDistrict ${w.s}` });
    const divisions = await req('get', `/common/masters/divisions?stateId=${w.state.id}`, f.session);
    expect(divisions.body.data).toEqual([{ id: division.id, name: division.name, stateId: w.state.id }]);

    const districts = await req('get', `/common/masters/districts?stateId=${w.state.id}`, f.session);
    expect(districts.body.data).toEqual(
      expect.arrayContaining([
        { id: w.district.id, name: w.district.name, stateId: w.state.id, divisionId: null },
        { id: divDistrict.id, name: divDistrict.name, stateId: w.state.id, divisionId: division.id },
      ]),
    );
    expect(districts.body.data).toHaveLength(2);
    const byDivision = await req('get', `/common/masters/districts?divisionId=${division.id}`, f.session);
    expect(byDivision.body.data.map((x: { id: string }) => x.id)).toEqual([divDistrict.id]);
    expect((await req('get', '/common/masters/districts', f.session)).status).toBe(422);

    const talukas = await req('get', `/common/masters/talukas?districtId=${w.district.id}`, f.session);
    expect(talukas.body.data).toEqual([{ id: w.taluka.id, name: w.taluka.name, districtId: w.district.id }]);

    const villages = await req('get', `/common/masters/villages?talukaId=${w.taluka.id}&limit=1`, f.session);
    expect(villages.body.data).toEqual([{ id: w.village.id, name: w.village.name, talukaId: w.taluka.id }]);
    expect(villages.body.meta).toMatchObject({ page: 1, limit: 1, total: 2, totalPages: 2 });
    const search = await req('get', `/common/masters/villages?talukaId=${w.taluka.id}&search=villageb`, f.session);
    expect(search.body.data.map((x: { id: string }) => x.id)).toEqual([w.village2.id]);

    const path = await req('get', `/common/masters/location/${w.village.id}`, f.session);
    expect(path.body.data).toEqual({
      village: { id: w.village.id, name: w.village.name },
      taluka: { id: w.taluka.id, name: w.taluka.name },
      district: { id: w.district.id, name: w.district.name },
      division: null,
      state: { id: w.state.id, name: w.state.name },
    });
    expect((await req('get', `/common/masters/location/${w.taluka.id}`, f.session)).status).toBe(404);
    expect((await req('get', '/common/masters/location/not-a-uuid', f.session)).status).toBe(422);
  });

  it('leaves out inactive villages (404 on the path)', async () => {
    const v = await ok('/locations', { parentId: w.taluka.id, level: 'VILLAGE', name: `CVillageOff ${w.s}` });
    await prisma.location.update({ where: { id: v.id }, data: { isActive: false } });
    const list = await req('get', `/common/masters/villages?talukaId=${w.taluka.id}`, f.session);
    expect(list.body.data.map((x: { id: string }) => x.id)).not.toContain(v.id);
    const path = await req('get', `/common/masters/location/${v.id}`, f.session);
    expect(path.status).toBe(404);
    expect(path.body.error.message).toBe('Village not found');
  });
});

describe('Crop and simple masters (C9–C12)', () => {
  it('crops with localName and hasSchedule; varieties; land units', async () => {
    const s = uid();
    const crop = await ok('/crops', { name: `Onion ${s}`, translations: { mr: `कांदा ${s}`, hi: `प्याज ${s}` } });
    await prisma.cropSchedule.create({ data: { cropId: crop.id, version: 1, status: 'PUBLISHED', publishedAt: new Date() } });
    await prisma.cropVariety.create({ data: { cropId: crop.id, name: `Red ${s}`, translations: { mr: `लाल ${s}` } } });
    await prisma.cropVariety.create({ data: { cropId: crop.id, name: `Off ${s}`, isActive: false } });

    const en = await req('get', `/common/masters/crops?search=${encodeURIComponent(`कांदा ${s}`)}`, f.session);
    expect(en.status).toBe(200);
    expect(en.body.data).toEqual([{ id: crop.id, name: `Onion ${s}`, localName: `कांदा ${s}`, imageUrl: null, hasSchedule: true }]);
    const hi = await req('get', `/common/masters/crops?search=onion ${s}&lang=hi`, f.session);
    expect(hi.body.data[0]).toMatchObject({ name: `प्याज ${s}`, localName: `प्याज ${s}` });
    const plain = await req('get', `/common/masters/crops?search=${encodeURIComponent(w.crop.name as string)}`, f.session);
    expect(plain.body.data[0]).toMatchObject({ id: w.crop.id, localName: null, hasSchedule: false });

    const varieties = await req('get', `/common/masters/crop-varieties?cropId=${crop.id}&lang=mr`, f.session);
    expect(varieties.body.data).toEqual([{ id: expect.any(String), name: `लाल ${s}`, cropId: crop.id }]);
    const missing = await req('get', `/common/masters/crop-varieties?cropId=00000000-0000-4000-8000-000000000000`, f.session);
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('Crop not found');
    expect((await req('get', '/common/masters/crop-varieties', f.session)).status).toBe(422);

    const units = await req('get', '/common/masters/land-units', f.session);
    expect(units.body.data).toContainEqual({ id: w.acre.id, code: 'ACRE', name: 'Acre', toAcreFactor: 1 });
    expect(units.body.data.find((u: { code: string }) => u.code === 'HECTARE')?.toAcreFactor).toBe(2.471054);
  });

  it('generic lists by slug', async () => {
    const complaints = await req('get', '/common/masters/complaint-types', f.session);
    expect(complaints.status).toBe(200);
    const rows = await prisma.masterValue.findMany({ where: { type: 'complaint_type', isActive: true } });
    expect(complaints.body.data).toHaveLength(rows.length);
    for (const c of complaints.body.data) expect(c.code).toMatch(/^[A-Z0-9_]+$/);

    const season = await req('get', '/common/masters/seasons', f.session);
    expect(season.body.data).toContainEqual({ id: w.season.id, code: expect.any(String), name: w.season.name });

    const distList = await prisma.masterValue.count({ where: { type: 'visit_purpose_distributor', isActive: true } });
    const offList = await prisma.masterValue.count({ where: { type: 'visit_purpose_officer', isActive: true } });
    expect((await req('get', '/common/masters/visit-purposes', d.session)).body.data).toHaveLength(distList);
    expect((await req('get', '/common/masters/visit-purposes', f.session)).body.data).toHaveLength(offList);
    expect((await req('get', '/common/masters/visit-purposes?app=distributor', f.session)).body.data).toHaveLength(distList);

    expect((await req('get', '/common/masters/knowledge-topics', f.session)).status).toBe(200);
    const unknown = await req('get', '/common/masters/no-such-list', f.session);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.message).toBe('Master list not found');
    expect((await req('get', '/common/masters/Bad_Slug', f.session)).status).toBe(422);
  });
});

describe('Reverse geocode (C13, simulated)', () => {
  it('finds the nearest village within 25 km', async () => {
    const lat = 11.6 + Math.random() * 0.1;
    const lng = 92.6 + Math.random() * 0.1;
    await prisma.location.update({ where: { id: w.village.id }, data: { latitude: lat, longitude: lng } });
    cleanup.push(() => prisma.location.update({ where: { id: w.village.id }, data: { latitude: null, longitude: null } }));

    const near = await req('get', `/common/geocode/reverse?lat=${lat + 0.01}&lng=${lng + 0.01}`, f.session);
    expect(near.status, JSON.stringify(near.body)).toBe(200);
    expect(near.body.data).toEqual({
      address: `${w.village.name}, ${w.taluka.name}, ${w.district.name}, ${w.state.name}`,
      village: w.village.name,
      taluka: w.taluka.name,
      district: w.district.name,
      state: w.state.name,
      pincode: null,
      villageId: w.village.id,
      talukaId: w.taluka.id,
      districtId: w.district.id,
      stateId: w.state.id,
      source: 'SIMULATED',
    });
    const far = await req('get', `/common/geocode/reverse?lat=${lat + 0.4}&lng=${lng}`, f.session);
    expect(far.status).toBe(200);
    expect(far.body.data).toMatchObject({ address: null, village: null, villageId: null, stateId: null });
    expect((await req('get', '/common/geocode/reverse?lat=100&lng=10', f.session)).status).toBe(422);
    expect((await req('get', '/common/geocode/reverse?lat=10', f.session)).status).toBe(422);
  });
});

describe('Uploads and file URLs (C14, C15)', () => {
  const presign = (body: Record<string, unknown>, s: Session = f.session!) => req('post', '/common/uploads/presign', s).send(body);

  it('checks the app, voice notes, file type and size before presigning', async () => {
    const good = await presign({ purpose: 'PLANTATION_PHOTO', fileName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 1000 });
    expect(good.status, JSON.stringify(good.body)).toBe(200);
    expect(good.body.data).toMatchObject({ fileKey: expect.any(String), method: 'PUT', expiresInSec: 600 });

    const big = await presign({ purpose: 'PLANTATION_PHOTO', fileName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 2 * 1024 * 1024 });
    expect(big.status).toBe(413);
    expect(big.body.error).toMatchObject({ code: 'FILE_TOO_LARGE', message: 'The file must be 1 MB or smaller.' });
    expect(big.body.error.details[0].field).toBe('sizeBytes');

    const pdf = await presign({ purpose: 'PLANTATION_PHOTO', fileName: 'p.pdf', mimeType: 'application/pdf', sizeBytes: 1000 });
    expect(pdf.status).toBe(422);
    expect(pdf.body.error.details).toEqual([{ field: 'mimeType', message: 'Only JPG, PNG files are allowed for Plantation photo.' }]);

    const other = await presign({ purpose: 'FARM_VISIT_PHOTO', fileName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 1000 });
    expect(other.status).toBe(403);
    expect(
      (await presign({ purpose: 'NOTIFICATION_ATTACHMENT', fileName: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 10 })).status,
    ).toBe(403);
    const voice = await presign({ purpose: 'TICKET_VOICE', fileName: 'v.m4a', mimeType: 'audio/mp4', sizeBytes: 1000 });
    expect(voice.status).toBe(403);
    expect(voice.body.error.message).toBe('Voice notes are turned off.');
    expect((await presign({ purpose: 'NOPE', fileName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 1 })).status).toBe(422);
    // A distributor may not upload farmer files.
    expect(
      (await presign({ purpose: 'PLANTATION_PHOTO', fileName: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 10 }, d.session)).status,
    ).toBe(403);
  });

  it('gives a download URL for own files only (404 otherwise)', async () => {
    const key = await upload('PLANTATION_PHOTO', f.session!);
    const url = await req('get', `/common/files/url?fileKey=${encodeURIComponent(key)}`, f.session);
    expect(url.status).toBe(200);
    expect(url.body.data).toMatchObject({
      url: expect.stringContaining('/files/download/'),
      expiresInSec: 300,
      fileName: 'p.png',
      mimeType: 'image/png',
    });
    expect(url.body.data.sizeBytes).toBeGreaterThan(0);
    expect((await api().get(new URL(url.body.data.url).pathname)).status).toBe(200);
    const other = await req('get', `/common/files/url?fileKey=${encodeURIComponent(key)}`, f2.session);
    expect(other.status).toBe(404);
    expect(other.body.error.message).toBe('File not found');
    expect((await req('get', '/common/files/url?fileKey=uploads/none/x.png', f.session)).status).toBe(404);
    expect((await req('get', '/common/files/url', f.session)).status).toBe(422);
  });
});

describe('App notifications (C16–C20)', () => {
  it('lists, filters, opens and marks read within the app and retention', async () => {
    const admin = await superAdmin();
    const pre = await req('post', '/uploads/presign', admin).send({
      purpose: 'NOTIFICATION_ATTACHMENT',
      fileName: 'advisory.pdf',
      mimeType: 'application/pdf',
      sizeBytes: PDF.length,
    });
    expect(pre.status).toBe(200);
    expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'application/pdf').send(PDF)).status).toBe(200);
    const sent = await req('post', '/notifications', admin).send({
      app: 'FARMER',
      audience: { mode: 'SELECTED', profileIds: [f.id] },
      title: 'Rain alert',
      message: 'Heavy rain expected. Delay spraying.',
      attachments: [pre.body.data.fileKey],
    });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    await notify({
      template: 'ACTIVITY_REMINDER_TOMORROW',
      userIds: [f.userId!],
      vars: { name: 'Sita', activity: 'Spray', crop: 'Onion', date: '12/12/2026' },
      deepLink: { screen: 'ACTIVITY_DETAILS', params: { activityId: 'a1' } },
    });
    // Not shown in the Farmer app: another app's template, an admin-inbox template, an expired one.
    await notify({ template: 'BIRTHDAY_DISTRIBUTOR', userIds: [f.userId!], vars: { name: 'Sita' } });
    await notify({ template: 'DEALER_ENQUIRY_ADMIN', userIds: [f.userId!] });
    await prisma.notification.create({
      data: {
        userId: f.userId!,
        type: 'BIRTHDAY_FARMER',
        title: 'Old',
        message: 'Old one',
        createdAt: new Date(Date.now() - 200 * 86_400_000),
      },
    });

    const list = await req('get', '/common/notifications', f.session);
    expect(list.status).toBe(200);
    expect(list.body.meta).toMatchObject({ total: 2, page: 1, limit: 20 });
    const [reminder, campaign] = list.body.data as Record<string, unknown>[];
    expect(reminder).toMatchObject({
      type: 'ACTIVITY_REMINDER',
      category: 'ACTIVITY',
      eventCode: 'ACTIVITY_REMINDER_TOMORROW',
      isRead: false,
      hasAttachments: false,
      deepLink: { screen: 'ACTIVITY_DETAILS', params: { activityId: 'a1' } },
    });
    expect(campaign).toMatchObject({
      type: 'ADMIN_MESSAGE',
      category: 'ANNOUNCEMENT',
      title: 'Rain alert',
      hasAttachments: true,
      deepLink: { screen: 'NOTIFICATION_DETAILS', params: { notificationId: campaign!.id } },
    });

    const ids = async (query: string) =>
      ((await req('get', `/common/notifications${query}`, f.session)).body.data as { id: string }[]).map((n) => n.id);
    expect(await ids('?type=ACTIVITY')).toEqual([reminder!.id]);
    expect(await ids('?type=announcement,meeting')).toEqual([campaign!.id]);
    expect(await ids('?type=ACTIVITY_REMINDER,ADMIN_MESSAGE')).toHaveLength(2);
    expect(await ids('?type=NOTHING_LIKE_THIS')).toEqual([]);
    expect((await req('get', '/common/notifications?type=bad-value', f.session)).status).toBe(422);
    expect((await req('get', '/common/notifications?unread=true&read=true', f.session)).status).toBe(422);
    expect((await req('get', '/common/notifications/unread-count', f.session)).body.data).toEqual({ unreadCount: 2 });

    const one = await req('get', `/common/notifications/${campaign!.id}`, f.session);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({
      id: campaign!.id,
      isRead: false,
      attachments: [{ fileKey: pre.body.data.fileKey, fileName: 'advisory.pdf', mimeType: 'application/pdf' }],
      imageFileKey: null,
    });
    const file = await req('get', `/common/files/url?fileKey=${encodeURIComponent(pre.body.data.fileKey)}`, f.session);
    expect(file.status).toBe(200);
    expect(file.body.data.fileName).toBe('advisory.pdf');

    const read = await req('patch', `/common/notifications/${campaign!.id}/read`, f.session);
    expect(read.body.data).toEqual({ id: campaign!.id, isRead: true, unreadCount: 1 });
    expect((await req('patch', `/common/notifications/${campaign!.id}/read`, f.session)).body.data.unreadCount).toBe(1);
    expect(await ids('?read=true')).toEqual([campaign!.id]);
    expect(await ids('?unread=true')).toEqual([reminder!.id]);

    // Other users and other apps never see it.
    expect((await req('get', `/common/notifications/${campaign!.id}`, f2.session)).status).toBe(404);
    expect((await req('patch', `/common/notifications/${campaign!.id}/read`, f2.session)).status).toBe(404);
    expect((await req('get', `/common/notifications/${reminder!.id}`, d.session)).status).toBe(404);
    expect((await req('get', '/common/notifications', f2.session)).body.data).toEqual([]);
    const birthday = await prisma.notification.findFirstOrThrow({ where: { userId: f.userId!, type: 'BIRTHDAY_DISTRIBUTOR' } });
    expect((await req('get', `/common/notifications/${birthday.id}`, f.session)).status).toBe(404);

    const all = await req('patch', '/common/notifications/read-all', f.session);
    expect(all.body.data).toEqual({ updatedCount: 1 });
    expect((await req('get', '/common/notifications/unread-count', f.session)).body.data).toEqual({ unreadCount: 0 });
    // Out-of-scope notifications stay unread.
    expect((await prisma.notification.findUniqueOrThrow({ where: { id: birthday.id } })).readAt).toBeNull();
  });
});

describe('Legal pages (C21, C21b)', () => {
  it('serves the stored pages publicly, with English fallback and caching', async () => {
    const terms = await api().get(`${P}/common/legal/terms`);
    expect(terms.status).toBe(200);
    expect(terms.headers['cache-control']).toBe('public, max-age=300');
    expect(terms.body.data).toMatchObject({
      type: 'terms',
      title: 'Terms & Conditions',
      version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(terms.body.data.contentHtml).toContain('Terms');
    expect((await api().get(`${P}/common/legal/terms?lang=mr`)).body.data.title).toBe('Terms & Conditions');
    expect((await api().get(`${P}/common/legal/about`)).status).toBe(200);
    const foo = await api().get(`${P}/common/legal/foo`);
    expect(foo.status).toBe(404);
    expect(foo.body.error.message).toBe('Page not found');
    expect((await api().get(`${P}/common/legal/Bad1`)).status).toBe(422);
  });

  it('builds the FAQ page from live FAQs', async () => {
    const item = await prisma.contentItem.create({
      data: {
        kind: 'FAQ',
        status: 'PUBLISHED',
        title: { en: 'When <to> spray?' },
        body: { en: 'Morning.' },
        isLive: true,
        isPinned: true,
        liveVersion: 1,
        publishedAt: new Date('2026-12-01T10:00:00Z'),
        liveSnapshot: {
          title: { en: 'When <to> spray?', mr: 'फवारणी कधी?' },
          body: { en: 'Morning.\nNot at noon. {{image:uploads/x/abc.png}}' },
        },
      },
    });
    cleanup.push(() => prisma.contentItem.delete({ where: { id: item.id } }));
    const faq = await api().get(`${P}/common/legal/faq`);
    expect(faq.status).toBe(200);
    expect(faq.body.data).toMatchObject({ type: 'faq', title: 'Frequently Asked Questions' });
    expect(faq.body.data.contentHtml).toContain('<h3>When &lt;to&gt; spray?</h3><p>Morning.<br>Not at noon.</p>');
    expect(faq.body.data.contentHtml).not.toContain('{{image');
    const mr = await api().get(`${P}/common/legal/faq`).set('Accept-Language', 'mr-IN,mr;q=0.9');
    expect(mr.body.data.title).toBe('वारंवार विचारले जाणारे प्रश्न');
    expect(mr.body.data.contentHtml).toContain('<h3>फवारणी कधी?</h3>');
  });

  it('admins edit terms / privacy / about with settings permissions (audited)', async () => {
    const admin = await superAdmin();
    const before = await prisma.legalPage.findUniqueOrThrow({ where: { type: 'privacy' } });
    cleanup.push(() =>
      prisma.legalPage.update({
        where: { type: 'privacy' },
        data: { title: before.title as object, contentHtml: before.contentHtml as object, version: before.version, updatedById: null },
      }),
    );
    expect((await req('get', '/legal-pages')).status).toBe(401);
    const list = await req('get', '/legal-pages', admin);
    expect(list.status).toBe(200);
    expect(list.body.data.map((p: { type: string }) => p.type)).toEqual(['terms', 'privacy', 'about']);
    expect((await req('get', '/legal-pages/faq', admin)).status).toBe(404);

    const body = {
      title: { en: 'Privacy Policy', hi: 'गोपनीयता नीति' },
      contentHtml: { en: '<h1>Privacy</h1><p>We keep your data safe.</p>' },
      version: '2026-12-10',
      reason: 'Approved text',
    };
    const put = await req('put', '/legal-pages/privacy', admin).send(body);
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.message).toBe('Page updated');
    expect(put.body.data).toMatchObject({ type: 'privacy', title: { en: 'Privacy Policy', hi: 'गोपनीयता नीति' }, version: '2026-12-10' });
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'LEGAL_PAGE_UPDATED', entityId: 'privacy' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit).toMatchObject({ entityType: 'legal_page', actorId: admin.user.id });
    const hi = await api().get(`${P}/common/legal/privacy?lang=hi`);
    expect(hi.body.data).toMatchObject({
      title: 'गोपनीयता नीति',
      contentHtml: '<h1>Privacy</h1><p>We keep your data safe.</p>',
      version: '2026-12-10',
    });
    expect((await req('get', '/legal-pages', admin)).body.data[1].updatedBy).toMatchObject({ id: admin.user.id });

    const script = await req('put', '/legal-pages/privacy', admin).send({ ...body, contentHtml: { en: '<p onclick="x()">Hi</p>' } });
    expect(script.status).toBe(422);
    expect(script.body.error.details[0]).toEqual({ field: 'body.contentHtml.en', message: 'Scripts and embedded content are not allowed' });
    expect((await req('put', '/legal-pages/faq', admin).send(body)).status).toBe(404);

    const plain = await createUser({ 'locations:list': 'ALL' });
    expect((await req('put', '/legal-pages/privacy', plain).send(body)).status).toBe(403);
    expect((await req('get', '/legal-pages', plain)).status).toBe(403);
  });
});
