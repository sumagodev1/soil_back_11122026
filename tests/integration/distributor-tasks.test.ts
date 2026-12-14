import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { api, bearer, P, prisma, superAdmin } from '../helpers/api';
import { call, get, ok } from '../helpers/meetings';
import { adminUser, at, distributor, fieldWorld, livePhoto, notes, upload, type FieldWorld, type TestDistributor } from '../helpers/tasks';
import { markDistributorTasksOverdue, sendDistributorDueReminders } from '../../src/modules/field-work/tasks.jobs';

/** Step 18a: Distributor tasks (Admin Panel DA22–DA23, Distributor app D10.1–D10.3). ONE tier for the whole file. */
let w: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
});

const body = (extra: Record<string, unknown> = {}) => ({
  title: 'Visit village farmers',
  taskTypeId: w.taskType.id,
  instructions: 'Meet the farmers and note their feedback.',
  villageId: null,
  dueAt: at(24 * 60),
  photoRequired: false,
  ...extra,
});
type Created = { taskId: string; created: number; notified: number };
const create = (extra: Record<string, unknown> = {}) => ok<Created>('/distributor-tasks', body(extra));
const copyOf = (taskId: string, distributorId: string) =>
  prisma.distributorTask.findUniqueOrThrow({ where: { batchId_distributorId: { batchId: taskId, distributorId } } });
const app = (d: TestDistributor) => ({
  get: (path: string) => api().get(`${P}/distributor${path}`).set(bearer(d.session!.token)),
  post: (path: string, b: unknown, key?: string) => {
    const r = api().post(`${P}/distributor${path}`).set(bearer(d.session!.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(b as object);
  },
});

describe('Distributor tasks: create and audience', () => {
  it('SELECTED: one copy per distributor, each notified; inactive / unknown ids refused per index', async () => {
    const [d1, d2] = [await distributor(w), await distributor(w)];
    const suspended = await distributor(w, { status: 'SUSPENDED' });
    const r = await create({ audience: { mode: 'SELECTED', distributorIds: [d1.id, d2.id, d1.id] } });
    expect(r).toMatchObject({ created: 2, notified: 2 });
    const copies = await prisma.distributorTask.findMany({ where: { batchId: r.taskId } });
    expect(copies.map((c) => c.distributorId).sort()).toEqual([d1.id, d2.id].sort());
    expect(copies.every((c) => c.status === 'PENDING' && c.title === 'Visit village farmers')).toBe(true);
    const [n] = await notes(d1.userId!, 'DISTRIBUTOR_TASK_ASSIGNED');
    expect(n!.title).toBe('New task: Visit village farmers');
    expect(n!.deepLink).toEqual({ screen: 'TASK_DETAILS', params: { taskId: copies.find((c) => c.distributorId === d1.id)!.id } });

    const bad = await call(
      'post',
      '/distributor-tasks',
      body({ audience: { mode: 'SELECTED', distributorIds: [d1.id, suspended.id, randomUUID()] } }),
    );
    expect(bad.status).toBe(422);
    expect(bad.body.error.details).toEqual([
      { field: 'body.audience.distributorIds.1', message: `${suspended.code} is not an active distributor.` },
      { field: 'body.audience.distributorIds.2', message: 'Distributor not found.' },
    ]);
  });

  it('FILTERED: role AND area overlap; inactive accounts excluded; preview counts; empty filters and > 2000 refused', async () => {
    const inDistrict = await distributor(w, { areaIds: [w.district2.id] });
    const noLogin = await distributor(w, { areaIds: [w.district2.id], login: false });
    await distributor(w, { areaIds: [w.district2.id], status: 'SUSPENDED' });
    const audience = { mode: 'FILTERED', tierIds: [w.tier.id], locationIds: [w.district2.id] };
    const preview = (await call('post', '/distributor-tasks/audience-preview', { audience })).body.data;
    expect(preview).toEqual({ matched: 2, reachable: 1, withoutLogin: 1, max: 2000 });
    const r = await create({ audience });
    expect(r).toMatchObject({ created: 2, notified: 1 });
    const ids = (await prisma.distributorTask.findMany({ where: { batchId: r.taskId } })).map((c) => c.distributorId).sort();
    expect(ids).toEqual([inDistrict.id, noLogin.id].sort());
    const detail = await get<{ audienceLabel: string; state: string; counts: { total: number } }>(`/distributor-tasks/${r.taskId}`);
    expect(detail).toMatchObject({ state: 'OPEN', counts: { total: 2 } });
    expect(detail.audienceLabel).toContain('Roles:');

    const empty = await call('post', '/distributor-tasks', body({ audience: { mode: 'FILTERED', tierIds: [], locationIds: [] } }));
    expect(empty.body.error.details).toEqual([{ field: 'body.audience', message: 'Choose distributors or at least one filter.' }]);
    const many = Array.from({ length: 2001 }, () => randomUUID());
    const tooMany = await call('post', '/distributor-tasks', body({ audience: { mode: 'SELECTED', distributorIds: many } }));
    expect(tooMany.status).toBe(422);
    expect(tooMany.body.error.details[0].message).toBe('This audience has 2001 distributors. Narrow it to 2,000 or fewer.');
    const none = await call(
      'post',
      '/distributor-tasks',
      body({ audience: { mode: 'FILTERED', tierIds: [w.tier.id], locationIds: [randomUUID()] } }),
    );
    expect(none.body.error.details).toEqual([{ field: 'body.audience', message: 'No active distributors match this audience.' }]);
  });

  it('field rules: task type, village, due time in the future; never a farmer field', async () => {
    const d = await distributor(w);
    const audience = { mode: 'SELECTED', distributorIds: [d.id] };
    const res = await call(
      'post',
      '/distributor-tasks',
      body({ audience, taskTypeId: w.priority.id, villageId: w.district.id, dueAt: at(-5) }),
    );
    expect(res.status).toBe(422);
    expect(res.body.error.details).toEqual([
      { field: 'body.taskTypeId', message: 'Choose a task type.' },
      { field: 'body.villageId', message: 'Choose a village.' },
      { field: 'body.dueAt', message: 'Due date and time must be later than now.' },
    ]);
    expect((await call('post', '/distributor-tasks', body({ audience, farmerId: randomUUID() }))).status).toBe(422);
    const r = await create({ audience, villageId: w.village.id });
    const t = await get<{ village: { path: string } }>(`/distributor-tasks/${r.taskId}`);
    expect(t.village.path).toBe(`${w.village.name}, ${w.taluka.name}, ${w.district.name}`);
  });
});

describe('Distributor app: tasks and the completion report', () => {
  let d: TestDistributor;
  let other: TestDistributor;
  beforeAll(async () => {
    d = await distributor(w);
    other = await distributor(w);
  });

  it('lists own copies by tab; another distributor’s copy is 404; unknown tab 422', async () => {
    const today = await create({ title: 'Due today task', audience: { mode: 'SELECTED', distributorIds: [d.id, other.id] } });
    const todayCopy = await copyOf(today.taskId, d.id);
    await prisma.distributorTask.update({ where: { id: todayCopy.id }, data: { dueAt: new Date(Date.now() + 60_000) } });
    const late = await create({ title: 'Overdue task', audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const lateCopy = await copyOf(late.taskId, d.id);
    await prisma.distributorTask.update({ where: { id: lateCopy.id }, data: { status: 'OVERDUE', overdueAt: new Date() } });

    const tab = async (t: string) => (await app(d).get(`/tasks?tab=${t}&limit=100`)).body.data as { taskId: string; status: string }[];
    expect((await tab('TODAY')).map((x) => x.taskId)).toContain(todayCopy.id);
    expect((await tab('PENDING')).map((x) => x.taskId)).toContain(todayCopy.id);
    expect((await tab('OVERDUE')).map((x) => x.taskId)).toEqual(expect.arrayContaining([lateCopy.id]));
    expect((await tab('PENDING')).map((x) => x.taskId)).not.toContain(lateCopy.id);
    expect((await app(d).get('/tasks?tab=LATER')).status).toBe(422);

    const detail = (await app(d).get(`/tasks/${todayCopy.id}`)).body.data;
    expect(detail).toMatchObject({ taskId: todayCopy.id, status: 'PENDING', canSubmitReport: true, report: null, reviewStatus: null });
    expect(detail).not.toHaveProperty('farmer');
    expect((await app(other).get(`/tasks/${todayCopy.id}`)).status).toBe(404);
    expect((await app(other).post(`/tasks/${todayCopy.id}/report`, { completionRemarks: 'Not my task at all.' })).status).toBe(404);
  });

  it('report: photo required, live-camera rules, farm visit refused, idempotent repeat, then 409', async () => {
    const r = await create({ photoRequired: true, audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const copy = await copyOf(r.taskId, d.id);
    const remarks = 'Met twelve farmers in the village.';
    let res = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks });
    expect(res.body.error.details).toEqual([{ field: 'body.photo', message: 'Take a photo of the work to submit this report.' }]);
    const key = await upload('TASK_REPORT_PHOTO', d.session!);
    res = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks, photo: livePhoto(key, { source: 'GALLERY' }) });
    expect(res.body.error.details).toEqual([{ field: 'body.photo.source', message: 'Use the in-app camera to take the photo.' }]);
    res = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks, photo: livePhoto(key, { accuracyM: 120 }) });
    expect(res.body.error.details).toEqual([
      { field: 'body.photo.accuracyM', message: 'Location is not accurate enough (120 m). Move to an open area and retake the photo.' },
    ]);
    res = await app(d).post(`/tasks/${copy.id}/report`, {
      completionRemarks: remarks,
      photo: livePhoto(key, { capturedAt: at(-60 * 24 * 3) }),
    });
    expect(res.body.error.details).toEqual([{ field: 'body.photo.capturedAt', message: 'Retake the photo.' }]);
    res = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks, photo: livePhoto(key), farmVisitId: randomUUID() });
    expect(res.body.error.details).toEqual([{ field: 'body.farmVisitId', message: 'Choose one of your farm visits for this task.' }]);
    expect((await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: 'short', photo: livePhoto(key) })).status).toBe(422);

    res = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks, photo: livePhoto(key) }, 'rep-1');
    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Report submitted');
    expect(res.body.data).toMatchObject({ taskId: copy.id, status: 'COMPLETED' });
    const again = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks, photo: livePhoto(key) }, 'rep-1');
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual(res.body.data);
    const twice = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: remarks }, 'rep-2');
    expect(twice.status).toBe(409);
    expect(twice.body.error.message).toBe('This task is already completed.');
    expect(await prisma.distributorTaskReport.count({ where: { taskId: copy.id } })).toBe(1);
    const stored = await copyOf(r.taskId, d.id);
    expect(stored).toMatchObject({ status: 'COMPLETED', reviewStatus: 'NOT_REVIEWED' });

    const detail = (await app(d).get(`/tasks/${copy.id}`)).body.data;
    expect(detail.report.photo).toMatchObject({ fileKey: key, accuracyM: 10 });
    expect(detail.canSubmitReport).toBe(false);
    // The admin opens the photo (file access rule 'distributor_task').
    expect((await call('get', `/files/url?fileKey=${encodeURIComponent(key)}`)).status).toBe(200);
  });

  it('a report after the due time is COMPLETED_LATE; a cancelled copy refuses the report', async () => {
    const r = await create({ audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const copy = await copyOf(r.taskId, d.id);
    await prisma.distributorTask.update({ where: { id: copy.id }, data: { dueAt: new Date(Date.now() - 60_000) } });
    const res = await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: 'Done a little after the due time.' });
    expect(res.body.data.status).toBe('COMPLETED_LATE');
    expect((await prisma.distributorTaskReport.findUniqueOrThrow({ where: { taskId: copy.id } })).isLate).toBe(true);

    const c = await create({ audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    expect((await call('post', `/distributor-tasks/${c.taskId}/cancel`, {})).status).toBe(200);
    const cc = await copyOf(c.taskId, d.id);
    const refused = await app(d).post(`/tasks/${cc.id}/report`, { completionRemarks: 'Trying after the cancel.' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.message).toBe('This task was cancelled by Admin.');
    expect((await app(d).get('/tasks?tab=COMPLETED&limit=100')).body.data.map((x: { taskId: string }) => x.taskId)).toContain(cc.id);
  });

  it('the report alerts admins who can list AND open the task, and Super Admins', async () => {
    const both = await adminUser({ 'distributor_tasks:list': 'ALL', 'distributor_tasks:view': 'ALL' });
    const listOnly = await adminUser({ 'distributor_tasks:list': 'ALL' });
    const admin = await superAdmin();
    const r = await create({ title: 'Alert check task', audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const copy = await copyOf(r.taskId, d.id);
    await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: 'Finished the alert check.' });
    const [n] = await notes(both.userId, 'DISTRIBUTOR_TASK_REPORT_ADMIN');
    expect(n!.message).toBe(`${d.businessName} submitted the report for "Alert check task" (Completed).`);
    expect(n!.deepLink).toEqual({ screen: 'DISTRIBUTOR_TASK', params: { taskId: r.taskId, distributorId: d.id } });
    expect(await notes(listOnly.userId, 'DISTRIBUTOR_TASK_REPORT_ADMIN')).toHaveLength(0);
    expect((await notes(admin.user.id, 'DISTRIBUTOR_TASK_REPORT_ADMIN')).length).toBeGreaterThan(0);
  });
});

describe('Distributor tasks: edit, cancel, remind, review', () => {
  it('edit changes the open copies only; an Overdue copy goes back to Pending; stale form 409', async () => {
    const [a, b, c] = [await distributor(w), await distributor(w), await distributor(w)];
    const r = await create({ audience: { mode: 'SELECTED', distributorIds: [a.id, b.id, c.id] } });
    const done = await copyOf(r.taskId, a.id);
    await app(a).post(`/tasks/${done.id}/report`, { completionRemarks: 'Finished before the edit.' });
    const overdue = await copyOf(r.taskId, b.id);
    await prisma.distributorTask.update({ where: { id: overdue.id }, data: { status: 'OVERDUE', overdueAt: new Date() } });
    const before = await get<{ updatedAt: string }>(`/distributor-tasks/${r.taskId}`);

    const res = await call(
      'put',
      `/distributor-tasks/${r.taskId}`,
      body({ title: 'Visit village farmers again', dueAt: at(48 * 60), expectedUpdatedAt: before.updatedAt }),
    );
    expect(res.status).toBe(200);
    expect(res.body.data.title).toBe('Visit village farmers again');
    expect((await copyOf(r.taskId, a.id)).title).toBe('Visit village farmers');
    expect(await copyOf(r.taskId, b.id)).toMatchObject({ title: 'Visit village farmers again', status: 'PENDING', overdueAt: null });
    expect((await copyOf(r.taskId, c.id)).title).toBe('Visit village farmers again');
    expect(await notes(c.userId!, 'DISTRIBUTOR_TASK_UPDATED')).toHaveLength(1);
    expect(await notes(a.userId!, 'DISTRIBUTOR_TASK_UPDATED')).toHaveLength(0);

    const stale = await call('put', `/distributor-tasks/${r.taskId}`, body({ expectedUpdatedAt: before.updatedAt }));
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This task was changed by someone else. Reload it and try again.');
  });

  it('cancel a subset, then the rest; members only; nothing open → 409', async () => {
    const [a, b] = [await distributor(w), await distributor(w)];
    const outsider = await distributor(w);
    const r = await create({ audience: { mode: 'SELECTED', distributorIds: [a.id, b.id] } });
    const notMember = await call('post', `/distributor-tasks/${r.taskId}/cancel`, { distributorIds: [outsider.id] });
    expect(notMember.body.error.details).toEqual([
      { field: 'body.distributorIds.0', message: 'This distributor has no copy of this task.' },
    ]);
    const one = await call('post', `/distributor-tasks/${r.taskId}/cancel`, { distributorIds: [a.id], reason: 'Moved to another task' });
    expect(one.body.data).toEqual({ affected: 1 });
    expect(await copyOf(r.taskId, a.id)).toMatchObject({ status: 'CANCELLED', cancelReason: 'Moved to another task' });
    expect((await copyOf(r.taskId, b.id)).status).toBe('PENDING');
    expect(await notes(a.userId!, 'DISTRIBUTOR_TASK_CANCELLED')).toHaveLength(1);
    expect((await call('post', `/distributor-tasks/${r.taskId}/cancel`, {})).body.data).toEqual({ affected: 1 });
    const none = await call('post', `/distributor-tasks/${r.taskId}/cancel`, {});
    expect(none.status).toBe(409);
    expect(none.body.error.message).toBe('This task has no open copies to cancel.');
    expect((await get<{ state: string }>(`/distributor-tasks/${r.taskId}`)).state).toBe('CANCELLED');
    const edit = await call('put', `/distributor-tasks/${r.taskId}`, body());
    expect(edit.body.error.message).toBe('This task has no open copies to edit.');
  });

  it('Send Reminder: open copies only, at most every 10 minutes; edit form version unchanged', async () => {
    const d = await distributor(w);
    const r = await create({ audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const before = await get<{ updatedAt: string }>(`/distributor-tasks/${r.taskId}`);
    expect((await call('post', `/distributor-tasks/${r.taskId}/remind`)).body.data).toEqual({ affected: 1 });
    expect(await notes(d.userId!, 'DISTRIBUTOR_TASK_REMINDER')).toHaveLength(1);
    const again = await call('post', `/distributor-tasks/${r.taskId}/remind`);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe('A reminder was sent less than 10 minutes ago.');
    const after = await get<{ updatedAt: string; lastRemindedAt: string }>(`/distributor-tasks/${r.taskId}`);
    expect(after.updatedAt).toBe(before.updatedAt);
    await prisma.distributorTaskBatch.update({ where: { id: r.taskId }, data: { lastRemindedAt: new Date(Date.now() - 11 * 60_000) } });
    expect((await call('post', `/distributor-tasks/${r.taskId}/remind`)).status).toBe(200);
    await call('post', `/distributor-tasks/${r.taskId}/cancel`, {});
    await prisma.distributorTaskBatch.update({ where: { id: r.taskId }, data: { lastRemindedAt: null } });
    expect((await call('post', `/distributor-tasks/${r.taskId}/remind`)).body.error.message).toBe(
      'No distributor has a pending task to remind.',
    );
  });

  it('review: needs a report, once only, never changes the status; the distributor is told', async () => {
    const d = await distributor(w);
    const r = await create({ audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const url = `/distributor-tasks/${r.taskId}/assignees/${d.id}/review`;
    expect((await call('post', url, {})).body.error.message).toBe('This task has no report to review yet.');
    const copy = await copyOf(r.taskId, d.id);
    await app(d).post(`/tasks/${copy.id}/report`, { completionRemarks: 'Finished the field visit.' });
    const res = await call('post', url, { remarks: '  Good work  ' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      status: 'COMPLETED',
      reviewStatus: 'REVIEWED',
      review: { status: 'REVIEWED', remarks: 'Good work' },
    });
    expect((await call('post', url, {})).body.error.message).toBe('This report is already reviewed.');
    expect(await notes(d.userId!, 'DISTRIBUTOR_TASK_REVIEWED')).toHaveLength(1);
    expect((await app(d).get(`/tasks/${copy.id}`)).body.data).toMatchObject({ reviewStatus: 'REVIEWED', reviewRemarks: 'Good work' });
    const rows = (await call('get', `/distributor-tasks/${r.taskId}/assignees`)).body.data;
    expect(rows[0]).toMatchObject({ reviewStatus: 'REVIEWED', remarksPreview: 'Finished the field visit.' });
    expect((await call('get', `/distributor-tasks/${r.taskId}/assignees/${randomUUID()}`)).status).toBe(404);
  });
});

describe('Distributor tasks: lists, exports, scope, jobs', () => {
  it('list filters, counts and exports', async () => {
    const d = await distributor(w);
    const r = await create({ title: `Filter me ${w.s}`, audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const list = await call('get', `/distributor-tasks?search=${encodeURIComponent(`Filter me ${w.s}`)}&state=OPEN&distributorId=${d.id}`);
    expect(list.body.data.map((t: { id: string }) => t.id)).toEqual([r.taskId]);
    expect((await call('get', '/distributor-tasks?from=2026-12-10&to=2026-12-01')).body.error.details).toEqual([
      { field: 'query.to', message: 'End date cannot be earlier than start date.' },
    ]);
    const counts = await get<{ openTasks: number }>('/distributor-tasks/counts');
    expect(counts.openTasks).toBeGreaterThan(0);
    const csv = await call('get', `/distributor-tasks/export?format=csv&search=${encodeURIComponent(`Filter me ${w.s}`)}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-disposition']).toMatch(/distributor-tasks-\d{8}\.csv/);
    expect(csv.text).toContain('Title,Type,Village,Due,Photo required,Distributors');
    const rep = await call('get', `/distributor-tasks/${r.taskId}/assignees/export?format=xlsx`);
    expect(rep.status).toBe(200);
    expect(rep.headers['content-disposition']).toMatch(/distributor-task-reports-\d{8}\.xlsx/);
  });

  it('list: the newest created task first by default (not the due time)', async () => {
    const d = await distributor(w);
    const audience = { mode: 'SELECTED', distributorIds: [d.id] };
    const older = await create({ title: `Older ${w.s}`, dueAt: at(48 * 60), audience });
    const newer = await create({ title: `Newer ${w.s}`, dueAt: at(24 * 60), audience });
    const ids = async (q = '') =>
      (await call('get', `/distributor-tasks?distributorId=${d.id}${q}`)).body.data.map((t: { id: string }) => t.id);
    expect(await ids()).toEqual([newer.taskId, older.taskId]);
    expect(await ids('&sortBy=dueAt&sortOrder=desc')).toEqual([older.taskId, newer.taskId]);
  });

  it('permissions and OWN scope', async () => {
    const none = await adminUser({ 'distributors:list': 'ALL' });
    expect((await call('get', '/distributor-tasks', undefined, none.session)).status).toBe(403);
    const own = await adminUser({
      'distributor_tasks:list': 'OWN',
      'distributor_tasks:view': 'OWN',
      'distributor_tasks:create': 'OWN',
      'distributor_tasks:edit': 'OWN',
      'distributors:create': 'OWN',
    });
    const theirs = await distributor(w);
    const mine = await distributor(w, { creator: own.session });
    const refused = await call(
      'post',
      '/distributor-tasks',
      body({ audience: { mode: 'SELECTED', distributorIds: [theirs.id] } }),
      own.session,
    );
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('You can only assign tasks to distributors you created.');
    const filtered = await call(
      'post',
      '/distributor-tasks/audience-preview',
      { audience: { mode: 'FILTERED', tierIds: [w.tier.id], locationIds: [] } },
      own.session,
    );
    expect(filtered.body.data.matched).toBe(1);
    const res = await call('post', '/distributor-tasks', body({ audience: { mode: 'SELECTED', distributorIds: [mine.id] } }), own.session);
    expect(res.status).toBe(201);
    const others = await create({ audience: { mode: 'SELECTED', distributorIds: [theirs.id] } });
    const list = (await call('get', '/distributor-tasks?limit=100', undefined, own.session)).body.data.map((t: { id: string }) => t.id);
    expect(list).toEqual([res.body.data.taskId]);
    expect((await call('get', `/distributor-tasks/${others.taskId}`, undefined, own.session)).status).toBe(403);
    expect((await call('post', `/distributor-tasks/${others.taskId}/remind`, undefined, own.session)).status).toBe(403);
  });

  it('jobs: Pending past due → Overdue (notified once); due-today reminder once per day', async () => {
    const d = await distributor(w);
    const r = await create({ title: 'Job check task', audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const copy = await copyOf(r.taskId, d.id);
    await prisma.distributorTask.update({ where: { id: copy.id }, data: { dueAt: new Date(Date.now() - 1000) } });
    await markDistributorTasksOverdue();
    await markDistributorTasksOverdue();
    expect(await copyOf(r.taskId, d.id)).toMatchObject({ status: 'OVERDUE' });
    expect(await notes(d.userId!, 'DISTRIBUTOR_TASK_OVERDUE')).toHaveLength(1);

    const t = await create({ title: 'Due today job task', audience: { mode: 'SELECTED', distributorIds: [d.id] } });
    const tc = await copyOf(t.taskId, d.id);
    // Due later today (IST): just before midnight.
    const istDay = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    await prisma.distributorTask.update({ where: { id: tc.id }, data: { dueAt: new Date(`${istDay}T23:59:00+05:30`) } });
    await sendDistributorDueReminders();
    await sendDistributorDueReminders();
    expect(await notes(d.userId!, 'DISTRIBUTOR_TASK_DUE_TODAY')).toHaveLength(1);
  });
});
