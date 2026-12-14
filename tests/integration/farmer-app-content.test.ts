import { afterAll, describe, expect, it } from 'vitest';
import { api, bearer, createUser, P, prisma, superAdmin, uid, type Session } from '../helpers/api';

/**
 * Farmer App API, group "content" (F7.1–F7.15): SCT technology, product catalogue, calculator, crop guidance,
 * Knowledge Centre and saved items. Only published (live) content, only the Farmer Selling Price.
 */

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(16)]);
const digits = () => String(Math.floor(Math.random() * 1e9)).padStart(9, '1');
/** IST date `n` days from today (YYYY-MM-DD). */
const day = (n = 0) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);
const dateOf = (d: string) => new Date(`${d}T00:00:00Z`);
const ZERO = '00000000-0000-4000-8000-000000000000';

type Data = { id: string; [k: string]: unknown };
type Method = 'get' | 'post' | 'put' | 'delete';

function call(s: Session, method: Method, path: string, body?: object, headers: Record<string, string> = {}) {
  const r = api()[method](`${P}${path}`).set(bearer(s.token)).set(headers);
  return body ? r.send(body) : r;
}
async function adminPost<T = Data>(path: string, body: object, status = 201): Promise<T> {
  const res = await call(await superAdmin(), 'post', path, body);
  if (res.status !== status) throw new Error(`POST ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function get<T = Data>(s: Session, path: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await call(s, 'get', path, undefined, headers);
  if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data as T;
}
async function upload(purpose: string, fileName: string, mimeType: string, bytes: Buffer) {
  const s = await superAdmin();
  const pre = await api().post(`${P}/uploads/presign`).set(bearer(s.token)).send({ purpose, fileName, mimeType, sizeBytes: bytes.length });
  expect(pre.status, JSON.stringify(pre.body)).toBe(200);
  const put = await api().put(new URL(pre.body.data.uploadUrl).pathname).set('Content-Type', mimeType).send(bytes);
  expect(put.status).toBe(200);
  return pre.body.data.fileKey as string;
}
const thumb = () => upload('CONTENT_THUMBNAIL', 'thumb.png', 'image/png', PNG);
const videoFile = () => upload('CONTENT_VIDEO', 'v.mp4', 'video/mp4', MP4);

/** Creates an item (draft) through the admin API. */
const draft = (slug: string, body: object) => adminPost(`/content/${slug}`, body);
async function flow(slug: string, id: string, action: string, extra: object = {}) {
  const res = await call(await superAdmin(), 'post', `/content/${slug}/${id}/workflow`, { action, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}
async function published(slug: string, body: object) {
  const d = await draft(slug, body);
  await flow(slug, d.id, 'publish');
  return d;
}
async function setting(key: string, value: unknown) {
  const res = await call(await superAdmin(), 'put', `/settings/${key}`, { value });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

/** A farmer profile linked to a signed-in FARMER user (as the other farmer-app tests do). */
async function appFarmer(villageId: string) {
  const role = await prisma.role.findUniqueOrThrow({ where: { code: 'FARMER' } });
  const session = await createUser(null, { roleIds: [role.id] });
  const f = await adminPost('/farmers', { firstName: 'Sita', lastName: `F${uid()}`, mobile: `9${digits()}`, villageId });
  const userId = (await prisma.user.findFirstOrThrow({ where: { email: session.user.email } })).id;
  expect((await call(await superAdmin(), 'put', `/farmers/${f.id}/user`, { userId })).status).toBe(200);
  return { id: f.id, session };
}

async function plantation(farmerId: string, cropId: string, seasonId: string, plantationDate: string, status: 'ACTIVE' | 'HARVESTED') {
  const farm = await prisma.farm.create({ data: { farmerId, name: `Farm ${uid()}`, totalArea: 5 } });
  return prisma.plantation.create({
    data: {
      farmerId,
      farmId: farm.id,
      cropId,
      seasonId,
      plantationDate: dateOf(plantationDate),
      area: 1,
      status,
      harvestedAt: status === 'HARVESTED' ? new Date() : null,
    },
    include: { farm: true },
  });
}

async function product(
  categoryId: string,
  data: Record<string, unknown>,
  packs: { size: number; unit: string; active?: boolean; price?: [number, number, string] }[],
) {
  const p = await prisma.product.create({
    data: { code: `T${uid()}`, categoryId, isActive: true, ...data } as never,
  });
  for (const [n, k] of packs.entries()) {
    const pack = await prisma.productPack.create({
      data: { productId: p.id, sizeValue: k.size, unit: k.unit as never, isActive: k.active ?? true, sortOrder: n },
    });
    if (k.price)
      await prisma.priceVersion.create({
        data: { packId: pack.id, basePrice: k.price[0], farmerPrice: k.price[1], effectiveFrom: dateOf(k.price[2]) },
      });
  }
  return p;
}

// ── Shared fixtures (once per file) ─────────────────────────────────────────
async function makeCtx() {
  const s = uid();
  const state = await adminPost('/locations', { level: 'STATE', name: `KState ${s}` });
  const district = await adminPost('/locations', { parentId: state.id, level: 'DISTRICT', name: `KD ${s}` });
  const taluka = await adminPost('/locations', { parentId: district.id, level: 'TALUKA', name: `KT ${s}` });
  const village = await adminPost('/locations', { parentId: taluka.id, level: 'VILLAGE', name: `KV ${s}` });
  const f1 = await appFarmer(village.id);
  const f2 = await appFarmer(village.id);
  const crop = await adminPost('/crops', { name: `KCrop ${s}`, translations: { mr: `ऊस ${s}` } });
  const crop2 = await adminPost('/crops', { name: `KOther ${s}` });
  await adminPost(`/crops/${crop.id}/stages`, { name: 'Germination', startDay: 0, endDay: 10 });
  await adminPost(`/crops/${crop.id}/stages`, { name: 'Vegetative', translations: { mr: 'वाढ' }, startDay: 11, endDay: 60 });
  const germ = await prisma.cropStage.findFirstOrThrow({ where: { cropId: crop.id, name: 'Germination' } });
  const veg = await prisma.cropStage.findFirstOrThrow({ where: { cropId: crop.id, name: 'Vegetative' } });
  const season = await adminPost('/masters/season', { name: `Kharif ${s}` });
  const p1 = await plantation(f1.id, crop.id, season.id, day(-20), 'ACTIVE');
  await plantation(f1.id, crop2.id, season.id, day(-20), 'HARVESTED');
  const p2 = await plantation(f2.id, crop.id, season.id, day(-5), 'ACTIVE');
  const pCat = await adminPost('/masters/product_category', { name: `KCat ${s}` });
  return { s, village, f1, f2, crop, crop2, germ, veg, season, p1, p2, pCat };
}
let ctxPromise: ReturnType<typeof makeCtx> | undefined;
const ctx = () => (ctxPromise ??= makeCtx());

afterAll(async () => {
  await setting('calculator.maxQty', 9999);
});

describe('Farmer app: content (F7)', () => {
  it('needs a signed-in farmer: anonymous 401, a non-farmer 403', async () => {
    await ctx();
    expect((await api().get(`${P}/farmer/technology`)).status).toBe(401);
    expect((await api().get(`${P}/farmer/knowledge/saved`)).status).toBe(401);
    const other = await createUser(null);
    const res = await call(other, 'get', '/farmer/technology');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('F7.1 / F7.2 technology: published cards only, escaped HTML body, 404 / 410 / 422', async () => {
    const { f1 } = await ctx();
    // Start from no live technology card (the publish limits are 1 / 4 / 3).
    await prisma.contentItem.updateMany({ where: { kind: 'TECHNOLOGY', isLive: true }, data: { isLive: false, status: 'ARCHIVED' } });
    const empty = await get<{ overview: unknown; pillars: unknown[]; contentLanguage: string }>(f1.session, '/farmer/technology');
    expect(empty).toMatchObject({ overview: null, pillars: [], principles: [], contentLanguage: 'en' });

    const overview = await published('technology', {
      section: 'OVERVIEW',
      title: { en: 'What is SCT Vedic?', mr: 'एससीटी वैदिक' },
      body: { en: 'Line one\nline two\n\nSecond <script>alert(1)</script> paragraph.', mr: 'मराठी मजकूर येथे आहे.' },
      thumbnailKey: await thumb(),
    });
    const pillar = await published('technology', { section: 'PILLAR', title: { en: 'Pillar one' }, body: { en: 'Pillar text is here.' } });
    const principle = await draft('technology', { section: 'PRINCIPLE', title: { en: 'Draft principle' }, body: { en: 'Not yet live.' } });

    const home = await get<{
      overview: { id: string; title: string; summary: string; imageUrl: string | null; videoUrl: null };
      pillars: { id: string }[];
      principles: { id: string }[];
      contentLanguage: string;
    }>(f1.session, '/farmer/technology');
    expect(home.overview).toMatchObject({ id: overview.id, title: 'What is SCT Vedic?', videoUrl: null });
    expect(home.overview.imageUrl).toContain('/files/download/');
    expect(home.overview.summary).toBe('Line one line two Second <script>alert(1)</script> paragraph.');
    expect(home.pillars.map((p) => p.id)).toEqual([pillar.id]);
    expect(home.principles).toEqual([]);
    // Marathi: the pillar has no Marathi text, so the page is in English.
    const mr = await get<{ overview: { title: string }; contentLanguage: string }>(f1.session, '/farmer/technology', {
      'Accept-Language': 'mr-IN,en;q=0.8',
    });
    expect(mr.overview.title).toBe('एससीटी वैदिक');
    expect(mr.contentLanguage).toBe('en');

    const d = await get<{
      type: string;
      bodyHtml: string;
      images: string[];
      videos: unknown[];
      contentLanguage: string;
      shareUrl: string | null;
    }>(f1.session, `/farmer/technology/${overview.id}`);
    expect(d.type).toBe('OVERVIEW');
    expect(d.bodyHtml).toBe('<p>Line one<br>line two</p><p>Second &lt;script&gt;alert(1)&lt;/script&gt; paragraph.</p>');
    expect(d.images).toHaveLength(1);
    expect(d.videos).toEqual([]);
    expect(d.contentLanguage).toBe('en');
    expect(d.shareUrl === null || d.shareUrl.endsWith(`/t/${overview.id}`)).toBe(true);
    const dm = await get<{ contentLanguage: string; bodyHtml: string }>(f1.session, `/farmer/technology/${overview.id}`, {
      'Accept-Language': 'mr',
    });
    expect(dm).toMatchObject({ contentLanguage: 'mr', bodyHtml: '<p>मराठी मजकूर येथे आहे.</p>' });

    expect((await call(f1.session, 'get', `/farmer/technology/${principle.id}`)).status).toBe(404);
    expect((await call(f1.session, 'get', `/farmer/technology/${ZERO}`)).body.error).toMatchObject({
      code: 'NOT_FOUND',
      message: 'Technology topic not found',
    });
    const bad = await call(f1.session, 'get', '/farmer/technology/nope');
    expect(bad.status).toBe(422);
    expect(bad.body.error.details[0].field).toBe('params.id');
    await flow('technology', pillar.id, 'archive');
    const gone = await call(f1.session, 'get', `/farmer/technology/${pillar.id}`);
    expect(gone.status).toBe(410);
    expect(gone.body.error).toMatchObject({ code: 'CONTENT_UNAVAILABLE', message: 'This content is no longer available.' });
    expect((await get<{ pillars: unknown[] }>(f1.session, '/farmer/technology')).pillars).toEqual([]);
    await flow('technology', overview.id, 'archive');
  });

  it('F7.3 / F7.4 / F7.5 products and calculator: active only, Farmer Selling Price only, usage only when verified', async () => {
    const { f1, pCat, s } = await ctx();
    const long = 'Improves soil microbial activity and root growth. '.repeat(6).trim();
    const a = await product(
      pCat.id,
      {
        name: `Soil Charger ${s}`,
        description: long,
        usage: 'Drench 1 L per acre.',
        translations: { mr: { name: `सॉइल चार्जर ${s}` } },
        sortOrder: 1,
      },
      [
        { size: 1, unit: 'LITRE', price: [111.11, 450, day(-10)] },
        { size: 500, unit: 'ML', active: false, price: [99.99, 250, day(-10)] },
      ],
    );
    const b = await product(pCat.id, { name: `Old Booster ${s}`, isActive: false }, [{ size: 1, unit: 'KG', price: [100, 300, day(-10)] }]);
    const c = await product(pCat.id, { name: `Dealer Only ${s}`, forFarmerSale: false, sortOrder: 2 }, [
      { size: 1, unit: 'KG', price: [100, 300, day(-10)] },
    ]);
    const d = await product(pCat.id, { name: `Unpriced ${s}`, usageVerified: true, usage: 'Spray at dawn.', sortOrder: 3 }, [
      { size: 1, unit: 'KG', price: [100, 300, day(5)] },
    ]);

    const res = await call(f1.session, 'get', `/farmer/products?categoryId=${pCat.id}&limit=2`);
    expect(res.status).toBe(200);
    // Only products for farmer sale (as the calculator): the ordering-only c is never listed.
    expect(res.body.meta).toMatchObject({ page: 1, limit: 2, total: 2 });
    expect(res.body.data.map((p: { productId: string }) => p.productId)).toEqual([a.id, d.id]);
    expect(res.body.data[0]).toMatchObject({ name: `Soil Charger ${s}`, category: { id: pCat.id, name: pCat.name }, imageUrl: null });
    expect(res.body.data[0].shortDescription.length).toBeLessThanOrEqual(120);
    expect(res.body.data[0].shortDescription.endsWith('…')).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/price"\s*:/i); // no price field (the product "Unpriced …" is listed now)
    // Search by the Marathi name; the list is in Marathi.
    const mr = await call(f1.session, 'get', `/farmer/products?search=${encodeURIComponent(`चार्जर ${s}`)}`).set('Accept-Language', 'mr');
    expect(mr.body.data.map((p: { productId: string; name: string }) => [p.productId, p.name])).toEqual([[a.id, `सॉइल चार्जर ${s}`]]);
    expect((await call(f1.session, 'get', `/farmer/products?categoryId=${ZERO}`)).body).toMatchObject({ data: [], meta: { total: 0 } });
    expect((await call(f1.session, 'get', '/farmer/products?categoryId=x')).status).toBe(422);
    expect((await call(f1.session, 'get', `/farmer/products?search=${encodeURIComponent('%_')}`)).body.data).toEqual([]);

    const detail = await call(f1.session, 'get', `/farmer/products/${a.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data).toMatchObject({
      productId: a.id,
      packs: [{ label: '1 L', sizeValue: 1, unit: 'LITRE', price: 450 }],
      usageVerified: false,
      usage: null,
      leafletUrl: null,
      images: [],
      contentLanguage: 'en',
    });
    expect(detail.body.data.descriptionHtml).toMatch(/^<p>Improves/);
    const raw = JSON.stringify(detail.body);
    for (const hidden of ['111.11', 'basePrice', 'rolePrices', 'missingTiers', 'pricingComplete', '99.99'])
      expect(raw).not.toContain(hidden);
    expect(
      (await get<{ contentLanguage: string }>(f1.session, `/farmer/products/${a.id}`, { 'Accept-Language': 'mr' })).contentLanguage,
    ).toBe('mr');
    const verified = await get<{ usage: { usageHtml: string; method: null }; packs: { price: number | null }[] }>(
      f1.session,
      `/farmer/products/${d.id}`,
    );
    expect(verified.usage).toEqual({ method: null, timing: null, dosage: null, usageHtml: '<p>Spray at dawn.</p>' });
    expect(verified.packs[0]!.price).toBeNull();
    const inactive = await call(f1.session, 'get', `/farmer/products/${b.id}`);
    expect(inactive.status).toBe(410);
    expect(inactive.body.error).toMatchObject({ code: 'CONTENT_UNAVAILABLE', message: 'This product is no longer available.' });
    expect((await call(f1.session, 'get', `/farmer/products/${ZERO}`)).body.error.message).toBe('Product not found');
    const dealerOnly = await call(f1.session, 'get', `/farmer/products/${c.id}`);
    expect(dealerOnly.status).toBe(404);
    expect(dealerOnly.body.error).toMatchObject({ code: 'NOT_FOUND', message: 'Product not found' });
    const byName = await call(f1.session, 'get', `/farmer/products?search=${encodeURIComponent(`Dealer Only ${s}`)}`);
    expect(byName.body).toMatchObject({ data: [], meta: { total: 0 } });

    const calc = await get<{
      products: { productId: string; packs: { packId: string; label: string; price: number }[] }[];
      maxQty: number;
      fetchedAt: string;
    }>(f1.session, '/farmer/calculator/products');
    const mine = calc.products.filter((p) => [a.id, b.id, c.id, d.id].includes(p.productId));
    expect(mine).toEqual([
      { productId: a.id, name: `Soil Charger ${s}`, packs: [{ packId: expect.any(String), label: '1 L', price: 450 }] },
    ]);
    expect(calc.maxQty).toBe(9999);
    expect(new Date(calc.fetchedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(JSON.stringify(calc)).not.toContain('111.11');
    await setting('calculator.maxQty', 500);
    expect((await get<{ maxQty: number }>(f1.session, '/farmer/calculator/products')).maxQty).toBe(500);
  });

  it('F7.6 crops: my ACTIVE crops and all crops, search in any language', async () => {
    const { f1, crop, crop2, s } = await ctx();
    const r = await get<{ myCrops: { cropId: string; localName: string | null }[]; allCrops: { cropId: string }[] }>(
      f1.session,
      '/farmer/crops',
      { 'Accept-Language': 'mr' },
    );
    expect(r.myCrops.map((c) => c.cropId)).toEqual([crop.id]); // the harvested plantation's crop is not "mine"
    expect(r.myCrops[0]).toMatchObject({ cropId: crop.id, name: crop.name, localName: `ऊस ${s}`, imageUrl: null, hasGuidance: false });
    expect(r.allCrops.map((c) => c.cropId)).toEqual(expect.arrayContaining([crop.id, crop2.id]));
    const found = await get<{ myCrops: unknown[]; allCrops: { cropId: string }[] }>(
      f1.session,
      `/farmer/crops?search=${encodeURIComponent(`ऊस ${s}`)}`,
    );
    expect(found.allCrops.map((c) => c.cropId)).toEqual([crop.id]);
    expect(found.myCrops).toHaveLength(1);
    const other = await get<{ myCrops: unknown[]; allCrops: { cropId: string }[] }>(
      f1.session,
      `/farmer/crops?search=${encodeURIComponent(`KOther ${s}`)}`,
    );
    expect(other).toEqual({ myCrops: [], allCrops: [expect.objectContaining({ cropId: crop2.id, localName: null })] });
    expect((await call(f1.session, 'get', `/farmer/crops?search=${'x'.repeat(61)}`)).status).toBe(422);
  });

  it('F7.7 / F7.15 crop guidance: categories with live items, current stage first, next activity, 404 / 410', async () => {
    const { f1, f2, crop, veg, germ, p1, p2, pCat, s } = await ctx();
    const cat = (name: string) => adminPost('/masters/guidance_category', { name: `${name} ${s}` });
    const [mgmt, pest, gone, never, empty] = [
      await cat('Mgmt'),
      await cat('Pest'),
      await cat('Gone'),
      await cat('Never'),
      await cat('Empty'),
    ];
    const prodA = await product(pCat.id, { name: `Guided A ${s}` }, [{ size: 1, unit: 'LITRE', price: [10, 20, day(-1)] }]);
    const prodB = await product(pCat.id, { name: `Guided B ${s}` }, [{ size: 1, unit: 'LITRE', price: [10, 20, day(-1)] }]);
    const kv = await published('knowledge-videos', {
      title: { en: `Trash mulching ${s}` },
      videoKey: await videoFile(),
      durationSec: 120,
      thumbnailKey: await thumb(),
      cropIds: [],
    });
    const tagged = await published('knowledge-articles', {
      title: { en: `Crop article ${s}` },
      body: { en: 'An article about this crop, long enough.' },
      thumbnailKey: await thumb(),
      cropIds: [crop.id],
    });
    const general = await published('crop-guidance', {
      cropId: crop.id,
      categoryId: mgmt.id,
      title: { en: 'General care' },
      body: { en: 'Keep the field clean always.' },
      productIds: [prodA.id, prodB.id],
    });
    const vegItem = await published('crop-guidance', {
      cropId: crop.id,
      categoryId: mgmt.id,
      stageId: veg.id,
      title: { en: 'Vegetative <care>' },
      body: { en: 'Earthing up at day 45 or so.' },
      relatedIds: [kv.id],
    });
    await published('crop-guidance', {
      cropId: crop.id,
      categoryId: pest.id,
      stageId: germ.id,
      title: { en: 'Seed treatment' },
      body: { en: 'Treat seeds before sowing them.' },
    });
    const old = await published('crop-guidance', {
      cropId: crop.id,
      categoryId: gone.id,
      title: { en: 'Old advice' },
      body: { en: 'This was archived later on.' },
    });
    await flow('crop-guidance', old.id, 'archive');
    await draft('crop-guidance', {
      cropId: crop.id,
      categoryId: never.id,
      title: { en: 'Draft only' },
      body: { en: 'Never published yet.' },
    });
    const faq = await published('faqs', { title: { en: `When to earth up ${s}?` }, body: { en: 'Around day 45.' }, cropIds: [crop.id] });

    // Next activity: a schedule activity of the selected plantation.
    const sched = await prisma.cropSchedule.create({ data: { cropId: crop.id, version: 99, status: 'DRAFT' } });
    const sa = await prisma.scheduleActivity.create({
      data: { scheduleId: sched.id, title: { en: 'Earthing up', mr: 'भर देणे' }, instructions: { en: 'Do it.' }, dayOffset: 25 },
    });
    await prisma.plantationActivity.createMany({
      data: [
        {
          plantationId: p1.id,
          farmerId: f1.id,
          scheduleActivityId: sa.id,
          dayOffset: 10,
          dueDate: dateOf(day(-10)),
          windowEndDate: dateOf(day(-9)),
          status: 'PENDING',
        },
        {
          plantationId: p1.id,
          farmerId: f1.id,
          scheduleActivityId: sa.id,
          dayOffset: 25,
          dueDate: dateOf(day(5)),
          windowEndDate: dateOf(day(6)),
          status: 'PENDING',
        },
      ],
    });

    type Guidance = {
      crop: Record<string, unknown>;
      plantations: { plantationId: string; farmName: string; plantationDate: string }[];
      selectedPlantationId: string | null;
      currentStage: { dayNumber: number; stageId: string | null; label: string } | null;
      categories: { categoryId: string; name: string }[];
      nextActivity: { title: string; dueDate: string; status: string } | null;
      relatedProducts: { productId: string }[];
      relatedContent: { type: string; id: string }[];
    };
    const g = await get<Guidance>(f1.session, `/farmer/crops/${crop.id}/guidance`);
    expect(g.crop).toMatchObject({
      cropId: crop.id,
      name: crop.name,
      durationDays: 60,
      season: null,
      soil: null,
      climate: null,
      isPerennial: false,
    });
    expect(g.plantations).toEqual([{ plantationId: p1.id, farmName: p1.farm.name, plantationDate: day(-20) }]);
    expect(g.selectedPlantationId).toBe(p1.id);
    expect(g.currentStage).toEqual({ dayNumber: 20, stageId: veg.id, stageName: 'Vegetative', label: 'Day 20 – Vegetative' });
    expect(g.categories.map((c) => c.categoryId).sort()).toEqual([mgmt.id, pest.id].sort());
    expect(g.nextActivity).toMatchObject({ title: 'Earthing up', dueDate: day(5), status: 'UPCOMING' });
    expect(g.relatedProducts.map((p) => p.productId)).toEqual(expect.arrayContaining([prodA.id, prodB.id]));
    expect(g.relatedContent.slice(0, 2)).toEqual([
      { type: 'VIDEO', id: kv.id, title: `Trash mulching ${s}` },
      { type: 'ARTICLE', id: tagged.id, title: `Crop article ${s}` },
    ]);
    const gm = await get<Guidance>(f1.session, `/farmer/crops/${crop.id}/guidance`, { 'Accept-Language': 'mr' });
    expect(gm.currentStage!.label).toBe('Day 20 – वाढ');
    expect(gm.nextActivity!.title).toBe('भर देणे');
    // Another farmer's plantation → 404; that farmer sees their own (day 5: germination).
    const foreign = await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance?plantationId=${p2.id}`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error.message).toBe('Plantation not found');
    const g2 = await get<Guidance>(f2.session, `/farmer/crops/${crop.id}/guidance?plantationId=${p2.id}`);
    expect(g2.currentStage).toMatchObject({ dayNumber: 5, stageId: germ.id, label: 'Day 5 – Germination' });
    expect(g2.nextActivity).toBeNull();
    expect((await call(f1.session, 'get', `/farmer/crops/${ZERO}/guidance`)).body.error.message).toBe('Crop not found');
    expect((await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance?plantationId=x`)).status).toBe(422);

    type Category = {
      category: { categoryId: string };
      currentStageId: string | null;
      stages: {
        stageId: string | null;
        isCurrent: boolean;
        contentHtml: string;
        pdfs: unknown[];
        items: { id: string }[];
        dayFrom: number | null;
      }[];
      relatedProducts: { productId: string }[];
      relatedContent: { id: string }[];
      faqs: { id: string; question: string; answerHtml: string }[];
      contentLanguage: string;
      lastUpdatedAt: string;
    };
    const page = await get<Category>(f1.session, `/farmer/crops/${crop.id}/guidance/categories/${mgmt.id}`);
    expect(page.currentStageId).toBe(veg.id);
    expect(page.stages.map((x) => [x.stageId, x.isCurrent])).toEqual([
      [veg.id, true],
      [null, false],
    ]);
    expect(page.stages[0]).toMatchObject({ dayFrom: 11, pdfs: [], items: [{ id: vegItem.id }] });
    expect(page.stages[0]!.contentHtml).toBe('<h3>Vegetative &lt;care&gt;</h3><p>Earthing up at day 45 or so.</p>');
    expect(page.stages[1]!.items).toEqual([expect.objectContaining({ id: general.id })]);
    expect(page.relatedProducts.map((p) => p.productId)).toEqual(expect.arrayContaining([prodA.id, prodB.id]));
    expect(page.relatedContent.map((x) => x.id)).toEqual([kv.id]);
    expect(page.faqs).toEqual([{ id: faq.id, question: `When to earth up ${s}?`, answerHtml: '<p>Around day 45.</p>' }]);
    expect(page.contentLanguage).toBe('en');
    expect(new Date(page.lastUpdatedAt).getTime()).toBeGreaterThan(Date.now() - 600_000);
    // The other farmer (germination stage, not in this category): general group first.
    const page2 = await get<Category>(f2.session, `/farmer/crops/${crop.id}/guidance/categories/${mgmt.id}`);
    expect(page2.stages.map((x) => [x.stageId, x.isCurrent])).toEqual([
      [null, false],
      [veg.id, false],
    ]);
    const archived = await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance/categories/${gone.id}`);
    expect(archived.status).toBe(410);
    expect(archived.body.error.code).toBe('CONTENT_UNAVAILABLE');
    expect((await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance/categories/${never.id}`)).body.error.message).toBe(
      'Guidance not found',
    );
    expect((await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance/categories/${empty.id}`)).status).toBe(404);
    expect((await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance/categories/${pCat.id}`)).body.error.message).toBe(
      'Guidance category not found',
    );

    // Crops list: hasGuidance. Product details: suitable crops and SCT-curated combinations from guidance.
    const crops = await get<{ myCrops: { cropId: string; hasGuidance: boolean }[] }>(f1.session, '/farmer/crops');
    expect(crops.myCrops.find((c) => c.cropId === crop.id)!.hasGuidance).toBe(true);
    const pd = await get<{ suitableCrops: { cropId: string }[]; relatedProducts: { productId: string }[] }>(
      f1.session,
      `/farmer/products/${prodA.id}`,
    );
    expect(pd.suitableCrops).toEqual([{ cropId: crop.id, name: crop.name }]);
    expect(pd.relatedProducts.map((p) => p.productId)).toEqual([prodB.id]);
    // A related product taken off farmer sale is left out (it would open F7.4 → 404).
    await prisma.product.update({ where: { id: prodB.id }, data: { forFarmerSale: false } });
    try {
      expect((await get<{ relatedProducts: unknown[] }>(f1.session, `/farmer/products/${prodA.id}`)).relatedProducts).toEqual([]);
    } finally {
      await prisma.product.update({ where: { id: prodB.id }, data: { forFarmerSale: true } });
    }
    // An inactive crop is not found.
    await prisma.crop.update({ where: { id: crop.id }, data: { isActive: false } });
    try {
      expect((await call(f1.session, 'get', `/farmer/crops/${crop.id}/guidance`)).status).toBe(404);
    } finally {
      await prisma.crop.update({ where: { id: crop.id }, data: { isActive: true } });
    }
  });

  it('F7.8 – F7.11, F7.14 Knowledge Centre: filters, pinned / language order, drafts never leak, details, FAQs', async () => {
    const { f1, crop, s } = await ctx();
    const topic = await adminPost('/masters/knowledge_topic', { name: `Mulching${s}`, translations: { mr: `आच्छादन${s}` } });
    const v1 = await published('knowledge-videos', {
      title: { en: `Pinned video ${s}`, mr: `पिन व्हिडिओ ${s}` },
      body: { en: 'About mulching.' },
      videoKey: await videoFile(),
      durationSec: 245,
      thumbnailKey: await thumb(),
      cropIds: [crop.id],
      tags: [`mulching${s}`, 'soil'],
      isPinned: true,
    });
    const v2Body = {
      title: { en: `Plain video ${s}` },
      videoKey: await videoFile(),
      durationSec: 60,
      thumbnailKey: await thumb(),
      cropIds: [crop.id],
      tags: ['soil'],
    };
    const v2 = await published('knowledge-videos', v2Body);
    const hidden = await draft('knowledge-videos', {
      ...v2Body,
      videoKey: await videoFile(),
      thumbnailKey: await thumb(),
      title: { en: `Draft video ${s}` },
    });

    type Card = { id: string; title: string; language: string; isPinned: boolean; isSaved: boolean; durationSec: number };
    const list = await call(f1.session, 'get', `/farmer/knowledge/videos?cropId=${crop.id}`);
    expect(list.status).toBe(200);
    const ids = list.body.data.map((x: Card) => x.id);
    expect(ids.indexOf(v1.id)).toBe(0);
    expect(ids).toContain(v2.id);
    expect(ids).not.toContain(hidden.id);
    expect(list.body.data[0]).toMatchObject({
      title: `Pinned video ${s}`,
      language: 'en',
      durationSec: 245,
      isPinned: true,
      isSaved: false,
    });
    expect(list.body.meta).toMatchObject({ page: 1, limit: 20 });
    // Language filter: only items with a Marathi title, shown in Marathi.
    const mr = await get<Card[]>(f1.session, `/farmer/knowledge/videos?cropId=${crop.id}&language=mr`);
    expect(mr.map((x) => [x.id, x.title, x.language])).toEqual([[v1.id, `पिन व्हिडिओ ${s}`, 'mr']]);
    // Search: titles in any language and tags; 1 character → 422.
    expect(
      (await get<Card[]>(f1.session, `/farmer/knowledge/videos?search=${encodeURIComponent(`व्हिडिओ ${s}`)}`)).map((x) => x.id),
    ).toEqual([v1.id]);
    expect((await get<Card[]>(f1.session, `/farmer/knowledge/videos?search=MULCHING${s}`)).map((x) => x.id)).toEqual([v1.id]);
    const short = await call(f1.session, 'get', '/farmer/knowledge/videos?search=a');
    expect(short.status).toBe(422);
    expect(short.body.error.details).toEqual([{ field: 'query.search', message: 'Type at least 2 characters to search.' }]);
    // Topic: matched by tag; a value of another list → 422.
    expect((await get<Card[]>(f1.session, `/farmer/knowledge/videos?topicId=${topic.id}`)).map((x) => x.id)).toEqual([v1.id]);
    const badTopic = await call(f1.session, 'get', `/farmer/knowledge/videos?topicId=${crop.id}`);
    expect(badTopic.status).toBe(422);
    expect(badTopic.body.error.details[0].field).toBe('query.topicId');

    // A draft edit of a published video never shows in the app.
    const edit = await call(await superAdmin(), 'put', `/content/knowledge-videos/${v2.id}`, {
      ...v2Body,
      title: { en: `Edited draft ${s}` },
    });
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect((await get<Card[]>(f1.session, `/farmer/knowledge/videos?cropId=${crop.id}`)).find((x) => x.id === v2.id)!.title).toBe(
      `Plain video ${s}`,
    );

    type Video = {
      title: string;
      videoUrl: string;
      youtubeUrl: null;
      tags: string[];
      descriptionHtml: string | null;
      relatedVideos: { id: string }[];
      shareUrl: string | null;
      contentLanguage: string;
    };
    const vd = await get<Video>(f1.session, `/farmer/knowledge/videos/${v2.id}`);
    expect(vd).toMatchObject({ title: `Plain video ${s}`, youtubeUrl: null, tags: ['soil'], descriptionHtml: null, contentLanguage: 'en' });
    expect(vd.videoUrl).toContain('/files/download/');
    expect(vd.relatedVideos.map((x) => x.id)).toContain(v1.id);
    expect(vd.shareUrl === null || vd.shareUrl.endsWith(`/v/${v2.id}`)).toBe(true);
    expect((await call(f1.session, 'get', `/farmer/knowledge/videos/${hidden.id}`)).status).toBe(404);
    expect((await call(f1.session, 'get', `/farmer/knowledge/articles/${v1.id}`)).body.error.message).toBe('Article not found');

    const a1 = await published('knowledge-articles', {
      title: { en: `Whitefly in cotton ${s}`, hi: `सफेद मक्खी ${s}` },
      body: { en: `Early signs and sprays. ${'Watch the leaves daily. '.repeat(20)}`, hi: 'शुरुआती लक्षण और छिड़काव के बारे में।' },
      thumbnailKey: await thumb(),
      readMinutes: 4,
      cropIds: [crop.id],
      tags: ['soil'],
    });
    type Article = { id: string; summary: string; readMinutes: number; coverUrl: string; language: string };
    const arts = await get<Article[]>(f1.session, `/farmer/knowledge/articles?search=${encodeURIComponent(`whitefly in cotton ${s}`)}`);
    expect(arts).toHaveLength(1);
    expect(arts[0]).toMatchObject({ id: a1.id, readMinutes: 4, language: 'en', isSaved: false, isPinned: false });
    expect(arts[0]!.summary.length).toBeLessThanOrEqual(250);
    expect(arts[0]!.coverUrl).toContain('/files/download/');
    const ad = await get<{
      language: string;
      contentLanguage: string;
      bodyHtml: string;
      related: { type: string; id: string }[];
      tags: string[];
    }>(f1.session, `/farmer/knowledge/articles/${a1.id}`, { 'Accept-Language': 'hi' });
    expect(ad).toMatchObject({ language: 'hi', contentLanguage: 'hi', bodyHtml: '<p>शुरुआती लक्षण और छिड़काव के बारे में।</p>', tags: ['soil'] });
    expect(ad.related.length).toBeLessThanOrEqual(6);
    expect(ad.related).toEqual(expect.arrayContaining([{ type: 'VIDEO', id: v1.id, title: `Pinned video ${s}` }]));

    const f1q = await published('faqs', { title: { en: `Can SCT be mixed ${s}?` }, body: { en: 'Yes.\nWith care.' }, tags: ['mixing'] });
    const faqs = await call(f1.session, 'get', `/farmer/knowledge/faqs?search=${encodeURIComponent(`mixed ${s}`)}`);
    expect(faqs.body).toMatchObject({
      data: [{ id: f1q.id, question: `Can SCT be mixed ${s}?`, answerHtml: '<p>Yes.<br>With care.</p>' }],
      meta: { total: 1 },
    });
    expect((await call(f1.session, 'get', '/farmer/knowledge/faqs?search=x')).status).toBe(422);
  });

  it('F7.12 / F7.13 saved items: save twice keeps one, archived hidden but kept, unsave repeats, 404 / 410 / 422', async () => {
    const { f1, f2, s } = await ctx();
    const v = await published('knowledge-videos', {
      title: { en: `Save me ${s}` },
      videoKey: await videoFile(),
      durationSec: 30,
      thumbnailKey: await thumb(),
    });
    const a = await published('knowledge-articles', {
      title: { en: `Save article ${s}` },
      body: { en: 'An article body that is long enough.' },
      thumbnailKey: await thumb(),
    });
    const first = await call(f1.session, 'post', `/farmer/knowledge/saved/VIDEO/${v.id}`);
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ type: 'VIDEO', id: v.id, isSaved: true });
    const savedAt = (await prisma.savedContent.findFirstOrThrow({ where: { farmerId: f1.id, contentId: v.id } })).createdAt;
    expect((await call(f1.session, 'post', `/farmer/knowledge/saved/video/${v.id}`)).body.data).toEqual({
      type: 'VIDEO',
      id: v.id,
      isSaved: true,
    });
    expect(await prisma.savedContent.count({ where: { farmerId: f1.id, contentId: v.id } })).toBe(1);
    expect((await prisma.savedContent.findFirstOrThrow({ where: { farmerId: f1.id, contentId: v.id } })).createdAt).toEqual(savedAt);
    expect((await call(f1.session, 'post', `/farmer/knowledge/saved/ARTICLE/${a.id}`)).status).toBe(200);

    type Saved = {
      type: string;
      id: string;
      title: string;
      savedAt: string;
      thumbnailUrl?: string;
      coverUrl?: string;
      durationSec?: number;
    };
    const list = await get<Saved[]>(f1.session, '/farmer/knowledge/saved');
    expect(list.slice(0, 2).map((x) => [x.type, x.id])).toEqual([
      ['ARTICLE', a.id],
      ['VIDEO', v.id],
    ]);
    expect(list[1]).toMatchObject({ title: `Save me ${s}`, durationSec: 30, savedAt: savedAt.toISOString() });
    expect(list[0]!.coverUrl).toContain('/files/download/');
    expect((await get<Saved[]>(f2.session, '/farmer/knowledge/saved')).map((x) => x.id)).not.toContain(v.id);
    expect((await get<{ isSaved: boolean }>(f1.session, `/farmer/knowledge/videos/${v.id}`)).isSaved).toBe(true);
    expect((await get<{ isSaved: boolean }>(f2.session, `/farmer/knowledge/videos/${v.id}`)).isSaved).toBe(false);
    expect(
      (
        await get<{ id: string; isSaved: boolean }[]>(f1.session, `/farmer/knowledge/videos?search=${encodeURIComponent(`Save me ${s}`)}`)
      )[0]!.isSaved,
    ).toBe(true);

    const wrongType = await call(f1.session, 'post', `/farmer/knowledge/saved/ARTICLE/${v.id}`);
    expect(wrongType.status).toBe(404);
    expect(wrongType.body.error.message).toBe('Content not found');
    const foo = await call(f1.session, 'post', `/farmer/knowledge/saved/foo/${v.id}`);
    expect(foo.status).toBe(422);
    expect(foo.body.error.details).toEqual([{ field: 'params.type', message: 'Type must be VIDEO or ARTICLE' }]);
    expect((await call(f1.session, 'post', `/farmer/knowledge/saved/VIDEO/${ZERO}`)).status).toBe(404);

    // Archived: not listed, row kept; saving again → 410; unsaving still works and repeats.
    await flow('knowledge-videos', v.id, 'archive');
    expect((await get<Saved[]>(f1.session, '/farmer/knowledge/saved')).map((x) => x.id)).not.toContain(v.id);
    expect(await prisma.savedContent.count({ where: { farmerId: f1.id, contentId: v.id } })).toBe(1);
    const again = await call(f1.session, 'post', `/farmer/knowledge/saved/VIDEO/${v.id}`);
    expect(again.status).toBe(410);
    expect(again.body.error.code).toBe('CONTENT_UNAVAILABLE');
    expect((await call(f1.session, 'get', `/farmer/knowledge/videos/${v.id}`)).status).toBe(410);
    const del = await call(f1.session, 'delete', `/farmer/knowledge/saved/VIDEO/${v.id}`);
    expect(del.status).toBe(200);
    expect(del.body.data).toEqual({ type: 'VIDEO', id: v.id, isSaved: false });
    expect((await call(f1.session, 'delete', `/farmer/knowledge/saved/VIDEO/${v.id}`)).status).toBe(200);
    expect(await prisma.savedContent.count({ where: { farmerId: f1.id, contentId: v.id } })).toBe(0);
    expect((await call(f1.session, 'delete', `/farmer/knowledge/saved/VIDEO/${a.id}`)).status).toBe(404);
    // No audit for saving.
    expect(await prisma.auditLog.count({ where: { entityId: v.id, action: { contains: 'SAVE' } } })).toBe(0);
  });
});
