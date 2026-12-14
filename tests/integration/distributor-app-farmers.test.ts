import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, P, prisma, uid, type Session } from '../helpers/api';
import { call, day, mobile, ok } from '../helpers/meetings';
import { distributor, fieldWorld, notes, officer, type FieldWorld, type TestDistributor } from '../helpers/tasks';

/**
 * Distributor app: dashboard (D3.1) and Farmer Management D4.1–D4.4 (own farmers, New badge, manual farmer with
 * duplicate check, officer mapping, idempotency). ONE tier for the whole file (+ one tier that cannot add farmers).
 */
let w: FieldWorld;
let unitId: string;
let cropId: string;
let otherVillageId: string;
beforeAll(async () => {
  w = await fieldWorld();
  await prisma.tier.update({ where: { id: w.tier.id }, data: { canAddFarmers: true, canSellToFarmers: true, seniorVisit: 'BOTH' } });
  unitId = (await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', isActive: true } })).id;
  cropId = (await prisma.crop.create({ data: { name: `TCrop ${uid()}`, translations: { mr: 'कांदा' } } })).id;
  // A village in the second District (outside distributors covering only the first).
  const taluka = await ok('/locations', { parentId: w.district2.id, level: 'TALUKA', name: `TTalukaB ${w.s}` });
  otherVillageId = (await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `TVillageB ${w.s}` })).id;
});

// Retire this file's tiers so they do not pile up in the shared test DB (products' price columns cap at 50).
afterAll(async () => {
  const own = w ? [{ id: w.tier.id as string }] : [];
  await prisma.tier.updateMany({ where: { OR: [...own, { code: { startsWith: 'TN_' } }] }, data: { isActive: false } });
});

/** An ACTIVE, approved distributor with an app login. */
async function dist(opts: Parameters<typeof distributor>[1] = {}) {
  const d = await distributor(w, opts);
  await prisma.distributorProfile.update({ where: { id: d.id }, data: { verificationStatus: 'APPROVED' } });
  return d;
}

const as = (s: Session) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(s.token)),
  post: (path: string, body: unknown = {}, key?: string) => {
    const r = api().post(`${P}${path}`).set(bearer(s.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
  },
});

/** A farmer created by the Super Admin in the world's village, linked to `d` (or unassigned). */
async function adminFarmer(d: TestDistributor | null) {
  return ok('/farmers', {
    firstName: 'Sita',
    lastName: `F${uid()}`,
    mobile: mobile(),
    villageId: w.village.id,
    ...(d ? { distributorId: d.id } : {}),
  });
}

const body = (extra: Record<string, unknown> = {}) => ({
  farmerName: 'Dnyaneshwar  Gaikwad',
  mobile: mobile(),
  villageId: w.village.id,
  address: 'Near Zilla Parishad school',
  farmLocation: { latitude: 18.5834, longitude: 73.9752, address: 'Wagholi, Haveli, Pune' },
  farmName: 'Mala Shet',
  landArea: 3,
  landUnitId: unitId,
  cropIds: [cropId],
  ...extra,
});

describe('Distributor app: profile gate', () => {
  it('dashboard and farmer APIs need an approved profile', async () => {
    const d = await distributor(w);
    for (const r of [
      await as(d.session!).get('/distributor/dashboard'),
      await as(d.session!).post('/distributor/farmers/check-mobile', { mobile: mobile() }),
      await as(d.session!).get(`/distributor/farmers/${randomUUID()}`),
      await as(d.session!).post('/distributor/farmers', body()),
    ]) {
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe('PROFILE_NOT_APPROVED');
    }
  });
});

describe('Distributor app: check farmer mobile (D4.3)', () => {
  it('NOT_FOUND / LINKED_TO_YOU / LINKED_TO_OTHER without details; 422 for a bad mobile', async () => {
    const d = await dist();
    const other = await dist();
    const mine = await adminFarmer(d);
    const theirs = await adminFarmer(other);
    const nobody = await adminFarmer(null);
    const check = (m: unknown) => as(d.session!).post('/distributor/farmers/check-mobile', { mobile: m });

    expect((await check(mobile())).body.data).toEqual({ result: 'NOT_FOUND' });
    expect((await check(`+91${mine.mobile}`)).body.data).toEqual({ result: 'LINKED_TO_YOU', farmerId: mine.id });
    for (const m of [theirs.mobile, nobody.mobile]) {
      const r = await check(m);
      expect(r.status).toBe(200);
      expect(r.body.data).toEqual({
        result: 'LINKED_TO_OTHER',
        message: 'This mobile number is already registered with SCT Vedic and linked to another Distributor. You cannot add this farmer.',
      });
    }
    const bad = await check('12345');
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0].field).toBe('body.mobile');
  });
});

describe('Distributor app: add manual farmer (D4.4)', () => {
  it('creates a manual farmer linked to me with my mapped officer; repeat → alreadyLinked; others → 409', async () => {
    const o = await officer([w.district.id]);
    const d = await dist({ officerId: o.id });
    const b = body();
    const r = await as(d.session!).post('/distributor/farmers', b);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.data).toEqual({ farmerId: expect.any(String), farmerCode: expect.stringMatching(/^FRM-/), source: 'MANUAL' });
    const id = r.body.data.farmerId as string;

    const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id } });
    expect(f).toMatchObject({
      firstName: 'Dnyaneshwar',
      lastName: 'Gaikwad',
      mobile: b.mobile,
      villageId: w.village.id,
      distributorId: d.id,
      officerId: o.id,
      source: 'MANUAL',
      farmName: 'Mala Shet',
      landUnitId: unitId,
      cropIds: [cropId],
      addedByDistributorId: d.id,
      address: 'Near Zilla Parishad school',
      farmAddress: 'Wagholi, Haveli, Pune',
    });
    expect(Number(f.landArea)).toBe(3);
    expect(Number(f.farmLatitude)).toBeCloseTo(18.5834, 6);
    const hist = await prisma.farmerAssignment.findMany({ where: { farmerId: id }, orderBy: { kind: 'asc' } });
    expect(hist.map((h) => [h.kind, h.toId, h.source])).toEqual(
      expect.arrayContaining([
        ['DISTRIBUTOR', d.id, 'CREATE'],
        ['OFFICER', o.id, 'CREATE'],
      ]),
    );
    const [n] = await notes(o.userId!, 'NEW_FARMER_OFFICER');
    expect(n!.deepLink).toEqual({ screen: 'FARMER_DETAILS', params: { farmerId: id } });
    expect(await notes(d.userId!, 'NEW_FARMER_DISTRIBUTOR')).toEqual([]);
    expect(await prisma.auditLog.count({ where: { entityType: 'farmer', entityId: id, action: 'FARMER_CREATED' } })).toBe(1);

    // Added by me: not New for me.
    const list = await as(d.session!).get('/distributor/farmers?source=MANUAL');
    expect(list.body.data).toEqual([
      {
        farmerId: id,
        farmerCode: f.code,
        name: 'Dnyaneshwar Gaikwad',
        mobile: b.mobile,
        village: w.village.name,
        landArea: 3,
        landUnit: expect.any(String),
        crops: [expect.stringMatching(/^TCrop /)],
        source: 'MANUAL',
        isNew: false,
      },
    ]);

    const again = await as(d.session!).post('/distributor/farmers', { ...b, farmerName: 'Someone Else' });
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ farmerId: id, alreadyLinked: true });

    const other = await dist();
    const taken = await as(other.session!).post('/distributor/farmers', b);
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe('LINKED_TO_OTHER');
    expect(JSON.stringify(taken.body)).not.toContain(id);
  });

  it('officer not mapped or not covering the village → no officer; Idempotency-Key replay and 409 for another body', async () => {
    const far = await officer([w.district2.id]);
    const d = await dist({ officerId: far.id });
    const key = randomUUID();
    const b = body({ landArea: null, landUnitId: null, cropIds: [], farmName: null });
    const r = await as(d.session!).post('/distributor/farmers', b, key);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const replay = await as(d.session!).post('/distributor/farmers', b, key);
    expect(replay.status).toBe(201);
    expect(replay.body.data).toEqual(r.body.data);
    const changed = await as(d.session!).post('/distributor/farmers', { ...b, mobile: mobile() }, key);
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const f = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: r.body.data.farmerId } });
    expect(f.officerId).toBeNull();
    expect(f.landArea).toBeNull();
    expect(await notes(far.userId!, 'NEW_FARMER_OFFICER')).toEqual([]);
  });

  it('validation (422), village outside my area, own mobile, and a role that cannot add farmers (403)', async () => {
    const d = await dist();
    const post = (b: unknown) => as(d.session!).post('/distributor/farmers', b);
    const fields = async (b: unknown) => {
      const r = await post(b);
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      return (r.body.error.details as { field: string; message: string }[]).map((x) => [x.field, x.message]);
    };
    expect(await fields(body({ farmerName: 'Ram 2' }))).toEqual([['body.farmerName', 'Enter the farmer’s full name (letters only).']]);
    expect(await fields(body({ landUnitId: null }))).toEqual([['body.landUnitId', 'Select a land area unit.']]);
    expect(await fields(body({ farmLocation: undefined }))).toEqual([['body.farmLocation', 'Please select the farm location on the map.']]);
    expect(await fields(body({ landArea: 0 }))).toEqual([['body.landArea', 'Enter a land area greater than 0.']]);
    expect(await fields(body({ villageId: otherVillageId }))).toEqual([['body.villageId', 'This village is outside your assigned area.']]);
    expect(await fields(body({ villageId: w.taluka.id }))).toEqual([['body.villageId', 'Choose a village from the list']]);
    expect(await fields(body({ landUnitId: cropId }))).toEqual([['body.landUnitId', 'Select a land area unit.']]);
    expect(await fields(body({ cropIds: [randomUUID()] }))).toEqual([
      ['body.cropIds.0', 'This crop is not available. Choose crops from the list.'],
    ]);
    expect(await fields(body({ extra: 1 }))).toHaveLength(1);
    const own = await prisma.distributorProfile.findUniqueOrThrow({ where: { id: d.id }, select: { mobile: true } });
    expect(await fields(body({ mobile: own.mobile }))).toEqual([['body.mobile', 'You cannot add yourself as a farmer.']]);

    const noFarmers = await ok('/tiers', { code: `TN_${uid().toUpperCase()}`, name: `TNoFarm ${uid()}`, areaLevel: 'DISTRICT' });
    const dsc = await dist();
    await prisma.distributorProfile.update({ where: { id: dsc.id }, data: { tierId: noFarmers.id } });
    const forbidden = await as(dsc.session!).post('/distributor/farmers', body());
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');
    const dash = await as(dsc.session!).get('/distributor/dashboard');
    // Cannot add or sell to farmers; may order from the Company (tier default); no parent.
    expect(dash.body.data.quickActions).toEqual(['PLACE_ORDER', 'MY_NETWORK', 'RAISE_QUERY']);
  });
});

describe('Distributor app: farmer details (D4.2) and the New badge', () => {
  it('own farmer only; no private fields; purchase + visit history; opening clears New', async () => {
    const d = await dist();
    const f = await adminFarmer(d);
    await call('put', `/farmers/${f.id}`, { farmLatitude: 18.5679, farmLongitude: 73.9143, dateOfBirth: '1980-01-01' });

    const before = await as(d.session!).get('/distributor/farmers?isNew=true');
    expect(before.body.data.map((x: { farmerId: string }) => x.farmerId)).toEqual([f.id]);
    expect((await as(d.session!).get('/distributor/dashboard')).body.data.cards.myFarmers).toEqual({ total: 1, new: 1 });

    const sale = await prisma.farmerSale.create({
      data: {
        saleNo: `FS-${uid()}`,
        distributorId: d.id,
        sellerTierId: w.tier.id,
        farmerId: f.id,
        farmerVillageId: w.village.id,
        areaResult: 'WITHIN_AREA',
        totalAmount: 1500,
        parties: {},
      },
    });
    const inv = await prisma.invoice.create({
      data: {
        type: 'FSI',
        billNo: `FSI/T/${uid()}`,
        fy: '2026-27',
        seq: Math.floor(Math.random() * 1e9),
        saleId: sale.id,
        document: {},
        totalAmount: 1500,
        sellerType: 'DISTRIBUTOR',
        sellerId: d.id,
        farmerId: f.id,
      },
    });
    const purpose = await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_purpose_distributor', isActive: true } });
    const visit = await prisma.distributorFarmVisit.create({
      data: {
        distributorId: d.id,
        farmerId: f.id,
        purposeId: purpose.id,
        photos: [],
        latitude: 18.5679,
        longitude: 73.9143,
        accuracyM: 10,
        locationFlag: 'OK',
        mismatchThresholdM: 500,
      },
    });
    const request = await prisma.farmVisitRequest.create({
      data: { farmerId: f.id, distributorId: d.id, visitDate: new Date(`${day(3)}T00:00:00Z`) },
    });

    const r = await as(d.session!).get(`/distributor/farmers/${f.id}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toEqual({
      farmerId: f.id,
      farmerCode: f.code,
      name: `Sita ${f.lastName}`,
      mobile: f.mobile,
      source: 'MANUAL',
      village: w.village.name,
      block: w.taluka.name,
      district: w.district.name,
      farmName: null,
      landArea: null,
      landUnit: null,
      crops: [],
      farmLocation: { latitude: 18.5679, longitude: 73.9143 },
      purchaseHistory: [
        { saleId: sale.id, invoiceId: inv.id, billNo: inv.billNo, saleDateTime: sale.confirmedAt.toISOString(), totalAmount: 1500 },
      ],
      visitHistory: [
        { kind: 'FARMER_REQUEST', requestId: request.id, scheduledDate: day(3), status: 'SCHEDULED' },
        { kind: 'FARM_VISIT', visitId: visit.id, visitedAt: visit.visitedAt.toISOString(), purpose: purpose.name },
      ],
    });
    expect(JSON.stringify(r.body)).not.toContain('1980-01-01');

    const after = await as(d.session!).get('/distributor/farmers?isNew=true');
    expect(after.body.data).toEqual([]);
    expect((await as(d.session!).get('/distributor/farmers?isNew=false')).body.data[0]).toMatchObject({ farmerId: f.id, isNew: false });
    expect((await as(d.session!).get('/distributor/dashboard')).body.data.cards.myFarmers).toEqual({ total: 1, new: 0 });
    // Seen is not an edit: the admin's updatedAt is unchanged by opening the farmer.
    const row = await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } });
    await as(d.session!).get(`/distributor/farmers/${f.id}`);
    expect((await prisma.farmerProfile.findUniqueOrThrow({ where: { id: f.id } })).updatedAt).toEqual(row.updatedAt);

    // Translated crop names (Accept-Language) for D4.4 crops.
    const manual = await as(d.session!).post('/distributor/farmers', body());
    const mr = await api()
      .get(`${P}/distributor/farmers/${manual.body.data.farmerId}`)
      .set(bearer(d.session!.token))
      .set('Accept-Language', 'mr');
    expect(mr.body.data).toMatchObject({ crops: ['कांदा'], landArea: 3, farmName: 'Mala Shet' });
  });

  it('another distributor’s farmer → 404; a farmer moved away from me → 403 NOT_ASSIGNED; villageId / source filters', async () => {
    const d = await dist();
    const other = await dist();
    const theirs = await adminFarmer(other);
    const nf = await as(d.session!).get(`/distributor/farmers/${theirs.id}`);
    expect(nf.status).toBe(404);
    expect((await as(d.session!).get(`/distributor/farmers/${randomUUID()}`)).status).toBe(404);

    const moved = await adminFarmer(d);
    expect((await call('post', `/farmers/${moved.id}/reassign`, { distributorId: other.id, reason: 'Farmer asked' })).status).toBe(200);
    const gone = await as(d.session!).get(`/distributor/farmers/${moved.id}`);
    expect(gone.status).toBe(403);
    expect(gone.body.error).toMatchObject({ code: 'NOT_ASSIGNED', message: 'This record is no longer assigned to you.' });
    // The new Distributor sees it as New.
    const theirsNew = await as(other.session!).get('/distributor/farmers?isNew=true');
    expect(theirsNew.body.data.map((x: { farmerId: string }) => x.farmerId).sort()).toEqual([moved.id, theirs.id].sort());

    const mine = await adminFarmer(d);
    expect((await as(d.session!).get(`/distributor/farmers?villageId=${w.village.id}`)).body.data).toHaveLength(1);
    expect((await as(d.session!).get(`/distributor/farmers?villageId=${otherVillageId}`)).body.data).toEqual([]);
    expect((await as(d.session!).get('/distributor/farmers?source=APP')).body.data).toEqual([]);
    expect((await as(d.session!).get('/distributor/farmers?source=MANUAL')).body.data[0].farmerId).toBe(mine.id);
    expect((await as(d.session!).get('/distributor/farmers?source=X')).status).toBe(422);
  });
});

describe('Distributor app: dashboard (D3.1)', () => {
  it('own counts for the month, learning / birthday banners and role-based quick actions', async () => {
    const parent = await dist();
    const d = await dist();
    await prisma.distributorProfile.update({
      where: { id: d.id },
      data: { parentId: parent.id, dateOfBirth: new Date(`1990-${day(0).slice(5)}T00:00:00Z`) },
    });
    const purpose = await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_request_purpose', isActive: true } });
    await prisma.seniorVisitRequest.create({
      data: {
        requesterId: d.id,
        recipientId: parent.id,
        purposeId: purpose.id,
        preferredDate: new Date(`${day(1)}T00:00:00Z`),
        villageId: w.village.id,
        description: 'Please visit the demo plot.',
      },
    });
    const f = await adminFarmer(d);
    await prisma.farmerSale.create({
      data: {
        saleNo: `FS-${uid()}`,
        distributorId: d.id,
        sellerTierId: w.tier.id,
        farmerId: f.id,
        farmerVillageId: w.village.id,
        areaResult: 'WITHIN_AREA',
        totalAmount: 1200.5,
        parties: {},
      },
    });

    const unread = await prisma.notification.count({ where: { userId: d.userId!, readAt: null } });
    expect(unread).toBeGreaterThan(0); // NEW_FARMER_DISTRIBUTOR for the admin-created farmer
    const r = await as(d.session!).get('/distributor/dashboard');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const data = r.body.data;
    expect(data.header).toEqual({
      firmName: d.businessName,
      name: 'Sunil More',
      role: w.tier.name,
      photoUrl: null,
      unreadNotifications: unread,
    });
    expect(data.cards).toMatchObject({
      ordersPlaced: 0,
      ordersReceivedPending: 0,
      farmerSalesThisMonth: { count: 1, amount: 1200.5 },
      myFarmers: { total: 1, new: 1 },
      todayTasks: { pending: 0, overdue: 0 },
      visitRequestsPending: 0,
      upcomingMeetings: 0,
      nextMeeting: null,
    });
    expect(data.cards.pendingLearning).toEqual({ videos: expect.any(Number), articles: expect.any(Number) });
    expect(data.banners).toEqual({
      pendingLearning: data.cards.pendingLearning.videos + data.cards.pendingLearning.articles > 0,
      birthday: true,
    });
    expect(data.quickActions).toEqual([
      'FARMER_SALE',
      'PLACE_ORDER',
      'ADD_FARMER',
      'RECORD_FARM_VISIT',
      'RAISE_VISIT_REQUEST',
      'MY_NETWORK',
      'RAISE_QUERY',
    ]);
    expect(Date.parse(data.lastUpdatedAt)).toBeGreaterThan(Date.now() - 60_000);

    const p = (await as(parent.session!).get('/distributor/dashboard')).body.data;
    expect(p.cards).toMatchObject({
      visitRequestsPending: 1,
      myFarmers: { total: 0, new: 0 },
      farmerSalesThisMonth: { count: 0, amount: 0 },
    });
    expect(p.banners.birthday).toBe(false);
    expect(p.quickActions).not.toContain('RAISE_VISIT_REQUEST');
  });
});
