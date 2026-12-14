import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, P, prisma, uid, type Session } from '../helpers/api';
import { call, day, get, mobile, ok } from '../helpers/meetings';
import { adminUser, distributor, fieldWorld, livePhoto, notes, officer, upload, type FieldWorld, type TestOfficer } from '../helpers/tasks';

/**
 * Step 18b: Critical Farmers (A13, O6), Weekly Distributor Reports (A14, O8), Recognition (A15, O9.1) and the Officer
 * app's distributors (O7). ONE tier for the whole file.
 */
let w: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
  await prisma.tier.update({ where: { id: w.tier.id }, data: { canAddFarmers: true } });
});

const PDF = Buffer.from('%PDF-1.4\n%test\n');
async function uploadPdf(s: Session) {
  const pre = await api()
    .post(`${P}/uploads/presign`)
    .set(bearer(s.token))
    .send({ purpose: 'WEEKLY_REPORT_DOC', fileName: 'week.pdf', mimeType: 'application/pdf', sizeBytes: PDF.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', 'application/pdf').send(PDF)).status).toBe(200);
  return pre.body.data.fileKey as string;
}
const newOfficer = () => officer([w.district.id]);
async function farmerOf(o: TestOfficer | null, extra: Record<string, unknown> = {}) {
  const f = await ok('/farmers', {
    firstName: 'Sita',
    lastName: `F${uid()}`,
    mobile: mobile(),
    villageId: w.village.id,
    ...(o ? { officerId: o.id } : {}),
    ...extra,
  });
  return { id: f.id as string, code: f.code as string };
}
const as = (s: Session) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(s.token)),
  post: (path: string, body: unknown = {}, key?: string) => {
    const r = api().post(`${P}${path}`).set(bearer(s.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
  },
});
const REASON = 'Crop loss complaint after the last spray.';

describe('Critical farmers (A13) and the Officer app (O6)', () => {
  it('mark, change matrix, resolve, return to pending; history; officer notified', async () => {
    const o = await newOfficer();
    const f = await farmerOf(o);
    const mark = await call('post', '/critical-farmers', {
      farmerId: f.id,
      priority: 'CRITICAL',
      reason: REASON,
      adminRemarks: 'Call daily.',
    });
    expect(mark.status, JSON.stringify(mark.body)).toBe(201);
    expect(mark.body.data).toMatchObject({ priority: 'CRITICAL', followUpStatus: 'PENDING', officer: { id: o.id }, followUpCount: 0 });
    const [n] = await notes(o.userId!, 'FARMER_PRIORITY_MARKED');
    expect(n!.deepLink).toEqual({ screen: 'CRITICAL_FARMER_DETAILS', params: { farmerId: f.id } });
    expect(await prisma.auditLog.count({ where: { action: 'FARMER_PRIORITY_MARKED', entityId: f.id } })).toBe(1);
    const dup = await call('post', '/critical-farmers', { farmerId: f.id, priority: 'HIGH', reason: REASON });
    expect(dup.status).toBe(409);
    expect(dup.body.error.message).toBe('This farmer already has a priority. Change it instead.');
    const badTicket = await call('post', '/critical-farmers', {
      farmerId: (await farmerOf(o)).id,
      priority: 'HIGH',
      reason: REASON,
      ticketId: randomUUID(),
    });
    expect(badTicket.body.error.details).toEqual([{ field: 'body.ticketId', message: 'Choose a complaint or query of this farmer.' }]);
    const short = await call('post', '/critical-farmers', { farmerId: f.id, priority: 'HIGH', reason: 'short' });
    expect(short.body.error.details).toEqual([{ field: 'body.reason', message: 'Enter a reason of 10 to 500 characters.' }]);

    // Officer follow-up (O6.3): PENDING → FOLLOW_UP_DONE; idempotent.
    const key = randomUUID();
    const fu = await as(o.session!).post(
      `/officer/critical-farmers/${f.id}/follow-ups`,
      { type: 'CALL', details: 'Called; crop recovering.' },
      key,
    );
    expect(fu.status, JSON.stringify(fu.body)).toBe(201);
    expect(fu.body.data.followUpStatus).toBe('FOLLOW_UP_DONE');
    const fuAgain = await as(o.session!).post(
      `/officer/critical-farmers/${f.id}/follow-ups`,
      { type: 'CALL', details: 'Called; crop recovering.' },
      key,
    );
    expect(fuAgain.body.data.followUpId).toBe(fu.body.data.followUpId);
    const shortFu = await as(o.session!).post(`/officer/critical-farmers/${f.id}/follow-ups`, { type: 'CALL', details: 'ok' });
    expect(shortFu.status).toBe(422);

    // HIGH ↔ CRITICAL keeps the follow-up status; the officer is notified of the new priority.
    const d1 = await get<{ updatedAt: string }>(`/critical-farmers/${f.id}`);
    const high = await call('patch', `/critical-farmers/${f.id}`, { priority: 'HIGH', expectedUpdatedAt: d1.updatedAt });
    expect(high.status, JSON.stringify(high.body)).toBe(200);
    expect(high.body.data).toMatchObject({ priority: 'HIGH', followUpStatus: 'FOLLOW_UP_DONE', reason: REASON });
    expect((await notes(o.userId!, 'FARMER_PRIORITY_MARKED')).length).toBe(2);
    const stale = await call('patch', `/critical-farmers/${f.id}`, { priority: 'CRITICAL', expectedUpdatedAt: d1.updatedAt });
    expect(stale.status).toBe(409);

    const returned = await call('post', `/critical-farmers/${f.id}/return-to-pending`, { remarks: 'Please visit the farm and confirm.' });
    expect(returned.body.data.followUpStatus).toBe('PENDING');
    expect(returned.body.data.followUps[0].adminRemarks).toBe('Please visit the farm and confirm.');
    expect((await notes(o.userId!, 'FARMER_FOLLOW_UP_RETURNED')).length).toBe(1);
    expect((await call('post', `/critical-farmers/${f.id}/return-to-pending`, { remarks: 'Please visit the farm again.' })).status).toBe(
      409,
    );
    const resolved = await call('post', `/critical-farmers/${f.id}/resolve`, { remarks: 'Issue solved.' });
    expect(resolved.body.data.followUpStatus).toBe('RESOLVED');
    expect((await call('post', `/critical-farmers/${f.id}/resolve`, {})).status).toBe(409);
    const blocked = await as(o.session!).post(`/officer/critical-farmers/${f.id}/follow-ups`, {
      type: 'OTHER',
      details: 'Met at the market.',
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toBe("This farmer's follow-up is resolved.");

    // Resolved → CRITICAL starts a new round; → NORMAL resolves and the officer loses it (404).
    const reopened = await call('patch', `/critical-farmers/${f.id}`, { priority: 'CRITICAL' });
    expect(reopened.body.data).toMatchObject({ priority: 'CRITICAL', followUpStatus: 'PENDING' });
    const normal = await call('patch', `/critical-farmers/${f.id}`, { priority: 'NORMAL' });
    expect(normal.body.data).toMatchObject({ priority: 'NORMAL', followUpStatus: 'RESOLVED' });
    const gone = await as(o.session!).get(`/officer/critical-farmers/${f.id}`);
    expect(gone.status).toBe(404);
    expect(gone.body.error.message).toBe('This farmer is no longer marked High Priority or Critical.');
    const needsReason = await call('patch', `/critical-farmers/${f.id}`, { priority: 'HIGH', reason: null });
    expect(needsReason.body.error.details).toEqual([{ field: 'body.reason', message: 'Enter a reason of 10 to 500 characters.' }]);
    // A NORMAL row is reused by Mark.
    expect((await call('post', '/critical-farmers', { farmerId: f.id, priority: 'HIGH', reason: REASON })).status).toBe(201);

    const history = (await get<{ history: { event: string; by: { kind: string } | null }[] }>(`/critical-farmers/${f.id}`)).history;
    expect(history.map((h) => h.event)).toEqual([
      'MARKED',
      'FOLLOW_UP',
      'PRIORITY_CHANGED',
      'RETURNED_TO_PENDING',
      'RESOLVED',
      'PRIORITY_CHANGED',
      'PRIORITY_CHANGED',
      'MARKED',
    ]);
    expect(history[1]!.by).toEqual({ name: o.name, kind: 'OFFICER' });
  });

  it('officer views: own HIGH / CRITICAL farmers only; moved farmer → 403; admin lists, counts, export, OWN scope', async () => {
    const o = await newOfficer();
    const o2 = await newOfficer();
    const f = await farmerOf(o);
    const lone = await farmerOf(null, { distributorId: (await distributor(w)).id });
    await call('post', '/critical-farmers', { farmerId: f.id, priority: 'HIGH', reason: REASON });
    await call('post', '/critical-farmers', { farmerId: lone.id, priority: 'CRITICAL', reason: REASON });
    const mine = await as(o.session!).get('/officer/critical-farmers');
    expect(mine.body.data.map((x: { farmerId: string }) => x.farmerId)).toEqual([f.id]);
    const detail = (await as(o.session!).get(`/officer/critical-farmers/${f.id}`)).body.data;
    expect(detail).toMatchObject({ priority: 'HIGH', markedBy: 'SCT Admin', complaintReference: null });
    expect((await as(o2.session!).get(`/officer/critical-farmers/${f.id}`)).body.error.code).toBe('NOT_ASSIGNED');

    const counts = await get<{ noOfficer: number; critical: number }>('/critical-farmers/counts');
    expect(counts.noOfficer).toBeGreaterThanOrEqual(1);
    const none = await call('get', '/critical-farmers?officerId=none&limit=100');
    expect(none.body.data.some((x: { farmerId: string }) => x.farmerId === lone.id)).toBe(true);
    expect(none.body.data.every((x: { officer: unknown }) => x.officer === null)).toBe(true);
    const csv = await call('get', `/critical-farmers/export?format=csv&officerId=${o.id}`);
    expect(csv.headers['content-disposition']).toMatch(/critical-farmers-\d{8}\.csv/);
    expect(csv.text.split('\n').filter(Boolean).length).toBe(2);
    const options = await get<{ id: string; priority: string }[]>(`/critical-farmers/farmer-options?search=${f.code}`);
    expect(options).toEqual([expect.objectContaining({ id: f.id, priority: 'HIGH' })]);
    expect(await get(`/critical-farmers/ticket-options?farmerId=${f.id}`)).toEqual([]);

    const own = await adminUser({
      'critical_farmers:list': 'OWN',
      'critical_farmers:view': 'OWN',
      'critical_farmers:approve': 'OWN',
      'critical_farmers:create': 'OWN',
    });
    const ownList = await api().get(`${P}/critical-farmers`).set(bearer(own.session.token));
    expect(ownList.body.data).toEqual([]);
    expect((await api().get(`${P}/critical-farmers/${f.id}`).set(bearer(own.session.token))).status).toBe(404);
    const markOther = await api()
      .post(`${P}/critical-farmers`)
      .set(bearer(own.session.token))
      .send({ farmerId: (await farmerOf(o)).id, priority: 'HIGH', reason: REASON });
    expect(markOther.status).toBe(403);
    await prisma.farmerProfile.update({ where: { id: f.id }, data: { createdById: own.userId } });
    expect((await api().get(`${P}/critical-farmers/${f.id}`).set(bearer(own.session.token))).status).toBe(200);
    expect((await api().post(`${P}/critical-farmers/${f.id}/resolve`).set(bearer(own.session.token)).send({})).status).toBe(200);
    expect((await api().patch(`${P}/critical-farmers/${f.id}`).set(bearer(own.session.token)).send({ priority: 'HIGH' })).status).toBe(403);

    // The farmer moves: the new officer sees the record.
    await call('post', `/farmers/${f.id}/reassign`, { officerId: o2.id, reason: 'Area handed over.' });
    expect((await as(o2.session!).get(`/officer/critical-farmers/${f.id}`)).status).toBe(200);
    expect((await as(o.session!).get(`/officer/critical-farmers/${f.id}`)).status).toBe(403);
  });

  it('admin list: the most recently marked farmer first by default (not the last activity)', async () => {
    const o = await newOfficer();
    const [older, newer] = [await farmerOf(o), await farmerOf(o)];
    expect((await call('post', '/critical-farmers', { farmerId: older.id, priority: 'HIGH', reason: REASON })).status).toBe(201);
    expect((await call('post', '/critical-farmers', { farmerId: newer.id, priority: 'CRITICAL', reason: REASON })).status).toBe(201);
    // Activity on the older record (resolve) does not move it above the newer one.
    expect((await call('post', `/critical-farmers/${older.id}/resolve`, {})).status).toBe(200);
    const ids = async (q = '') =>
      (await call('get', `/critical-farmers?officerId=${o.id}${q}`)).body.data.map((x: { farmerId: string }) => x.farmerId);
    expect(await ids()).toEqual([newer.id, older.id]);
    expect(await ids('&sortBy=lastActivityAt')).toEqual([older.id, newer.id]);
  });
});

describe('Weekly distributor reports (A14, O8)', () => {
  it('submit (snapshot, idempotent, admin alert), review / clarification transitions, files, scope', async () => {
    const o = await newOfficer();
    const d1 = await distributor(w, { officerId: o.id });
    const d2 = await distributor(w, { officerId: o.id, login: false });
    await prisma.distributorProfile.update({ where: { id: d2.id }, data: { deletedAt: new Date() } });
    const ownAdmin = await adminUser({ 'weekly_reports:list': 'OWN', 'weekly_reports:view': 'OWN', 'weekly_reports:approve': 'OWN' });
    const otherAdmin = await adminUser({ 'weekly_reports:list': 'OWN', 'weekly_reports:view': 'OWN' });
    const allAdmin = await adminUser({ 'weekly_reports:list': 'ALL', 'weekly_reports:view': 'ALL' });
    await prisma.officerProfile.update({ where: { id: o.id }, data: { createdById: ownAdmin.userId } });

    const none = await as(o.session!).post('/officer/weekly-reports', { fileKeys: [] });
    expect(none.body.error.details).toEqual([{ field: 'body.fileKeys', message: 'Attach 1 to 5 documents.' }]);
    const key = randomUUID();
    const body = { fileKeys: [await uploadPdf(o.session!)], additionalInformation: 'Onion demand high.' };
    const r = await as(o.session!).post('/officer/weekly-reports', body, key);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.message).toBe('Report submitted.');
    expect(r.body.data).toMatchObject({ status: 'SUBMITTED', coveredDistributorsCount: 1 });
    expect((await as(o.session!).post('/officer/weekly-reports', body, key)).body.data.reportId).toBe(r.body.data.reportId);
    const id = r.body.data.reportId as string;
    expect((await notes(ownAdmin.userId, 'WEEKLY_REPORT_SUBMITTED_ADMIN')).length).toBe(1);
    expect((await notes(allAdmin.userId, 'WEEKLY_REPORT_SUBMITTED_ADMIN')).length).toBe(1);
    expect((await notes(otherAdmin.userId, 'WEEKLY_REPORT_SUBMITTED_ADMIN')).length).toBe(0);

    const detail = await get<{ coveredDistributors: { id: string }[]; files: unknown[] }>(`/weekly-reports/${id}`);
    expect(detail.coveredDistributors.map((x) => x.id)).toEqual([d1.id]);
    expect(detail.files.length).toBe(1);
    const files = await get<{ files: { url: string }[] }>(`/weekly-reports/${id}/files`);
    expect(files.files[0]!.url).toContain('/files/');
    expect((await api().get(`${P}/weekly-reports/${id}`).set(bearer(otherAdmin.session.token))).status).toBe(404);
    const byDistributor = await call('get', `/weekly-reports?distributorId=${d1.id}`);
    expect(byDistributor.body.data.map((x: { id: string }) => x.id)).toEqual([id]);

    const shortClar = await api()
      .post(`${P}/weekly-reports/${id}/clarification`)
      .set(bearer(ownAdmin.session.token))
      .send({ remarks: 'More' });
    expect(shortClar.status).toBe(422);
    const clar = await api()
      .post(`${P}/weekly-reports/${id}/clarification`)
      .set(bearer(ownAdmin.session.token))
      .send({ remarks: 'Please add the Lonikand dealer stock details.' });
    expect(clar.status, JSON.stringify(clar.body)).toBe(200);
    expect(clar.body.data.status).toBe('CLARIFICATION_REQUIRED');
    const [cn] = await notes(o.userId!, 'WEEKLY_REPORT_CLARIFICATION');
    expect(cn!.deepLink).toEqual({ screen: 'WEEKLY_REPORT_DETAILS', params: { reportId: id } });
    const app = (await as(o.session!).get('/officer/weekly-reports')).body.data[0];
    expect(app).toMatchObject({
      reportId: id,
      status: 'CLARIFICATION_REQUIRED',
      adminRemarks: 'Please add the Lonikand dealer stock details.',
    });
    const clarAgain = await call('post', `/weekly-reports/${id}/clarification`, { remarks: 'Please add the stock details again.' });
    expect(clarAgain.status).toBe(409);
    expect(clarAgain.body.error.message).toBe('Clarification can only be requested on a submitted report.');
    const stale = await call('post', `/weekly-reports/${id}/review`, { expectedUpdatedAt: new Date(2020, 1, 1).toISOString() });
    expect(stale.status).toBe(409);
    const reviewed = await call('post', `/weekly-reports/${id}/review`, { remarks: 'Thanks.' });
    expect(reviewed.body.data).toMatchObject({
      status: 'REVIEWED',
      review: { remarks: 'Thanks.' },
      clarification: { remarks: expect.any(String) },
    });
    expect((await notes(o.userId!, 'WEEKLY_REPORT_REVIEWED')).length).toBe(1);
    const twice = await call('post', `/weekly-reports/${id}/review`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('This report is already reviewed.');
    expect((await api().post(`${P}/weekly-reports/${id}/review`).set(bearer(allAdmin.session.token)).send({})).status).toBe(403);

    const appDetail = (await as(o.session!).get(`/officer/weekly-reports/${id}`)).body.data;
    expect(appDetail).toMatchObject({
      status: 'REVIEWED',
      adminRemarks: 'Thanks.',
      coveredDistributors: [{ id: d1.id, firmName: d1.businessName }],
    });
    expect(appDetail.files[0].url).toContain('/files/');
    const other = await newOfficer();
    expect((await as(other.session!).get(`/officer/weekly-reports/${id}`)).status).toBe(404);
    const counts = await api().get(`${P}/weekly-reports/counts`).set(bearer(ownAdmin.session.token));
    expect(counts.body.data).toEqual({ submitted: 0, reviewed: 1, clarificationRequired: 0 });
    const xlsx = await call('get', '/weekly-reports/export?format=xlsx');
    expect(xlsx.headers['content-disposition']).toMatch(/weekly-reports-\d{8}\.xlsx/);
  });
});

describe('Recognition (A15, O9.1)', () => {
  it('preview counts, send to selected recipients, read count via O9.1 and the notification', async () => {
    const star = await newOfficer();
    const a = await newOfficer();
    const b = await officer([w.district.id], { login: false });
    const c = await newOfficer();
    const suspended = await newOfficer();
    await prisma.officerProfile.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } });
    const base = {
      category: 'EMPLOYEE_OF_THE_MONTH',
      officerId: star.id,
      period: 'November 2026',
      title: 'Employee of the Month',
      message: 'Congratulations for 100% visit coverage in Shirur block.',
      rewardDetails: 'Certificate',
    };
    const bad = await call('post', '/recognitions/preview', {
      ...base,
      officerId: suspended.id,
      recipients: { mode: 'SELECTED', officerIds: [a.id, suspended.id] },
    });
    expect(bad.body.error.details).toEqual([
      { field: 'body.officerId', message: 'Choose an active officer.' },
      { field: 'body.recipients.officerIds.1', message: `${suspended.code} is not an active officer.` },
    ]);
    const allPreview = await call('post', '/recognitions/preview', { ...base, recipients: { mode: 'ALL' } });
    expect(allPreview.body.data.recipientCount).toBe(await prisma.officerProfile.count({ where: { deletedAt: null, status: 'ACTIVE' } }));
    const recipients = { mode: 'SELECTED', officerIds: [a.id, b.id, c.id] };
    const preview = await call('post', '/recognitions/preview', { ...base, recipients });
    expect(preview.body.data).toMatchObject({
      recipientCount: 3,
      reachable: 2,
      withoutLogin: 1,
      announcement: { sentAt: null, sentBy: 'SCT Admin', recognisedEmployee: { id: star.id, name: star.name } },
    });
    expect(await prisma.recognition.count({ where: { officerId: star.id } })).toBe(0);

    const sent = await call('post', '/recognitions', { ...base, recipients });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    const id = sent.body.data.id as string;
    expect(sent.body.data).toMatchObject({ recipientCount: 3, readCount: 0, recipientsMode: 'SELECTED' });
    const [n] = await notes(a.userId!, 'RECOGNITION_ANNOUNCEMENT');
    expect(n!.title).toBe('Employee of the Month');
    expect(n!.message).toBe(`Employee of the Month – November 2026: congratulations to ${star.name}!`);
    expect(n!.deepLink).toEqual({ screen: 'ANNOUNCEMENT_DETAILS', params: { announcementId: id } });
    expect(await prisma.auditLog.count({ where: { action: 'RECOGNITION_SENT', entityId: id } })).toBe(1);

    const opened = await as(a.session!).get(`/officer/announcements/${id}`);
    expect(opened.status).toBe(200);
    expect(opened.body.data).toMatchObject({
      announcementId: id,
      period: 'November 2026',
      rewardDetails: 'Certificate',
      sentBy: 'SCT Admin',
    });
    expect(opened.body.data.recognisedEmployee.photoUrl).toContain('/files/');
    expect((await as(star.session!).get(`/officer/announcements/${id}`)).status).toBe(404);
    await prisma.notification.updateMany({ where: { userId: c.userId!, type: 'RECOGNITION_ANNOUNCEMENT' }, data: { readAt: new Date() } });
    const detail = await get<{ readCount: number; recipients: { officer: { id: string }; hasLogin: boolean; readAt: string | null }[] }>(
      `/recognitions/${id}`,
    );
    expect(detail.readCount).toBe(2);
    const byId = new Map(detail.recipients.map((r) => [r.officer.id, r]));
    expect(byId.get(b.id)).toMatchObject({ hasLogin: false, readAt: null });
    expect(byId.get(a.id)!.readAt).not.toBeNull();
    expect(byId.get(c.id)!.readAt).not.toBeNull();

    const own = await adminUser({ 'recognitions:list': 'OWN', 'recognitions:view': 'OWN', 'recognitions:create': 'ALL' });
    expect((await api().get(`${P}/recognitions/${id}`).set(bearer(own.session.token))).status).toBe(404);
    const mine = await api()
      .post(`${P}/recognitions`)
      .set(bearer(own.session.token))
      .send({ ...base, category: 'EMPLOYEE_OF_THE_YEAR', recipients: { mode: 'SELECTED', officerIds: [a.id] } });
    expect(mine.status).toBe(201);
    const ownList = await api().get(`${P}/recognitions`).set(bearer(own.session.token));
    expect(ownList.body.data.map((x: { id: string }) => x.id)).toEqual([mine.body.data.id]);
    const officers = await get<{ id: string; hasLogin: boolean }[]>(`/recognitions/officers?search=${b.code}`);
    expect(officers).toEqual([expect.objectContaining({ id: b.id, hasLogin: false })]);
    const listOnly = await adminUser({ 'recognitions:list': 'ALL' });
    expect((await api().post(`${P}/recognitions/preview`).set(bearer(listOnly.session.token)).send({})).status).toBe(403);
  });
});

describe('Officer app: my distributors (O7)', () => {
  it('period counts only (no amounts), activity with type filter; not mine → 403; dates required', async () => {
    const o = await newOfficer();
    const d = await distributor(w, { officerId: o.id });
    await prisma.distributorProfile.update({ where: { id: d.id }, data: { verificationStatus: 'APPROVED', villageId: w.village.id } });
    const other = await distributor(w);
    const f = await farmerOf(null, { distributorId: d.id });
    const purposeId = (await prisma.masterValue.findFirstOrThrow({ where: { type: 'visit_purpose_distributor', isActive: true } })).id;
    const visit = await as(d.session!).post('/distributor/farm-visits', {
      farmerId: f.id,
      purposeId,
      remarks: null,
      photos: [livePhoto(await upload('FARM_VISIT_PHOTO', d.session!))],
    });
    expect(visit.status, JSON.stringify(visit.body)).toBe(201);
    await prisma.farmerSale.create({
      data: {
        saleNo: `FS-${uid()}`,
        distributorId: d.id,
        sellerTierId: w.tier.id,
        farmerId: f.id,
        farmerVillageId: w.village.id,
        areaResult: 'WITHIN_AREA',
        totalAmount: 1234,
        parties: {},
      },
    });

    const list = await as(o.session!).get(`/officer/distributors?from=${day(-1)}&to=${day(0)}`);
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual([
      expect.objectContaining({
        distributorId: d.id,
        firmName: d.businessName,
        role: w.tier.name,
        area: { division: null, block: w.taluka.name, village: w.village.name },
        summary: { totalVisits: 1, completedTasks: 0, salesCount: 1 },
      }),
    ]);
    expect(JSON.stringify(list.body)).not.toContain('1234');
    const defaults = await as(o.session!).get('/officer/distributors');
    expect(defaults.body.meta).toMatchObject({ to: day(0) });

    const noDates = await as(o.session!).get(`/officer/distributors/${d.id}/activity`);
    expect(noDates.body.error.details).toEqual([{ field: 'body.from', message: 'Choose a date range.' }]);
    const activity = await as(o.session!).get(`/officer/distributors/${d.id}/activity?from=${day(-1)}&to=${day(0)}`);
    expect(activity.status, JSON.stringify(activity.body)).toBe(200);
    expect(activity.body.data.summary).toEqual({
      totalVisits: 1,
      completedTasks: 0,
      salesCount: 1,
      pendingTasks: 0,
      overdueTasks: 0,
      farmerCount: 1,
    });
    expect(activity.body.data.activities.map((x: { type: string }) => x.type).sort()).toEqual(['FARM_VISIT', 'SALE']);
    expect(activity.body.data.activities.find((x: { type: string }) => x.type === 'SALE')).toMatchObject({
      title: 'Farmer sale invoice',
      village: w.village.name,
      status: 'COMPLETED',
    });
    expect(activity.body.meta.total).toBe(2);
    const visitsOnly = await as(o.session!).get(`/officer/distributors/${d.id}/activity?from=${day(-1)}&to=${day(0)}&type=FARM_VISIT`);
    expect(visitsOnly.body.data.activities).toEqual([
      expect.objectContaining({ type: 'FARM_VISIT', status: 'NOT_APPLICABLE', village: w.village.name }),
    ]);
    const notMine = await as(o.session!).get(`/officer/distributors/${other.id}/activity?from=${day(-1)}&to=${day(0)}`);
    expect(notMine.status).toBe(403);
    expect(notMine.body.error.code).toBe('NOT_ASSIGNED');
    expect((await as(o.session!).get(`/officer/distributors?from=${day(0)}&to=${day(-1)}`)).status).toBe(422);
  });
});
