import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';
import { call, distributor, farmer, get, makeWorld, mobile, ok, plant, upload, type TestFarmer } from '../helpers/meetings';
import { adminUser, notes } from '../helpers/tasks';

/**
 * Step 19: Crop Results (Farmer App F12.1–F12.3 / F12.7, Admin §6.7, the farmer record tab) and Dealer Enquiries
 * (F12.4 / F12.5, Admin §6.8), plus their farmer Activity History events. One tier for the whole file.
 */
type Data = { [k: string]: any };

async function makeEnv() {
  const w = await makeWorld({ tier: true });
  const s = uid();
  const categoryId = (await ok('/masters/product_category', { name: `CRCat ${s}` })).id as string;
  const product = async (name: string, active: boolean) => {
    const p = await ok('/products', { name: `${name} ${s}`, categoryId, packs: [{ sizeValue: 1, unit: 'KG' }], description: 'Organic.' });
    if (active) await prisma.product.update({ where: { id: p.id }, data: { isActive: true } });
    return p as { id: string; name: string };
  };
  const p1 = await product('Soil Charger', true);
  const p2 = await product('Bio Boost', true);
  const inactive = await product('Old Mix', false);
  const crop2 = await ok('/crops', { name: `CRCropB ${s}` });
  const d = await distributor(w);
  const ownAdmin = await adminUser({
    'farmers:create': 'ALL',
    'farmers:view': 'OWN',
    'crop_results:list': 'OWN',
    'crop_results:view': 'OWN',
    'crop_results:export': 'OWN',
    'dealer_enquiries:list': 'OWN',
    'dealer_enquiries:view': 'OWN',
    'dealer_enquiries:edit': 'OWN',
    'dealer_enquiries:export': 'OWN',
  });
  const farmerRole = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  return { w, s, p1, p2, inactive, crop2, d, ownAdmin, farmerRole };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());
// The products test allows at most 50 active tiers: retire this file's tier when done.
afterAll(async () => {
  if (envPromise) await prisma.tier.update({ where: { id: (await envPromise).w.tier!.id }, data: { isActive: false } });
});

/** A farmer with an app login created by `creator` (default Super Admin). */
async function farmerBy(creator: Session, villageId: string, extra: Data = {}): Promise<TestFarmer> {
  const e = await env();
  const lastName = `F${uid()}`;
  const f = await ok('/farmers', { firstName: 'Sita', lastName, mobile: mobile(), villageId, ...extra }, creator);
  const session = await createUser(null, { roleIds: [e.farmerRole.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  return { id: f.id, code: f.code as string, name: `Sita ${lastName}`, userId, session };
}
function post(path: string, body: unknown, s: Session, key?: string) {
  const r = api().post(`${P}${path}`).set(bearer(s.token));
  return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
}
async function cropResult(f: TestFarmer, body: Data, key?: string) {
  const photo = await upload('CROP_RESULT_PHOTO', f.session!);
  const r = await post('/farmer/crop-results', { photoFileKeys: [photo], ...body }, f.session!, key);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return { ...(r.body.data as { cropResultId: string; submittedOn: string }), photo };
}
const ANSWERS = [
  { questionId: 'EXISTING_SCT_USER', answer: 'YES' },
  { questionId: 'FARMER_LICENSE', answer: 'NO' },
  { questionId: 'KRUSHISEVA_LICENSE', answer: 'YES' },
  { questionId: 'NEAREST_DISTRIBUTOR', answer: 'MORE_THAN_50_KM' },
];
async function enquiry(f: TestFarmer, key?: string) {
  const r = await post('/farmer/dealer-enquiry', { answers: ANSWERS }, f.session!, key);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { enquiryId: string; enquiryNo: string; status: string; submittedOn: string };
}
const fields = (r: { body: Data }) => r.body.error.details as { field: string; message: string }[];

describe('Crop results: Farmer App', () => {
  it('options: own live plantations (newest first) and active products', async () => {
    const e = await env();
    const f = await farmer(e.w.village.id);
    const { plantationId } = await plant(e.w, f);
    const other = await farmer(e.w.village.id);
    await plant(e.w, other);
    const o = await get<Data>('/farmer/crop-results/options', f.session!);
    expect(o.plantations).toHaveLength(1);
    expect(o.plantations[0]).toMatchObject({ id: plantationId, cropName: e.w.crop.name });
    expect(o.plantations[0].label).toMatch(new RegExp(`^${e.w.crop.name} · Farm \\w+ \\(\\d{2}/\\d{2}/\\d{4}\\)$`));
    const ids = (o.products as Data[]).map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining([e.p1.id, e.p2.id]));
    expect(ids).not.toContain(e.inactive.id);
    // Not a farmer → 403.
    expect((await call('get', '/farmer/crop-results/options')).status).toBe(403);
  });

  it('submit: each 422 rule, idempotent repeat, 409 on a different body, photos attached', async () => {
    const e = await env();
    const f = await farmer(e.w.village.id);
    const { plantationId } = await plant(e.w, f);
    const other = await farmer(e.w.village.id);
    const { plantationId: otherPlantation } = await plant(e.w, other);
    const photo = await upload('CROP_RESULT_PHOTO', f.session!);
    const sub = (body: Data, key?: string) => post('/farmer/crop-results', body, f.session!, key);

    const none = await sub({ photoFileKeys: [photo] });
    expect(none.status).toBe(422);
    expect(fields(none)).toEqual([{ field: 'body.plantationId', message: 'Choose a plantation or enter the crop name.' }]);
    const both = await sub({ photoFileKeys: [photo], plantationId, otherCropName: 'Onion' });
    expect(fields(both)).toEqual([{ field: 'body.plantationId', message: 'Choose a plantation or enter the crop name.' }]);
    const short = await sub({ photoFileKeys: [photo], otherCropName: ' O ' });
    expect(fields(short)).toEqual([{ field: 'body.otherCropName', message: 'Enter a crop name of 2 to 60 characters.' }]);
    expect(fields(await sub({ photoFileKeys: [photo], otherCropName: 'x'.repeat(61) }))).toEqual([
      { field: 'body.otherCropName', message: 'Enter a crop name of 2 to 60 characters.' },
    ]);
    const notMine = await sub({ photoFileKeys: [photo], plantationId: otherPlantation });
    expect(notMine.status).toBe(422);
    expect(fields(notMine)).toEqual([{ field: 'body.plantationId', message: 'Choose one of your plantations.' }]);
    for (const photoFileKeys of [[], ['a', 'b', 'c', 'd', 'e', 'f'], [photo, photo]]) {
      const r = await sub({ photoFileKeys, otherCropName: 'Onion' });
      expect(r.status).toBe(422);
      expect(fields(r)[0]).toEqual({ field: 'body.photoFileKeys', message: 'Add 1 to 5 photos.' });
    }
    for (const productIds of [[e.inactive.id], [e.p1.id, e.p1.id], ['00000000-0000-4000-8000-000000000000']]) {
      const r = await sub({ photoFileKeys: [photo], otherCropName: 'Onion', productIds });
      expect(r.status).toBe(422);
      expect(fields(r)).toEqual([{ field: 'body.productIds', message: 'Choose products from the SCT catalogue.' }]);
    }
    expect((await sub({ photoFileKeys: [photo], otherCropName: 'Onion', description: 'x'.repeat(501) })).status).toBe(422);
    // Another farmer's upload is not usable; nothing was stored by the failed attempts.
    const foreign = await upload('CROP_RESULT_PHOTO', other.session!);
    expect((await sub({ photoFileKeys: [foreign], otherCropName: 'Onion' })).status).toBe(400);
    expect(await prisma.cropResult.count({ where: { farmerId: f.id } })).toBe(0);

    const key = `cr-${uid()}`;
    const body = { plantationId, photoFileKeys: [photo], productIds: [e.p1.id, e.p2.id], description: '  Good flowering.  ' };
    const first = await sub(body, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data).toEqual({ cropResultId: expect.any(String), submittedOn: expect.any(String) });
    const again = await sub(body, key);
    expect(again.status).toBe(201);
    expect(again.body.data).toEqual(first.body.data);
    const different = await sub({ ...body, description: 'Changed' }, key);
    expect(different.status).toBe(409);
    expect(different.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const row = await prisma.cropResult.findUniqueOrThrow({ where: { id: first.body.data.cropResultId } });
    expect(row).toMatchObject({
      plantationId,
      cropId: e.w.crop.id,
      otherCropName: null,
      description: 'Good flowering.',
      photoKeys: [photo],
    });
    expect(row.productIds).toEqual([e.p1.id, e.p2.id]);
    const file = await prisma.storedFile.findFirstOrThrow({ where: { key: photo } });
    expect(file).toMatchObject({ status: 'ATTACHED', refType: 'crop_result', refId: row.id });

    // File access: the farmer, the Super Admin, crop_results:view ALL; not another farmer / a plain admin.
    const url = (s?: Session) => call('get', `/files/url?fileKey=${encodeURIComponent(photo)}`, undefined, s);
    expect((await url(f.session!)).status).toBe(200);
    expect((await url()).status).toBe(200);
    expect((await url(await createUser({ 'crop_results:view': 'ALL' }))).status).toBe(200);
    expect((await url(other.session!)).status).toBe(404);
    expect((await url(await createUser({ 'crop_results:list': 'ALL' }))).status).toBe(404);
    expect((await url(e.ownAdmin.session)).status).toBe(404);
  });

  it('list / details / delete: own only, a deleted one is hidden from the farmer but kept for admins', async () => {
    const e = await env();
    const f = await farmer(e.w.village.id);
    const { plantationId } = await plant(e.w, f);
    const a = await cropResult(f, { plantationId, productIds: [e.p1.id] });
    const b = await cropResult(f, { otherCropName: 'Onion' });
    const list = await call('get', '/farmer/crop-results', undefined, f.session!);
    expect(list.status).toBe(200);
    expect(list.body.meta).toMatchObject({ total: 2 });
    expect((list.body.data as Data[]).map((x) => x.cropResultId)).toEqual([b.cropResultId, a.cropResultId]);
    expect(list.body.data[1]).toMatchObject({ cropName: e.w.crop.name, otherCropName: null, photoCount: 1 });
    expect(list.body.data[1].plantationName).toContain(e.w.crop.name);
    expect(list.body.data[1].firstPhotoUrl).toContain('/files/');
    expect(list.body.data[0]).toMatchObject({ cropName: 'Onion', plantationName: null, otherCropName: 'Onion' });

    const d = await get<Data>(`/farmer/crop-results/${a.cropResultId}`, f.session!);
    expect(d).toMatchObject({
      cropResultId: a.cropResultId,
      plantation: { id: plantationId },
      otherCropName: null,
      products: [{ id: e.p1.id, name: e.p1.name }],
      description: null,
    });
    expect(d.photos).toEqual([{ fileKey: a.photo, url: expect.stringContaining('/files/') }]);
    const other = await farmer(e.w.village.id);
    expect((await call('get', `/farmer/crop-results/${a.cropResultId}`, undefined, other.session!)).status).toBe(404);
    expect((await call('delete', `/farmer/crop-results/${a.cropResultId}`, undefined, other.session!)).status).toBe(404);

    const del = await call('delete', `/farmer/crop-results/${a.cropResultId}`, undefined, f.session!);
    expect(del.status).toBe(200);
    expect(del.body).toMatchObject({ message: 'Deleted.', data: { cropResultId: a.cropResultId } });
    const gone = await call('get', `/farmer/crop-results/${a.cropResultId}`, undefined, f.session!);
    expect(gone.status).toBe(404);
    expect(gone.body.error.message).toBe('Crop result not found.');
    expect((await call('delete', `/farmer/crop-results/${a.cropResultId}`, undefined, f.session!)).status).toBe(404);
    expect((await get<Data[]>('/farmer/crop-results', f.session!)).map((x) => x.cropResultId)).toEqual([b.cropResultId]);
    // Admins still see it, flagged (the uploader keeps the shared files rule: own uploads stay readable).
    expect((await get<Data>(`/crop-results/${a.cropResultId}`)).deletedByFarmerAt).not.toBeNull();
  });
});

describe('Crop results: Admin Panel', () => {
  it('list filters (crop / OTHER / product / deleted / area / officer / distributor / dates), detail, OWN, farmer tab, export', async () => {
    const e = await env();
    // Own villages, so results of the other tests in this file stay out of the lists.
    const t = await ok('/locations', { parentId: e.w.district.id, level: 'TALUKA', name: `CRTal ${uid()}` });
    const vA = await ok('/locations', { parentId: t.id, level: 'VILLAGE', name: `CRVillA ${uid()}` });
    const vB = await ok('/locations', { parentId: t.id, level: 'VILLAGE', name: `CRVillB ${uid()}` });
    const f = await farmerBy(e.ownAdmin.session, vA.id);
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { distributorId: e.d.id } });
    const { plantationId } = await plant(e.w, f);
    const g = await farmer(vB.id);
    const a = await cropResult(f, { plantationId, productIds: [e.p1.id, e.p2.id], description: 'Better yield.' });
    const b = await cropResult(f, { otherCropName: 'Onion' });
    const c = await cropResult(g, { otherCropName: 'Garlic', productIds: [e.p2.id] });
    expect((await call('delete', `/farmer/crop-results/${b.cropResultId}`, undefined, f.session!)).status).toBe(200);

    const ids = async (q: string, s?: Session) =>
      ((await get<Data[]>(`/crop-results?limit=100&locationId=${t.id}&${q}`, s)) as Data[]).map((x) => x.id);
    expect(await ids('')).toEqual([c.cropResultId, b.cropResultId, a.cropResultId]);
    expect(await ids('sortOrder=asc')).toEqual([a.cropResultId, b.cropResultId, c.cropResultId]);
    expect(await ids(`cropId=${e.w.crop.id}`)).toEqual([a.cropResultId]);
    expect(await ids(`cropId=${e.crop2.id}`)).toEqual([]);
    expect(await ids('cropId=OTHER')).toEqual([c.cropResultId, b.cropResultId]);
    expect(await ids(`productId=${e.p2.id}`)).toEqual([c.cropResultId, a.cropResultId]);
    expect(await ids('deleted=exclude')).toEqual([c.cropResultId, a.cropResultId]);
    expect(await ids('deleted=only')).toEqual([b.cropResultId]);
    expect(((await get<Data[]>(`/crop-results?limit=100&locationId=${vB.id}`)) as Data[]).map((x) => x.id)).toEqual([c.cropResultId]);
    expect(await ids(`distributorId=${e.d.id}`)).toEqual([b.cropResultId, a.cropResultId]);
    expect(await ids('distributorId=none')).toEqual([c.cropResultId]);
    expect(await ids('officerId=none')).toHaveLength(3);
    expect(await ids(`search=${encodeURIComponent('Garl')}`)).toEqual([c.cropResultId]);
    expect(await ids(`search=${f.code}`)).toEqual([b.cropResultId, a.cropResultId]);
    const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    expect(await ids(`from=${day}&to=${day}`)).toHaveLength(3);
    expect(await ids('from=2020-01-01&to=2020-01-02')).toEqual([]);
    const bad = await call('get', '/crop-results?from=2026-12-10&to=2026-12-01');
    expect(fields(bad)).toEqual([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
    expect((await call('get', '/crop-results?cropId=nope')).status).toBe(422);

    const list = await get<Data[]>(`/crop-results?limit=100&search=${f.code}&deleted=exclude`);
    expect(list[0]).toMatchObject({
      id: a.cropResultId,
      farmer: { id: f.id, code: f.code },
      officer: null,
      distributor: { id: e.d.id, code: e.d.code, tier: { id: e.w.tier!.id } },
      crop: { id: e.w.crop.id, name: e.w.crop.name },
      otherCropName: null,
      plantation: { id: plantationId },
      photoCount: 1,
      thumbnailKey: a.photo,
      productCount: 2,
      deletedByFarmerAt: null,
    });

    // Options: the crop used, Other Crop via cropId=OTHER.
    const options = await get<Data>('/crop-results/options');
    expect((options.crops as Data[]).map((x) => x.id)).toEqual(expect.arrayContaining([e.w.crop.id, e.crop2.id]));

    // Detail.
    const detail = await get<Data>(`/crop-results/${a.cropResultId}`);
    expect(detail).toMatchObject({
      photoKeys: [a.photo],
      description: 'Better yield.',
      plantationInfo: { id: plantationId, cropName: e.w.crop.name, variety: null },
    });
    expect((detail.products as Data[]).map((p) => p.id)).toEqual([e.p1.id, e.p2.id]);
    expect(detail.plantationInfo.plantationDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const missing = await call('get', '/crop-results/00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('Crop result not found.');

    // OWN: farmers created by the caller only.
    const own = e.ownAdmin.session;
    expect(await ids('', own)).toEqual([b.cropResultId, a.cropResultId]);
    expect((await call('get', `/crop-results/${c.cropResultId}`, undefined, own)).status).toBe(404);
    expect((await call('get', `/crop-results/${a.cropResultId}`, undefined, own)).status).toBe(200);
    expect((await call('get', '/crop-results', undefined, await createUser({ 'farmers:list': 'ALL' }))).status).toBe(403);

    // Farmer record tab: all incl. deleted; farmers:view and crop_results:list, OWN on both.
    const tab = await get<Data[]>(`/farmers/${f.id}/crop-results`);
    expect(tab.map((x) => x.id)).toEqual([b.cropResultId, a.cropResultId]);
    expect(tab[0]!.deletedByFarmerAt).not.toBeNull();
    expect((await call('get', `/farmers/${f.id}/crop-results`, undefined, own)).status).toBe(200);
    expect((await call('get', `/farmers/${g.id}/crop-results`, undefined, own)).status).toBe(403);
    expect((await call('get', `/farmers/${f.id}/crop-results`, undefined, await createUser({ 'farmers:view': 'ALL' }))).status).toBe(403);
    const ownList = await createUser({ 'farmers:view': 'ALL', 'crop_results:list': 'OWN' });
    expect((await call('get', `/farmers/${f.id}/crop-results`, undefined, ownList)).status).toBe(403);

    // Export.
    const csv = await call('get', `/crop-results/export?format=csv&search=${f.code}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toMatch(/crop-results-\d{8}\.csv/);
    const lines = csv.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'Submitted (IST),Farmer ID,Name,Mobile,Village path,Officer,Distributor,Crop / Other crop,Plantation,Photos (count),Products (names),Description,Deleted by farmer (IST)',
    );
    expect(lines).toHaveLength(3);
    expect(csv.text).toContain(e.p1.name);
    expect(csv.text).toContain('Other: Onion');
    expect(csv.text).toContain('Better yield.');
    expect((await call('get', '/crop-results/export?format=xlsx')).headers['content-type']).toContain('spreadsheetml');
    expect((await call('get', '/crop-results/export?format=csv', undefined, await createUser({ 'crop_results:list': 'ALL' }))).status).toBe(
      403,
    );
    const ownCsv = await call('get', `/crop-results/export?format=csv&locationId=${t.id}`, undefined, own);
    expect(ownCsv.text).not.toContain(g.code);
  });
});

describe('Dealer enquiries', () => {
  it('form and submit: applicant, masked mobile, 422s, numbering, admin alert, one active enquiry per mobile', async () => {
    const e = await env();
    const f = await farmerBy(e.ownAdmin.session, e.w.village.id);
    const mob = (await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).mobile;
    const form = await get<Data>('/farmer/dealer-enquiry', f.session!);
    expect(form).toEqual({
      applicant: {
        name: f.name,
        mobileMasked: `${mob.slice(0, 2)}XXXXXX${mob.slice(-2)}`,
        district: e.w.district.name,
        taluka: e.w.taluka.name,
      },
      currentEnquiry: null,
      canSubmitNew: true,
      questions: [
        { questionId: 'EXISTING_SCT_USER', text: expect.any(String), options: ['YES', 'NO'] },
        { questionId: 'FARMER_LICENSE', text: expect.any(String), options: ['YES', 'NO'] },
        { questionId: 'KRUSHISEVA_LICENSE', text: expect.any(String), options: ['YES', 'NO'] },
        { questionId: 'NEAREST_DISTRIBUTOR', text: expect.any(String), options: ['WITHIN_50_KM', 'MORE_THAN_50_KM'] },
      ],
    });

    const sub = (body: unknown, key?: string) => post('/farmer/dealer-enquiry', body, f.session!, key);
    for (const answers of [ANSWERS.slice(0, 3), [...ANSWERS.slice(0, 3), ANSWERS[0]], [...ANSWERS, { questionId: 'X', answer: 'YES' }]]) {
      const r = await sub({ answers });
      expect(r.status).toBe(422);
      expect(fields(r)).toEqual([{ field: 'body.answers', message: 'Answer all four questions.' }]);
    }
    const wrong = await sub({ answers: [ANSWERS[0], ANSWERS[1], ANSWERS[2], { questionId: 'NEAREST_DISTRIBUTOR', answer: 'YES' }] });
    expect(fields(wrong)).toEqual([{ field: 'body.answers.3.answer', message: 'Choose one of the options.' }]);
    expect(fields(await sub({ answers: [{ ...ANSWERS[0], answer: 'MAYBE' }, ...ANSWERS.slice(1)] }))).toEqual([
      { field: 'body.answers.0.answer', message: 'Choose one of the options.' },
    ]);

    const key = `de-${uid()}`;
    const first = await sub({ answers: ANSWERS }, key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const ymd = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10).replace(/-/g, '');
    expect(first.body.data).toMatchObject({ status: 'NEW', enquiryNo: expect.stringMatching(new RegExp(`^SCT-DLR-${ymd}-\\d{4}$`)) });
    expect((await sub({ answers: ANSWERS }, key)).body.data).toEqual(first.body.data);
    const changed = await sub({ answers: [{ ...ANSWERS[0], answer: 'NO' }, ...ANSWERS.slice(1)] }, key);
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const busy = await sub({ answers: ANSWERS });
    expect(busy.status).toBe(409);
    expect(busy.body.error.message).toBe('You already have an enquiry in progress.');

    const id = first.body.data.enquiryId as string;
    const row = await prisma.dealerEnquiry.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({
      applicantName: f.name,
      mobile: mob,
      villageId: e.w.village.id,
      talukaId: e.w.taluka.id,
      districtId: e.w.district.id,
      existingSctUser: true,
      farmerLicense: false,
      krushisevaLicense: true,
      nearestDistributor: 'MORE_THAN_50_KM',
      statusChangedById: null,
    });
    const events = await prisma.dealerEnquiryEvent.findMany({ where: { enquiryId: id } });
    expect(events).toMatchObject([{ fromStatus: null, toStatus: 'NEW', actorKind: 'FARMER', actorId: null }]);

    // Admin alert: Super Admin and the OWN creator (list + view), deep link DEALER_ENQUIRY.
    const admin = await superAdmin();
    const n = (await notes(admin.user.id, 'DEALER_ENQUIRY_ADMIN')).find((x) => (x.deepLink as Data).params.enquiryId === id);
    expect(n).toMatchObject({
      title: `New dealer enquiry ${row.enquiryNo}`,
      message: `${f.name} (${e.w.taluka.name}, ${e.w.district.name}) wants to become an SCT dealer.`,
      deepLink: { screen: 'DEALER_ENQUIRY', params: { enquiryId: id } },
    });
    expect((await notes(e.ownAdmin.userId, 'DEALER_ENQUIRY_ADMIN')).some((x) => (x.deepLink as Data).params.enquiryId === id)).toBe(true);
    const listOnly = await adminUser({ 'dealer_enquiries:list': 'ALL' });
    expect(await notes(listOnly.userId, 'DEALER_ENQUIRY_ADMIN')).toHaveLength(0);

    const after = await get<Data>('/farmer/dealer-enquiry', f.session!);
    expect(after.canSubmitNew).toBe(false);
    expect(after.currentEnquiry).toMatchObject({ enquiryId: id, status: 'NEW', statusHistory: [{ status: 'NEW' }] });

    // Another farmer with the same mobile (the first record deleted) cannot submit while it is active.
    expect((await call('delete', `/farmers/${f.id}`)).status).toBe(200);
    const twin = await farmerBy(e.ownAdmin.session, e.w.village.id, { mobile: mob });
    expect((await get<Data>('/farmer/dealer-enquiry', twin.session!)).canSubmitNew).toBe(false);
    const clash = await post('/farmer/dealer-enquiry', { answers: ANSWERS }, twin.session!);
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toBe('You already have an enquiry in progress.');
    // OWN includes the deleted farmer's enquiry; the detail flags it.
    const detail = await get<Data>(`/dealer-enquiries/${id}`, e.ownAdmin.session);
    expect(detail.farmer).toMatchObject({ id: f.id, deleted: true });

    // Final status → a new enquiry is allowed; numbers grow.
    expect((await call('patch', `/dealer-enquiries/${id}/status`, { status: 'REJECTED' })).status).toBe(200);
    const next = await enquiry(twin);
    expect(Number(next.enquiryNo.slice(-4))).toBeGreaterThan(Number(row.enquiryNo.slice(-4)));
    const prev = await get<Data>(`/dealer-enquiries/${next.enquiryId}`);
    expect(prev.previous).toEqual([{ id, enquiryNo: row.enquiryNo, status: 'REJECTED', submittedAt: expect.any(String) }]);
    expect((await call('get', '/farmer/dealer-enquiry')).status).toBe(403);
  });

  it('status matrix, 409 messages, remarks-only, stale, history, audit; the farmer never sees remarks', async () => {
    const e = await env();
    const f = await farmerBy(e.ownAdmin.session, e.w.village.id);
    const { enquiryId: id } = await enquiry(f);
    const set = (body: Data, s?: Session) => call('patch', `/dealer-enquiries/${id}/status`, body, s);
    const admin = await superAdmin();

    const r1 = await set({ status: 'UNDER_REVIEW', remarks: 'Checking licences' });
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.data).toMatchObject({
      status: 'UNDER_REVIEW',
      adminRemarks: 'Checking licences',
      allowedStatuses: ['CONTACTED', 'APPROVED', 'REJECTED'],
    });
    const back = await set({ status: 'NEW' });
    expect(back.status).toBe(409);
    expect(back.body.error.message).toBe('An enquiry that is Under Review cannot be moved to New.');
    expect((await set({ status: 'CONTACTED' })).body.data.allowedStatuses).toEqual(['UNDER_REVIEW', 'APPROVED', 'REJECTED']);
    expect((await set({ status: 'UNDER_REVIEW' })).status).toBe(200);
    const stale = await set({ status: 'CONTACTED', expectedUpdatedAt: r1.body.data.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This enquiry was changed by someone else. Reload it and try again.');
    const approved = await set({ status: 'APPROVED', remarks: 'Welcome aboard' });
    expect(approved.body.data).toMatchObject({ status: 'APPROVED', allowedStatuses: [] });
    const final = await set({ status: 'REJECTED' });
    expect(final.status).toBe(409);
    expect(final.body.error.message).toBe('An enquiry that is Approved cannot be moved to Rejected.');
    expect((await set({ status: 'NOPE' })).status).toBe(422);
    expect((await set({ status: 'APPROVED', remarks: 'x'.repeat(501) })).status).toBe(422);

    // Remarks-only (allowed on a final enquiry) and nothing changed.
    const remarks = await set({ status: 'APPROVED', remarks: 'Agreement signed' });
    expect(remarks.body.data.adminRemarks).toBe('Agreement signed');
    expect((await set({ status: 'APPROVED' })).status).toBe(200);
    const audits = await prisma.auditLog.findMany({ where: { entityId: id }, orderBy: { createdAt: 'asc' } });
    expect(audits.map((a) => a.action)).toEqual([
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_REMARKS_UPDATED',
    ]);
    expect(audits[0]).toMatchObject({
      entityType: 'dealer_enquiry',
      oldValues: { status: 'NEW', adminRemarks: null },
      newValues: { status: 'UNDER_REVIEW', adminRemarks: 'Checking licences' },
    });

    const detail = await get<Data>(`/dealer-enquiries/${id}`);
    expect((detail.history as Data[]).map((h) => [h.fromStatus, h.toStatus, h.actorKind])).toEqual([
      [null, 'NEW', 'FARMER'],
      ['NEW', 'UNDER_REVIEW', 'ADMIN'],
      ['UNDER_REVIEW', 'CONTACTED', 'ADMIN'],
      ['CONTACTED', 'UNDER_REVIEW', 'ADMIN'],
      ['UNDER_REVIEW', 'APPROVED', 'ADMIN'],
    ]);
    expect(detail.history[0].actor).toBeNull();
    expect(detail.history[1]).toMatchObject({ remarks: 'Checking licences', actor: { id: admin.user.id } });
    expect(detail.statusChangedAt).not.toBe(detail.submittedAt);

    // The farmer sees the status timeline but never the remarks; no farmer notification.
    const form = await call('get', '/farmer/dealer-enquiry', undefined, f.session!);
    expect(form.body.data.currentEnquiry.statusHistory.map((h: Data) => h.status)).toEqual([
      'NEW',
      'UNDER_REVIEW',
      'CONTACTED',
      'UNDER_REVIEW',
      'APPROVED',
    ]);
    for (const text of ['Checking licences', 'Welcome aboard', 'Agreement signed', 'adminRemarks']) expect(form.text).not.toContain(text);
    expect(await prisma.notification.count({ where: { userId: f.userId!, type: { contains: 'DEALER' } } })).toBe(0);

    // Activity History: submitted + each admin status change (no remarks).
    const activity = await get<Data>(`/farmers/${f.id}/activity?limit=200`);
    const dealerEvents = (activity.events as Data[]).filter((x) => String(x.type).startsWith('DEALER_ENQUIRY'));
    expect(dealerEvents.map((x) => x.type).sort()).toEqual([
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_STATUS_CHANGED',
      'DEALER_ENQUIRY_SUBMITTED',
    ]);
    const approvedEvent = dealerEvents.find((x) => x.data.toStatus === 'APPROVED')!;
    expect(approvedEvent).toMatchObject({ title: `Dealer enquiry ${detail.enquiryNo}: Approved`, actor: { id: admin.user.id } });
    expect(dealerEvents.find((x) => x.type === 'DEALER_ENQUIRY_SUBMITTED')).toMatchObject({
      title: `Dealer enquiry ${detail.enquiryNo} submitted`,
      actor: { id: f.userId },
    });
    expect(JSON.stringify(activity)).not.toContain('Welcome aboard');

    // OWN: edit only farmers the caller created.
    const other = await farmer(e.w.village.id);
    const { enquiryId: otherId } = await enquiry(other);
    expect((await call('patch', `/dealer-enquiries/${otherId}/status`, { status: 'CONTACTED' }, e.ownAdmin.session)).status).toBe(404);
    expect((await call('get', `/dealer-enquiries/${otherId}`, undefined, e.ownAdmin.session)).status).toBe(404);
    const viewOnly = await createUser({ 'dealer_enquiries:view': 'ALL' });
    expect((await call('patch', `/dealer-enquiries/${otherId}/status`, { status: 'CONTACTED' }, viewOnly)).status).toBe(403);
    const missing = await call('get', '/dealer-enquiries/00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('Dealer enquiry not found.');
  });

  it('admin list filters, counts, OWN and export columns', async () => {
    const e = await env();
    const f = await farmerBy(e.ownAdmin.session, e.w.village.id);
    const g = await farmer(e.w.village2.id);
    const a = await enquiry(f);
    const r = await post(
      '/farmer/dealer-enquiry',
      { answers: ANSWERS.map((x, i) => (i === 3 ? { ...x, answer: 'WITHIN_50_KM' } : { ...x, answer: 'NO' })) },
      g.session!,
    );
    const b = r.body.data as { enquiryId: string; enquiryNo: string };
    await call('patch', `/dealer-enquiries/${b.enquiryId}/status`, { status: 'CONTACTED' });

    const ids = async (q: string, s?: Session) =>
      ((await get<Data[]>(`/dealer-enquiries?limit=100&locationId=${e.w.district.id}&${q}`, s)) as Data[]).map((x) => x.id);
    expect(await ids(`search=${a.enquiryNo}`)).toEqual([a.enquiryId]);
    expect(await ids(`search=${b.enquiryNo}&status=CONTACTED`)).toEqual([b.enquiryId]);
    expect(await ids(`search=${b.enquiryNo}&status=NEW,UNDER_REVIEW`)).toEqual([]);
    const both = `search=${encodeURIComponent('SCT-DLR')}`;
    expect(await ids(`${both}&existingSctUser=YES`)).toContain(a.enquiryId);
    expect(await ids(`${both}&existingSctUser=YES`)).not.toContain(b.enquiryId);
    expect(await ids(`${both}&farmerLicense=NO&krushisevaLicense=NO`)).toContain(b.enquiryId);
    expect(await ids(`${both}&nearestDistributor=WITHIN_50_KM`)).toContain(b.enquiryId);
    expect(await ids(`${both}&nearestDistributor=WITHIN_50_KM`)).not.toContain(a.enquiryId);
    expect((await call('get', '/dealer-enquiries?existingSctUser=MAYBE')).status).toBe(422);
    expect((await call('get', '/dealer-enquiries?from=2026-12-10&to=2026-12-01')).status).toBe(422);
    const sorted = await ids(`${both}&sortBy=statusChangedAt&sortOrder=desc`);
    expect(sorted.indexOf(b.enquiryId)).toBeLessThan(sorted.indexOf(a.enquiryId));

    const row = (await get<Data[]>(`/dealer-enquiries?search=${a.enquiryNo}`))[0]!;
    expect(row).toMatchObject({
      id: a.enquiryId,
      enquiryNo: a.enquiryNo,
      status: 'NEW',
      applicant: { name: f.name },
      district: { id: e.w.district.id },
      taluka: { id: e.w.taluka.id },
      village: { id: e.w.village.id },
      farmer: { id: f.id, code: f.code, deleted: false },
      answers: { existingSctUser: true, farmerLicense: false, krushisevaLicense: true, nearestDistributor: 'MORE_THAN_50_KM' },
      adminRemarks: null,
    });
    expect(row.applicant.mobile).toMatch(/^\d{10}$/);

    // OWN.
    const own = await ids(both, e.ownAdmin.session);
    expect(own).toContain(a.enquiryId);
    expect(own).not.toContain(b.enquiryId);
    const counts = await get<Data>('/dealer-enquiries/counts');
    expect(counts.total).toBe(counts.NEW + counts.UNDER_REVIEW + counts.CONTACTED + counts.APPROVED + counts.REJECTED);
    const none = await get<Data>('/dealer-enquiries/counts', await createUser({ 'dealer_enquiries:list': 'OWN' }));
    expect(none).toEqual({ NEW: 0, UNDER_REVIEW: 0, CONTACTED: 0, APPROVED: 0, REJECTED: 0, total: 0 });
    expect((await call('get', '/dealer-enquiries', undefined, await createUser({ 'farmers:list': 'ALL' }))).status).toBe(403);

    const csv = await call('get', `/dealer-enquiries/export?format=csv&search=${b.enquiryNo}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toMatch(/dealer-enquiries-\d{8}\.csv/);
    const lines = csv.text.replace(/^﻿/, '').trim().split(/\r?\n/);
    expect(lines[0]).toBe(
      'Enquiry ID,Submitted (IST),Status,Status changed (IST),Applicant,Mobile,Village,Taluka,District,Existing SCT user,Farmer License,KrushiSeva License,Nearest distributor,Farmer ID,Admin Remarks',
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('Contacted');
    expect(lines[1]).toContain('Within 50 km');
    expect(lines[1]).toContain(',No,No,No,');
    expect((await call('get', '/dealer-enquiries/export?format=xlsx')).headers['content-type']).toContain('spreadsheetml');
    expect(
      (await call('get', '/dealer-enquiries/export?format=csv', undefined, await createUser({ 'dealer_enquiries:list': 'ALL' }))).status,
    ).toBe(403);
  });
});

describe('Activity History: crop results', () => {
  it('CROP_RESULT_SUBMITTED / CROP_RESULT_DELETED with the farmer as actor', async () => {
    const e = await env();
    const f = await farmer(e.w.village.id);
    const r = await cropResult(f, { otherCropName: 'Onion' });
    expect((await call('delete', `/farmer/crop-results/${r.cropResultId}`, undefined, f.session!)).status).toBe(200);
    const activity = await get<Data>(`/farmers/${f.id}/activity?limit=200`);
    const submitted = (activity.events as Data[]).find((x) => x.type === 'CROP_RESULT_SUBMITTED');
    expect(submitted).toMatchObject({
      title: 'Crop result submitted: Onion',
      actor: { id: f.userId },
      data: { cropResultId: r.cropResultId, photoCount: 1 },
    });
    expect((activity.events as Data[]).find((x) => x.type === 'CROP_RESULT_DELETED')).toMatchObject({
      title: 'Crop result deleted by the farmer',
      actor: { id: f.userId },
    });
  });
});
