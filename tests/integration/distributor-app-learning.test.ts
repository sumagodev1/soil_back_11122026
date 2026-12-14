import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/** Distributor App learning (D9.1–D9.9): audience, video + summary note, article + mark as read, admin progress. */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
const mobile = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '3')}`;
/** IST date `n` days from today (YYYY-MM-DD). */
const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);
const NOTE = 'Soil Charger should be given at 1 L per acre through drip within 30 days of planting, mixed with water only.';

type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put';

async function call(method: Method, path: string, body?: unknown, s?: Session, headers: Record<string, string> = {}) {
  const token = (s ?? (await superAdmin())).token;
  const r = api()[method](`${P}${path}`).set(bearer(token)).set(headers);
  return body === undefined ? r : r.send(body as object);
}
async function ok<T = Data>(path: string, body: unknown, s?: Session): Promise<T> {
  const res = await call('post', path, body, s);
  if (res.status !== 201) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function get<T = Data>(path: string, s?: Session): Promise<T> {
  const res = await call('get', path, undefined, s);
  if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function upload(purpose: string, fileName: string, mimeType: string, bytes: Buffer) {
  const s = await superAdmin();
  const pre = await api().post(`${P}/uploads/presign`).set(bearer(s.token)).send({ purpose, fileName, mimeType, sizeBytes: bytes.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  expect((await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', mimeType).send(bytes)).status).toBe(200);
  return pre.body.data.fileKey as string;
}

// ── Shared fixtures ─────────────────────────────────────────────────────────
async function makeEnv() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `LState ${s}` });
  const distA = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `LDistA ${s}` });
  const distB = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `LDistB ${s}` });
  const tier1 = await ok('/tiers', { code: `LT1_${s.toUpperCase()}`, name: `LTier1 ${s}`, areaLevel: 'DISTRICT' });
  const tier2 = await ok('/tiers', { code: `LT2_${s.toUpperCase()}`, name: `LTier2 ${s}`, areaLevel: 'DISTRICT' });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'DISTRIBUTOR' } });
  return { state, distA, distB, tier1, tier2, role };
}
let envPromise: ReturnType<typeof makeEnv> | undefined;
const env = () => (envPromise ??= makeEnv());

/** A distributor with an app login; approved + active unless `approved` is false. */
async function distributor(tierId: string, areaId: string, approved = true) {
  const e = await env();
  const profile = await ok<{ id: string; code: string }>('/distributors', {
    businessName: `Learn Agro ${uid()}`,
    ownerName: 'Sunil More',
    mobile: mobile(),
    tierId,
    areaIds: [areaId],
  });
  if (approved)
    await prisma.distributorProfile.update({
      where: { id: profile.id },
      data: { accountStatus: 'ACTIVE', verificationStatus: 'APPROVED' },
    });
  const session = await createUser(null, { roleIds: [e.role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/distributors/${profile.id}/user`, { userId })).status).toBe(200);
  return { id: profile.id, code: profile.code, session, userId };
}

async function video(audience: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const body = {
    title: { en: `Correct dosage ${uid()}`, mr: 'योग्य मात्रा' },
    body: { en: 'How much Soil Charger to give per acre.' },
    language: 'mr',
    videoKey: await upload('CONTENT_VIDEO', 'v.mp4', 'video/mp4', MP4),
    durationSec: 100,
    thumbnailKey: await upload('CONTENT_THUMBNAIL', 't.png', 'image/png', PNG),
    audience,
    ...extra,
  };
  const item = await ok('/content/distributor-videos', body);
  expect((await call('post', `/content/distributor-videos/${item.id}/workflow`, { action: 'publish' })).status).toBe(200);
  return { id: item.id, body };
}
async function article(audience: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const body = {
    title: { en: `Farmer meeting steps ${uid()}` },
    body: { en: `Plan the village first.\n\nThen invite the farmers.\nKeep it short. ${'word '.repeat(30)}` },
    language: 'en',
    thumbnailKey: await upload('CONTENT_THUMBNAIL', 'a.png', 'image/png', PNG),
    minReadSeconds: 120,
    audience,
    ...extra,
  };
  const item = await ok('/content/distributor-articles', body);
  expect((await call('post', `/content/distributor-articles/${item.id}/workflow`, { action: 'publish' })).status).toBe(200);
  return { id: item.id, body };
}
const ids = (rows: { videoId?: string; articleId?: string }[]) => rows.map((r) => r.videoId ?? r.articleId);
/** The admin progress row of one distributor on an item. */
async function adminRow(slug: string, id: string, code: string) {
  const d = await get<{ items: Record<string, unknown>[] }>(`/content/${slug}/${id}/progress?search=${code}`);
  return d.items[0];
}
type Summary = Record<'pendingVideos' | 'completedVideos' | 'pendingArticles' | 'completedArticles' | 'overdueCount', number>;

// Retire this file's tiers so they do not pile up in the shared test DB (products' price columns cap at 50).
afterAll(async () => {
  await prisma.tier.updateMany({
    where: { OR: [{ code: { startsWith: 'LT1_' } }, { code: { startsWith: 'LT2_' } }] },
    data: { isActive: false },
  });
});

describe('Distributor app: learning', () => {
  it('audience filtering, approval gate, unknown / unassigned / archived items', async () => {
    const e = await env();
    const d1 = await distributor(e.tier1.id, e.distA.id);
    const d2 = await distributor(e.tier2.id, e.distB.id);
    const pending = await distributor(e.tier1.id, e.distA.id, false);

    const byTier = await video({ mode: 'FILTERED', tierIds: [e.tier1.id], locationIds: [], cropIds: [] });
    const byArea = await video({ mode: 'FILTERED', tierIds: [], locationIds: [e.distB.id], cropIds: [] });
    const byState = await article({ mode: 'FILTERED', tierIds: [], locationIds: [e.state.id], cropIds: [] });
    const selected = await video({ mode: 'SELECTED', profileIds: [d1.id] });
    const draft = await ok('/content/distributor-videos', {
      ...byTier.body,
      title: { en: 'Draft video only' },
      videoKey: await upload('CONTENT_VIDEO', 'd.mp4', 'video/mp4', MP4),
      thumbnailKey: await upload('CONTENT_THUMBNAIL', 'd.png', 'image/png', PNG),
    });

    // Not approved → 403 PROFILE_NOT_APPROVED on every learning API.
    const gate = await call('get', '/distributor/learning/summary', undefined, pending.session);
    expect(gate.status).toBe(403);
    expect(gate.body.error.code).toBe('PROFILE_NOT_APPROVED');
    expect((await call('get', `/distributor/learning/videos/${byTier.id}`, undefined, pending.session)).status).toBe(403);
    expect((await call('get', '/distributor/learning/summary')).status).toBe(403); // admin without a distributor profile

    const v1 = await call('get', '/distributor/learning/videos?limit=100', undefined, d1.session);
    expect(v1.status).toBe(200);
    expect(v1.body.meta).toMatchObject({ page: 1, limit: 100 });
    expect(ids(v1.body.data)).toEqual(expect.arrayContaining([byTier.id, selected.id]));
    expect(ids(v1.body.data)).not.toContain(byArea.id);
    expect(ids(v1.body.data)).not.toContain(draft.id);
    const v2 = await get<{ videoId: string }[]>('/distributor/learning/videos?limit=100', d2.session);
    expect(ids(v2)).toContain(byArea.id);
    expect(ids(v2)).not.toContain(byTier.id);
    expect(ids(v2)).not.toContain(selected.id);
    // The area filter covers areas under a chosen location (state → both districts).
    expect(ids(await get('/distributor/learning/articles?limit=100', d1.session))).toContain(byState.id);
    expect(ids(await get('/distributor/learning/articles?limit=100', d2.session))).toContain(byState.id);

    const card = v1.body.data.find((v: { videoId: string }) => v.videoId === byTier.id);
    expect(card).toMatchObject({
      title: byTier.body.title.en,
      language: 'mr',
      durationSec: 100,
      watchedPercent: 0,
      status: 'NOT_STARTED',
      dueDate: null,
      isOverdue: false,
    });
    expect(card.thumbnailUrl).toMatch(/\/files\/download\//);
    // Title language: ?lang= and Accept-Language.
    const mr = await call('get', '/distributor/learning/videos?limit=100&lang=mr', undefined, d1.session);
    expect(mr.body.data.find((v: { videoId: string }) => v.videoId === byTier.id).title).toBe('योग्य मात्रा');
    const hdr = await call('get', `/distributor/learning/videos/${byTier.id}`, undefined, d1.session, {
      'Accept-Language': 'mr-IN,en;q=0.8',
    });
    expect(hdr.body.data.title).toBe('योग्य मात्रा');

    // Not assigned / unknown / draft → 404; a bad id → 422.
    expect((await call('get', `/distributor/learning/videos/${byArea.id}`, undefined, d1.session)).status).toBe(404);
    expect((await call('get', `/distributor/learning/videos/${byState.id}`, undefined, d1.session)).status).toBe(404); // an article
    expect((await call('get', `/distributor/learning/videos/${draft.id}`, undefined, d1.session)).status).toBe(404);
    expect(
      (
        await call(
          'post',
          `/distributor/learning/videos/${byArea.id}/progress`,
          { sessionId: 's', positionSec: 1, furthestWatchedSec: 1, watchedSegments: [] },
          d1.session,
        )
      ).status,
    ).toBe(404);
    expect((await call('get', '/distributor/learning/videos/nope', undefined, d1.session)).status).toBe(422);
    expect((await call('get', '/distributor/learning/videos?status=ALL', undefined, d1.session)).status).toBe(422);

    // Admin progress population matches the app audience.
    expect(await adminRow('distributor-videos', byTier.id, d1.code)).toMatchObject({ status: 'NOT_STARTED' });
    expect(await adminRow('distributor-videos', byTier.id, d2.code)).toBeUndefined();

    // Archived after publishing → 410 for those it was assigned to (404 for others), and gone from the list.
    expect((await call('post', `/content/distributor-videos/${selected.id}/workflow`, { action: 'archive' })).status).toBe(200);
    const gone = await call('get', `/distributor/learning/videos/${selected.id}`, undefined, d1.session);
    expect(gone.status).toBe(410);
    expect(gone.body.error.code).toBe('CONTENT_UNAVAILABLE');
    expect((await call('get', `/distributor/learning/videos/${selected.id}`, undefined, d2.session)).status).toBe(404);
    expect(ids(await get('/distributor/learning/videos?limit=100', d1.session))).not.toContain(selected.id);
  });

  it('video: progress (idempotent, genuine), summary note pending → completed, admin progress + CSV, reassign', async () => {
    const e = await env();
    const d = await distributor(e.tier1.id, e.distA.id);
    const before = await get<Summary>('/distributor/learning/summary', d.session);
    const v = await video({ mode: 'SELECTED', profileIds: [d.id] }, { dueDate: day(-1) });
    const path = `/distributor/learning/videos/${v.id}`;

    const s1 = await get<Summary>('/distributor/learning/summary', d.session);
    expect(s1.pendingVideos).toBe(before.pendingVideos + 1);
    expect(s1.overdueCount).toBe(before.overdueCount + 1);

    const detail = await get(path, d.session);
    expect(detail).toMatchObject({
      videoId: v.id,
      status: 'NOT_STARTED',
      lastPositionSec: 0,
      furthestWatchedSec: 0,
      watchedPercent: 0,
      completionPercent: 95,
      durationSec: 100,
      dueDate: day(-1),
      isOverdue: true,
      summaryNote: null,
      noteSubmittedAt: null,
    });
    expect(detail.streamUrl).toMatch(/\/files\/download\//);
    expect(typeof detail.sessionId).toBe('string');
    expect(await prisma.contentProgress.count({ where: { contentId: v.id } })).toBe(0); // viewing creates no row

    const progress = (body: Record<string, unknown>) => call('post', `${path}/progress`, body, d.session);
    // Validation.
    const late = await progress({
      sessionId: 'vs1',
      positionSec: 10,
      furthestWatchedSec: 10,
      watchedSegments: [{ fromSec: 0, toSec: 110 }],
    });
    expect(late.status).toBe(422);
    expect(late.body.error.details[0]).toMatchObject({ field: 'body.watchedSegments.0.toSec' });
    expect(
      (await progress({ sessionId: 'vs1', positionSec: 10, furthestWatchedSec: 10, watchedSegments: [{ fromSec: 9, toSec: 5 }] })).status,
    ).toBe(422);
    expect((await progress({ positionSec: 10, furthestWatchedSec: 10, watchedSegments: [] })).status).toBe(422);

    // Half watched; the same call again changes nothing.
    const half = { sessionId: 'vs1', positionSec: 50, furthestWatchedSec: 50, watchedSegments: [{ fromSec: 0, toSec: 50 }] };
    const p1 = await progress(half);
    expect(p1.status).toBe(200);
    expect(p1.body.data).toEqual({ watchedPercent: 50, lastPositionSec: 50, furthestWatchedSec: 50, status: 'IN_PROGRESS' });
    expect((await progress(half)).body.data).toEqual(p1.body.data);
    // furthestWatchedSec never beyond what was played; never goes back.
    const cheat = await progress({ sessionId: 'vs2', positionSec: 30, furthestWatchedSec: 99, watchedSegments: [] });
    expect(cheat.body.data).toMatchObject({ furthestWatchedSec: 50, lastPositionSec: 30, watchedPercent: 50 });
    const row = await prisma.contentProgress.findFirstOrThrow({ where: { contentId: v.id, userId: d.userId } });
    expect(row).toMatchObject({ sessions: 2, status: 'IN_PROGRESS', furthestSec: 50 });
    expect(await adminRow('distributor-videos', v.id, d.code)).toMatchObject({ status: 'IN_PROGRESS', watchedPercent: 50, sessions: 2 });

    // Note before the threshold → 409.
    const early = await call('post', `${path}/summary-note`, { note: NOTE }, d.session);
    expect(early.status).toBe(409);
    expect(early.body.error.code).toBe('CONFLICT');

    // Threshold (95 %) → SUMMARY_NOTE_PENDING.
    const p2 = await progress({ sessionId: 'vs2', positionSec: 96, furthestWatchedSec: 96, watchedSegments: [{ fromSec: 50, toSec: 96 }] });
    expect(p2.body.data).toEqual({ watchedPercent: 96, lastPositionSec: 96, furthestWatchedSec: 96, status: 'SUMMARY_NOTE_PENDING' });
    expect(await adminRow('distributor-videos', v.id, d.code)).toMatchObject({ status: 'SUMMARY_NOTE_PENDING', watchedPercent: 96 });
    expect((await get(path, d.session)).status).toBe('SUMMARY_NOTE_PENDING');

    // Note: 50–1000 characters after trimming.
    const short = await call('post', `${path}/summary-note`, { note: `   ${'x'.repeat(49)}   ` }, d.session);
    expect(short.status).toBe(422);
    expect(short.body.error.details[0]).toEqual({ field: 'body.note', message: 'Summary note must be 50–1000 characters.' });
    expect((await call('post', `${path}/summary-note`, { note: 'x'.repeat(1001) }, d.session)).status).toBe(422);
    const key = { 'Idempotency-Key': `k-${uid()}` };
    const done = await call('post', `${path}/summary-note`, { note: `  ${NOTE}  ` }, d.session, key);
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ videoId: v.id, status: 'COMPLETED' });
    expect(done.body.message).toBe('Summary note submitted');
    // Repeats: same note → first result; same key + other note → DUPLICATE_SUBMISSION; other note → CONFLICT.
    const again = await call('post', `${path}/summary-note`, { note: NOTE }, d.session, key);
    expect(again.status).toBe(200);
    expect(again.body.data.noteSubmittedAt).toBe(done.body.data.noteSubmittedAt);
    const dup = await call('post', `${path}/summary-note`, { note: `${NOTE} Edited.` }, d.session, key);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const edit = await call('post', `${path}/summary-note`, { note: `${NOTE} Edited.` }, d.session);
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('CONFLICT');

    const after = await get(path, d.session);
    expect(after).toMatchObject({
      status: 'COMPLETED',
      summaryNote: NOTE,
      noteSubmittedAt: done.body.data.noteSubmittedAt,
      isOverdue: false,
    });
    // Progress after completion is still recorded, status stays COMPLETED.
    expect(
      (await progress({ sessionId: 'vs3', positionSec: 20, furthestWatchedSec: 20, watchedSegments: [{ fromSec: 0, toSec: 20 }] })).body
        .data.status,
    ).toBe('COMPLETED');

    // Lists, summary, admin progress view and CSV.
    expect(ids(await get('/distributor/learning/videos?status=COMPLETED&limit=100', d.session))).toContain(v.id);
    expect(ids(await get('/distributor/learning/videos?status=PENDING&limit=100', d.session))).not.toContain(v.id);
    const s2 = await get<Summary>('/distributor/learning/summary', d.session);
    expect(s2).toMatchObject({
      pendingVideos: before.pendingVideos,
      completedVideos: before.completedVideos + 1,
      overdueCount: before.overdueCount,
    });
    expect(await adminRow('distributor-videos', v.id, d.code)).toMatchObject({ status: 'COMPLETED', summaryNote: NOTE, isOverdue: false });
    const csv = await call('get', `/content/distributor-videos/${v.id}/progress?format=csv`);
    expect(csv.status).toBe(200);
    const line = csv.text.split('\n').find((l) => l.includes(d.code))!;
    expect(line).toContain('COMPLETED');
    expect(line).toContain(NOTE);

    // Republish with reassignment: pending again for the distributor and in the admin view.
    const edited = await call('put', `/content/distributor-videos/${v.id}`, { ...v.body, title: { en: `${v.body.title.en} v2` } });
    expect(edited.status).toBe(200);
    expect((await call('post', `/content/distributor-videos/${v.id}/workflow`, { action: 'publish', requireRedo: true })).status).toBe(200);
    expect(await get(path, d.session)).toMatchObject({ status: 'NOT_STARTED', watchedPercent: 0, summaryNote: null });
    expect(await adminRow('distributor-videos', v.id, d.code)).toMatchObject({ status: 'NOT_STARTED' });
    expect((await get<Summary>('/distributor/learning/summary', d.session)).pendingVideos).toBe(before.pendingVideos + 1);
  });

  it('article: opened, progress (maxima, genuine time), mark as read gated, idempotent, admin progress', async () => {
    const e = await env();
    const d = await distributor(e.tier2.id, e.distB.id);
    const other = await distributor(e.tier2.id, e.distB.id);
    const before = await get<Summary>('/distributor/learning/summary', d.session);
    const a = await article({ mode: 'SELECTED', profileIds: [d.id, other.id] }, { dueDate: day(-2) });
    const path = `/distributor/learning/articles/${a.id}`;

    const list = await get<Record<string, unknown>[]>('/distributor/learning/articles?status=PENDING&limit=100', d.session);
    expect(list.find((x) => x.articleId === a.id)).toMatchObject({
      status: 'NOT_OPENED',
      readingTimeMin: 2,
      isOverdue: true,
      readAt: null,
    });
    expect((await get<Summary>('/distributor/learning/summary', d.session)).pendingArticles).toBe(before.pendingArticles + 1);

    // Opening marks OPENED.
    const open = await get(path, d.session);
    expect(open).toMatchObject({
      articleId: a.id,
      status: 'OPENED',
      minReadingTimeSec: 120,
      timeSpentSec: 0,
      maxScrollPercent: 0,
      canMarkRead: false,
    });
    expect(open.bodyHtml).toContain('<p>Plan the village first.</p>');
    expect(await adminRow('distributor-articles', a.id, d.code)).toMatchObject({ status: 'IN_PROGRESS', openedCount: 1 });
    expect(await adminRow('distributor-articles', a.id, other.code)).toMatchObject({ status: 'NOT_STARTED' });

    // Progress: validation, maxima kept, time capped at the server time since opening + 60 s.
    const progress = (body: Record<string, unknown>) => call('post', `${path}/progress`, body, d.session);
    expect((await progress({ maxScrollPercent: 150, timeSpentSec: 10 })).status).toBe(422);
    expect((await progress({ maxScrollPercent: 50 })).status).toBe(422);
    const p1 = await progress({ maxScrollPercent: 100, timeSpentSec: 500 });
    expect(p1.status).toBe(200);
    expect(p1.body.data).toMatchObject({ maxScrollPercent: 100, status: 'OPENED', canMarkRead: false, minReadingTimeSec: 120 });
    expect(p1.body.data.timeSpentSec).toBeGreaterThanOrEqual(60);
    expect(p1.body.data.timeSpentSec).toBeLessThanOrEqual(65);
    const p2 = await progress({ maxScrollPercent: 40, timeSpentSec: 5 });
    expect(p2.body.data).toMatchObject({ maxScrollPercent: 100, timeSpentSec: p1.body.data.timeSpentSec });

    // Mark as read too early → 422 (time); the last progress in the body is kept.
    const early = await call('post', `${path}/mark-read`, {}, d.session);
    expect(early.status).toBe(422);
    expect(early.body.error.message).toBe('Please read the complete article to mark it as Read.');
    expect(early.body.error.details.map((x: { field: string }) => x.field)).toEqual(['body.timeSpentSec']);

    // Ten minutes later (first opening moved back), with a last progress update in the body.
    await prisma.contentProgress.updateMany({
      where: { contentId: a.id, userId: d.userId },
      data: { firstOpenedAt: new Date(Date.now() - 10 * 60_000) },
    });
    const key = { 'Idempotency-Key': `r-${uid()}` };
    const read = await call('post', `${path}/mark-read`, { maxScrollPercent: 100, timeSpentSec: 130 }, d.session, key);
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({ articleId: a.id, status: 'READ' });
    const again = await call('post', `${path}/mark-read`, { maxScrollPercent: 100, timeSpentSec: 130 }, d.session, key);
    expect(again.body.data.readAt).toBe(read.body.data.readAt);
    expect((await call('post', `${path}/mark-read`, {}, d.session)).body.data.readAt).toBe(read.body.data.readAt);
    const dup = await call('post', `${path}/mark-read`, { maxScrollPercent: 100, timeSpentSec: 140 }, d.session, key);
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_SUBMISSION');

    // Scroll not at the end → 422 for the other distributor.
    await get(path, other.session);
    const noScroll = await call('post', `${path}/mark-read`, { maxScrollPercent: 60, timeSpentSec: 10 }, other.session);
    expect(noScroll.status).toBe(422);
    expect(noScroll.body.error.details.map((x: { field: string }) => x.field)).toEqual(['body.maxScrollPercent', 'body.timeSpentSec']);

    expect(await get(path, d.session)).toMatchObject({
      status: 'READ',
      readAt: read.body.data.readAt,
      canMarkRead: false,
      isOverdue: false,
    });
    expect(ids(await get('/distributor/learning/articles?status=COMPLETED&limit=100', d.session))).toContain(a.id);
    const s = await get<Summary>('/distributor/learning/summary', d.session);
    expect(s).toMatchObject({
      pendingArticles: before.pendingArticles,
      completedArticles: before.completedArticles + 1,
      overdueCount: before.overdueCount,
    });
    expect(await adminRow('distributor-articles', a.id, d.code)).toMatchObject({
      status: 'COMPLETED',
      maxScrollPercent: 100,
      timeSpentSec: 130,
    });
    const forProfile = await get<{ items: { contentId: string; status: string }[] }>(`/content/education/distributor/${d.id}`);
    expect(forProfile.items.find((i) => i.contentId === a.id)?.status).toBe('COMPLETED');
  });
});
