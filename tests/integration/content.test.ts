import { describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/** Step 11: content engine — workflow, versions, progress, kind rules (Admin Panel §7.1–7.4). */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
const digits = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '1');

async function upload(s: Session, purpose: string, fileName: string, mimeType: string, bytes: Buffer) {
  const pre = await api().post(`${P}/uploads/presign`).set(bearer(s.token)).send({ purpose, fileName, mimeType, sizeBytes: bytes.length });
  expect(pre.status).toBe(200);
  const put = await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', mimeType).send(bytes);
  expect(put.status).toBe(200);
  return pre.body.data.fileKey as string;
}
const call = (s: Session, method: 'get' | 'post' | 'put', path: string, body?: object) => {
  const r = api()[method](`${P}${path}`).set(bearer(s.token));
  return body ? r.send(body) : r;
};
async function videoBody(s: Session, extra: Record<string, unknown> = {}) {
  return {
    title: { en: `Why soil health matters ${uid()}`, mr: 'मातीचे आरोग्य' },
    videoKey: await upload(s, 'CONTENT_VIDEO', 'intro.mp4', 'video/mp4', MP4),
    durationSec: 300,
    thumbnailKey: await upload(s, 'CONTENT_THUMBNAIL', 'thumb.png', 'image/png', PNG),
    ...extra,
  };
}

/** A farmer with an app login. */
async function farmer(admin: Session) {
  const post = async (path: string, body: Record<string, unknown>) => (await call(admin, 'post', path, body)).body.data;
  const s = uid();
  const state = await post('/locations', { level: 'STATE', name: `CState ${s}` });
  const district = await post('/locations', { parentId: state.id, level: 'DISTRICT', name: `CD ${s}` });
  const taluka = await post('/locations', { parentId: district.id, level: 'TALUKA', name: `CT ${s}` });
  const v = await post('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `CV ${s}` });
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const u = await createUser(null, { roleIds: [role.id] });
  const f = await post('/farmers', { firstName: 'Sita', mobile: `9${digits()}`, villageId: v.id });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: u.user.email } })).id;
  expect((await call(admin, 'put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  return { profile: f as { id: string; code: string }, userId };
}

describe('Content workflow (SCT)', () => {
  it('drafts, reviews, publishes versions; editing keeps the live version; redo resets progress', async () => {
    const admin = await superAdmin();
    const editor = await createUser({
      'edu_farmer:list': 'ALL',
      'edu_farmer:view': 'ALL',
      'edu_farmer:create': 'ALL',
      'edu_farmer:edit': 'ALL',
    });
    const f = await farmer(admin);

    expect((await call(editor, 'post', '/content/farmer-videos', { ...(await videoBody(editor)), durationSec: 0 })).status).toBe(422);
    expect((await call(editor, 'post', '/content/nope', {})).status).toBe(422);
    const created = await call(editor, 'post', '/content/farmer-videos', await videoBody(editor));
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      status: 'DRAFT',
      isLive: false,
      liveVersion: null,
      kindSlug: 'farmer-videos',
      isMandatory: true,
    });
    const id = created.body.data.id;
    // Not the knowledge module.
    expect((await call(editor, 'get', `/content/knowledge-videos`)).status).toBe(403);

    const flow = (s: Session, body: object) => call(s, 'post', `/content/farmer-videos/${id}/workflow`, body);
    expect((await flow(editor, { action: 'submit_review' })).body.data.status).toBe('IN_REVIEW');
    expect((await flow(editor, { action: 'publish' })).status).toBe(403);
    expect((await flow(admin, { action: 'return_draft' })).status).toBe(422);
    expect((await flow(admin, { action: 'return_draft', note: 'Add Hindi title' })).body.data).toMatchObject({
      status: 'DRAFT',
      reviewNote: 'Add Hindi title',
    });
    const v1 = await flow(admin, { action: 'publish' });
    expect(v1.body.data).toMatchObject({ status: 'PUBLISHED', isLive: true, liveVersion: 1, requiredVersion: 1, hasChanges: false });
    expect((await flow(admin, { action: 'publish' })).status).toBe(400);

    // The farmer completed version 1.
    await prisma.contentProgress.create({
      data: { contentId: id, userId: f.userId, version: 1, status: 'COMPLETED', watchedPercent: 97, completedAt: new Date() },
    });
    const progress = () => call(admin, 'get', `/content/farmer-videos/${id}/progress?search=${f.profile.code}`);
    expect((await progress()).body.data.items[0]).toMatchObject({ code: f.profile.code, status: 'COMPLETED', watchedPercent: 97 });

    // Edit: back to Draft, the live version stays.
    const body = await videoBody(editor);
    const edited = await call(editor, 'put', `/content/farmer-videos/${id}`, { ...body, title: { en: 'Soil health – updated' } });
    expect(edited.body.data).toMatchObject({ status: 'DRAFT', isLive: true, liveVersion: 1, hasChanges: true });
    expect((await flow(admin, { action: 'publish' })).status).toBe(400); // must choose requireRedo
    // A step taken on a copy that changed since it was opened is refused.
    expect((await flow(admin, { action: 'publish', requireRedo: false, expectedUpdatedAt: v1.body.data.updatedAt })).status).toBe(409);
    expect(
      (await flow(admin, { action: 'publish', requireRedo: false, expectedUpdatedAt: edited.body.data.updatedAt })).body.data,
    ).toMatchObject({ liveVersion: 2, requiredVersion: 1 });
    // Opening version 2 does not undo the completion of version 1, which still counts.
    await prisma.contentProgress.create({
      data: { contentId: id, userId: f.userId, version: 2, status: 'IN_PROGRESS', watchedPercent: 10 },
    });
    expect((await progress()).body.data.items[0].status).toBe('COMPLETED');
    // Without farmers:list the mobile is masked; without export there is no CSV; order needs approve.
    const seen = await call(editor, 'get', `/content/farmer-videos/${id}/progress?search=${f.profile.code}`);
    expect(seen.body.data.items[0].mobile).toMatch(/^9\dX{6}\d{2}$/);
    expect((await call(editor, 'get', `/content/farmer-videos/${id}/progress?format=csv`)).status).toBe(403);
    expect((await call(editor, 'put', '/content/farmer-videos/sequence', { ids: [id] })).status).toBe(403);
    await call(editor, 'put', `/content/farmer-videos/${id}`, { ...body, title: { en: 'Soil health – new video' } });
    expect((await flow(admin, { action: 'publish', requireRedo: true })).body.data).toMatchObject({ liveVersion: 3, requiredVersion: 3 });
    expect((await progress()).body.data.items[0].status).toBe('NOT_STARTED');

    const full = await call(admin, 'get', `/content/farmer-videos/${id}`);
    expect(full.body.data.versions.map((v: { version: number }) => v.version)).toEqual([3, 2, 1]);
    expect((await call(admin, 'get', `/content/farmer-videos/${id}/versions/1`)).body.data.snapshot.title.en).toBe(
      created.body.data.title.en,
    );
    const csv = await call(admin, 'get', `/content/farmer-videos/${id}/progress?format=csv`);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain(f.profile.code);
    const mine = await call(admin, 'get', `/content/education/farmer/${f.profile.id}`);
    expect(mine.body.data.items.find((x: { contentId: string }) => x.contentId === id)).toMatchObject({ status: 'NOT_STARTED' });

    // Archive hides it; archived items are not edited until restored.
    expect((await flow(admin, { action: 'archive' })).body.data).toMatchObject({ status: 'ARCHIVED', isLive: false });
    expect((await call(editor, 'put', `/content/farmer-videos/${id}`, body)).status).toBe(400);
    expect((await flow(admin, { action: 'restore' })).body.data).toMatchObject({ status: 'DRAFT', isLive: false });
    expect(await prisma.auditLog.count({ where: { entityId: id, action: 'CONTENT_PUBLISHED' } })).toBe(3);
  });

  it('reorders, searches, and checks kind rules: technology limits, banner links, crop guidance, distributor audience', async () => {
    const admin = await superAdmin();
    const a = (
      await call(admin, 'post', '/content/faqs', {
        title: { en: `How often to spray ${uid()}?` },
        body: { en: 'Every 15 days.' },
        tags: ['Spray'],
      })
    ).body.data;
    const b = (await call(admin, 'post', '/content/faqs', { title: { en: `Is it organic ${uid()}?` }, body: { en: 'Yes, fully.' } })).body
      .data;
    expect(a.tags).toEqual(['spray']);
    const faqOrder = async () =>
      (await call(admin, 'get', '/content/faqs?sortBy=sequence&sortOrder=asc&limit=100')).body.data
        .map((x: { id: string }) => x.id)
        .filter((x: string) => [a.id, b.id].includes(x));
    expect((await call(admin, 'put', '/content/faqs/sequence', { ids: [b.id, a.id] })).status).toBe(200);
    expect(await faqOrder()).toEqual([b.id, a.id]);
    expect((await call(admin, 'post', `/content/faqs/${a.id}/move`, { direction: 'up' })).status).toBe(200);
    expect(await faqOrder()).toEqual([a.id, b.id]);
    // The admin table's default order: newest first (b was created after a), whatever the app order.
    expect(
      (await call(admin, 'get', '/content/faqs?limit=100')).body.data
        .map((x: { id: string }) => x.id)
        .filter((x: string) => [a.id, b.id].includes(x)),
    ).toEqual([b.id, a.id]);
    expect(
      (await call(admin, 'get', `/content/faqs?search=${encodeURIComponent(a.title.en.slice(-8))}`)).body.data.map(
        (x: { id: string }) => x.id,
      ),
    ).toEqual([a.id]);

    // Technology: one overview live at a time.
    const tech = async () =>
      (
        await call(admin, 'post', '/content/technology', {
          section: 'OVERVIEW',
          title: { en: 'SCT Technology' },
          body: { en: 'How Soil Charger works.' },
        })
      ).body.data.id;
    const t1 = await tech();
    const t2 = await tech();
    expect((await call(admin, 'post', `/content/technology/${t1}/workflow`, { action: 'publish' })).status).toBe(200);
    const second = await call(admin, 'post', `/content/technology/${t2}/workflow`, { action: 'publish' });
    expect(second.status).toBe(400);
    expect(second.body.error.message).toMatch(/Only 1 overview card/);
    // Moving the live overview to Pillar in a draft does not free the overview place (the app still shows it as overview).
    expect(
      (
        await call(admin, 'put', `/content/technology/${t1}`, {
          section: 'PILLAR',
          title: { en: 'SCT pillar' },
          body: { en: 'One of the four pillars.' },
        })
      ).status,
    ).toBe(200);
    expect((await call(admin, 'post', `/content/technology/${t2}/workflow`, { action: 'publish' })).status).toBe(400);

    // Banner: dates and link targets.
    const img = await upload(admin, 'BANNER_IMAGE', 'banner.png', 'image/png', PNG);
    const banner = { title: { en: 'Rabi offer' }, imageKeys: { en: img }, startDate: '2026-01-01', endDate: '2026-12-31' };
    expect((await call(admin, 'post', '/content/banners', { ...banner, endDate: '2025-12-31' })).status).toBe(422);
    expect((await call(admin, 'post', '/content/banners', { ...banner, linkScreen: 'PRODUCT_DETAILS' })).status).toBe(422);
    expect(
      (
        await call(admin, 'post', '/content/banners', {
          ...banner,
          linkScreen: 'PRODUCT_DETAILS',
          linkParams: { productId: '00000000-0000-4000-8000-000000000000' },
        })
      ).status,
    ).toBe(400);
    const bn = await call(admin, 'post', '/content/banners', { ...banner, linkScreen: 'EDU_CONTENT', linkParams: { tab: 'VIDEOS' } });
    expect(bn.status).toBe(201);
    // A banner may link to a draft knowledge video, but is published only once the video is.
    const kv = (await call(admin, 'post', '/content/knowledge-videos', await videoBody(admin))).body.data;
    const linked = await call(admin, 'post', '/content/banners', {
      ...banner,
      imageKeys: { en: await upload(admin, 'BANNER_IMAGE', 'banner2.png', 'image/png', PNG) },
      linkScreen: 'KNOWLEDGE_VIDEO',
      linkParams: { contentId: kv.id },
    });
    expect(linked.status).toBe(201);
    const pubBanner = () => call(admin, 'post', `/content/banners/${linked.body.data.id}/workflow`, { action: 'publish' });
    expect((await pubBanner()).status).toBe(400);
    expect((await call(admin, 'post', `/content/knowledge-videos/${kv.id}/workflow`, { action: 'publish' })).status).toBe(200);
    const pb = await pubBanner();
    expect(pb.body.error ?? null).toBeNull();
    expect(pb.body.data).toMatchObject({ isLive: true, bannerState: 'RUNNING' });

    // Crop guidance: the stage must belong to the crop; the category comes from its master list.
    const crop = (await call(admin, 'post', '/crops', { name: `Onion ${uid()}` })).body.data;
    const other = (await call(admin, 'post', '/crops', { name: `Grapes ${uid()}` })).body.data;
    const stage = (await call(admin, 'post', `/crops/${other.id}/stages`, { name: 'Flowering', startDay: 0, endDay: 30 })).body.data
      .stages[0];
    const cat = await prisma.masterValue.findFirstOrThrow({ where: { type: 'guidance_category' } });
    const g = { cropId: crop.id, categoryId: cat.id, title: { en: 'About onion' }, body: { en: 'Onion grows best in loamy soil.' } };
    expect((await call(admin, 'post', '/content/crop-guidance', { ...g, stageId: stage.id })).status).toBe(400);
    expect(
      (
        await call(admin, 'post', '/content/crop-guidance', {
          ...g,
          categoryId: (await prisma.masterValue.findFirstOrThrow({ where: { type: 'land_unit' } })).id, // another master list
        })
      ).status,
    ).toBe(400);
    expect((await call(admin, 'post', '/content/crop-guidance', g)).status).toBe(201);
    expect((await call(admin, 'get', `/content/crop-guidance?cropId=${crop.id}`)).body.data).toHaveLength(1);

    // Distributor learning: the audience decides who must complete it; progress without a published version is empty.
    const d = await call(admin, 'post', '/content/distributor-articles', {
      title: { en: 'Selling Soil Charger' },
      body: { en: Array.from({ length: 400 }, () => 'word').join(' ') },
      language: 'en',
      thumbnailKey: await upload(admin, 'CONTENT_THUMBNAIL', 'c.png', 'image/png', PNG),
      audience: { mode: 'ALL' },
      dueDate: '2026-12-31',
    });
    expect(d.status).toBe(201);
    expect(d.body.data).toMatchObject({ wordCount: 400, effectiveMinReadSeconds: 120 });
    expect((await call(admin, 'get', `/content/distributor-articles/${d.body.data.id}/progress`)).body.data).toMatchObject({
      published: false,
      items: [],
    });
    // Publish with a due date ahead; a draft moving it into the past does not make the live item overdue.
    const did = d.body.data.id;
    expect((await call(admin, 'post', `/content/distributor-articles/${did}/workflow`, { action: 'publish' })).body.data.isOverdue).toBe(
      false,
    );
    const { id: _i, ...rest } = d.body.data;
    const draft = await call(admin, 'put', `/content/distributor-articles/${did}`, {
      title: rest.title,
      body: rest.body,
      language: 'en',
      thumbnailKey: rest.thumbnailKey,
      audience: { mode: 'ALL' },
      dueDate: '2026-01-01',
    });
    expect(draft.body.data).toMatchObject({ dueDate: '2026-01-01', isOverdue: false, isLive: true });
    const bad = {
      title: { en: 'Bad audience' },
      body: { en: 'Enough words in this body here.' },
      language: 'en',
      thumbnailKey: d.body.data.thumbnailKey,
      audience: { mode: 'FILTERED', locationIds: [], tierIds: [] },
    };
    expect((await call(admin, 'post', '/content/distributor-articles', bad)).status).toBe(400);
    expect((await call(admin, 'get', `/content/faqs/${d.body.data.id}`)).status).toBe(404);
  });
});
