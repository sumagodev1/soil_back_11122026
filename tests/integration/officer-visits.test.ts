import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, P, prisma, uid, type Session } from '../helpers/api';
import { call, day, get, mobile, ok } from '../helpers/meetings';
import { adminUser, fieldWorld, livePhoto, notes, officer, upload, type FieldWorld, type TestOfficer } from '../helpers/tasks';
import { markAssignedVisitsNotCompleted } from '../../src/modules/field-work/field-ops.jobs';

/**
 * Step 18b: Officer app farmers (O4.1), enquiries (O4.7–O4.10), visits (O5.1–O5.5) and the Admin Panel Officer
 * Visits / Assigned Visits (A12) and Farmer Enquiries (A11). No tier is needed in this file.
 */
let w: FieldWorld;
let purposeId: string;
let criticalPurposeId: string;
beforeAll(async () => {
  w = await fieldWorld();
  purposeId = (await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_purpose_officer', name: 'Crop Inspection' } })).id;
  criticalPurposeId = (
    await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_purpose_officer', name: 'Critical Farmer Follow-up' } })
  ).id;
});

const PIN = { farmLatitude: 18.5679, farmLongitude: 73.9143 };
async function farmerOf(o: TestOfficer, opts: { pin?: boolean } = {}) {
  const f = await ok('/farmers', {
    firstName: 'Sita',
    lastName: `F${uid()}`,
    mobile: mobile(),
    villageId: w.village.id,
    officerId: o.id,
    ...(opts.pin === false ? {} : PIN),
  });
  return { id: f.id, code: f.code as string };
}
const newOfficer = (opts: Parameters<typeof officer>[1] = {}) => officer([w.district.id], opts);

const as = (s: Session) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(s.token)),
  post: (path: string, body: unknown = {}, key?: string) => {
    const r = api().post(`${P}${path}`).set(bearer(s.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
  },
});

const enquiryBody = (extra: Record<string, unknown> = {}) => ({
  personName: 'Ramesh Pawar',
  mobile: mobile(),
  districtId: w.district.id,
  talukaId: w.taluka.id,
  village: 'Kesnand',
  enquiryDetails: 'Wants to know about Soil Charger for onion.',
  ...extra,
});
async function enquiryOf(o: TestOfficer) {
  const r = await as(o.session!).post('/officer/enquiries', enquiryBody());
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data.enquiryId as string;
}

async function visitBody(o: TestOfficer, extra: Record<string, unknown> = {}, photo: Record<string, unknown> = {}) {
  return {
    visitType: 'EXISTING_FARMER',
    farmerId: null,
    enquiryId: null,
    assignedVisitId: null,
    criticalFollowUp: false,
    purposeId,
    activitiesPerformed: 'Checked the onion crop and the drip line.',
    visitOutcome: 'Farmer will apply the second dose next week.',
    nextFollowUpDate: null,
    remarks: null,
    photos: [livePhoto(await upload('FARM_VISIT_PHOTO', o.session!), photo)],
    visitAddress: null,
    ...extra,
  };
}
const record = async (o: TestOfficer, extra: Record<string, unknown>, key?: string, photo: Record<string, unknown> = {}) =>
  as(o.session!).post('/officer/visits', await visitBody(o, extra, photo), key);

const assign = (body: Record<string, unknown>, s?: Session) =>
  call('post', '/assigned-visits', { dueDate: day(2), instructions: 'Check the onion crop and the drip line.', ...body }, s);

describe('Officer app: farmers and enquiries (O4)', () => {
  it('O4.1 lists my live farmers with priority and last own visit', async () => {
    const o = await newOfficer();
    const f = await farmerOf(o);
    const g = await farmerOf(o);
    expect((await record(o, { farmerId: f.id })).status).toBe(201);
    const list = await as(o.session!).get('/officer/farmers?limit=50');
    expect(list.status).toBe(200);
    const byId = new Map(list.body.data.map((x: { farmerId: string }) => [x.farmerId, x]));
    expect(byId.get(f.id)).toMatchObject({
      farmerCode: f.code,
      priority: 'NORMAL',
      lastVisitDate: day(0),
      isNew: true,
      selectedDistributor: null,
    });
    expect(byId.get(g.id)).toMatchObject({ lastVisitDate: null });
    const never = await as(o.session!).get('/officer/farmers?lastVisit=NEVER');
    expect(never.body.data.map((x: { farmerId: string }) => x.farmerId)).toEqual([g.id]);
    const recent = await as(o.session!).get('/officer/farmers?lastVisit=LAST_7_DAYS');
    expect(recent.body.data.map((x: { farmerId: string }) => x.farmerId)).toEqual([f.id]);
    const options = await as(o.session!).get('/officer/visit-options');
    expect(options.body.data.criticalFollowUpPurposeId).toBe(criticalPurposeId);
  });

  it('O4.7–O4.10: create (idempotent, validated), list, details, close', async () => {
    const o = await newOfficer();
    const other = await newOfficer();
    const key = randomUUID();
    const body = enquiryBody();
    const r = await as(o.session!).post('/officer/enquiries', body, key);
    expect(r.status).toBe(201);
    expect(r.body.message).toBe('Enquiry saved.');
    expect(r.body.data.status).toBe('OPEN');
    expect((await as(o.session!).post('/officer/enquiries', body, key)).body.data.enquiryId).toBe(r.body.data.enquiryId);
    const dup = await as(o.session!).post('/officer/enquiries', { ...body, personName: 'Someone Else' }, key);
    expect(dup.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const bad = await as(o.session!).post('/officer/enquiries', enquiryBody({ mobile: '1234', districtId: w.district2.id }));
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([{ field: 'body.mobile', message: 'Enter a valid 10-digit mobile number.' }]);
    const wrongTaluka = await as(o.session!).post('/officer/enquiries', enquiryBody({ districtId: w.district2.id }));
    expect(wrongTaluka.body.error.details).toEqual([{ field: 'body.talukaId', message: 'Choose a taluka of the selected district.' }]);

    const id = r.body.data.enquiryId as string;
    const list = await as(o.session!).get('/officer/enquiries?status=OPEN');
    expect(list.body.data.map((x: { enquiryId: string }) => x.enquiryId)).toEqual([id]);
    expect((await as(other.session!).get(`/officer/enquiries/${id}`)).status).toBe(404);
    const short = await as(o.session!).post(`/officer/enquiries/${id}/close`, { closingRemarks: 'No' });
    expect(short.status).toBe(422);
    const closed = await as(o.session!).post(`/officer/enquiries/${id}/close`, { closingRemarks: 'Not interested this season.' });
    expect(closed.status).toBe(200);
    expect(closed.body.data.status).toBe('CLOSED');
    const again = await as(o.session!).post(`/officer/enquiries/${id}/close`, { closingRemarks: 'Not interested this season.' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('This enquiry is already closed.');
    const detail = (await as(o.session!).get(`/officer/enquiries/${id}`)).body.data;
    expect(detail).toMatchObject({ status: 'CLOSED', closingRemarks: 'Not interested this season.', closedBy: o.name, visits: [] });
  });
});

describe('Officer app: record visits (O5.5)', () => {
  it('existing farmer and enquiry visits; idempotent; validation; NOT_ASSIGNED', async () => {
    const o = await newOfficer();
    const other = await newOfficer();
    const f = await farmerOf(o);
    const key = randomUUID();
    const body = await visitBody(o, { farmerId: f.id });
    const r = await as(o.session!).post('/officer/visits', body, key);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Visit recorded.');
    expect(r.body.data).toMatchObject({ distanceFromFarmM: 0, locationFlag: 'OK' });
    expect((await as(o.session!).post('/officer/visits', body, key)).body.data.visitId).toBe(r.body.data.visitId);
    const far = await record(o, { farmerId: f.id }, undefined, { latitude: 18.6 });
    expect(far.body.data.locationFlag).toBe('LOCATION_MISMATCH');

    const e = await enquiryOf(o);
    const unused = await record(o, { farmerId: f.id, enquiryId: e });
    expect(unused.body.error.details).toEqual([{ field: 'body.enquiryId', message: 'Leave this empty for the selected visit type.' }]);
    const ev = await record(o, { visitType: 'NEW_FARMER_ENQUIRY', enquiryId: e });
    expect(ev.status).toBe(201);
    expect(ev.body.data).toMatchObject({ locationFlag: 'NOT_APPLICABLE', distanceFromFarmM: null });
    expect((await prisma.farmerEnquiry.findUniqueOrThrow({ where: { id: e } })).status).toBe('VISITED');
    await as(o.session!).post(`/officer/enquiries/${e}/close`, { closingRemarks: 'Bought from another dealer.' });
    const closed = await record(o, { visitType: 'NEW_FARMER_ENQUIRY', enquiryId: e });
    expect(closed.status).toBe(409);
    expect(closed.body.error.message).toBe('This enquiry is closed.');
    const detail = (await as(o.session!).get(`/officer/enquiries/${e}`)).body.data;
    expect(detail.visits.map((v: { visitId: string }) => v.visitId)).toEqual([ev.body.data.visitId]);

    const notMine = await record(other, { farmerId: f.id });
    expect(notMine.status).toBe(403);
    expect(notMine.body.error).toMatchObject({ code: 'NOT_ASSIGNED', message: 'This record is no longer assigned to you.' });
    expect((await record(other, { visitType: 'NEW_FARMER_ENQUIRY', enquiryId: e })).status).toBe(403);
    const invalid = await record(o, { farmerId: f.id, purposeId: randomUUID(), nextFollowUpDate: day(-1) });
    expect(invalid.body.error.details).toEqual([
      { field: 'body.purposeId', message: 'Choose a visit purpose.' },
      { field: 'body.nextFollowUpDate', message: 'Next follow-up date cannot be in the past.' },
    ]);
    const missing = await record(o, {});
    expect(missing.body.error.details).toEqual([{ field: 'body.farmerId', message: 'Choose a farmer.' }]);

    const mine = await as(o.session!).get('/officer/visits?limit=50');
    expect(mine.body.meta.total).toBe(3);
    expect(mine.body.data[0].thumbnailUrl).toContain('/files/');
    const one = (await as(o.session!).get(`/officer/visits/${r.body.data.visitId}`)).body.data;
    expect(one).toMatchObject({
      visitType: 'EXISTING_FARMER',
      adminRemarks: null,
      photos: [expect.objectContaining({ url: expect.any(String) })],
    });
    expect((await as(other.session!).get(`/officer/visits/${r.body.data.visitId}`)).status).toBe(404);
  });

  it('admin-assigned visits: completes ASSIGNED / NOT_COMPLETED; target must match; cancelled / completed → 409', async () => {
    const o = await newOfficer();
    const f = await farmerOf(o);
    const g = await farmerOf(o);
    const a = await assign({ officerId: o.id, farmerId: f.id });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const [n] = await notes(o.userId!, 'ASSIGNED_VISIT_CREATED');
    expect(n!.deepLink).toEqual({ screen: 'ASSIGNED_VISIT_DETAILS', params: { assignedVisitId: a.body.data.id } });
    const mine = await as(o.session!).get('/officer/assigned-visits?status=ASSIGNED');
    expect(mine.body.data[0]).toMatchObject({ assignedVisitId: a.body.data.id, assignedBy: 'SCT Admin', dueDate: day(2) });

    // The job: due date + grace days passed → NOT_COMPLETED; still completable.
    await prisma.assignedVisit.update({ where: { id: a.body.data.id }, data: { dueDate: new Date(`${day(-4)}T00:00:00Z`) } });
    await markAssignedVisitsNotCompleted(new Date());
    expect((await prisma.assignedVisit.findUniqueOrThrow({ where: { id: a.body.data.id } })).status).toBe('NOT_COMPLETED');

    const mismatch = await record(o, { visitType: 'ADMIN_ASSIGNED', assignedVisitId: a.body.data.id, farmerId: g.id });
    expect(mismatch.body.error.details).toEqual([{ field: 'body.farmerId', message: 'Does not match the assigned visit.' }]);
    const done = await record(o, { visitType: 'ADMIN_ASSIGNED', assignedVisitId: a.body.data.id, farmerId: f.id });
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    const row = await prisma.assignedVisit.findUniqueOrThrow({ where: { id: a.body.data.id } });
    expect(row).toMatchObject({ status: 'COMPLETED', completedVisitId: done.body.data.visitId });
    const twice = await record(o, { visitType: 'ADMIN_ASSIGNED', assignedVisitId: a.body.data.id, farmerId: f.id });
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('This assigned visit is already completed.');

    const b = (await assign({ officerId: o.id, farmerId: g.id })).body.data.id as string;
    expect((await call('post', `/assigned-visits/${b}/cancel`, { reason: 'Farmer is travelling.' })).body.data.status).toBe('CANCELLED');
    const cancelled = await record(o, { visitType: 'ADMIN_ASSIGNED', assignedVisitId: b, farmerId: g.id });
    expect(cancelled.status).toBe(409);
    expect(cancelled.body.error.message).toBe('This assigned visit was cancelled.');
    const detail = (await as(o.session!).get(`/officer/assigned-visits/${b}`)).body.data;
    expect(detail).toMatchObject({ status: 'CANCELLED', cancelReason: 'Farmer is travelling.' });
    const other = await newOfficer();
    expect((await as(other.session!).get(`/officer/assigned-visits/${b}`)).status).toBe(404);
    expect((await record(other, { visitType: 'ADMIN_ASSIGNED', assignedVisitId: b, farmerId: g.id })).status).toBe(403);
  });

  it('critical follow-up: HIGH / CRITICAL only, not RESOLVED; follow-up recorded as a VISIT', async () => {
    const o = await newOfficer();
    const f = await farmerOf(o);
    const normal = await record(o, { farmerId: f.id, criticalFollowUp: true, purposeId: criticalPurposeId });
    expect(normal.status).toBe(422);
    expect(normal.body.error.details).toEqual([
      { field: 'body.criticalFollowUp', message: 'This farmer is not marked High Priority or Critical.' },
    ]);
    expect(
      (await call('post', '/critical-farmers', { farmerId: f.id, priority: 'CRITICAL', reason: 'Crop loss complaint after spray.' }))
        .status,
    ).toBe(201);
    const r = await record(o, { farmerId: f.id, criticalFollowUp: true, purposeId: criticalPurposeId });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const p = await prisma.farmerPriorityRecord.findUniqueOrThrow({ where: { farmerId: f.id } });
    expect(p.followUpStatus).toBe('FOLLOW_UP_DONE');
    const [fu] = await prisma.priorityFollowUp.findMany({ where: { farmerId: f.id } });
    expect(fu).toMatchObject({ type: 'VISIT', visitId: r.body.data.visitId, officerId: o.id });
    await call('post', `/critical-farmers/${f.id}/resolve`, {});
    const resolved = await record(o, { farmerId: f.id, criticalFollowUp: true, purposeId: criticalPurposeId });
    expect(resolved.status).toBe(409);
    expect(resolved.body.error.message).toBe("This farmer's follow-up is resolved.");
  });
});

describe('Officer changes', () => {
  it('a farmer who moves: old officer loses the visits (403) and the assigned visits are cancelled; enquiry visits stay', async () => {
    const o1 = await newOfficer();
    const o2 = await newOfficer();
    const f = await farmerOf(o1);
    const v = (await record(o1, { farmerId: f.id })).body.data.visitId as string;
    const ev = (await record(o1, { visitType: 'NEW_FARMER_ENQUIRY', enquiryId: await enquiryOf(o1) })).body.data.visitId as string;
    const a = (await assign({ officerId: o1.id, farmerId: f.id })).body.data.id as string;
    const moved = await call('post', `/farmers/${f.id}/reassign`, { officerId: o2.id, reason: 'Area handed over.' });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const row = await prisma.assignedVisit.findUniqueOrThrow({ where: { id: a } });
    expect(row).toMatchObject({ status: 'CANCELLED', cancelledByKind: 'SYSTEM', cancelReason: 'Farmer moved to another Officer' });
    expect((await notes(o1.userId!, 'ASSIGNED_VISIT_CANCELLED')).length).toBe(1);
    const list = await as(o1.session!).get('/officer/visits');
    expect(list.body.data.map((x: { visitId: string }) => x.visitId)).toEqual([ev]);
    const hidden = await as(o1.session!).get(`/officer/visits/${v}`);
    expect(hidden.status).toBe(403);
    expect(hidden.body.error.code).toBe('NOT_ASSIGNED');
    // Admin view keeps the visit.
    expect((await get<{ id: string }>(`/officer-visits/${v}`)).id).toBe(v);
  });

  it('deactivation cancels the enquiry assigned visits (and farmer ones as farmers move) without notifying', async () => {
    const o = await newOfficer();
    const replacement = await newOfficer();
    const f = await farmerOf(o);
    const e = await enquiryOf(o);
    const af = (await assign({ officerId: o.id, farmerId: f.id })).body.data.id as string;
    const ae = (await assign({ officerId: o.id, enquiryId: e })).body.data.id as string;
    const preview = await call('post', `/officers/${o.id}/deactivate/preview`, { replacementOfficerId: replacement.id });
    expect(preview.body.data.counts.openAssignedVisits).toBe(2);
    const r = await call('post', `/officers/${o.id}/deactivate`, { replacementOfficerId: replacement.id, reason: 'Left the company.' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = await prisma.assignedVisit.findMany({ where: { id: { in: [af, ae] } }, orderBy: { targetType: 'asc' } });
    expect(rows.map((x) => [x.targetType, x.status, x.cancelReason])).toEqual([
      ['FARMER', 'CANCELLED', 'Farmer moved to another Officer'],
      ['ENQUIRY', 'CANCELLED', 'Officer deactivated'],
    ]);
    expect((await notes(o.userId!, 'ASSIGNED_VISIT_CANCELLED')).length).toBe(0);
    expect((await prisma.farmerEnquiry.findUniqueOrThrow({ where: { id: e } })).officerId).toBe(o.id);
  });
});

describe('Admin Panel: officer visits, assigned visits, enquiries (A11–A12)', () => {
  it('lists, counts, details, Admin Remarks (audited, stale 409), exports', async () => {
    const o = await newOfficer();
    const f = await farmerOf(o);
    const v = (await record(o, { farmerId: f.id })).body.data.visitId as string;
    const list = await call('get', `/officer-visits?officerId=${o.id}`);
    expect(list.body.data.map((x: { id: string }) => x.id)).toEqual([v]);
    expect(list.body.data[0]).toMatchObject({ visitType: 'EXISTING_FARMER', photoCount: 1, hasAdminRemarks: false });
    const detail = await get<{ updatedAt: string; mismatchThresholdM: number }>(`/officer-visits/${v}`);
    expect(detail.mismatchThresholdM).toBe(500);
    const counts = await get<Record<string, number>>('/officer-visits/counts');
    expect(counts.visitsToday).toBeGreaterThan(0);
    const officers = await get<{ id: string }[]>('/officer-visits/officers');
    expect(officers.some((x) => x.id === o.id)).toBe(true);

    const saved = await call('post', `/officer-visits/${v}/remarks`, {
      adminRemarks: 'Good coverage.',
      expectedUpdatedAt: detail.updatedAt,
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.data).toMatchObject({ adminRemarks: 'Good coverage.', hasAdminRemarks: true, adminRemarksBy: expect.any(Object) });
    expect(await prisma.auditLog.count({ where: { action: 'OFFICER_VISIT_REMARKS', entityId: v } })).toBe(1);
    const stale = await call('post', `/officer-visits/${v}/remarks`, { adminRemarks: 'Changed', expectedUpdatedAt: detail.updatedAt });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This visit was changed by someone else. Reload it and try again.');
    expect((await as(o.session!).get(`/officer/visits/${v}`)).body.data.adminRemarks).toBe('Good coverage.');
    const cleared = await call('post', `/officer-visits/${v}/remarks`, { adminRemarks: '' });
    expect(cleared.body.data).toMatchObject({ adminRemarks: null, adminRemarksBy: null });

    const csv = await call('get', `/officer-visits/export?format=csv&officerId=${o.id}`);
    expect(csv.headers['content-disposition']).toMatch(/officer-visits-\d{8}\.csv/);
    expect(csv.text.split('\n').filter(Boolean).length).toBe(2);
    const xlsx = await call('get', '/assigned-visits/export?format=xlsx');
    expect(xlsx.headers['content-type']).toContain('spreadsheetml');
    expect((await call('get', '/farmer-enquiries/export?format=csv')).headers['content-disposition']).toMatch(
      /farmer-enquiries-\d{8}\.csv/,
    );
  });

  it('Assign Visit rules, OWN scope, cancel; admin enquiry close cancels its assigned visits', async () => {
    const o = await newOfficer();
    const other = await newOfficer();
    const f = await farmerOf(o);
    const g = await farmerOf(other);
    const e = await enquiryOf(o);
    const targets = await get<{ farmers: { id: string }[]; enquiries: { id: string }[] }>(`/assigned-visits/targets?officerId=${o.id}`);
    expect(targets.farmers.map((x) => x.id)).toEqual([f.id]);
    expect(targets.enquiries.map((x) => x.id)).toEqual([e]);

    const both = await assign({ officerId: o.id, farmerId: f.id, enquiryId: e });
    expect(both.body.error.details).toEqual([{ field: 'body.farmerId', message: 'Choose a farmer or an enquiry.' }]);
    const notHis = await assign({ officerId: o.id, farmerId: g.id, dueDate: day(-1) });
    expect(notHis.body.error.details).toEqual([
      { field: 'body.farmerId', message: 'This farmer is not assigned to the selected officer.' },
      { field: 'body.dueDate', message: 'Due date cannot be in the past.' },
    ]);
    const inactive = await newOfficer();
    await prisma.officerProfile.update({ where: { id: inactive.id }, data: { status: 'SUSPENDED' } });
    expect((await assign({ officerId: inactive.id, farmerId: f.id })).body.error.details).toEqual([
      { field: 'body.officerId', message: 'Choose an active officer.' },
    ]);

    const own = await adminUser({
      'officer_visits:create': 'OWN',
      'officer_visits:view': 'OWN',
      'officer_visits:edit': 'OWN',
      'officer_visits:list': 'OWN',
    });
    const refused = await assign({ officerId: o.id, farmerId: f.id }, own.session);
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('You can only assign visits to officers you created.');
    await prisma.officerProfile.update({ where: { id: o.id }, data: { createdById: own.userId } });
    const created = await assign({ officerId: o.id, enquiryId: e }, own.session);
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({ targetType: 'ENQUIRY', status: 'ASSIGNED', enquiry: { id: e } });
    const ownList = await api().get(`${P}/assigned-visits`).set(bearer(own.session.token));
    expect(ownList.body.data.map((x: { id: string }) => x.id)).toEqual([created.body.data.id]);
    expect(await prisma.auditLog.count({ where: { action: 'ASSIGNED_VISIT_CREATED', entityId: created.body.data.id } })).toBe(1);

    const enq = await get<{ updatedAt: string }>(`/farmer-enquiries/${e}`);
    const stale = await call('post', `/farmer-enquiries/${e}/close`, {
      closingRemarks: 'Duplicate of an existing farmer.',
      expectedUpdatedAt: new Date(Date.parse(enq.updatedAt) - 1000).toISOString(),
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This enquiry was changed by someone else. Reload it and try again.');
    const closed = await call('post', `/farmer-enquiries/${e}/close`, { closingRemarks: 'Duplicate of an existing farmer.' });
    expect(closed.status).toBe(200);
    expect(closed.body.data).toMatchObject({ status: 'CLOSED', closedBy: { kind: 'ADMIN' }, openAssignedVisits: 0 });
    const av = await prisma.assignedVisit.findUniqueOrThrow({ where: { id: created.body.data.id } });
    expect(av).toMatchObject({ status: 'CANCELLED', cancelReason: 'Enquiry closed', cancelledByKind: 'SYSTEM' });
    expect((await notes(o.userId!, 'ASSIGNED_VISIT_CANCELLED')).length).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'FARMER_ENQUIRY_CLOSED', entityId: e } })).toBe(1);
    const counts = await get<{ open: number; visited: number; closed: number }>('/farmer-enquiries/counts');
    expect(counts.closed).toBeGreaterThan(0);

    const fa = (await assign({ officerId: o.id, farmerId: f.id })).body.data.id as string;
    const cancel = await call('post', `/assigned-visits/${fa}/cancel`, {});
    expect(cancel.body.data).toMatchObject({ status: 'CANCELLED', cancelledBy: expect.objectContaining({ name: expect.any(String) }) });
    expect((await notes(o.userId!, 'ASSIGNED_VISIT_CANCELLED')).length).toBe(2);
    const again = await call('post', `/assigned-visits/${fa}/cancel`, {});
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('Only an open assigned visit can be cancelled.');

    const listOnly = await adminUser({ 'officer_visits:list': 'ALL' });
    expect((await api().post(`${P}/assigned-visits`).set(bearer(listOnly.session.token)).send({})).status).toBe(403);
    expect((await api().get(`${P}/officer-visits/export?format=csv`).set(bearer(listOnly.session.token))).status).toBe(403);
  });

  it('Assigned Visits list: the newest assigned visit first by default (not the due date)', async () => {
    const o = await newOfficer();
    const [f1, f2] = [await farmerOf(o), await farmerOf(o)];
    const older = (await assign({ officerId: o.id, farmerId: f1.id, dueDate: day(1) })).body.data.id as string;
    const newer = (await assign({ officerId: o.id, farmerId: f2.id, dueDate: day(3) })).body.data.id as string;
    const ids = async (q = '') => (await call('get', `/assigned-visits?officerId=${o.id}${q}`)).body.data.map((x: { id: string }) => x.id);
    expect(await ids()).toEqual([newer, older]);
    expect(await ids('&sortBy=dueDate&sortOrder=asc')).toEqual([older, newer]);
  });
});
