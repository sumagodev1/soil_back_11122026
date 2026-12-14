import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, uid, type Session } from '../helpers/api';
import { call, day, get, mobile, ok } from '../helpers/meetings';
import { adminUser, at, distributor, fieldWorld, livePhoto, notes, upload, type FieldWorld, type TestDistributor } from '../helpers/tasks';
import { markFarmerVisitsNotCompleted } from '../../src/modules/field-work/field-ops.jobs';

/**
 * Step 18b: farmer visit requests (Farmer app F11), distributor farm visits (D11), visit requests to seniors (D12),
 * the Admin Panel views (DA24, §6.6) and the farmer record's Visits tab. ONE tier for the whole file.
 */
let w: FieldWorld;
let purposeId: string;
let requestPurposeId: string;
beforeAll(async () => {
  w = await fieldWorld();
  await prisma.tier.update({ where: { id: w.tier.id }, data: { seniorVisit: 'BOTH', canAddFarmers: true } });
  purposeId = (await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_purpose_distributor', isActive: true } })).id;
  requestPurposeId = (await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_request_purpose', isActive: true } })).id;
});

const PIN = { farmLatitude: 18.5679, farmLongitude: 73.9143 };

/** An ACTIVE, approved distributor with an app login. */
async function dist(opts: Parameters<typeof distributor>[1] = {}) {
  const d = await distributor(w, opts);
  await prisma.distributorProfile.update({ where: { id: d.id }, data: { verificationStatus: 'APPROVED' } });
  return d;
}

type AppFarmer = { id: string; code: string; userId: string; session: Session };
/** A farmer in the world's village, served by `d`, with a farm pin unless `pin: false`, and an app login. */
async function farmerOf(d: TestDistributor | null, opts: { pin?: boolean } = {}): Promise<AppFarmer> {
  const f = await ok('/farmers', {
    firstName: 'Sita',
    lastName: `F${uid()}`,
    mobile: mobile(),
    villageId: w.village.id,
    ...(d ? { distributorId: d.id } : {}),
    ...(opts.pin === false ? {} : PIN),
  });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  return { id: f.id, code: f.code as string, userId, session };
}

const as = (s: Session) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(s.token)),
  post: (path: string, body: unknown = {}, key?: string) => {
    const r = api().post(`${P}${path}`).set(bearer(s.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
  },
});

async function visitBody(d: TestDistributor, farmerId: string, extra: Record<string, unknown> = {}, photo: Record<string, unknown> = {}) {
  return {
    farmerId,
    purposeId,
    remarks: 'Crop is healthy.',
    photos: [livePhoto(await upload('FARM_VISIT_PHOTO', d.session!), photo)],
    ...extra,
  };
}

describe('Farmer app: schedule a free farm visit (F11)', () => {
  it('schedules one visit at a time within the window; idempotent; the distributor is told', async () => {
    const d = await dist();
    const f = await farmerOf(d);
    const key = randomUUID();
    const r = await as(f.session).post('/farmer/visits', { visitDate: day(1), note: 'Check the onion crop.' }, key);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toContain('This visit is completely free of cost.');
    expect(r.body.data).toMatchObject({ status: 'SCHEDULED', visitDate: day(1) });
    const again = await as(f.session).post('/farmer/visits', { visitDate: day(1), note: 'Check the onion crop.' }, key);
    expect(again.body.data.visitId).toBe(r.body.data.visitId);
    const changed = await as(f.session).post('/farmer/visits', { visitDate: day(2) }, key);
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const second = await as(f.session).post('/farmer/visits', { visitDate: day(3) });
    expect(second.status).toBe(409);
    expect(second.body.error.message).toBe('You already have a scheduled visit. Cancel it to schedule a new one.');
    const [n] = await notes(d.userId!, 'FARMER_VISIT_REQUEST');
    expect(n!.deepLink).toEqual({ screen: 'FARMER_REQUEST_DETAILS', params: { requestId: r.body.data.visitId } });

    for (const visitDate of [day(-1), day(31)]) {
      const bad = await as(f.session).post('/farmer/visits', { visitDate });
      expect(bad.status).toBe(422);
      expect(bad.body.error.details[0]).toEqual({ field: 'body.visitDate', message: 'Choose a date from today up to 30 days ahead.' });
    }
    const upcoming = await as(f.session).get('/farmer/visits?tab=UPCOMING');
    expect(upcoming.body.data.map((v: { visitId: string }) => v.visitId)).toEqual([r.body.data.visitId]);
    expect((await as(f.session).get('/farmer/visits?tab=NEXT')).status).toBe(422);

    const lonely = await farmerOf(null);
    const none = await as(lonely.session).post('/farmer/visits', { visitDate: day(1) });
    expect(none.status).toBe(409);
    expect(none.body.error.message).toBe('No Distributor is assigned yet. Please contact SCT Support.');
  });

  it('cancel before the visit date only; Visit Done on or after it, once', async () => {
    const d = await dist();
    const f = await farmerOf(d);
    const tomorrow = (await as(f.session).post('/farmer/visits', { visitDate: day(1) })).body.data.visitId as string;
    const cancel = await as(f.session).post(`/farmer/visits/${tomorrow}/cancel`, { reason: 'Travelling' });
    expect(cancel.status).toBe(200);
    expect(cancel.body.data).toEqual({ visitId: tomorrow, status: 'CANCELLED' });
    expect((await notes(d.userId!, 'FARMER_VISIT_CANCELLED')).length).toBe(1);
    expect((await as(f.session).post(`/farmer/visits/${tomorrow}/cancel`, {})).status).toBe(409);

    const today = (await as(f.session).post('/farmer/visits', { visitDate: day(0) })).body.data.visitId as string;
    const late = await as(f.session).post(`/farmer/visits/${today}/cancel`, {});
    expect(late.status).toBe(409);
    expect(late.body.error.message).toBe('This visit can no longer be cancelled.');
    const photo = await upload('VISIT_DONE_PHOTO', f.session);
    const done = await as(f.session).post(`/farmer/visits/${today}/done`, { photoFileKeys: [photo], remark: 'Thank you' });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.data.status).toBe('VISIT_DONE');
    const twice = await as(f.session).post(`/farmer/visits/${today}/done`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('Visit Done is already recorded.');
    const detail = (await as(f.session).get(`/farmer/visits/${today}`)).body.data;
    expect(detail.farmerDone).toMatchObject({ remark: 'Thank you' });
    expect(detail.farmerDone.photos[0].fileKey).toBe(photo);

    const future = (await as(f.session).post('/farmer/visits', { visitDate: day(2) })).body.data.visitId as string;
    const early = await as(f.session).post(`/farmer/visits/${future}/done`, {});
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('You can mark the visit done on or after the visit date.');
    const other = await farmerOf(d);
    expect((await as(other.session).get(`/farmer/visits/${future}`)).status).toBe(404);
  });
});

describe('Distributor app: farm visits (D11)', () => {
  it('records a visit that completes the request; the farmer is told; idempotent; then 409', async () => {
    const d = await dist();
    const f = await farmerOf(d);
    const requestId = (await as(f.session).post('/farmer/visits', { visitDate: day(0) })).body.data.visitId as string;
    const list = await as(d.session!).get('/distributor/farmer-requests');
    expect(list.body.data.map((r: { requestId: string }) => r.requestId)).toContain(requestId);
    const body = await visitBody(d, f.id, { farmerRequestId: requestId });
    const key = randomUUID();
    const r = await as(d.session!).post('/distributor/farm-visits', body, key);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Visit saved');
    expect(r.body.data).toMatchObject({ distanceFromFarmM: 0, locationFlag: 'OK', farmerRequestStatus: 'VISIT_DONE' });
    expect((await as(d.session!).post('/distributor/farm-visits', body, key)).body.data.visitId).toBe(r.body.data.visitId);
    const [n] = await notes(f.userId, 'FARM_VISIT_DONE');
    expect(n!.deepLink).toEqual({ screen: 'FARM_VISIT_DETAILS', params: { visitId: requestId } });
    const again = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id, { farmerRequestId: requestId }));
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This visit request is already completed.');
    const req = await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(req).toMatchObject({ status: 'VISIT_DONE', distributorVisitId: r.body.data.visitId });

    const detail = await as(d.session!).get(`/distributor/farm-visits/${r.body.data.visitId}`);
    expect(detail.body.data.photos[0].url).toContain('/files/');
    const mine = await as(d.session!).get('/distributor/farm-visits');
    expect(mine.body.data[0].visitId).toBe(r.body.data.visitId);

    const future = (await as(f.session).post('/farmer/visits', { visitDate: day(1) })).body.data.visitId as string;
    const early = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id, { farmerRequestId: future }));
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('You can complete this request on or after the visit date.');
    const other = await farmerOf(d);
    const wrong = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, other.id, { farmerRequestId: future }));
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.details).toEqual([{ field: 'body.farmerRequestId', message: 'This request is for another farmer.' }]);
  });

  it('validation, flags, and the mismatch alert to admins who can list AND view (OWN: the distributor creator)', async () => {
    const allAdmin = await adminUser({ 'farm_visits:list': 'ALL', 'farm_visits:view': 'ALL' });
    const ownCreator = await adminUser({ 'farm_visits:list': 'OWN', 'farm_visits:view': 'OWN' });
    const ownOther = await adminUser({ 'farm_visits:list': 'OWN', 'farm_visits:view': 'OWN' });
    const listOnly = await adminUser({ 'farm_visits:list': 'ALL' });
    const d = await dist();
    await prisma.distributorProfile.update({ where: { id: d.id }, data: { createdById: ownCreator.userId } });
    const f = await farmerOf(d);
    const far = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id, {}, { latitude: 18.6 }));
    expect(far.status).toBe(201);
    expect(far.body.data.locationFlag).toBe('LOCATION_MISMATCH');
    expect(far.body.data.distanceFromFarmM).toBeGreaterThan(3000);
    for (const [u, n] of [
      [allAdmin, 1],
      [ownCreator, 1],
      [ownOther, 0],
      [listOnly, 0],
    ] as const)
      expect((await notes(u.userId, 'FARM_VISIT_LOCATION_MISMATCH_ADMIN')).length).toBe(n);

    const noPin = await farmerOf(d, { pin: false });
    const na = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, noPin.id));
    expect(na.body.data).toMatchObject({ locationFlag: 'NOT_APPLICABLE', distanceFromFarmM: null });

    const bad = await as(d.session!).post('/distributor/farm-visits', { ...(await visitBody(d, f.id)), purposeId: randomUUID() });
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([{ field: 'body.purposeId', message: 'Choose a visit purpose.' }]);
    const noPhotos = await as(d.session!).post('/distributor/farm-visits', { ...(await visitBody(d, f.id)), photos: [] });
    expect(noPhotos.body.error.details[0]).toEqual({ field: 'body.photos', message: 'Take 1 to 3 photos.' });
    const badTask = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id, { taskId: randomUUID() }));
    expect(badTask.body.error.details).toEqual([{ field: 'body.taskId', message: 'Choose one of your open tasks.' }]);

    const d2 = await dist();
    const notMine = await as(d2.session!).post('/distributor/farm-visits', await visitBody(d2, f.id));
    expect(notMine.status).toBe(403);
    expect(notMine.body.error).toMatchObject({ code: 'NOT_ASSIGNED', message: 'This record is no longer assigned to you.' });
    const unapproved = await distributor(w);
    expect((await as(unapproved.session!).get('/distributor/farm-visits')).status).toBe(403);
  });

  it('a Distributor change cancels the scheduled request (C5) and hides the farmer from the old distributor', async () => {
    const d1 = await dist();
    const d2 = await dist();
    const f = await farmerOf(d1);
    const visit = (await as(d1.session!).post('/distributor/farm-visits', await visitBody(d1, f.id))).body.data.visitId as string;
    const requestId = (await as(f.session).post('/farmer/visits', { visitDate: day(2) })).body.data.visitId as string;
    const moved = await call('post', `/farmers/${f.id}/reassign`, { distributorId: d2.id, reason: 'Moved to the new dealer.' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const req = await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: requestId } });
    expect(req).toMatchObject({ status: 'CANCELLED', cancelSource: 'DISTRIBUTOR_CHANGE' });
    const [fn] = await notes(f.userId, 'FARM_VISIT_CANCELLED_DISTRIBUTOR_CHANGE');
    expect(fn!.deepLink).toEqual({ screen: 'FARM_VISIT_DETAILS', params: { visitId: requestId } });
    expect((await notes(d1.userId!, 'FARMER_VISIT_CANCELLED')).length).toBe(1);

    // Own visit history stays (D11.2 is own-only); the request is no longer the old distributor's.
    expect((await as(d1.session!).get(`/distributor/farm-visits/${visit}`)).status).toBe(200);
    const hidden = await as(d1.session!).get(`/distributor/farmer-requests/${requestId}`);
    expect(hidden.status).toBe(403);
    expect(hidden.body.error).toMatchObject({ code: 'NOT_ASSIGNED', message: 'This farm visit request is no longer assigned to you.' });
    expect((await as(d1.session!).get('/distributor/farmer-requests')).body.data).toEqual([]);
    const record = await as(d1.session!).post('/distributor/farm-visits', await visitBody(d1, f.id, { farmerRequestId: requestId }));
    expect(record.status).toBe(403);
    expect(record.body.error.message).toBe('This farm visit request is no longer assigned to you.');
    // The farmer can now schedule with the new distributor.
    expect((await as(f.session).post('/farmer/visits', { visitDate: day(1) })).status).toBe(201);
  });

  it('a task report links one own farm visit made after the copy was created (D10.3)', async () => {
    const d = await dist();
    const other = await dist();
    const f = await farmerOf(d);
    const task = (extra: Record<string, unknown> = {}) =>
      ok<{ taskId: string }>('/distributor-tasks', {
        title: 'Visit village farmers',
        taskTypeId: w.taskType.id,
        instructions: 'Meet the farmers and note their feedback.',
        villageId: null,
        dueAt: at(24 * 60),
        photoRequired: false,
        audience: { mode: 'SELECTED', distributorIds: [d.id] },
        ...extra,
      });
    const copyOf = async (batchId: string) =>
      (await prisma.distributorTask.findUniqueOrThrow({ where: { batchId_distributorId: { batchId, distributorId: d.id } } })).id;
    const before = (await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id))).body.data.visitId as string;
    await prisma.distributorFarmVisit.update({ where: { id: before }, data: { visitedAt: new Date(Date.now() - 3_600_000) } });
    const c1 = await copyOf((await task()).taskId);
    const c2 = await copyOf((await task()).taskId);
    const v = (await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id, { taskId: c1 }))).body.data.visitId as string;
    const linkable = await as(d.session!).get(`/distributor/farm-visits/linkable?taskId=${c1}`);
    expect(linkable.body.data.map((x: { visitId: string }) => x.visitId)).toEqual([v]);
    const report = (farmVisitId: string) => ({ completionRemarks: 'Met the farmers as planned.', photo: null, farmVisitId });
    const MESSAGE = 'Choose one of your farm visits for this task.';
    const old = await as(d.session!).post(`/distributor/tasks/${c1}/report`, report(before));
    expect(old.body.error.details).toEqual([{ field: 'body.farmVisitId', message: MESSAGE }]);
    const foreign = (await as(other.session!).post('/distributor/farm-visits', await visitBody(other, (await farmerOf(other)).id))).body
      .data.visitId as string;
    expect((await as(d.session!).post(`/distributor/tasks/${c1}/report`, report(foreign))).status).toBe(422);
    const ok1 = await as(d.session!).post(`/distributor/tasks/${c1}/report`, report(v));
    expect(ok1.status, JSON.stringify(ok1.body)).toBe(200);
    expect((await prisma.distributorTaskReport.findFirstOrThrow({ where: { taskId: c1 } })).farmVisitId).toBe(v);
    const reused = await as(d.session!).post(`/distributor/tasks/${c2}/report`, report(v));
    expect(reused.body.error.details).toEqual([{ field: 'body.farmVisitId', message: MESSAGE }]);
    expect((await as(d.session!).get(`/distributor/farm-visits/linkable?taskId=${c2}`)).body.data).toEqual([]);
  });

  it('job: SCHEDULED past the grace days → NOT_COMPLETED; the farmer can still mark it done', async () => {
    const d = await dist();
    const [f1, f2] = [await farmerOf(d), await farmerOf(d)];
    const old = await prisma.farmVisitRequest.create({
      data: { farmerId: f1.id, distributorId: d.id, visitDate: new Date(`${day(-4)}T00:00:00Z`) },
    });
    const recent = await prisma.farmVisitRequest.create({
      data: { farmerId: f2.id, distributorId: d.id, visitDate: new Date(`${day(-3)}T00:00:00Z`) },
    });
    await markFarmerVisitsNotCompleted(new Date());
    expect((await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: old.id } })).status).toBe('NOT_COMPLETED');
    expect((await prisma.farmVisitRequest.findUniqueOrThrow({ where: { id: recent.id } })).status).toBe('SCHEDULED');
    const done = await as(f1.session).post(`/farmer/visits/${old.id}/done`, {});
    expect(done.body.data.status).toBe('VISIT_DONE');
    // The distributor may still record the visit for a NOT_COMPLETED request.
    await markFarmerVisitsNotCompleted(new Date());
    const late = await prisma.farmVisitRequest.create({
      data: {
        farmerId: f2.id,
        distributorId: d.id,
        visitDate: new Date(`${day(-9)}T00:00:00Z`),
        status: 'NOT_COMPLETED',
        notCompletedAt: new Date(),
      },
    });
    const r = await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f2.id, { farmerRequestId: late.id }));
    expect(r.body.data.farmerRequestStatus).toBe('VISIT_DONE');
  });
});

describe('Distributor app: visit requests to seniors (D12)', () => {
  it('recipients are the direct parent; raise, accept, complete; party and state checks', async () => {
    const parent = await dist();
    const child = await dist();
    const stranger = await dist();
    await prisma.distributorProfile.update({ where: { id: child.id }, data: { parentId: parent.id } });
    const recipients = await as(child.session!).get('/distributor/visit-requests/recipients');
    expect(recipients.body.data).toEqual([
      expect.objectContaining({ distributorId: parent.id, firmName: parent.businessName, isDirectParent: true }),
    ]);
    const body = (extra: Record<string, unknown> = {}) => ({
      recipientId: parent.id,
      purposeId: requestPurposeId,
      preferredDate: day(2),
      villageId: w.village.id,
      description: 'Please meet the onion growers group.',
      ...extra,
    });
    const outside = await as(child.session!).post('/distributor/visit-requests', body({ recipientId: stranger.id }));
    expect(outside.status).toBe(403);
    expect(outside.body.error.message).toBe('You can only send a visit request to your direct senior.');
    const past = await as(child.session!).post('/distributor/visit-requests', body({ preferredDate: day(-1), purposeId: randomUUID() }));
    expect(past.body.error.details).toEqual([
      { field: 'body.purposeId', message: 'Choose a purpose.' },
      { field: 'body.preferredDate', message: 'Preferred date cannot be in the past.' },
    ]);
    const r = await as(child.session!).post('/distributor/visit-requests', body());
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Visit request sent to Sunil More.');
    const id = r.body.data.visitRequestId as string;
    expect((await notes(parent.userId!, 'VISIT_REQUEST_CREATED')).length).toBe(1);

    expect((await as(stranger.session!).get(`/distributor/visit-requests/${id}`)).status).toBe(403);
    const byRequester = await as(child.session!).post(`/distributor/visit-requests/${id}/accept`, { plannedVisitDate: day(3) });
    expect(byRequester.status).toBe(403);
    expect(byRequester.body.error.message).toBe('Only the recipient can update this visit request.');
    const pastPlan = await as(parent.session!).post(`/distributor/visit-requests/${id}/accept`, { plannedVisitDate: day(-1) });
    expect(pastPlan.body.error.details).toEqual([{ field: 'body.plannedVisitDate', message: 'Planned visit date cannot be in the past.' }]);
    const accepted = await as(parent.session!).post(`/distributor/visit-requests/${id}/accept`, { plannedVisitDate: day(3) });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.data).toMatchObject({ status: 'ACCEPTED', plannedVisitDate: day(3) });
    expect((await notes(child.userId!, 'VISIT_REQUEST_STATUS')).length).toBe(1);
    const reject = await as(parent.session!).post(`/distributor/visit-requests/${id}/reject`, { reason: 'Busy with the harvest season.' });
    expect(reject.status).toBe(409);
    expect(reject.body.error.message).toBe('This visit request is no longer pending.');
    const cancelLate = await as(child.session!).post(`/distributor/visit-requests/${id}/cancel`);
    expect(cancelLate.status).toBe(409);
    expect(
      (await as(parent.session!).post(`/distributor/visit-requests/${id}/complete`, { remarks: 'Met 20 farmers.' })).body.data.status,
    ).toBe('COMPLETED');
    const detail = (await as(child.session!).get(`/distributor/visit-requests/${id}`)).body.data;
    expect(detail.history.map((h: { status: string }) => h.status)).toEqual(['PENDING', 'ACCEPTED', 'COMPLETED']);

    const second = (await as(child.session!).post('/distributor/visit-requests', body())).body.data.visitRequestId as string;
    const byRecipient = await as(parent.session!).post(`/distributor/visit-requests/${second}/cancel`);
    expect(byRecipient.body.error.message).toBe('Only the requester can cancel this visit request.');
    expect((await as(child.session!).post(`/distributor/visit-requests/${second}/cancel`)).body.data.status).toBe('CANCELLED');
    expect((await notes(parent.userId!, 'VISIT_REQUEST_CANCELLED')).length).toBe(1);
    const third = (await as(child.session!).post('/distributor/visit-requests', body())).body.data.visitRequestId as string;
    const shortReason = await as(parent.session!).post(`/distributor/visit-requests/${third}/reject`, { reason: 'No' });
    expect(shortReason.status).toBe(422);
    expect(
      (await as(parent.session!).post(`/distributor/visit-requests/${third}/reject`, { reason: 'Busy with the harvest season.' })).body.data
        .status,
    ).toBe('REJECTED');
    const raised = await as(child.session!).get('/distributor/visit-requests?box=RAISED');
    expect(raised.body.meta.total).toBe(3);
    const received = await as(parent.session!).get('/distributor/visit-requests?box=RECEIVED&status=REJECTED');
    expect(received.body.data.length).toBe(1);

    // Admin view of distributor visit requests: OWN = requester OR recipient created by the caller.
    const own = await adminUser({ 'farm_visits:list': 'OWN', 'farm_visits:view': 'OWN' });
    await prisma.distributorProfile.update({ where: { id: parent.id }, data: { createdById: own.userId } });
    const ownList = await api().get(`${P}/distributor-visit-requests?limit=50`).set(bearer(own.session.token));
    expect(ownList.body.data.map((x: { id: string }) => x.id).sort()).toEqual([id, second, third].sort());
    const adminDetail = await get<{ history: unknown[]; rejectReason: string | null }>(`/distributor-visit-requests/${third}`);
    expect(adminDetail.rejectReason).toBe('Busy with the harvest season.');
  });
  it('only the live, active direct parent whose tier may receive (Q216); never a higher senior', async () => {
    const grand = await dist();
    const parent = await dist();
    const child = await dist();
    await prisma.distributorProfile.update({ where: { id: parent.id }, data: { parentId: grand.id } });
    await prisma.distributorProfile.update({ where: { id: child.id }, data: { parentId: parent.id } });
    const recipients = async () =>
      ((await as(child.session!).get('/distributor/visit-requests/recipients')).body.data as { distributorId: string }[]).map(
        (x) => x.distributorId,
      );
    expect(await recipients()).toEqual([parent.id]);
    const toGrand = await as(child.session!).post('/distributor/visit-requests', {
      recipientId: grand.id,
      purposeId: requestPurposeId,
      preferredDate: day(2),
      villageId: w.village.id,
      description: 'Please meet the onion growers group.',
    });
    expect(toGrand.status).toBe(403);
    expect(toGrand.body.error.message).toBe('You can only send a visit request to your direct senior.');

    // Direct parent not ACTIVE / deleted → nobody (the grandparent is not offered instead).
    await prisma.distributorProfile.update({ where: { id: parent.id }, data: { accountStatus: 'SUSPENDED' } });
    expect(await recipients()).toEqual([]);
    await prisma.distributorProfile.update({ where: { id: parent.id }, data: { accountStatus: 'ACTIVE', deletedAt: new Date() } });
    expect(await recipients()).toEqual([]);
    await prisma.distributorProfile.update({ where: { id: parent.id }, data: { deletedAt: null } });

    // Parent's tier may not receive (NONE) → nobody.
    const noneTier = await prisma.tier.create({
      // Inactive so it does not count toward the products test's 50-active-tier limit.
      data: { code: `TN_${uid().toUpperCase()}`, name: `No visits ${uid()}`, areaLevel: 'DISTRICT', seniorVisit: 'NONE', isActive: false },
    });
    await prisma.distributorProfile.update({ where: { id: parent.id }, data: { tierId: noneTier.id } });
    expect(await recipients()).toEqual([]);
  });
});

describe('Admin Panel: farm visits, requests, exports, scope; farmer Visits tab', () => {
  it('lists, details, counts, exports (csv + xlsx), OWN scope and permissions', async () => {
    const own = await adminUser({ 'farm_visits:list': 'OWN', 'farm_visits:view': 'OWN', 'farm_visits:export': 'OWN' });
    const d = await dist();
    const mineD = await dist();
    await prisma.distributorProfile.update({ where: { id: mineD.id }, data: { createdById: own.userId } });
    const f = await farmerOf(d);
    const g = await farmerOf(mineD);
    const v = (await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id))).body.data.visitId as string;
    const mine = (await as(mineD.session!).post('/distributor/farm-visits', await visitBody(mineD, g.id))).body.data.visitId as string;
    const req = (await as(g.session).post('/farmer/visits', { visitDate: day(1) })).body.data.visitId as string;

    const list = await call('get', `/farm-visits?distributorId=${d.id}`);
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([v]);
    expect(list.body.data[0]).toMatchObject({ photoCount: 1, locationFlag: 'OK', farmer: { id: f.id, code: f.code } });
    const detail = await get<{ photos: unknown[]; mismatchThresholdM: number; farmLocation: unknown }>(`/farm-visits/${v}`);
    expect(detail).toMatchObject({ mismatchThresholdM: 500, farmLocation: { latitude: 18.5679, longitude: 73.9143 } });
    expect(detail.photos.length).toBe(1);
    const counts = await get<Record<string, number>>('/farm-visits/counts');
    expect(counts.visitsToday).toBeGreaterThanOrEqual(2);
    expect((await get<{ purposes: unknown[] }>('/farm-visits/options')).purposes.length).toBeGreaterThan(0);
    expect((await call('get', '/farm-visits?from=2026-12-10&to=2026-12-01')).body.error.details).toEqual([
      { field: 'query.to', message: 'End date cannot be earlier than start date.' },
    ]);

    const ownList = await api().get(`${P}/farm-visits?limit=100`).set(bearer(own.session.token));
    expect(ownList.body.data.map((x: { id: string }) => x.id)).toEqual([mine]);
    expect((await api().get(`${P}/farm-visits/${v}`).set(bearer(own.session.token))).status).toBe(404);
    expect((await api().get(`${P}/farm-visits/counts`).set(bearer(own.session.token))).body.data.visitsToday).toBe(1);
    const ownReqs = await api().get(`${P}/farmer-visit-requests`).set(bearer(own.session.token));
    expect(ownReqs.body.data.map((x: { id: string }) => x.id)).toEqual([req]);
    const reqDetail = await api().get(`${P}/farmer-visit-requests/${req}`).set(bearer(own.session.token));
    expect(reqDetail.body.data).toMatchObject({ status: 'SCHEDULED', visitDate: day(1), farmerDone: null, distributorDone: null });

    const csv = await api().get(`${P}/farm-visits/export?format=csv&distributorId=${d.id}`).set(bearer(own.session.token));
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.headers['content-disposition']).toMatch(/farm-visits-\d{8}\.csv/);
    expect(csv.text.split('\n')[0]).toContain('Visited At');
    expect(csv.text.split('\n').filter(Boolean).length).toBe(1); // header only: the other distributor is out of scope
    const xlsx = await call('get', '/farmer-visit-requests/export?format=xlsx');
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect(xlsx.headers['content-disposition']).toMatch(/farmer-visit-requests-\d{8}\.xlsx/);
    expect((await call('get', '/distributor-visit-requests/export?format=csv')).status).toBe(200);

    const viewer = await adminUser({ 'farm_visits:list': 'ALL' });
    expect((await api().get(`${P}/farm-visits/${v}`).set(bearer(viewer.session.token))).status).toBe(403);
    expect((await api().get(`${P}/farm-visits/export?format=csv`).set(bearer(viewer.session.token))).status).toBe(403);
    const nobody = await adminUser({});
    expect((await api().get(`${P}/farm-visits`).set(bearer(nobody.session.token))).status).toBe(403);
  });

  it('Farmer Visit Requests list: the newest scheduled request first by default (not the visit date)', async () => {
    const d = await dist();
    const [f1, f2] = [await farmerOf(d), await farmerOf(d)];
    const older = (await as(f1.session).post('/farmer/visits', { visitDate: day(3) })).body.data.visitId as string;
    const newer = (await as(f2.session).post('/farmer/visits', { visitDate: day(1) })).body.data.visitId as string;
    const ids = async (q = '') =>
      (await call('get', `/farmer-visit-requests?distributorId=${d.id}${q}`)).body.data.map((x: { id: string }) => x.id);
    expect(await ids()).toEqual([newer, older]);
    expect(await ids('&sortBy=visitDate&sortOrder=desc')).toEqual([older, newer]);
  });

  it('farmer Visits tab: each part needs its own list permission', async () => {
    const d = await dist();
    const f = await farmerOf(d);
    const v = (await as(d.session!).post('/distributor/farm-visits', await visitBody(d, f.id))).body.data.visitId as string;
    const all = await get<{ requests: unknown[]; distributorVisits: { id: string }[]; officerVisits: unknown[] }>(
      `/farmers/${f.id}/visits`,
    );
    expect(all.distributorVisits.map((x) => x.id)).toEqual([v]);
    expect(all.requests).toEqual([]);
    expect(all.officerVisits).toEqual([]);
    const farmersOnly = await adminUser({ 'farmers:view': 'ALL' });
    const part = await api().get(`${P}/farmers/${f.id}/visits`).set(bearer(farmersOnly.session.token));
    expect(part.body.data).toEqual({ requests: null, distributorVisits: null, officerVisits: null });
    const noFarmers = await adminUser({ 'farm_visits:list': 'ALL' });
    expect((await api().get(`${P}/farmers/${f.id}/visits`).set(bearer(noFarmers.session.token))).status).toBe(403);
  });
});
