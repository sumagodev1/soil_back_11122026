import { beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { api, bearer, P, prisma, superAdmin, type Session } from '../helpers/api';
import { call, day, get, ok } from '../helpers/meetings';
import {
  adminUser,
  at,
  fieldWorld,
  livePhoto,
  notes,
  officer,
  roleUser,
  upload,
  type FieldWorld,
  type TestOfficer,
} from '../helpers/tasks';
import { markOfficerTasksOverdue, sendOfficerEndReminders } from '../../src/modules/field-work/tasks.jobs';

/** Step 18a: Officer tasks (A08), task reports (A09), Daily Work Reports (A10) and the Officer app (O2, O3.1). */
let w: FieldWorld;
beforeAll(async () => {
  w = await fieldWorld();
});

const fields = (extra: Record<string, unknown> = {}) => ({
  title: 'Visit demo plots',
  description: 'Check the demo plots and meet the farmers.',
  startAt: at(5),
  endAt: at(24 * 60),
  priorityId: w.priority.id,
  categoryId: w.category.id,
  attachmentFileKeys: [],
  ...extra,
});
type CreateResult = { batchId: string; created: number; notified: number; taskIds: string[] };
const assign = (officerIds: string[], extra: Record<string, unknown> = {}) =>
  ok<CreateResult>('/officer-tasks', { ...fields(extra), audience: { mode: 'SELECTED', officerIds } });
const officerApp = (s: Session) => ({
  get: (path: string) => api().get(`${P}/officer${path}`).set(bearer(s.token)),
  post: (path: string, b: unknown = {}, key?: string) => {
    const r = api().post(`${P}/officer${path}`).set(bearer(s.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(b as object);
  },
  put: (path: string, b: unknown) =>
    api()
      .put(`${P}/officer${path}`)
      .set(bearer(s.token))
      .send(b as object),
});
const task = (id: string) => prisma.officerTask.findUniqueOrThrow({ where: { id } });
const events = async (id: string) =>
  (await prisma.officerTaskEvent.findMany({ where: { taskId: id }, orderBy: [{ at: 'asc' }, { id: 'asc' }] })).map((e) => e.event);

describe('Officer tasks: admin create and field rules', () => {
  it('SELECTED, by Position and by District: one copy each, shared attachments, each officer notified', async () => {
    const o1 = await officer([w.district.id], { designationId: w.designation.id });
    const o2 = await officer([w.district2.id]);
    const off = await officer([w.district.id], { designationId: w.designation.id, login: false });
    await prisma.officerProfile.update({ where: { id: off.id }, data: { status: 'SUSPENDED' } });
    const file = await upload('TASK_ATTACHMENT');
    const r = await assign([o1.id, o2.id], { attachmentFileKeys: [file] });
    expect(r).toMatchObject({ created: 2, notified: 2 });
    const copies = await prisma.officerTask.findMany({ where: { batchId: r.batchId } });
    expect(copies.every((t) => t.source === 'ADMIN_ASSIGNED' && t.attachmentKeys[0] === file)).toBe(true);
    const detail = await get<{
      attachments: { fileKey: string }[];
      batchSize: number;
      history: { event: string }[];
      createdBy: { kind: string };
    }>(`/officer-tasks/${r.taskIds[0]}`);
    expect(detail).toMatchObject({
      batchSize: 2,
      attachments: [{ fileKey: file }],
      history: [{ event: 'CREATED' }],
      createdBy: { kind: 'ADMIN' },
    });
    const [n] = await notes(o1.userId!, 'OFFICER_TASK_ASSIGNED');
    expect(n!.title).toBe('New task: Visit demo plots');
    // The officer opens the shared attachment (file access 'officer_task_batch').
    expect(
      (
        await api()
          .get(`${P}/files/url?fileKey=${encodeURIComponent(file)}`)
          .set(bearer(o1.session!.token))
      ).status,
    ).toBe(200);

    const byPosition = await ok<CreateResult>('/officer-tasks', {
      ...fields(),
      audience: { mode: 'FILTERED', designationIds: [w.designation.id], districtIds: [] },
    });
    const pos = (await prisma.officerTask.findMany({ where: { batchId: byPosition.batchId } })).map((t) => t.officerId);
    expect(pos).toContain(o1.id);
    expect(pos).not.toContain(o2.id);
    expect(pos).not.toContain(off.id);
    const preview = (
      await call('post', '/officer-tasks/audience-preview', {
        audience: { mode: 'FILTERED', designationIds: [], districtIds: [w.district2.id] },
      })
    ).body.data;
    expect(preview).toMatchObject({ matched: 1, reachable: 1, max: 500 });

    const bad = await call('post', '/officer-tasks', { ...fields(), audience: { mode: 'SELECTED', officerIds: [off.id] } });
    expect(bad.body.error.details).toEqual([{ field: 'body.audience.officerIds.0', message: `${off.code} is not an active officer.` }]);
    const none = await call('post', '/officer-tasks', {
      ...fields(),
      audience: { mode: 'FILTERED', designationIds: [], districtIds: [randomUUID()] },
    });
    expect(none.body.error.details).toEqual([{ field: 'body.audience', message: 'No active officers match this audience.' }]);
  });

  it('dates, priority, category and attachment rules', async () => {
    const o = await officer([w.district.id]);
    const audience = { mode: 'SELECTED', officerIds: [o.id] };
    let res = await call('post', '/officer-tasks', { ...fields({ startAt: at(60), endAt: at(30) }), audience });
    expect(res.body.error.details).toEqual([{ field: 'body.endAt', message: 'End date and time must be later than start date and time.' }]);
    res = await call('post', '/officer-tasks', {
      ...fields({ startAt: at(-3 * 24 * 60), endAt: at(-60), priorityId: w.category.id, categoryId: w.priority.id }),
      audience,
    });
    expect(res.body.error.details).toEqual([
      { field: 'body.startAt', message: 'Start date cannot be before today.' },
      { field: 'body.endAt', message: 'End date and time cannot be in the past.' },
      { field: 'body.priorityId', message: 'Choose a priority.' },
      { field: 'body.categoryId', message: 'Choose a category.' },
    ]);
    const six = Array.from({ length: 6 }, (_, i) => `k${i}`);
    res = await call('post', '/officer-tasks', { ...fields({ attachmentFileKeys: six }), audience });
    expect(res.body.error.details).toEqual([{ field: 'body.attachmentFileKeys', message: 'Attach up to 5 files.' }]);
    const pre = await call('post', '/uploads/presign', {
      purpose: 'TASK_ATTACHMENT',
      fileName: 'a.zip',
      mimeType: 'application/zip',
      sizeBytes: 10,
    });
    expect(pre.status).toBe(400);
    expect(pre.body.error.message).toBe('Only PDF, JPG, PNG, Word or Excel files up to 10 MB are allowed.');
  });
});

describe('Officer app: own tasks, start and complete', () => {
  let me: TestOfficer;
  let other: TestOfficer;
  beforeAll(async () => {
    me = await officer([w.district.id], { name: 'Mahesh' });
    other = await officer([w.district.id], { name: 'Other' });
  });

  it('guard: officers only; own tasks only (another officer’s task 404)', async () => {
    const dist = await roleUser('DISTRIBUTOR');
    const res = await api().get(`${P}/officer/tasks?tab=TODAY`).set(bearer(dist.session.token));
    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('This API is for officers only');
    const r = await assign([other.id]);
    expect((await officerApp(me.session!).get(`/tasks/${r.taskIds[0]}`)).status).toBe(404);
    expect((await officerApp(me.session!).post(`/tasks/${r.taskIds[0]}/start`)).status).toBe(404);
    const list = (await officerApp(me.session!).get('/tasks?tab=PENDING&limit=100')).body.data as { taskId: string }[];
    expect(list.map((t) => t.taskId)).not.toContain(r.taskIds[0]);
    expect((await officerApp(me.session!).get('/tasks')).status).toBe(422);
    const opts = (await officerApp(me.session!).get('/task-options')).body.data;
    expect(opts.priorities.length).toBeGreaterThan(0);
    expect(opts.categories.map((c: { name: string }) => c.name)).toEqual(
      expect.arrayContaining(['Field Work', 'Office Work', 'Distributor Support', 'Training', 'Other']),
    );
  });

  it('self task: idempotent create, editable in the app, view-only for admins; admin tasks not editable in the app', async () => {
    const res = await officerApp(me.session!).post('/tasks', fields({ title: 'My own visit' }), 'self-1');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ message: 'Task created.', data: { status: 'PENDING', source: 'OFFICER_CREATED' } });
    const again = await officerApp(me.session!).post('/tasks', fields({ title: 'My own visit' }), 'self-1');
    expect(again.status).toBe(201);
    expect(again.body.data.taskId).toBe(res.body.data.taskId);
    expect(await prisma.officerTask.count({ where: { officerId: me.id, title: 'My own visit' } })).toBe(1);
    const id = res.body.data.taskId as string;

    const edit = await officerApp(me.session!).put(`/tasks/${id}`, fields({ title: 'My own visit, edited' }));
    expect(edit.body).toMatchObject({ message: 'Task updated.', data: { taskId: id, status: 'PENDING' } });
    const detail = (await officerApp(me.session!).get(`/tasks/${id}`)).body.data;
    expect(detail).toMatchObject({ createdBy: { name: me.name, role: 'OFFICER' }, canEdit: true, canStart: true, canComplete: false });
    expect(detail.statusHistory.map((h: { event: string }) => h.event)).toEqual(['CREATED', 'EDITED']);

    const admin = await call('put', `/officer-tasks/${id}`, fields());
    expect(admin.status).toBe(403);
    expect(admin.body.error.message).toBe('Officer-created tasks are view-only.');
    expect((await call('post', `/officer-tasks/${id}/cancel`, {})).body.error.message).toBe('Officer-created tasks are view-only.');
    const adminView = await get<{ createdBy: { kind: string; name: string } }>(`/officer-tasks/${id}`);
    expect(adminView.createdBy).toMatchObject({ kind: 'OFFICER', name: me.name });

    const r = await assign([me.id]);
    const refused = await officerApp(me.session!).put(`/tasks/${r.taskIds[0]}`, fields());
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('Admin tasks cannot be edited in the app.');
    const appView = (await officerApp(me.session!).get(`/tasks/${r.taskIds[0]}`)).body.data;
    expect(appView.createdBy).toEqual({ id: null, name: 'SCT Admin', role: 'ADMIN' });
    expect(appView.statusHistory[0].by).toEqual({ name: 'SCT Admin', role: 'ADMIN' });
  });

  it('start / complete rules, live photos, documents, idempotent completion; evidence links; review never changes the status', async () => {
    const r = await assign([me.id]);
    const id = r.taskIds[0]!;
    const notStarted = await officerApp(me.session!).post(`/tasks/${id}/complete`, { completionRemarks: 'Finished the visit today.' });
    expect(notStarted.status).toBe(409);
    expect(notStarted.body.error.message).toBe('Start the task before completing it.');
    const started = await officerApp(me.session!).post(`/tasks/${id}/start`);
    expect(started.body).toMatchObject({ message: 'Task started.', data: { taskId: id, status: 'IN_PROGRESS', isLate: false } });
    const twice = await officerApp(me.session!).post(`/tasks/${id}/start`);
    expect(twice.body.error.message).toBe('This task cannot be started. It is In Progress.');

    const photo = await upload('TASK_REPORT_PHOTO', me.session!);
    const doc = await upload('TASK_COMPLETION_DOC', me.session!);
    const bad = await officerApp(me.session!).post(`/tasks/${id}/complete`, {
      completionRemarks: 'Finished the visit today.',
      photos: [livePhoto(photo, { accuracyM: 80 })],
    });
    expect(bad.body.error.details).toEqual([
      { field: 'body.photos.0.accuracyM', message: 'Location is not accurate enough (80 m). Move to an open area and retake the photo.' },
    ]);
    const report = {
      completionRemarks: 'Finished the visit today.',
      photos: [livePhoto(photo)],
      documentFileKeys: [doc],
      location: { latitude: 18.5, longitude: 73.9, address: 'Wagholi' },
    };
    const done = await officerApp(me.session!).post(`/tasks/${id}/complete`, report, 'done-1');
    expect(done.body).toMatchObject({ message: 'Task completed.', data: { status: 'COMPLETED' } });
    const repeat = await officerApp(me.session!).post(`/tasks/${id}/complete`, report, 'done-1');
    expect(repeat.status).toBe(200);
    expect(repeat.body.data).toEqual(done.body.data);
    expect((await officerApp(me.session!).post(`/tasks/${id}/complete`, report, 'done-2')).body.error.message).toBe(
      'This task is already completed.',
    );
    expect(await events(id)).toEqual(['CREATED', 'STARTED', 'COMPLETED']);

    const evidence = await get<{ files: { fileKey: string; kind: string; url: string; latitude: number | null }[] }>(
      `/officer-task-reports/${id}/evidence`,
    );
    expect(evidence.files.map((f) => [f.fileKey, f.kind])).toEqual([
      [photo, 'PHOTO'],
      [doc, 'DOCUMENT'],
    ]);
    expect(evidence.files[0]!.latitude).toBe(18.5679);
    expect(evidence.files.every((f) => f.url.includes('/files/download/'))).toBe(true);

    const rev = await call('post', `/officer-task-reports/${id}/review`, { remarks: 'Checked' });
    expect(rev.body.data).toMatchObject({ status: 'COMPLETED', completion: { review: { status: 'REVIEWED', remarks: 'Checked' } } });
    expect((await call('post', `/officer-task-reports/${id}/review`, {})).body.error.message).toBe('This report is already reviewed.');
    expect((await task(id)).status).toBe('COMPLETED');
    expect(await events(id)).toEqual(['CREATED', 'STARTED', 'COMPLETED', 'REVIEWED']);
    const open = await assign([me.id]);
    const noReport = await call('get', `/officer-task-reports/${open.taskIds[0]}`);
    expect(noReport.status).toBe(404);
    expect(noReport.body.error.message).toBe('This task has no report yet.');
    // Cancelled by Admin: completing is refused.
    await officerApp(me.session!).post(`/tasks/${open.taskIds[0]}/start`);
    expect((await call('post', `/officer-tasks/${open.taskIds[0]}/cancel`, { reason: 'Not needed' })).status).toBe(200);
    const cancelled = await officerApp(me.session!).post(`/tasks/${open.taskIds[0]}/complete`, {
      completionRemarks: 'Finished it anyway.',
    });
    expect(cancelled.body.error.message).toBe('This task was cancelled by Admin.');
    expect(await notes(me.userId!, 'OFFICER_TASK_CANCELLED')).toHaveLength(1);
  });
});

describe('Officer tasks: lifecycle jobs, admin edit / cancel / remind', () => {
  it('overdue job: late, officer and admins told; a not-started overdue task can start (stays late) and completes late', async () => {
    const o = await officer([w.district.id]);
    const watcher = await adminUser({ 'officer_tasks:list': 'ALL', 'officer_tasks:view': 'ALL' });
    const listOnly = await adminUser({ 'officer_tasks:list': 'ALL' });
    const r = await assign([o.id], { title: 'Overdue job task' });
    const id = r.taskIds[0]!;
    await prisma.officerTask.update({
      where: { id },
      data: { startAt: new Date(Date.now() - 3 * 3600_000), endAt: new Date(Date.now() - 1000) },
    });
    await markOfficerTasksOverdue();
    await markOfficerTasksOverdue();
    expect(await task(id)).toMatchObject({ status: 'OVERDUE', isLate: true });
    expect(await notes(o.userId!, 'OFFICER_TASK_OVERDUE')).toHaveLength(1);
    const [n] = await notes(watcher.userId, 'OFFICER_TASK_OVERDUE_ADMIN');
    expect(n!.deepLink).toEqual({ screen: 'OFFICER_TASK', params: { taskId: id } });
    expect(n!.message).toContain(o.name);
    expect(await notes(listOnly.userId, 'OFFICER_TASK_OVERDUE_ADMIN')).toHaveLength(0);
    expect((await notes((await superAdmin()).user.id, 'OFFICER_TASK_OVERDUE_ADMIN')).length).toBeGreaterThan(0);
    expect((await prisma.officerTaskEvent.findFirstOrThrow({ where: { taskId: id, event: 'OVERDUE' } })).actorKind).toBe('SYSTEM');

    const started = await officerApp(o.session!).post(`/tasks/${id}/start`);
    expect(started.body.data).toMatchObject({ status: 'IN_PROGRESS', isLate: true });
    const done = await officerApp(o.session!).post(`/tasks/${id}/complete`, { completionRemarks: 'Finished after the end time.' });
    expect(done.body.data.status).toBe('COMPLETED_LATE');
    expect(await task(id)).toMatchObject({ status: 'COMPLETED_LATE', isLate: true });
  });

  it('end-time reminder once per end time', async () => {
    const o = await officer([w.district.id]);
    const r = await assign([o.id], { title: 'Ends soon task' });
    const id = r.taskIds[0]!;
    await prisma.officerTask.update({ where: { id }, data: { endAt: new Date(Date.now() + 30 * 60_000) } });
    await sendOfficerEndReminders();
    await sendOfficerEndReminders();
    expect(await notes(o.userId!, 'OFFICER_TASK_DUE_SOON')).toHaveLength(1);
    expect((await task(id)).reminderSentAt).not.toBeNull();
  });

  it('admin edit: an Overdue task given a later end returns to Pending; stale 409; completed 409; full attachment list', async () => {
    const o = await officer([w.district.id]);
    const a1 = await upload('TASK_ATTACHMENT');
    const r = await assign([o.id], { attachmentFileKeys: [a1] });
    const id = r.taskIds[0]!;
    await prisma.officerTask.update({ where: { id }, data: { status: 'OVERDUE', isLate: true } });
    const before = await get<{ updatedAt: string; startAt: string; endAt: string }>(`/officer-tasks/${id}`);
    const a2 = await upload('TASK_ATTACHMENT');
    const res = await call('put', `/officer-tasks/${id}`, {
      ...fields({ startAt: before.startAt, endAt: at(48 * 60), attachmentFileKeys: [a2] }),
      expectedUpdatedAt: before.updatedAt,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'PENDING', isLate: false, attachments: [{ fileKey: a2 }] });
    expect(await notes(o.userId!, 'OFFICER_TASK_UPDATED')).toHaveLength(1);
    const stale = await call('put', `/officer-tasks/${id}`, {
      ...fields({ startAt: before.startAt }),
      expectedUpdatedAt: before.updatedAt,
    });
    expect(stale.body.error.message).toBe('This task was changed by someone else. Reload it and try again.');

    await officerApp(o.session!).post(`/tasks/${id}/start`);
    await officerApp(o.session!).post(`/tasks/${id}/complete`, { completionRemarks: 'All finished today.' });
    const closed = await call('put', `/officer-tasks/${id}`, fields({ startAt: before.startAt }));
    expect(closed.status).toBe(409);
    expect(closed.body.error.message).toBe('A completed or cancelled task cannot be edited.');
    expect((await call('post', `/officer-tasks/${id}/cancel`, {})).body.error.message).toBe(
      'A completed or cancelled task cannot be cancelled.',
    );
    expect((await call('post', `/officer-tasks/${id}/remind`)).body.error.message).toBe('Only open tasks can be reminded.');
  });

  it('remind: either source, 10-minute guard', async () => {
    const o = await officer([w.district.id]);
    const own = await officerApp(o.session!).post('/tasks', fields({ title: 'Own task to remind' }));
    const id = own.body.data.taskId as string;
    expect((await call('post', `/officer-tasks/${id}/remind`)).status).toBe(200);
    expect((await call('post', `/officer-tasks/${id}/remind`)).body.error.message).toBe('A reminder was sent less than 10 minutes ago.');
    expect(await notes(o.userId!, 'OFFICER_TASK_REMINDER')).toHaveLength(1);
  });
});

describe('Daily Work Reports, lists, scope and deactivation', () => {
  it('a multi-day task appears every day until completed; Completed Late is not mixed with Overdue; a cancelled task disappears from its cancel date', async () => {
    const o = await officer([w.district.id], { name: 'Daily' });
    const r = await assign([o.id], { title: 'Three day task' });
    const id = r.taskIds[0]!;
    const c = await assign([o.id], { title: 'Cancelled today task' });
    const cid = c.taskIds[0]!;
    const start = new Date(`${day(-2)}T09:00:00+05:30`);
    await prisma.officerTask.update({
      where: { id },
      data: {
        startAt: start,
        endAt: new Date(`${day(-1)}T18:00:00+05:30`),
        startedAt: new Date(`${day(-2)}T10:00:00+05:30`),
        status: 'OVERDUE',
        isLate: true,
      },
    });
    await prisma.officerTask.update({ where: { id: cid }, data: { startAt: start, endAt: at(24 * 60) } });
    expect((await call('post', `/officer-tasks/${cid}/cancel`, {})).status).toBe(200);
    await officerApp(o.session!).post(`/tasks/${id}/complete`, { completionRemarks: 'Finished it one day late.' });

    const res = await call('get', `/officer-daily-work-reports?officerId=${o.id}&from=${day(-2)}&to=${day(0)}`);
    expect(res.status).toBe(200);
    const byDate = new Map(
      (res.body.data as { date: string; counts: Record<string, number>; tasks: { taskId: string; status: string }[] }[]).map((d) => [
        d.date,
        d,
      ]),
    );
    expect([...byDate.keys()]).toEqual([day(0), day(-1), day(-2)]);
    const statusOf = (d: string, t: string) => byDate.get(d)!.tasks.find((x) => x.taskId === t)?.status;
    expect(statusOf(day(-2), id)).toBe('IN_PROGRESS');
    expect(statusOf(day(-1), id)).toBe('OVERDUE');
    expect(statusOf(day(0), id)).toBe('COMPLETED_LATE');
    expect(statusOf(day(-2), cid)).toBe('PENDING');
    expect(statusOf(day(-1), cid)).toBe('PENDING');
    expect(statusOf(day(0), cid)).toBeUndefined();
    expect(byDate.get(day(0))!.counts).toEqual({ completed: 0, completedLate: 1, inProgress: 0, pending: 0, overdue: 0 });
    expect(res.body.meta.total).toBe(3);

    const summary = await get<Record<string, number>>(`/officer-daily-work-reports/summary?officerId=${o.id}&from=${day(-2)}&to=${day(0)}`);
    expect(summary).toEqual({ completed: 0, completedLate: 1, inProgress: 1, pending: 2, overdue: 1 });
    const future = await call('get', `/officer-daily-work-reports?to=${day(1)}`);
    expect(future.body.error.details).toEqual([{ field: 'query.to', message: 'Reports are available for today and earlier dates.' }]);
    const long = await call('get', `/officer-daily-work-reports?from=${day(-40)}&to=${day(0)}`);
    expect(long.body.error.details).toEqual([{ field: 'query.to', message: 'Choose a range of 31 days or fewer.' }]);
    const csv = await call('get', `/officer-daily-work-reports/export?format=csv&officerId=${o.id}&from=${day(-2)}&to=${day(0)}`);
    expect(csv.headers['content-disposition']).toMatch(/daily-work-reports-\d{8}\.csv/);
    expect(csv.text).toContain('Three day task');

    const mine = (await officerApp(o.session!).get(`/daily-work-report?date=${day(-1)}`)).body.data;
    expect(mine).toMatchObject({ date: day(-1), counts: { overdue: 1, pending: 1 } });
    expect(mine.tasks[0]).toMatchObject({ taskId: id, status: 'OVERDUE', priority: w.priority.name });
    const ahead = await officerApp(o.session!).get(`/daily-work-report?date=${day(1)}`);
    expect(ahead.body.error.details).toEqual([{ field: 'query.date', message: 'Choose today or an earlier date.' }]);
  });

  it('admin lists, counts, reports and exports', async () => {
    const o = await officer([w.district.id], { name: 'Lister' });
    const r = await assign([o.id], { title: `List task ${w.s}` });
    const list = await call('get', `/officer-tasks?officerId=${o.id}&status=PENDING,IN_PROGRESS&source=ADMIN_ASSIGNED`);
    expect(list.body.data.map((t: { id: string }) => t.id)).toEqual(r.taskIds);
    const counts = await get<{ pending: number }>('/officer-tasks/counts');
    expect(counts.pending).toBeGreaterThan(0);
    const candidates = await get<{ id: string; openTasks: number }[]>(`/officer-tasks/officers?search=${encodeURIComponent(o.code)}`);
    expect(candidates).toEqual([expect.objectContaining({ id: o.id, openTasks: 1 })]);
    const options = await get<{ districts: { id: string; path: string }[] }>('/officer-tasks/options');
    expect(options.districts.find((d) => d.id === w.district.id)!.path).toBe(`${w.district.name}, ${w.state.name}`);
    const x = await call('get', `/officer-tasks/export?format=xlsx&officerId=${o.id}`);
    expect(x.headers['content-disposition']).toMatch(/officer-tasks-\d{8}\.xlsx/);
    await officerApp(o.session!).post(`/tasks/${r.taskIds[0]}/start`);
    await officerApp(o.session!).post(`/tasks/${r.taskIds[0]}/complete`, { completionRemarks: 'Finished the list task.' });
    const reports = await call('get', `/officer-task-reports?officerId=${o.id}&reviewStatus=NOT_REVIEWED`);
    expect(reports.body.data).toEqual([expect.objectContaining({ taskId: r.taskIds[0], status: 'COMPLETED', photoCount: 0 })]);
    const rx = await call('get', `/officer-task-reports/export?format=csv&officerId=${o.id}`);
    expect(rx.text).toContain('Task,Officer,Source,Priority,Category,End,Completed,Late,Remarks');
  });

  it('admin list: the newest created task first by default (not the end time)', async () => {
    const o = await officer([w.district.id], { name: 'Newest' });
    const older = await assign([o.id], { title: `Older task ${w.s}`, endAt: at(48 * 60) });
    const newer = await assign([o.id], { title: `Newer task ${w.s}`, endAt: at(24 * 60) });
    const list = await call('get', `/officer-tasks?officerId=${o.id}`);
    expect(list.body.data.map((t: { id: string }) => t.id)).toEqual([newer.taskIds[0], older.taskIds[0]]);
    const byEnd = await call('get', `/officer-tasks?officerId=${o.id}&sortBy=endAt&sortOrder=desc`);
    expect(byEnd.body.data.map((t: { id: string }) => t.id)).toEqual([older.taskIds[0], newer.taskIds[0]]);
  });

  it('permissions and OWN scope (officers you created)', async () => {
    const none = await adminUser({ 'distributors:list': 'ALL' });
    expect((await call('get', '/officer-tasks', undefined, none.session)).status).toBe(403);
    const own = await adminUser({ 'officer_tasks:list': 'OWN', 'officer_tasks:view': 'OWN', 'officer_tasks:create': 'OWN' });
    const mine = await officer([w.district.id]);
    const theirs = await officer([w.district.id]);
    await prisma.officerProfile.update({ where: { id: mine.id }, data: { createdById: own.userId } });
    const refused = await call(
      'post',
      '/officer-tasks',
      { ...fields(), audience: { mode: 'SELECTED', officerIds: [theirs.id] } },
      own.session,
    );
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe('You can only assign tasks to officers you created.');
    const res = await call('post', '/officer-tasks', { ...fields(), audience: { mode: 'SELECTED', officerIds: [mine.id] } }, own.session);
    expect(res.status).toBe(201);
    const t = await assign([theirs.id]);
    const ids = (await call('get', '/officer-tasks?limit=100', undefined, own.session)).body.data.map((x: { id: string }) => x.id);
    expect(ids).toEqual(res.body.data.taskIds);
    expect((await call('get', `/officer-tasks/${t.taskIds[0]}`, undefined, own.session)).status).toBe(403);
    expect((await call('post', `/officer-tasks/${t.taskIds[0]}/remind`, undefined, own.session)).status).toBe(403);
  });

  it('Deactivate & Reassign moves the open tasks (both sources, count stored); completed tasks stay', async () => {
    const leaving = await officer([w.district.id], { name: 'Leaving' });
    const replacement = await officer([w.district.id], { name: 'Taking' });
    const a = await assign([leaving.id], { title: 'Open admin task' });
    const own = (await officerApp(leaving.session!).post('/tasks', fields({ title: 'Own open task' }))).body.data.taskId as string;
    await officerApp(leaving.session!).post(`/tasks/${own}/start`);
    const done = await assign([leaving.id], { title: 'Done task' });
    await officerApp(leaving.session!).post(`/tasks/${done.taskIds[0]}/start`);
    await officerApp(leaving.session!).post(`/tasks/${done.taskIds[0]}/complete`, { completionRemarks: 'Done before leaving.' });

    const preview = await call('post', `/officers/${leaving.id}/deactivate/preview`, { replacementOfficerId: replacement.id });
    expect(preview.body.data.counts.openTasks).toBe(2);
    const res = await call('post', `/officers/${leaving.id}/deactivate`, {
      replacementOfficerId: replacement.id,
      reason: 'Resigned from SCT',
    });
    expect(res.status).toBe(200);
    expect((await task(a.taskIds[0]!)).officerId).toBe(replacement.id);
    expect(await task(own)).toMatchObject({ officerId: replacement.id, status: 'IN_PROGRESS' });
    expect((await task(done.taskIds[0]!)).officerId).toBe(leaving.id);
    const moved = await prisma.officerTaskEvent.findFirstOrThrow({ where: { taskId: own, event: 'REASSIGNED' } });
    expect(moved).toMatchObject({ note: `Moved from ${leaving.code} (officer deactivated)`, actorKind: 'ADMIN', status: 'IN_PROGRESS' });
    expect((await prisma.officerReassignment.findFirstOrThrow({ where: { officerId: leaving.id } })).openTasks).toBe(2);
    const [n] = await notes(replacement.userId!, 'OFFICER_TASKS_REASSIGNED');
    expect(n!.message).toBe(`2 open task(s) of ${leaving.name} are now assigned to you.`);
    // The replacement sees them in the app.
    expect((await officerApp(replacement.session!).get(`/tasks/${own}`)).status).toBe(200);
  });
});
