import { randomUUID } from 'node:crypto';
import type { ContentKind, Prisma } from '@prisma/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, uid, type Session } from '../helpers/api';
import { call, day, mobile, ok, upload } from '../helpers/meetings';
import { cacheKeyOf } from '../../src/modules/farmer-app/dashboard.weather';
import { sendEducationReminders } from '../../src/modules/farmer-app/education.jobs';
import { bodyToHtml, gaps, mergeRanges } from '../../src/modules/farmer-app/education.service';

/**
 * Farmer App API group "education": mandatory education (F3.1–F3.8), dashboard (F4.1), weather (F4.2), and the
 * EDU_CONTENT_PENDING reminder job. Content items are made live directly (fixtures); they are global, so counts are
 * checked relative to what was live before.
 */
type World = Awaited<ReturnType<typeof makeWorld>>;
async function makeWorld() {
  const s = uid();
  const state = await ok('/locations', { level: 'STATE', name: `EState ${s}` });
  const district = await ok('/locations', { parentId: state.id, level: 'DISTRICT', name: `EDistrict ${s}` });
  const taluka = await ok('/locations', { parentId: district.id, level: 'TALUKA', name: `ETaluka ${s}` });
  const village = await ok('/locations', {
    parentId: taluka.id,
    level: 'VILLAGE',
    name: `EVillage ${s}`,
    latitude: 18.61,
    longitude: 73.92,
  });
  const bare = await ok('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `EBare ${s}` });
  const season = await ok('/masters/season', { name: `ESeason ${s}` });
  const acre = await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit', name: 'Acre' } });
  return { village, bare, season, acre };
}
let w: World;
beforeAll(async () => {
  w = await makeWorld();
});

type AppFarmer = { id: string; userId: string; session: Session };
const PIN = { farmLatitude: 18.5679, farmLongitude: 73.9143 };
async function farmer(opts: { pin?: boolean; villageId?: string } = {}): Promise<AppFarmer> {
  const f = await ok('/farmers', {
    firstName: 'ramesh',
    lastName: `E${uid()}`,
    mobile: mobile(),
    villageId: opts.villageId ?? w.village.id,
    ...(opts.pin === false ? {} : PIN),
  });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const session = await createUser(null, { roleIds: [role.id] });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call('put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  return { id: f.id, userId, session };
}

const as = (s: Session) => ({
  get: (path: string) => api().get(`${P}${path}`).set(bearer(s.token)),
  post: (path: string, body: unknown = {}, key?: string) => {
    const r = api().post(`${P}${path}`).set(bearer(s.token));
    return (key ? r.set('Idempotency-Key', key) : r).send(body as object);
  },
});

/** A published, live item (version 1) with this live snapshot. */
async function liveItem(kind: ContentKind, snap: Record<string, unknown> = {}, data: Partial<Prisma.ContentItemUncheckedCreateInput> = {}) {
  const video = kind === 'FARMER_VIDEO';
  const s = {
    title: { en: `${video ? 'Video' : 'Article'} ${uid()}`, mr: `मराठी ${uid()}` },
    body: { en: 'About soil health.' },
    videoKey: video ? `content/${uid()}.mp4` : null,
    durationSec: video ? 100 : null,
    thumbnailKey: `content/${uid()}.png`,
    imageKeys: {},
    isMandatory: true,
    minReadSeconds: video ? null : 30,
    readMinutes: null,
    ...snap,
  };
  return prisma.contentItem.create({
    data: {
      kind,
      status: 'PUBLISHED',
      title: s.title as Prisma.InputJsonValue,
      body: s.body as Prisma.InputJsonValue,
      isLive: true,
      liveVersion: 1,
      requiredVersion: kind === 'BANNER' ? null : 1,
      liveSnapshot: s as Prisma.InputJsonValue,
      hasChanges: false,
      publishedAt: new Date(),
      ...data,
    },
  });
}
const nowIso = (offsetMin = 0) => new Date(Date.now() + offsetMin * 60_000).toISOString();
const ROUTES: [string, string][] = [
  ['get', '/farmer/education/summary'],
  ['get', '/farmer/education/videos'],
  ['get', `/farmer/education/videos/${randomUUID()}`],
  ['post', `/farmer/education/videos/${randomUUID()}/progress`],
  ['get', '/farmer/education/articles'],
  ['get', `/farmer/education/articles/${randomUUID()}`],
  ['post', `/farmer/education/articles/${randomUUID()}/progress`],
  ['post', `/farmer/education/articles/${randomUUID()}/mark-read`],
  ['get', '/farmer/dashboard'],
  ['get', '/farmer/weather'],
];

describe('Farmer app education: unit helpers', () => {
  it('merges ranges with 1 s tolerance, finds gaps and renders safe HTML', () => {
    expect(
      mergeRanges([
        { fromSec: 10, toSec: 20 },
        { fromSec: 0, toSec: 5 },
        { fromSec: 21, toSec: 30 },
        { fromSec: 6, toSec: 8 },
      ]),
    ).toEqual([
      { fromSec: 0, toSec: 8 },
      { fromSec: 10, toSec: 30 },
    ]);
    expect(
      gaps(
        [
          { fromSec: 0, toSec: 20 },
          { fromSec: 60, toSec: 70 },
        ],
        90,
      ),
    ).toEqual([
      { fromSec: 20, toSec: 60 },
      { fromSec: 70, toSec: 90 },
    ]);
    const html = bodyToHtml('Hello <b>farmer</b>\nline two\n\n{{image:content/pic-1.png}}\nNext & last', 'http://x/api/v1');
    expect(html).toMatch(
      /^<p>Hello &lt;b&gt;farmer&lt;\/b&gt;<br\/>line two<\/p><img src="http:\/\/x\/api\/v1\/files\/download\/[^"]+"\/><p>Next &amp; last<\/p>$/,
    );
  });
});

describe('Farmer app education: access', () => {
  it('401 anonymous, 403 for a user without a farmer profile', async () => {
    const plain = await createUser(null);
    for (const [method, path] of ROUTES) {
      expect((await (method === 'get' ? api().get(`${P}${path}`) : api().post(`${P}${path}`))).status, path).toBe(401);
      const r = await (method === 'get' ? as(plain).get(path) : as(plain).post(path, {}));
      expect(r.status, path).toBe(403);
      expect(r.body.error.code).toBe('FORBIDDEN');
    }
  });
});

describe('Farmer app education: summary and lists (F3.1, F3.2, F3.5)', () => {
  it('counts live mandatory items only, in sequence order, with signed URLs', async () => {
    const f = await farmer();
    const before = (await as(f.session).get('/farmer/education/summary')).body.data;
    const v2 = await liveItem('FARMER_VIDEO', {}, { sequence: 902 });
    const v1 = await liveItem('FARMER_VIDEO', {}, { sequence: 901 });
    const optional = await liveItem('FARMER_VIDEO', { isMandatory: false }, { sequence: 900 });
    const draft = await prisma.contentItem.create({ data: { kind: 'FARMER_VIDEO', title: { en: 'Draft' }, sequence: 899 } });
    const a1 = await liveItem('FARMER_ARTICLE', { body: { en: 'one two three' } }, { sequence: 901 });

    const sum = await as(f.session).get('/farmer/education/summary');
    expect(sum.status).toBe(200);
    expect(sum.body.data).toEqual({
      totalVideos: before.totalVideos + 2,
      completedVideos: 0,
      pendingVideos: before.totalVideos + 2,
      totalArticles: before.totalArticles + 1,
      readArticles: 0,
      pendingArticles: before.totalArticles + 1,
      showPopup: true,
    });

    const videos = (await as(f.session).get('/farmer/education/videos?lang=mr')).body.data as Record<string, unknown>[];
    const ids = videos.map((v) => v.id);
    expect(ids).not.toContain(optional.id);
    expect(ids).not.toContain(draft.id);
    expect(ids.indexOf(v1.id)).toBeLessThan(ids.indexOf(v2.id));
    expect(videos.map((v) => v.sequence)).toEqual(videos.map((_, n) => n + 1));
    const one = videos.find((v) => v.id === v1.id)!;
    expect(one).toMatchObject({ durationSec: 100, status: 'NOT_STARTED', watchedPercent: 0 });
    expect(one.title).toMatch(/^मराठी /);
    expect(one.thumbnailUrl).toMatch(/\/files\/download\//);
    // Accept-Language picks the language when ?lang is absent; English otherwise.
    const hi = (await as(f.session).get('/farmer/education/videos').set('Accept-Language', 'hi-IN,hi;q=0.9')).body.data;
    expect(hi.find((v: { id: string }) => v.id === v1.id).title).toMatch(/^Video /);
    expect((await as(f.session).get('/farmer/education/videos?lang=fr')).status).toBe(422);

    const articles = (await as(f.session).get('/farmer/education/articles')).body.data as Record<string, unknown>[];
    expect(articles.find((a) => a.id === a1.id)).toMatchObject({
      status: 'NOT_READ',
      readTimeMin: 1,
      coverUrl: expect.stringContaining('/files/download/'),
    });
  });
});

describe('Farmer app education: video progress (F3.3, F3.4)', () => {
  it('merges segments idempotently, never completes by seeking, completes on the server rule, stays completed', async () => {
    const f = await farmer();
    const v = await liveItem('FARMER_VIDEO', { body: { en: 'Watch carefully.' } });
    const path = `/farmer/education/videos/${v.id}`;
    const first = await as(f.session).get(path);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      status: 'NOT_STARTED',
      lastPositionSec: 0,
      watchedSegments: [],
      skippedRanges: [],
      allowForwardSeek: false,
      description: 'Watch carefully.',
      completedAt: null,
    });
    expect(first.body.data.streamUrl).toMatch(/\/files\/download\//);
    expect(await prisma.contentProgress.count({ where: { contentId: v.id } })).toBe(0); // viewing creates nothing

    const t0 = nowIso(-10);
    const batch = {
      sessionId: 's1',
      positionSec: 70,
      segments: [
        { fromSec: 0, toSec: 20 },
        { fromSec: 60, toSec: 70 },
      ],
      events: [
        { type: 'SEEK_FORWARD', fromSec: 20, toSec: 60, at: t0 },
        { type: 'PAUSE', atSec: 70, at: nowIso(-9) },
      ],
    };
    const r1 = await as(f.session).post(`${path}/progress`, batch);
    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r1.body.data).toEqual({
      watchedPercent: 30,
      status: 'IN_PROGRESS',
      skippedRanges: [{ fromSec: 20, toSec: 60 }],
      lastPositionSec: 70,
      completedAt: null,
    });
    const r2 = await as(f.session).post(`${path}/progress`, batch);
    expect(r2.body.data).toEqual(r1.body.data);
    const row = () => prisma.contentProgress.findFirstOrThrow({ where: { contentId: v.id, userId: f.userId } });
    expect(await row()).toMatchObject({ sessions: 1, skips: 1, backSkips: 0, totalWatchSec: 30, furthestSec: 70 });
    expect(await prisma.contentProgressEvent.count({ where: { progressId: (await row()).id } })).toBe(2);
    // Online only (SCT Q91): events are stored at the server time, never at the device `at`.
    const events = await prisma.contentProgressEvent.findMany({ where: { progressId: (await row()).id } });
    for (const e of events) expect(e.occurredAt.getTime()).toBeGreaterThan(Date.now() - 60_000);

    // A new session counts; re-watching inside it adds to the total time, not to the unique share.
    const r3 = await as(f.session).post(`${path}/progress`, {
      sessionId: 's2',
      positionSec: 10,
      segments: [{ fromSec: 0, toSec: 10 }],
      events: [{ type: 'SEEK_BACKWARD', fromSec: 70, toSec: 0, at: nowIso(-8) }],
    });
    expect(r3.body.data.watchedPercent).toBe(30);
    expect(await row()).toMatchObject({ sessions: 2, skips: 1, backSkips: 1, totalWatchSec: 40 });

    // Seeking to the end never completes.
    const r4 = await as(f.session).post(`${path}/progress`, {
      sessionId: 's3',
      positionSec: 100,
      segments: [],
      events: [{ type: 'SEEK_FORWARD', fromSec: 70, toSec: 100, at: nowIso(-7) }],
    });
    expect(r4.body.data).toMatchObject({
      status: 'IN_PROGRESS',
      skippedRanges: [
        { fromSec: 20, toSec: 60 },
        { fromSec: 70, toSec: 100 },
      ],
    });
    const mid = (await as(f.session).get(path)).body.data;
    expect(mid).toMatchObject({ status: 'IN_PROGRESS', lastPositionSec: 0, allowForwardSeek: false, watchedPercent: 30 });
    expect(mid.watchedSegments).toEqual([
      { fromSec: 0, toSec: 20 },
      { fromSec: 60, toSec: 70 },
    ]);

    // Playing the rest (final window included) completes it.
    const r5 = await as(f.session).post(`${path}/progress`, {
      sessionId: 's4',
      positionSec: 101,
      segments: [
        { fromSec: 20, toSec: 60 },
        { fromSec: 70, toSec: 102 },
      ],
    });
    expect(r5.status, JSON.stringify(r5.body)).toBe(200);
    expect(r5.body.data).toMatchObject({ status: 'COMPLETED', watchedPercent: 100, skippedRanges: [], lastPositionSec: 100 });
    expect(r5.body.data.completedAt).toBeTruthy();
    const later = await as(f.session).post(`${path}/progress`, { sessionId: 's5', positionSec: 5, segments: [{ fromSec: 0, toSec: 5 }] });
    expect(later.body.data).toMatchObject({ status: 'COMPLETED', completedAt: r5.body.data.completedAt });
    const done = (await as(f.session).get(path)).body.data;
    expect(done).toMatchObject({ status: 'COMPLETED', allowForwardSeek: true, lastPositionSec: 5 });
    expect((await as(f.session).get('/farmer/education/videos')).body.data.find((x: { id: string }) => x.id === v.id).status).toBe(
      'COMPLETED',
    );

    // Another farmer has their own progress.
    const other = await farmer();
    expect((await as(other.session).get(path)).body.data.status).toBe('NOT_STARTED');

    // Validation.
    const bad = async (body: unknown, field: string) => {
      const r = await as(f.session).post(`${path}/progress`, body);
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(r.body.error.details.map((d: { field: string }) => d.field)).toContain(field);
    };
    await bad({ sessionId: 'x', positionSec: 103, segments: [] }, 'body.positionSec');
    await bad({ sessionId: 'x', positionSec: 10, segments: [{ fromSec: 50, toSec: 40 }] }, 'body.segments.0.toSec');
    await bad({ sessionId: 'x', positionSec: 10, segments: [{ fromSec: 0, toSec: 150 }] }, 'body.segments.0.toSec');
    await bad(
      { sessionId: 'x', positionSec: 10, segments: [], events: [{ type: 'SEEK_FORWARD', fromSec: 1, at: nowIso() }] },
      'body.events.0.toSec',
    );
    await bad({ sessionId: 'x', positionSec: 10, segments: [], events: [{ type: 'PLAY', at: 'yesterday' }] }, 'body.events.0.at');
    // A device `at` in the future (older builds) is accepted and ignored; new builds may leave it out.
    const skewed = await as(f.session).post(`${path}/progress`, {
      sessionId: 's6',
      positionSec: 5,
      segments: [],
      events: [
        { type: 'PLAY', atSec: 5, at: nowIso(60) },
        { type: 'PAUSE', atSec: 5 },
      ],
    });
    expect(skewed.status, JSON.stringify(skewed.body)).toBe(200);
    const late = await prisma.contentProgressEvent.findMany({ where: { progressId: (await row()).id, sessionId: 's6' } });
    expect(late).toHaveLength(2);
    for (const e of late) expect(e.occurredAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    await bad({ positionSec: 10, segments: [] }, 'body.sessionId');

    // Unknown / wrong kind / not mandatory → 404; archived → 410; bad id → 422.
    expect((await as(f.session).get(`/farmer/education/videos/${randomUUID()}`)).status).toBe(404);
    expect((await as(f.session).get('/farmer/education/videos/not-a-uuid')).status).toBe(422);
    const article = await liveItem('FARMER_ARTICLE');
    expect((await as(f.session).get(`/farmer/education/videos/${article.id}`)).status).toBe(404);
    const optional = await liveItem('FARMER_VIDEO', { isMandatory: false });
    expect((await as(f.session).get(`/farmer/education/videos/${optional.id}`)).status).toBe(404);
    const archived = await liveItem('FARMER_VIDEO');
    await prisma.contentItem.update({ where: { id: archived.id }, data: { status: 'ARCHIVED', isLive: false, archivedAt: new Date() } });
    const gone = await as(f.session).get(`/farmer/education/videos/${archived.id}`);
    expect(gone.status).toBe(410);
    expect(gone.body.error).toMatchObject({ code: 'CONTENT_UNAVAILABLE', message: 'This content is no longer available.' });
    expect(
      (await as(f.session).post(`/farmer/education/videos/${archived.id}/progress`, { sessionId: 'a', positionSec: 1, segments: [] }))
        .status,
    ).toBe(410);
    expect((await as(f.session).get('/farmer/education/videos')).body.data.map((x: { id: string }) => x.id)).not.toContain(archived.id);
  });
});

describe('Farmer app education: articles (F3.6–F3.8)', () => {
  it('opens, records progress, refuses an early Read, marks Read once (idempotent / 409)', async () => {
    const f = await farmer();
    const a = await liveItem('FARMER_ARTICLE', {
      body: { en: 'Soil <care>\n\n{{image:content/soil-pic.png}}\nMore text here.', mr: 'माती काळजी' },
      minReadSeconds: 30,
      readMinutes: 4,
    });
    const path = `/farmer/education/articles/${a.id}`;
    const d1 = await as(f.session).get(`${path}?lang=hi`);
    expect(d1.status, JSON.stringify(d1.body)).toBe(200);
    expect(d1.body.data).toMatchObject({
      language: 'en',
      availableLanguages: ['mr', 'en'],
      readTimeMin: 4,
      minReadingTimeSec: 30,
      status: 'OPENED',
      readAt: null,
      maxScrollPercent: 0,
      timeSpentSec: 0,
    });
    expect(d1.body.data.bodyHtml).toMatch(/^<p>Soil &lt;care&gt;<\/p><img src="[^"]+\/files\/download\/[^"]+"\/><p>More text here\.<\/p>$/);
    expect((await as(f.session).get(`${path}?lang=mr`)).body.data).toMatchObject({ language: 'mr', bodyHtml: '<p>माती काळजी</p>' });
    const row = () => prisma.contentProgress.findFirstOrThrow({ where: { contentId: a.id, userId: f.userId } });
    expect((await row()).openedCount).toBe(2);
    expect((await row()).firstOpenedAt).toBeTruthy();

    const p = (body: unknown) => as(f.session).post(`${path}/progress`, body);
    expect((await p({ maxScrollPercent: 40.7, timeSpentSec: 10, sessionId: 'r1' })).body.data).toEqual({
      status: 'OPENED',
      maxScrollPercent: 40,
      timeSpentSec: 10,
    });
    expect((await p({ maxScrollPercent: 30, timeSpentSec: 5, sessionId: 'r1' })).body.data).toEqual({
      status: 'OPENED',
      maxScrollPercent: 40,
      timeSpentSec: 10,
    });
    expect((await p({ maxScrollPercent: 80, timeSpentSec: 15, sessionId: 'r2' })).body.data).toEqual({
      status: 'OPENED',
      maxScrollPercent: 80,
      timeSpentSec: 25,
    });
    expect((await p({ maxScrollPercent: 101, timeSpentSec: 1 })).status).toBe(422);
    expect((await p({ maxScrollPercent: 10, timeSpentSec: -1 })).status).toBe(422);

    const MSG = 'Please read the complete article to mark it as Read.';
    const early = await as(f.session).post(`${path}/mark-read`, { maxScrollPercent: 90, timeSpentSec: 40 });
    expect(early.status).toBe(422);
    expect(early.body.error.message).toBe(MSG);
    expect(early.body.error.details).toEqual([{ field: 'body.maxScrollPercent', message: MSG }]);
    const quick = await as(f.session).post(`${path}/mark-read`, { maxScrollPercent: 100, timeSpentSec: 10 });
    expect(quick.status).toBe(422);
    expect(quick.body.error.details).toEqual([{ field: 'body.timeSpentSec', message: MSG }]);
    const longKey = await as(f.session).post(`${path}/mark-read`, { maxScrollPercent: 100, timeSpentSec: 40 }, 'k'.repeat(65));
    expect(longKey.status).toBe(422);
    expect(longKey.body.error.details[0].field).toBe('headers.Idempotency-Key');

    const key = randomUUID();
    const body = { maxScrollPercent: 100, timeSpentSec: 40, readAtDevice: nowIso(60) };
    const started = Date.now();
    const read = await as(f.session).post(`${path}/mark-read`, body, key);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.message).toBe('Marked as read.');
    expect(read.body.data.status).toBe('READ');
    const readAt = new Date(read.body.data.readAt).getTime();
    expect(readAt).toBeGreaterThanOrEqual(started - 1000); // a future device time is replaced by the server time
    expect(readAt).toBeLessThanOrEqual(Date.now() + 1000);
    const again = await as(f.session).post(`${path}/mark-read`, body, key);
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual(read.body.data);
    const changed = await as(f.session).post(`${path}/mark-read`, { ...body, timeSpentSec: 41 }, key);
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('DUPLICATE_SUBMISSION');
    const noKey = await as(f.session).post(`${path}/mark-read`, { maxScrollPercent: 50, timeSpentSec: 0 });
    expect(noKey.status).toBe(200);
    expect(noKey.body.data).toEqual(read.body.data);
    expect(await row()).toMatchObject({ status: 'READ', maxScrollPercent: 100, timeSpentSec: 40 });

    // Read is final: progress still records, details show Read.
    expect((await p({ maxScrollPercent: 100, timeSpentSec: 70, sessionId: 'r3' })).body.data).toEqual({
      status: 'READ',
      maxScrollPercent: 100,
      timeSpentSec: 95,
    });
    expect((await as(f.session).get(path)).body.data).toMatchObject({ status: 'READ', readAt: read.body.data.readAt });
    expect((await as(f.session).get('/farmer/education/articles')).body.data.find((x: { id: string }) => x.id === a.id).status).toBe(
      'READ',
    );

    // Online only (SCT Q91): a plausible past readAtDevice is accepted but ignored; readAt is the server time.
    const b = await liveItem('FARMER_ARTICLE', { minReadSeconds: 0 });
    const when = nowIso(-90);
    const beforeRead = Date.now();
    const offline = await as(f.session).post(`/farmer/education/articles/${b.id}/mark-read`, {
      maxScrollPercent: 100,
      timeSpentSec: 0,
      readAtDevice: when,
    });
    expect(offline.status, JSON.stringify(offline.body)).toBe(200);
    expect(new Date(offline.body.data.readAt).toISOString()).not.toBe(when);
    expect(new Date(offline.body.data.readAt).getTime()).toBeGreaterThanOrEqual(beforeRead - 1000);
    // An invalid readAtDevice is still a 422 (strict body).
    expect(
      (
        await as(f.session).post(`/farmer/education/articles/${b.id}/mark-read`, {
          maxScrollPercent: 100,
          timeSpentSec: 0,
          readAtDevice: 'x',
        })
      ).status,
    ).toBe(422);
    // Old device time → server time too.
    const c = await liveItem('FARMER_ARTICLE', { minReadSeconds: 0 });
    const old = await as(f.session).post(`/farmer/education/articles/${c.id}/mark-read`, {
      maxScrollPercent: 100,
      timeSpentSec: 0,
      readAtDevice: nowIso(-8 * 24 * 60),
    });
    expect(new Date(old.body.data.readAt).getTime()).toBeGreaterThan(Date.now() - 60_000);

    expect((await as(f.session).get(`/farmer/education/articles/${randomUUID()}`)).status).toBe(404);
    const archived = await liveItem('FARMER_ARTICLE');
    await prisma.contentItem.update({ where: { id: archived.id }, data: { status: 'ARCHIVED', isLive: false } });
    expect((await as(f.session).post(`/farmer/education/articles/${archived.id}/mark-read`, body)).status).toBe(410);
    expect(
      (await as(f.session).post(`/farmer/education/articles/${archived.id}/progress`, { maxScrollPercent: 1, timeSpentSec: 1 })).status,
    ).toBe(410);
  });
});

describe('Farmer app education: republishing (requireRedo)', () => {
  it('a minor republish keeps Completed; requireRedo makes the item pending again', async () => {
    const f = await farmer();
    const v = await liveItem('FARMER_VIDEO', { durationSec: 20 });
    const done = await as(f.session).post(`/farmer/education/videos/${v.id}/progress`, {
      sessionId: 'x',
      positionSec: 20,
      segments: [{ fromSec: 0, toSec: 20 }],
    });
    expect(done.body.data.status).toBe('COMPLETED');
    const s1 = (await as(f.session).get('/farmer/education/summary')).body.data;

    const snap = v.liveSnapshot as Prisma.JsonObject;
    await prisma.contentItem.update({ where: { id: v.id }, data: { liveVersion: 2, liveSnapshot: { ...snap, title: { en: 'Updated' } } } });
    expect((await as(f.session).get(`/farmer/education/videos/${v.id}`)).body.data).toMatchObject({
      status: 'COMPLETED',
      title: 'Updated',
    });
    expect((await as(f.session).get('/farmer/education/summary')).body.data).toEqual(s1);

    await prisma.contentItem.update({ where: { id: v.id }, data: { liveVersion: 3, requiredVersion: 3 } });
    expect((await as(f.session).get(`/farmer/education/videos/${v.id}`)).body.data).toMatchObject({
      status: 'NOT_STARTED',
      watchedSegments: [],
    });
    const s2 = (await as(f.session).get('/farmer/education/summary')).body.data;
    expect(s2).toMatchObject({ completedVideos: s1.completedVideos - 1, pendingVideos: s1.pendingVideos + 1, showPopup: true });
    const redo = await as(f.session).post(`/farmer/education/videos/${v.id}/progress`, {
      sessionId: 'y',
      positionSec: 5,
      segments: [{ fromSec: 0, toSec: 5 }],
    });
    expect(redo.body.data.status).toBe('IN_PROGRESS');
    expect(await prisma.contentProgress.count({ where: { contentId: v.id, userId: f.userId } })).toBe(2);
  });
});

describe('Farmer app dashboard (F4.1)', () => {
  it('returns every block', async () => {
    const f = await farmer();
    // A plantation whose schedule has an activity due today and one later.
    const crop = await ok('/crops', { name: `ECrop ${uid()}`, translations: { mr: 'ऊस' } });
    const sched = await ok('/crop-schedules', { cropId: crop.id });
    for (const dayOffset of [0, 5])
      await ok(`/crop-schedules/${sched.id}/activities`, {
        title: { en: `Spray ${dayOffset}` },
        instructions: { en: 'Follow the label.' },
        dayOffset,
      });
    expect((await call('post', `/crop-schedules/${sched.id}/publish`, {})).status).toBe(200);
    const farm = await ok('/farmer/farms', { name: `Home ${uid().slice(0, 4)}`, totalArea: 5, areaUnitId: w.acre.id }, f.session);
    const photo = await upload('PLANTATION_PHOTO', f.session);
    const pl = await ok<{ plantationId: string }>(
      '/farmer/plantations',
      { farmId: farm.id, cropId: crop.id, seasonId: w.season.id, plantationDate: day(0), area: 1, photoFileKeys: [photo] },
      f.session,
    );

    // Banners: one running with a knowledge-video link, one scheduled, one ended.
    const kv = randomUUID();
    const img = (n: string) => ({ en: `content/banner-${n}-${uid()}.png` });
    const running = await liveItem(
      'BANNER',
      { imageKeys: img('a'), startDate: day(-1), endDate: day(3), linkScreen: 'KNOWLEDGE_VIDEO', linkParams: { contentId: kv } },
      { sequence: 0 },
    );
    const plain = await liveItem(
      'BANNER',
      { imageKeys: img('b'), startDate: day(0), endDate: null, linkScreen: 'NONE', linkParams: {} },
      { sequence: 0 },
    );
    const later = await liveItem('BANNER', { imageKeys: img('c'), startDate: day(2), endDate: null, linkScreen: null }, { sequence: 0 });
    const ended = await liveItem(
      'BANNER',
      { imageKeys: img('d'), startDate: day(-5), endDate: day(-1), linkScreen: null },
      { sequence: 0 },
    );

    const r = await as(f.session).get('/farmer/dashboard');
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const d = r.body.data;
    expect(d.failedBlocks).toEqual([]);
    expect(d.farmer).toMatchObject({ name: 'ramesh', initial: 'R', village: w.village.name, photoUrl: null });
    const summary = (await as(f.session).get('/farmer/education/summary')).body.data;
    expect(d.education).toEqual({
      pendingVideos: summary.pendingVideos,
      pendingArticles: summary.pendingArticles,
      showPopup: summary.showPopup,
    });
    expect(d.todayActivities).toHaveLength(1);
    expect(d.todayActivities[0]).toMatchObject({ title: 'Spray 0', plantationId: pl.plantationId, dueDate: day(0), status: 'DUE_TODAY' });
    expect(d.todayActivities[0].plantationName).toBe(`${crop.name} – ${farm.name}`);
    const marathi = (await as(f.session).get('/farmer/dashboard?lang=mr')).body.data;
    expect(marathi.todayActivities[0].plantationName).toBe(`ऊस – ${farm.name}`);
    expect(d.nextActivity).toMatchObject({ title: 'Spray 5', dueDate: day(5), status: 'UPCOMING' });
    expect(d.activePlantations).toBe(1);
    expect(d.scheduleCounts).toEqual({ upcoming: 1, dueToday: 1, completed: 0, missed: 0 });
    expect(d.nextMeeting).toBeNull();
    expect(d.nextFarmVisit).toBeNull();
    expect(d.weather).toMatchObject({ coordinatesSource: 'FARM', locationLabel: w.village.name });
    expect(typeof d.weather.tempC).toBe('number');
    const ids = d.banners.map((b: { id: string }) => b.id);
    expect(ids).toContain(running.id);
    expect(ids).toContain(plain.id);
    expect(ids).not.toContain(later.id);
    expect(ids).not.toContain(ended.id);
    expect(d.banners.find((b: { id: string }) => b.id === running.id)).toMatchObject({
      imageUrl: expect.stringContaining('/files/download/'),
      link: { screen: 'KNOWLEDGE_VIDEO', params: { videoId: kv } },
    });
    expect(d.banners.find((b: { id: string }) => b.id === plain.id).link).toBeNull();
    expect(d.unreadNotifications).toBe(await prisma.notification.count({ where: { userId: f.userId, readAt: null } }));
    expect(d.unreadNotifications).toBeGreaterThan(0);

    // Without any weather location the block fails alone.
    const nowhere = await farmer({ pin: false, villageId: w.bare.id });
    const n = (await as(nowhere.session).get('/farmer/dashboard')).body.data;
    expect(n.weather).toEqual({ error: true });
    expect(n.failedBlocks).toEqual(['weather']);
    expect(n.todayActivities).toEqual([]);
    expect(n.nextActivity).toBeNull();
  });
});

describe('Farmer app weather (F4.2)', () => {
  it('follows the location chain, validates, caches and is deterministic', async () => {
    const f = await farmer();
    const a = await as(f.session).get('/farmer/weather');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.data).toMatchObject({
      coordinatesSource: 'FARM',
      locationLabel: w.village.name,
      latitude: PIN.farmLatitude,
      longitude: PIN.farmLongitude,
      provider: 'SIMULATED',
      alerts: [],
    });
    expect(a.body.data.hourly).toHaveLength(24);
    expect(a.body.data.daily).toHaveLength(7);
    expect(a.body.data.daily[0].date).toBe(day(1));
    expect(a.body.data.current.windDirection).toMatch(/^(N|NE|E|SE|S|SW|W|NW)$/);
    expect(typeof a.body.data.current.condition).toBe('string');
    const b = await as(f.session).get('/farmer/weather');
    expect(b.body.data).toEqual(a.body.data);
    const key = cacheKeyOf('SIMULATED', PIN.farmLatitude, PIN.farmLongitude);
    expect(await prisma.weatherCache.count({ where: { cacheKey: key } })).toBe(1);
    const refreshed = await as(f.session).get('/farmer/weather?refresh=true');
    expect(refreshed.body.data.updatedAt).toBe(a.body.data.updatedAt); // younger than the refresh threshold
    const mr = await as(f.session).get('/farmer/weather?lang=mr');
    expect(mr.body.data.current.conditionCode).toBe(a.body.data.current.conditionCode);

    const here = await as(f.session).get('/farmer/weather?lat=19.0760&lng=72.8777');
    expect(here.body.data).toMatchObject({ coordinatesSource: 'CURRENT_LOCATION', locationLabel: 'Current location', latitude: 19.076 });

    const ownFarm = await ok(
      '/farmer/farms',
      { name: `Plot ${uid().slice(0, 4)}`, totalArea: 2, areaUnitId: w.acre.id, latitude: 18.7, longitude: 74.1 },
      f.session,
    );
    expect((await as(f.session).get(`/farmer/weather?farmId=${ownFarm.id}`)).body.data).toMatchObject({
      coordinatesSource: 'FARM',
      latitude: 18.7,
      locationLabel: w.village.name, // the farm is in the registered village
    });
    const noPin = await ok('/farmer/farms', { name: `Bare ${uid().slice(0, 4)}`, totalArea: 2, areaUnitId: w.acre.id }, f.session);
    expect((await as(f.session).get(`/farmer/weather?farmId=${noPin.id}`)).body.data).toMatchObject({
      coordinatesSource: 'FARM',
      latitude: PIN.farmLatitude,
    });

    const other = await farmer();
    const theirs = await as(other.session).get(`/farmer/weather?farmId=${ownFarm.id}`);
    expect(theirs.status).toBe(404);
    expect(theirs.body.error.message).toBe('Farm not found');

    const v = await farmer({ pin: false });
    expect((await as(v.session).get('/farmer/weather')).body.data).toMatchObject({
      coordinatesSource: 'REGISTERED_VILLAGE',
      locationLabel: w.village.name,
    });
    const none = await farmer({ pin: false, villageId: w.bare.id });
    const missing = await as(none.session).get('/farmer/weather');
    expect(missing.status).toBe(422);
    expect(missing.body.error.details[0].field).toBe('location');

    const fieldOf = async (qs: string) => {
      const r = await as(f.session).get(`/farmer/weather?${qs}`);
      expect(r.status, qs).toBe(422);
      return r.body.error.details[0];
    };
    expect(await fieldOf('lat=18.5')).toEqual({ field: 'query.lng', message: 'Send both lat and lng.' });
    expect(await fieldOf(`lat=18.5&lng=73.9&farmId=${ownFarm.id}`)).toEqual({
      field: 'query.farmId',
      message: 'Use either lat and lng or farmId.',
    });
    expect((await fieldOf('lat=95&lng=73')).field).toBe('query.lat');
    expect((await fieldOf('farmId=nope')).field).toBe('query.farmId');
  });
});

describe('Farmer app education: pending-content reminders (job)', () => {
  it('sends EDU_CONTENT_PENDING with a deep link, not again within the reminder days, never when all is done', async () => {
    await liveItem('FARMER_VIDEO');
    const pending = await farmer();
    const allDone = await farmer();
    const items = await prisma.contentItem.findMany({ where: { kind: { in: ['FARMER_VIDEO', 'FARMER_ARTICLE'] }, isLive: true } });
    for (const i of items)
      await prisma.contentProgress.create({
        data: { contentId: i.id, userId: allDone.userId, version: i.liveVersion!, status: 'COMPLETED', completedAt: new Date() },
      });
    const summary = (await as(pending.session).get('/farmer/education/summary')).body.data;

    const now = new Date();
    const first = await sendEducationReminders(now);
    expect(first.sent).toBeGreaterThan(0);
    const notes = await prisma.notification.findMany({ where: { userId: pending.userId, type: 'EDU_CONTENT_PENDING' } });
    expect(notes).toHaveLength(1);
    expect(notes[0]!.deepLink).toEqual({ screen: 'EDU_CONTENT', params: { tab: 'VIDEOS' } });
    expect(notes[0]!.message).toContain(`${summary.pendingVideos} educational videos and ${summary.pendingArticles} articles pending`);
    expect(await prisma.notification.count({ where: { userId: allDone.userId, type: 'EDU_CONTENT_PENDING' } })).toBe(0);
    expect((await as(allDone.session).get('/farmer/education/summary')).body.data.showPopup).toBe(false);

    await sendEducationReminders(new Date(now.getTime() + 60_000));
    expect(await prisma.notification.count({ where: { userId: pending.userId, type: 'EDU_CONTENT_PENDING' } })).toBe(1);
    // reminderDays (default 2) later it is sent again.
    await sendEducationReminders(new Date(now.getTime() + 2 * 86_400_000));
    expect(await prisma.notification.count({ where: { userId: pending.userId, type: 'EDU_CONTENT_PENDING' } })).toBe(2);
  });
});
