import type { ContentKind, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { packLabel } from '../products/products.service';
import { apiStatus, dateOf, dayOf, inLang, today } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import {
  bySequence,
  currentFarmerPrices,
  currentStage,
  escapeHtml,
  fileUrl,
  gone,
  hasLang,
  imageKeysOf,
  itemLang,
  KNOWLEDGE_TYPE,
  likeOf,
  liveItem,
  liveItems,
  nameIn,
  PRODUCT_UNAVAILABLE,
  shareUrl,
  summaryOf,
  textIn,
  time,
  toHtml,
  typeOfKind,
  type KnowledgeType,
  type Lang,
  type Live,
} from './content-app.shared';
import type { CropsQuery, FaqsQuery, GuidanceQuery, KnowledgeListQuery, ProductsQuery } from './content-app.validator';
import type { OwnFarmer } from './farmer-app.service';

/**
 * Farmer App content group (Development Plan F7, Farmer App Modules 7–10): SCT technology, product catalogue,
 * calculator, crop guidance, Knowledge Centre and saved items. Read-only except Save / Unsave. Only published
 * (live) content is read, from the live snapshot; the farmer sees only the Farmer Selling Price.
 */
const KNOWLEDGE: ContentKind[] = ['KNOWLEDGE_VIDEO', 'KNOWLEDGE_ARTICLE'];
const RELATED_MAX = 10;
const DETAIL_RELATED_MAX = 6;
const FAQ_MAX = 20;
const SAVED_MAX = 500;
const TECH_MAX = { PILLAR: 4, PRINCIPLE: 3 } as const;

type ProductRow = { id: string; name: string; translations: unknown; imageKey: string | null };
type ProductField = 'name' | 'description' | 'benefits' | 'usage' | 'precautions';
/** A product text in `lang` (translations[lang][field]), English fallback. */
const productText = (p: Record<string, unknown> & { translations: unknown }, field: ProductField, lang: Lang): string | null => {
  const local = lang === 'en' ? undefined : (p.translations as Record<string, Record<string, string | undefined>> | null)?.[lang]?.[field];
  return local?.trim() || (p[field] as string | null | undefined) || null;
};
const productLang = (p: { translations: unknown }, lang: Lang): Lang => {
  if (lang === 'en') return 'en';
  const t = (p.translations as Record<string, Record<string, string | undefined>> | null)?.[lang];
  return t?.name?.trim() || t?.description?.trim() ? lang : 'en';
};

const productSelect = { id: true, name: true, translations: true, imageKey: true } as const;
/** Products a farmer may see (catalogue F7.3 / F7.4, related products, calculator): active and for farmer sale. */
const farmerProduct = { isActive: true, forFarmerSale: true } as const;
/** Farmer-visible products of the ids (they all open F7.4), sortOrder → name, at most `max`. */
async function activeProducts(ids: Iterable<string>, max = RELATED_MAX): Promise<ProductRow[]> {
  const list = [...new Set(ids)];
  if (!list.length) return [];
  return prisma.product.findMany({
    where: { id: { in: list }, ...farmerProduct },
    select: productSelect,
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    take: max,
  });
}
const productBrief = (p: ProductRow, lang: Lang, baseUrl: string) => ({
  productId: p.id,
  name: productText(p, 'name', lang)!,
  imageUrl: fileUrl(p.imageKey, baseUrl),
});

const relatedRef = (i: Live, lang: Lang) => ({ type: typeOfKind(i.kind), id: i.id, title: textIn(i.s.title, lang) });

/** Ids of the farmer's saved items among `ids`. */
async function savedSet(farmerId: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const rows = await prisma.savedContent.findMany({ where: { farmerId, contentId: { in: ids } }, select: { contentId: true } });
  return new Set(rows.map((r) => r.contentId));
}

/**
 * Other live knowledge items sharing ≥ 1 live crop or tag with `item`: shared count desc, pinned, newest; at most `max`.
 */
async function relatedKnowledge(item: Live, kinds: ContentKind[], max: number): Promise<Live[]> {
  const crops = new Set(item.s.cropIds ?? []);
  const tags = new Set(item.s.tags ?? []);
  if (!crops.size && !tags.size) return [];
  const shared = (o: Live) => (o.s.cropIds ?? []).filter((c) => crops.has(c)).length + (o.s.tags ?? []).filter((t) => tags.has(t)).length;
  return (await liveItems(kinds))
    .filter((o) => o.id !== item.id)
    .map((o) => ({ o, n: shared(o) }))
    .filter((x) => x.n > 0)
    .sort(
      (a, b) =>
        b.n - a.n ||
        Number(!!b.o.s.isPinned) - Number(!!a.o.s.isPinned) ||
        time(b.o.publishedAt) - time(a.o.publishedAt) ||
        a.o.id.localeCompare(b.o.id),
    )
    .slice(0, max)
    .map((x) => x.o);
}

/** Lower-cased search hits: a title in any language or a tag contains the text. */
const matchesSearch = (s: Live['s'], search: string) => {
  const q = search.toLowerCase();
  return (
    Object.values(s.title ?? {}).some((t) => (t ?? '').toLowerCase().includes(q)) || (s.tags ?? []).some((t) => t.toLowerCase().includes(q))
  );
};

/** The farmer's ACTIVE plantations of the crop (not deleted, on a live farm), newest plantation date first. */
async function cropPlantations(me: OwnFarmer, cropId: string) {
  return prisma.plantation.findMany({
    where: { farmerId: me.id, cropId, status: 'ACTIVE', deletedAt: null, farm: { deletedAt: null } },
    select: { id: true, plantationDate: true, farm: { select: { name: true } } },
    orderBy: [{ plantationDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
  });
}

async function activeCrop(cropId: string) {
  const crop = await prisma.crop.findFirst({
    where: { id: cropId, isActive: true },
    include: { stages: { orderBy: [{ startDay: 'asc' }, { name: 'asc' }] } },
  });
  if (!crop) throw new NotFoundError('Crop');
  return crop;
}
type CropWithStages = Awaited<ReturnType<typeof activeCrop>>;

/** Plantation choice (F7.7 / F7.15): the given own plantation of the crop (404 otherwise), else the newest; and its stage. */
async function plantationContext(me: OwnFarmer, crop: CropWithStages, plantationId: string | undefined, lang: Lang) {
  const plantations = await cropPlantations(me, crop.id);
  const selected = plantationId ? plantations.find((p) => p.id === plantationId) : plantations[0];
  if (plantationId && !selected) throw new NotFoundError('Plantation');
  const day = today();
  return {
    plantations,
    selected: selected ?? null,
    day,
    stage: selected ? currentStage(crop.stages, selected.plantationDate, day, lang) : null,
  };
}

/** Live knowledge videos / articles: filters on the live snapshot, pinned → farmer's language → newest, paged. */
async function knowledgeList(kind: ContentKind, q: KnowledgeListQuery, lang: Lang) {
  let items = await liveItems(kind);
  if (q.topicId) {
    const topic = await prisma.masterValue.findUnique({ where: { id: q.topicId } });
    if (!topic || topic.type !== 'knowledge_topic')
      throw new ValidationError([{ field: 'query.topicId', message: 'Choose a topic from the list' }], 'Choose a topic from the list');
    const names = topic.isActive
      ? [topic.name, ...Object.values((topic.translations ?? {}) as Record<string, string>)]
          .filter((n): n is string => typeof n === 'string' && !!n.trim())
          .map((n) => n.trim().toLowerCase())
      : [];
    items = items.filter((i) => (i.s.tags ?? []).some((t) => names.includes(t.trim().toLowerCase())));
  }
  if (q.search) items = items.filter((i) => matchesSearch(i.s, q.search!));
  if (q.cropId) items = items.filter((i) => (i.s.cropIds ?? []).includes(q.cropId!));
  if (q.language && q.language !== 'en') items = items.filter((i) => hasLang(i.s.title, q.language!));
  items.sort(
    (a, b) =>
      Number(!!b.s.isPinned) - Number(!!a.s.isPinned) ||
      Number(hasLang(b.s.title, lang)) - Number(hasLang(a.s.title, lang)) ||
      time(b.publishedAt) - time(a.publishedAt) ||
      a.id.localeCompare(b.id),
  );
  const pageItems = items.slice((q.page - 1) * q.limit, q.page * q.limit);
  return { pageItems, total: items.length, dl: (q.language ?? lang) as Lang };
}

export const farmerContentService = {
  // ── F7.1 / F7.2 SCT technology ───────────────────────────────────────────
  async technology(lang: Lang, baseUrl: string) {
    const items = (await liveItems('TECHNOLOGY')).sort(bySequence);
    const of = (section: string) => items.filter((i) => i.s.section === section);
    const overview = of('OVERVIEW').slice(0, 1);
    const pillars = of('PILLAR').slice(0, TECH_MAX.PILLAR);
    const principles = of('PRINCIPLE').slice(0, TECH_MAX.PRINCIPLE);
    const card = (i: Live) => ({
      id: i.id,
      title: textIn(i.s.title, lang),
      summary: summaryOf(textIn(i.s.body, lang), 200),
      imageUrl: fileUrl(i.s.thumbnailKey, baseUrl),
      videoUrl: fileUrl(i.s.videoKey, baseUrl),
      durationSec: i.s.durationSec ?? null,
    });
    const shown = [...overview, ...pillars, ...principles];
    const contentLanguage = shown.every((i) => hasLang(i.s.title, lang) && hasLang(i.s.body, lang)) ? lang : 'en';
    return {
      overview: overview[0] ? card(overview[0]) : null,
      pillars: pillars.map(card),
      principles: principles.map(card),
      contentLanguage,
    };
  },

  async technologyTopic(id: string, lang: Lang, baseUrl: string) {
    const i = await liveItem('TECHNOLOGY', id, 'Technology topic');
    const body = textIn(i.s.body, lang);
    const images = [...new Set([...(i.s.thumbnailKey ? [i.s.thumbnailKey] : []), ...imageKeysOf(i.s.body?.[lang] || i.s.body?.en)])].map(
      (k) => fileUrl(k, baseUrl)!,
    );
    const title = textIn(i.s.title, lang);
    return {
      id: i.id,
      type: i.s.section as 'OVERVIEW' | 'PILLAR' | 'PRINCIPLE',
      title,
      bodyHtml: toHtml(body, baseUrl),
      images,
      videos: i.s.videoKey ? [{ id: i.id, title, videoUrl: fileUrl(i.s.videoKey, baseUrl)!, durationSec: i.s.durationSec ?? null }] : [],
      shareUrl: shareUrl('t', i.id),
      contentLanguage: itemLang(i.s, lang),
    };
  },

  // ── F7.3 / F7.4 Product catalogue ────────────────────────────────────────
  async products(q: ProductsQuery, lang: Lang, baseUrl: string) {
    let ids: string[] | undefined;
    if (q.search) {
      const like = likeOf(q.search);
      ids = (
        await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM sct_products WHERE is_active AND for_farmer_sale AND (
            name ILIKE ${like} OR translations->'mr'->>'name' ILIKE ${like} OR translations->'hi'->>'name' ILIKE ${like})`
      ).map((r) => r.id);
    }
    const where: Prisma.ProductWhereInput = {
      ...farmerProduct,
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(ids ? { id: { in: ids } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.product.findMany({
        where,
        select: { ...productSelect, description: true, category: { select: { id: true, name: true, translations: true } } },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.product.count({ where }),
    ]);
    const items = rows.map((p) => ({
      productId: p.id,
      name: productText(p, 'name', lang)!,
      category: { id: p.category.id, name: nameIn(p.category, lang) },
      shortDescription: summaryOf(productText(p, 'description', lang), 120),
      imageUrl: fileUrl(p.imageKey, baseUrl),
    }));
    return paginated(items, total, q.page, q.limit);
  },

  async product(id: string, lang: Lang, baseUrl: string) {
    const p = await prisma.product.findUnique({
      where: { id },
      select: {
        ...productSelect,
        isActive: true,
        forFarmerSale: true,
        description: true,
        benefits: true,
        usage: true,
        precautions: true,
        usageVerified: true,
        leafletKey: true,
        category: { select: { id: true, name: true, translations: true } },
        packs: {
          where: { isActive: true },
          select: { id: true, sizeValue: true, unit: true },
          orderBy: [{ sortOrder: 'asc' }, { sizeValue: 'asc' }],
        },
      },
    });
    // Not sold to farmers (ordering-only) → 404, as if it did not exist; a retired one → 410.
    if (!p || !p.forFarmerSale) throw new NotFoundError('Product');
    if (!p.isActive) throw gone(PRODUCT_UNAVAILABLE);
    const prices = await currentFarmerPrices(
      p.packs.map((k) => k.id),
      today(),
    );

    // SCT-curated links: live crop-guidance items and activities of published crop schedules listing this product.
    const cropIds = new Set<string>();
    const related = new Set<string>();
    for (const g of await liveItems('CROP_GUIDANCE')) {
      const listed = g.s.productIds ?? [];
      if (!listed.includes(id)) continue;
      if (g.s.cropId) cropIds.add(g.s.cropId);
      listed.forEach((x) => related.add(x));
    }
    const acts = await prisma.scheduleActivity.findMany({
      where: { productIds: { has: id }, schedule: { status: 'PUBLISHED' } },
      select: { productIds: true, schedule: { select: { cropId: true } } },
    });
    for (const a of acts) {
      cropIds.add(a.schedule.cropId);
      a.productIds.forEach((x) => related.add(x));
    }
    related.delete(id);
    const [crops, relatedRows] = await Promise.all([
      cropIds.size
        ? prisma.crop.findMany({
            where: { id: { in: [...cropIds] }, isActive: true },
            select: { id: true, name: true, translations: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          })
        : [],
      activeProducts(related),
    ]);
    const html = (f: ProductField) => toHtml(productText(p, f, lang), baseUrl);
    return {
      productId: p.id,
      name: productText(p, 'name', lang)!,
      category: { id: p.category.id, name: nameIn(p.category, lang) },
      images: p.imageKey ? [fileUrl(p.imageKey, baseUrl)!] : [],
      packs: p.packs.map((k) => ({
        packId: k.id,
        label: packLabel(k),
        sizeValue: Number(k.sizeValue),
        unit: k.unit,
        price: prices.get(k.id) ?? null,
      })),
      descriptionHtml: html('description'),
      benefitsHtml: html('benefits'),
      usageVerified: p.usageVerified,
      usage: p.usageVerified ? { method: null, timing: null, dosage: null, usageHtml: html('usage') } : null,
      precautionsHtml: html('precautions'),
      suitableCrops: crops.map((c) => ({ cropId: c.id, name: nameIn(c, lang) })),
      leafletUrl: fileUrl(p.leafletKey, baseUrl),
      relatedProducts: relatedRows.map((r) => productBrief(r, lang, baseUrl)),
      shareUrl: shareUrl('p', p.id),
      contentLanguage: productLang(p, lang),
    };
  },

  // ── F7.5 Calculator ──────────────────────────────────────────────────────
  async calculator(lang: Lang) {
    const rows = await prisma.product.findMany({
      where: farmerProduct,
      select: {
        id: true,
        name: true,
        translations: true,
        packs: {
          where: { isActive: true },
          select: { id: true, sizeValue: true, unit: true },
          orderBy: [{ sortOrder: 'asc' }, { sizeValue: 'asc' }],
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
    });
    const prices = await currentFarmerPrices(
      rows.flatMap((p) => p.packs.map((k) => k.id)),
      today(),
    );
    const products = rows.flatMap((p) => {
      const packs = p.packs.flatMap((k) => {
        const price = prices.get(k.id);
        return price !== undefined && price > 0 ? [{ packId: k.id, label: packLabel(k), price }] : [];
      });
      return packs.length ? [{ productId: p.id, name: productText(p, 'name', lang)!, packs }] : [];
    });
    return { products, fetchedAt: new Date().toISOString(), maxQty: await getSetting<number>('calculator.maxQty') };
  },

  // ── F7.6 / F7.7 / F7.15 Crop guidance ────────────────────────────────────
  async crops(me: OwnFarmer, q: CropsQuery, lang: Lang, baseUrl: string) {
    let ids: string[] | undefined;
    if (q.search) {
      const like = likeOf(q.search);
      ids = (
        await prisma.$queryRaw<{ id: string }[]>`
          SELECT id FROM sct_crops WHERE is_active AND (
            name ILIKE ${like} OR translations->>'mr' ILIKE ${like} OR translations->>'hi' ILIKE ${like})`
      ).map((r) => r.id);
    }
    const [all, mine, guidance] = await Promise.all([
      prisma.crop.findMany({
        where: { isActive: true, ...(ids ? { id: { in: ids } } : {}) },
        select: { id: true, name: true, translations: true, imageKey: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }, { id: 'asc' }],
      }),
      prisma.plantation.findMany({
        where: { farmerId: me.id, status: 'ACTIVE', deletedAt: null, farm: { deletedAt: null } },
        select: { cropId: true },
        distinct: ['cropId'],
      }),
      liveItems('CROP_GUIDANCE'),
    ]);
    const withGuidance = new Set(guidance.map((g) => g.s.cropId).filter(Boolean));
    const myIds = new Set(mine.map((m) => m.cropId));
    const card = (c: (typeof all)[number]) => ({
      cropId: c.id,
      name: c.name,
      localName: lang === 'en' ? null : ((c.translations ?? {}) as Record<string, string>)[lang]?.trim() || null,
      imageUrl: fileUrl(c.imageKey, baseUrl),
      hasGuidance: withGuidance.has(c.id),
    });
    return { myCrops: all.filter((c) => myIds.has(c.id)).map(card), allCrops: all.map(card) };
  },

  async guidance(me: OwnFarmer, cropId: string, q: GuidanceQuery, lang: Lang, baseUrl: string) {
    const crop = await activeCrop(cropId);
    const ctx = await plantationContext(me, crop, q.plantationId, lang);
    const items = (await liveItems('CROP_GUIDANCE')).filter((g) => g.s.cropId === crop.id).sort(bySequence);

    const categoryIds = [...new Set(items.map((g) => g.s.categoryId).filter((x): x is string => !!x))];
    const categories = categoryIds.length
      ? await prisma.masterValue.findMany({
          where: { id: { in: categoryIds }, type: 'guidance_category', isActive: true },
          select: { id: true, name: true, translations: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        })
      : [];

    const next = ctx.selected
      ? await prisma.plantationActivity.findFirst({
          where: { plantationId: ctx.selected.id, supersededAt: null, status: 'PENDING', windowEndDate: { gte: dateOf(ctx.day) } },
          select: { id: true, status: true, dueDate: true, windowEndDate: true, scheduleActivity: { select: { title: true } } },
          orderBy: [{ dueDate: 'asc' }, { dayOffset: 'asc' }, { id: 'asc' }],
        })
      : null;

    const products = await activeProducts(items.flatMap((g) => g.s.productIds ?? []));

    // Related content: the items' related knowledge first, then knowledge tagged with the crop (pinned, newest).
    const knowledge = await liveItems(KNOWLEDGE);
    const byId = new Map(knowledge.map((k) => [k.id, k]));
    const related: Live[] = [];
    const add = (k: Live | undefined) => {
      if (k && !related.includes(k) && related.length < RELATED_MAX) related.push(k);
    };
    items.flatMap((g) => g.s.relatedIds ?? []).forEach((rid) => add(byId.get(rid)));
    knowledge
      .filter((k) => (k.s.cropIds ?? []).includes(crop.id))
      .sort(
        (a, b) => Number(!!b.s.isPinned) - Number(!!a.s.isPinned) || time(b.publishedAt) - time(a.publishedAt) || a.id.localeCompare(b.id),
      )
      .forEach(add);

    const durations = crop.stages.filter((s) => s.isActive).map((s) => s.endDay);
    return {
      crop: {
        cropId: crop.id,
        name: nameIn(crop, lang),
        imageUrl: fileUrl(crop.imageKey, baseUrl),
        season: null,
        durationDays: durations.length ? Math.max(...durations) : null,
        soil: null,
        climate: null,
        isPerennial: crop.isPerennial,
      },
      plantations: ctx.plantations.map((p) => ({ plantationId: p.id, farmName: p.farm.name, plantationDate: dayOf(p.plantationDate) })),
      selectedPlantationId: ctx.selected?.id ?? null,
      currentStage: ctx.stage,
      categories: categories.map((c) => ({ categoryId: c.id, name: nameIn(c, lang) })),
      nextActivity: next
        ? {
            activityId: next.id,
            title: inLang(next.scheduleActivity.title, lang),
            dueDate: dayOf(next.dueDate),
            status: apiStatus(next, ctx.day),
          }
        : null,
      relatedProducts: products.map((p) => productBrief(p, lang, baseUrl)),
      relatedContent: related.map((k) => relatedRef(k, lang)),
    };
  },

  async guidanceCategory(me: OwnFarmer, cropId: string, categoryId: string, q: GuidanceQuery, lang: Lang, baseUrl: string) {
    const crop = await activeCrop(cropId);
    const category = await prisma.masterValue.findFirst({ where: { id: categoryId, type: 'guidance_category', isActive: true } });
    if (!category) throw new NotFoundError('Guidance category');
    const items = (await liveItems('CROP_GUIDANCE'))
      .filter((g) => g.s.cropId === crop.id && g.s.categoryId === category.id)
      .sort(bySequence);
    if (!items.length) {
      // Published before (now archived / unpublished) → 410, never → 404.
      const before = await prisma.contentItem.findMany({
        where: { kind: 'CROP_GUIDANCE', liveVersion: { not: null }, isLive: false },
        select: { cropId: true, categoryId: true, liveSnapshot: true },
      });
      const was = before.some((b) => {
        const s = (b.liveSnapshot ?? {}) as { cropId?: string; categoryId?: string };
        return (
          (s.cropId === crop.id && s.categoryId === category.id) ||
          (!b.liveSnapshot && b.cropId === crop.id && b.categoryId === category.id)
        );
      });
      if (was) throw gone();
      throw new NotFoundError('Guidance');
    }
    const ctx = await plantationContext(me, crop, q.plantationId, lang);
    const currentStageId = ctx.stage?.stageId ?? null;

    const stageById = new Map(crop.stages.map((s) => [s.id, s]));
    const groups = new Map<string | null, Live[]>();
    for (const g of items) {
      const key = g.s.stageId && stageById.has(g.s.stageId) ? g.s.stageId : null;
      groups.set(key, [...(groups.get(key) ?? []), g]);
    }
    const group = (stageId: string | null, list: Live[]) => {
      const st = stageId ? stageById.get(stageId)! : null;
      const images: string[] = [];
      for (const g of list) {
        for (const k of [...(g.s.thumbnailKey ? [g.s.thumbnailKey] : []), ...imageKeysOf(textIn(g.s.body, lang))]) {
          const u = fileUrl(k, baseUrl)!;
          if (!images.includes(u)) images.push(u);
        }
      }
      return {
        stageId,
        name: st ? nameIn(st, lang) : null,
        dayFrom: st?.startDay ?? null,
        dayTo: st?.endDay ?? null,
        isCurrent: !!st && st.id === currentStageId,
        contentHtml: list
          .map((g) => `<h3>${escapeHtml(textIn(g.s.title, lang))}</h3>${toHtml(textIn(g.s.body, lang), baseUrl) ?? ''}`)
          .join(''),
        images,
        pdfs: [] as { fileName: string; url: string }[],
        items: list.map((g) => ({
          id: g.id,
          title: textIn(g.s.title, lang),
          contentHtml: toHtml(textIn(g.s.body, lang), baseUrl),
          imageUrl: fileUrl(g.s.thumbnailKey, baseUrl),
        })),
      };
    };
    const general = groups.get(null);
    const staged = crop.stages.filter((s) => groups.has(s.id)).map((s) => group(s.id, groups.get(s.id)!));
    const stages = [...(general ? [group(null, general)] : []), ...staged];
    const at = stages.findIndex((s) => s.isCurrent);
    if (at > 0) stages.unshift(...stages.splice(at, 1));

    const products = await activeProducts(items.flatMap((g) => g.s.productIds ?? []));
    const relatedIds = [...new Set(items.flatMap((g) => g.s.relatedIds ?? []))];
    const relatedLive = relatedIds.length ? await liveItems(KNOWLEDGE, relatedIds) : [];
    const relatedContent = relatedIds.flatMap((rid) => relatedLive.filter((k) => k.id === rid)).map((k) => relatedRef(k, lang));
    const faqs = (await liveItems('FAQ'))
      .filter((f) => (f.s.cropIds ?? []).includes(crop.id))
      .sort(
        (a, b) =>
          Number(!!b.s.isPinned) - Number(!!a.s.isPinned) ||
          a.sequence - b.sequence ||
          time(b.publishedAt) - time(a.publishedAt) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, FAQ_MAX)
      .map((f) => ({ id: f.id, question: textIn(f.s.title, lang), answerHtml: toHtml(textIn(f.s.body, lang), baseUrl) }));
    const last = Math.max(...items.map((g) => time(g.publishedAt)));
    return {
      category: { categoryId: category.id, name: nameIn(category, lang) },
      currentStageId,
      stages,
      relatedProducts: products.map((p) => productBrief(p, lang, baseUrl)),
      relatedContent,
      faqs,
      contentLanguage: lang !== 'en' && items.every((g) => hasLang(g.s.body, lang)) ? lang : 'en',
      lastUpdatedAt: last ? new Date(last).toISOString() : null,
    };
  },

  // ── F7.8 – F7.11, F7.14 Knowledge Centre ─────────────────────────────────
  async videos(me: OwnFarmer, q: KnowledgeListQuery, lang: Lang, baseUrl: string) {
    const { pageItems, total, dl } = await knowledgeList('KNOWLEDGE_VIDEO', q, lang);
    const saved = await savedSet(
      me.id,
      pageItems.map((i) => i.id),
    );
    const items = pageItems.map((i) => ({
      id: i.id,
      title: textIn(i.s.title, dl),
      thumbnailUrl: fileUrl(i.s.thumbnailKey, baseUrl),
      language: hasLang(i.s.title, dl) ? dl : 'en',
      durationSec: i.s.durationSec ?? null,
      publishedAt: i.publishedAt,
      isPinned: !!i.s.isPinned,
      isSaved: saved.has(i.id),
    }));
    return paginated(items, total, q.page, q.limit);
  },

  async articles(me: OwnFarmer, q: KnowledgeListQuery, lang: Lang, baseUrl: string) {
    const { pageItems, total, dl } = await knowledgeList('KNOWLEDGE_ARTICLE', q, lang);
    const saved = await savedSet(
      me.id,
      pageItems.map((i) => i.id),
    );
    const items = pageItems.map((i) => ({
      id: i.id,
      title: textIn(i.s.title, dl),
      coverUrl: fileUrl(i.s.thumbnailKey, baseUrl),
      summary: summaryOf(textIn(i.s.body, dl), 250),
      language: hasLang(i.s.title, dl) ? dl : 'en',
      publishedAt: i.publishedAt,
      readMinutes: i.s.readMinutes ?? null,
      isPinned: !!i.s.isPinned,
      isSaved: saved.has(i.id),
    }));
    return paginated(items, total, q.page, q.limit);
  },

  async article(me: OwnFarmer, id: string, lang: Lang, baseUrl: string) {
    const i = await liveItem('KNOWLEDGE_ARTICLE', id, 'Article');
    const [saved, related] = await Promise.all([savedSet(me.id, [i.id]), relatedKnowledge(i, KNOWLEDGE, DETAIL_RELATED_MAX)]);
    const language = itemLang(i.s, lang);
    return {
      id: i.id,
      title: textIn(i.s.title, lang),
      coverUrl: fileUrl(i.s.thumbnailKey, baseUrl),
      publishedAt: i.publishedAt,
      bodyHtml: toHtml(textIn(i.s.body, lang), baseUrl),
      language,
      readMinutes: i.s.readMinutes ?? null,
      tags: i.s.tags ?? [],
      isSaved: saved.has(i.id),
      shareUrl: shareUrl('k', i.id),
      related: related.map((k) => relatedRef(k, lang)),
      contentLanguage: language,
    };
  },

  async video(me: OwnFarmer, id: string, lang: Lang, baseUrl: string) {
    const i = await liveItem('KNOWLEDGE_VIDEO', id, 'Video');
    const [saved, related] = await Promise.all([savedSet(me.id, [i.id]), relatedKnowledge(i, ['KNOWLEDGE_VIDEO'], DETAIL_RELATED_MAX)]);
    return {
      id: i.id,
      title: textIn(i.s.title, lang),
      videoUrl: fileUrl(i.s.videoKey, baseUrl),
      youtubeUrl: null,
      thumbnailUrl: fileUrl(i.s.thumbnailKey, baseUrl),
      durationSec: i.s.durationSec ?? null,
      publishedAt: i.publishedAt,
      tags: i.s.tags ?? [],
      descriptionHtml: toHtml(textIn(i.s.body, lang), baseUrl),
      isSaved: saved.has(i.id),
      shareUrl: shareUrl('v', i.id),
      relatedVideos: related.map((k) => ({
        id: k.id,
        title: textIn(k.s.title, lang),
        thumbnailUrl: fileUrl(k.s.thumbnailKey, baseUrl),
        durationSec: k.s.durationSec ?? null,
      })),
      contentLanguage: itemLang(i.s, lang),
    };
  },

  async faqs(q: FaqsQuery, lang: Lang, baseUrl: string) {
    let items = await liveItems('FAQ');
    if (q.search) items = items.filter((i) => matchesSearch(i.s, q.search!));
    items.sort(
      (a, b) =>
        Number(!!b.s.isPinned) - Number(!!a.s.isPinned) ||
        a.sequence - b.sequence ||
        time(b.publishedAt) - time(a.publishedAt) ||
        a.id.localeCompare(b.id),
    );
    const page = items.slice((q.page - 1) * q.limit, q.page * q.limit).map((i) => ({
      id: i.id,
      question: textIn(i.s.title, lang),
      answerHtml: toHtml(textIn(i.s.body, lang), baseUrl),
    }));
    return paginated(page, items.length, q.page, q.limit);
  },

  // ── F7.12 / F7.13 Saved items ────────────────────────────────────────────
  async saved(me: OwnFarmer, lang: Lang, baseUrl: string) {
    const rows = await prisma.savedContent.findMany({
      where: { farmerId: me.id, content: { isLive: true, kind: { in: KNOWLEDGE } } },
      select: { createdAt: true, content: { select: { id: true, kind: true, isLive: true, liveSnapshot: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: SAVED_MAX,
    });
    type SavedItem =
      | { type: 'VIDEO'; id: string; title: string; thumbnailUrl: string | null; durationSec: number | null; savedAt: Date }
      | { type: 'ARTICLE'; id: string; title: string; coverUrl: string | null; savedAt: Date };
    return rows.flatMap((r): SavedItem[] => {
      const s = r.content.liveSnapshot as Live['s'] | null;
      if (!r.content.isLive || !s) return [];
      const base = { id: r.content.id, title: textIn(s.title, lang) };
      return r.content.kind === 'KNOWLEDGE_VIDEO'
        ? [
            {
              type: 'VIDEO' as const,
              ...base,
              thumbnailUrl: fileUrl(s.thumbnailKey, baseUrl),
              durationSec: s.durationSec ?? null,
              savedAt: r.createdAt,
            },
          ]
        : [{ type: 'ARTICLE' as const, ...base, coverUrl: fileUrl(s.thumbnailKey, baseUrl), savedAt: r.createdAt }];
    });
  },

  async save(me: OwnFarmer, type: KnowledgeType, id: string) {
    await liveItem(KNOWLEDGE_TYPE[type], id, 'Content');
    await prisma.savedContent.createMany({ data: [{ farmerId: me.id, type, contentId: id }], skipDuplicates: true });
    return { type, id, isSaved: true };
  },

  async unsave(me: OwnFarmer, type: KnowledgeType, id: string) {
    const i = await prisma.contentItem.findUnique({ where: { id }, select: { kind: true } });
    if (!i || i.kind !== KNOWLEDGE_TYPE[type]) throw new NotFoundError('Content');
    await prisma.savedContent.deleteMany({ where: { farmerId: me.id, contentId: id } });
    return { type, id, isSaved: false };
  },
};
