import type { RouteDoc } from './apiRoutes';
import { cropsQuery, faqsQuery, guidanceQuery, knowledgeListQuery, productsQuery } from '../modules/farmer-app/content-app.validator';

/**
 * Farmer App API docs: group "content" (F7.1–F7.15).
 * Spread into sctApiRoutes.ts; component schemas from farmerContentSchemas() are spread into openapi.ts components (after every
 * other group, so a key defined here may also replace an existing component when the contract says so).
 */
const TAG = 'Farmer App';
const FARMER =
  'Farmer App: the caller holds FARMER and is linked to a live, ACTIVE farmer profile with login on (403 otherwise). No RBAC permission key.';
const LANG =
  'Texts in the Accept-Language language (mr / hi / en; else the profile language), field by field with English fallback. contentLanguage = the language the main text is in ("Content available in English." when it differs from the app language).';
const LIVE = 'Only published content (the live version; drafts of a published item never show).';
const GONE = '404 NOT_FOUND unknown / never published; 410 CONTENT_UNAVAILABLE "This content is no longer available." when archived.';
const URLS = 'File URLs are short-lived signed download links (re-fetch the item for a fresh URL).';

export const farmerContentApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/farmer/technology',
    tag: TAG,
    summary: 'SCT technology home: overview, 4 pillars, 3 principles (F7.1)',
    description: `${FARMER} ${LIVE} ${LANG} summary = plain text ≤ 200 characters. ${URLS}`,
    auth: 'bearer',
    response: 'FarmerTechnologyHome',
    operationId: 'farmerAppTechnologyHome',
  },
  {
    method: 'get',
    path: '/farmer/technology/{id}',
    tag: TAG,
    summary: 'Technology topic details (F7.2)',
    description: `${FARMER} ${LANG} bodyHtml: escaped text in <p>, body images as <img>. images: the card image, then the body images. shareUrl: null when APP_SHARE_BASE_URL is not set. ${GONE}`,
    auth: 'bearer',
    response: 'FarmerTechnologyTopic',
    operationId: 'farmerAppTechnologyTopic',
  },
  {
    method: 'get',
    path: '/farmer/products',
    tag: TAG,
    summary: 'Product catalogue: active products for farmer sale, no prices (F7.3)',
    description: `${FARMER} Only products marked Available For → Farmer Sale (as the calculator); ordering-only products are never listed. search: product name in any language (1–100). Order: sort order, name. Empty → "No products found. Try a different name."`,
    auth: 'bearer',
    query: productsQuery,
    response: 'FarmerProductCard[]',
    operationId: 'farmerAppListProducts',
  },
  {
    method: 'get',
    path: '/farmer/products/{id}',
    tag: TAG,
    summary: 'Product details with active packs and the Farmer Selling Price (F7.4)',
    description: `${FARMER} ${LANG} usage is null unless verified by SCT (hide the Usage tab). packs[].price = current Farmer Selling Price (null when not set); no other price is ever returned. suitableCrops / relatedProducts come from live crop guidance and published crop schedules (relatedProducts: active, for farmer sale). 404 "Product not found" (also a product not for farmer sale); 410 CONTENT_UNAVAILABLE "This product is no longer available." (inactive, also old share links).`,
    auth: 'bearer',
    response: 'FarmerProductDetails',
    operationId: 'farmerAppGetProduct',
  },
  {
    method: 'get',
    path: '/farmer/calculator/products',
    tag: TAG,
    summary: 'Calculator: products for farmer sale with priced packs (F7.5)',
    description: `${FARMER} Active products marked For Farmer Sale, with their active packs that have a current Farmer Selling Price > 0 (others left out). The app computes Σ price × quantity (1..maxQty, Settings → calculator.maxQty); nothing is saved.`,
    auth: 'bearer',
    response: 'FarmerCalculatorProducts',
    operationId: 'farmerAppCalculatorProducts',
  },
  {
    method: 'get',
    path: '/farmer/crops',
    tag: TAG,
    summary: 'Crops for guidance: my crops and all crops (F7.6)',
    description: `${FARMER} myCrops = crops of my ACTIVE plantations; allCrops = every active crop. search (1–60) matches the name in any language and filters both lists. localName = the name in the app language (null for English). hasGuidance: live crop guidance exists.`,
    auth: 'bearer',
    query: cropsQuery,
    response: 'FarmerGuidanceCrops',
    operationId: 'farmerAppGuidanceCrops',
  },
  {
    method: 'get',
    path: '/farmer/crops/{cropId}/guidance',
    tag: TAG,
    summary: 'Crop guidance: crop info, my plantations, current stage, categories (F7.7)',
    description: `${FARMER} ${LANG} plantationId: one of my ACTIVE plantations of the crop (404 "Plantation not found" otherwise); omitted → the newest. currentStage: days since the plantation date (IST) in the Crop Master stage ranges (null for a future date). categories: only those with live guidance ("Guidance for this crop will be available soon." when empty). season / soil / climate are null (not in the Crop Master yet). 404 "Crop not found" (unknown or inactive).`,
    auth: 'bearer',
    query: guidanceQuery,
    response: 'FarmerCropGuidance',
    operationId: 'farmerAppCropGuidance',
  },
  {
    method: 'get',
    path: '/farmer/crops/{cropId}/guidance/categories/{categoryId}',
    tag: TAG,
    summary: 'Guidance of one category, by stage, current stage first (F7.15)',
    description: `${FARMER} ${LIVE} ${LANG} Items without a stage form the first (general) group, then stages by day range; the current stage (plantationId rules as F7.7) is moved first. pdfs is always [] for now. faqs: live FAQs tagged with the crop (≤ 20). 404 crop / category / "Guidance not found"; 410 CONTENT_UNAVAILABLE when every item of the category was archived.`,
    auth: 'bearer',
    query: guidanceQuery,
    response: 'FarmerGuidanceCategoryContent',
    operationId: 'farmerAppGuidanceCategory',
  },
  {
    method: 'get',
    path: '/farmer/knowledge/videos',
    tag: TAG,
    summary: 'Knowledge Centre videos (F7.8)',
    description: `${FARMER} ${LIVE} search: 2–100 characters (titles in any language and tags; 1 character → 422 "Type at least 2 characters to search."). topicId: a knowledge_topic master value, matched by tag (422 "Choose a topic from the list"). language: items with a title in it, shown in it. Order: pinned, farmer's language, newest. Empty → "No matching content found."`,
    auth: 'bearer',
    query: knowledgeListQuery,
    response: 'KnowledgeVideoCard[]',
    operationId: 'farmerAppListKnowledgeVideos',
  },
  {
    method: 'get',
    path: '/farmer/knowledge/videos/{id}',
    tag: TAG,
    summary: 'Knowledge video details (F7.14)',
    description: `${FARMER} ${LANG} videoUrl: hosted upload (signed, short-lived); youtubeUrl is always null for now. relatedVideos: live videos sharing a crop or tag (≤ 6). ${GONE}`,
    auth: 'bearer',
    response: 'KnowledgeVideoDetails',
    operationId: 'farmerAppGetKnowledgeVideo',
  },
  {
    method: 'get',
    path: '/farmer/knowledge/articles',
    tag: TAG,
    summary: 'Knowledge Centre articles (F7.9)',
    description: `${FARMER} ${LIVE} Query, filters and order as the videos list. summary: plain text ≤ 250 characters.`,
    auth: 'bearer',
    query: knowledgeListQuery,
    response: 'KnowledgeArticleCard[]',
    operationId: 'farmerAppListKnowledgeArticles',
  },
  {
    method: 'get',
    path: '/farmer/knowledge/articles/{id}',
    tag: TAG,
    summary: 'Knowledge article details (F7.10)',
    description: `${FARMER} ${LANG} related: live videos / articles sharing a crop or tag (≤ 6). No reading progress is kept. ${GONE}`,
    auth: 'bearer',
    response: 'KnowledgeArticleDetails',
    operationId: 'farmerAppGetKnowledgeArticle',
  },
  {
    method: 'get',
    path: '/farmer/knowledge/faqs',
    tag: TAG,
    summary: 'Knowledge Centre FAQs (F7.11)',
    description: `${FARMER} ${LIVE} search: 2–100 characters (question in any language, or a tag). Order: pinned, admin order, newest.`,
    auth: 'bearer',
    query: faqsQuery,
    response: 'KnowledgeFaq[]',
    operationId: 'farmerAppListKnowledgeFaqs',
  },
  {
    method: 'get',
    path: '/farmer/knowledge/saved',
    tag: TAG,
    summary: 'My saved videos and articles, newest first (F7.12)',
    description: `${FARMER} Not paged (at most 500). Archived items are left out but stay saved.`,
    auth: 'bearer',
    response: 'SavedContentItem[]!',
    operationId: 'farmerAppListSavedContent',
  },
  {
    method: 'post',
    path: '/farmer/knowledge/saved/{type}/{id}',
    tag: TAG,
    summary: 'Save a knowledge video / article (F7.13)',
    description: `${FARMER} type: VIDEO or ARTICLE (422 otherwise). Safe to repeat (one entry, the first savedAt kept). 404 "Content not found" (unknown, other type, never published); 410 CONTENT_UNAVAILABLE when archived.`,
    auth: 'bearer',
    response: 'SavedState',
    operationId: 'farmerAppSaveContent',
  },
  {
    method: 'delete',
    path: '/farmer/knowledge/saved/{type}/{id}',
    tag: TAG,
    summary: 'Unsave a knowledge video / article (F7.13)',
    description: `${FARMER} Safe to repeat; archived items may be unsaved. 404 "Content not found" (unknown id or other type).`,
    auth: 'bearer',
    response: 'SavedState',
    operationId: 'farmerAppUnsaveContent',
  },
];

// ── Component schemas (plain JSON schema; no import from openapi.ts) ─────────
type Json = Record<string, unknown>;
const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const uuid = { type: 'string', format: 'uuid' };
const nuuid = { type: ['string', 'null'], format: 'uuid' };
const time = { type: 'string', format: 'date-time' };
const ntime = { type: ['string', 'null'], format: 'date-time' };
const date = { type: 'string', format: 'date' };
const int = { type: 'integer' };
const nint = { type: ['integer', 'null'] };
const num = { type: 'number' };
const nnum = { type: ['number', 'null'] };
const bool = { type: 'boolean' };
const url = { type: 'string', description: 'Signed download URL' };
const nurl = { type: ['string', 'null'], description: 'Signed download URL, or null' };
const html = { type: ['string', 'null'], description: 'Escaped HTML (<p>, <br>, <img>), or null' };
const lang = { type: 'string', enum: ['mr', 'hi', 'en'] };
const kType = { type: 'string', enum: ['VIDEO', 'ARTICLE'] };
const obj = (properties: Json, required = Object.keys(properties)): Json => ({ type: 'object', properties, required });
const arr = (items: Json) => ({ type: 'array', items });
const nullable = (o: Json) => ({ oneOf: [o, { type: 'null' }] });

const techCard = obj({ id: uuid, title: str, summary: nstr, imageUrl: nurl, videoUrl: nurl, durationSec: nint });
const named = (idKey: string) => obj({ [idKey]: uuid, name: str });
const productBrief = obj({ productId: uuid, name: str, imageUrl: nurl });
const relatedRef = obj({ type: kType, id: uuid, title: str });
const cropCard = obj({ cropId: uuid, name: str, localName: nstr, imageUrl: nurl, hasGuidance: bool });
const stage = obj({ dayNumber: int, stageId: nuuid, stageName: nstr, label: str });

export function farmerContentSchemas(): Record<string, Record<string, unknown>> {
  return {
    FarmerTechnologyHome: obj({ overview: nullable(techCard), pillars: arr(techCard), principles: arr(techCard), contentLanguage: lang }),
    FarmerTechnologyTopic: obj({
      id: uuid,
      type: { type: 'string', enum: ['OVERVIEW', 'PILLAR', 'PRINCIPLE'] },
      title: str,
      bodyHtml: html,
      images: arr(url),
      videos: arr(obj({ id: uuid, title: str, videoUrl: url, durationSec: nint })),
      shareUrl: nstr,
      contentLanguage: lang,
    }),
    FarmerProductCard: obj({ productId: uuid, name: str, category: obj({ id: uuid, name: str }), shortDescription: nstr, imageUrl: nurl }),
    FarmerProductDetails: obj({
      productId: uuid,
      name: str,
      category: obj({ id: uuid, name: str }),
      images: arr(url),
      packs: arr(
        obj({
          packId: uuid,
          label: { type: 'string', description: 'e.g. "500 ml", "1 L", "1 kg"' },
          sizeValue: num,
          unit: { type: 'string', enum: ['ML', 'LITRE', 'GRAM', 'KG'] },
          price: { ...nnum, description: 'Current Farmer Selling Price (₹), null when not set' },
        }),
      ),
      descriptionHtml: html,
      benefitsHtml: html,
      usageVerified: bool,
      usage: nullable(obj({ method: nstr, timing: nstr, dosage: nstr, usageHtml: html })),
      precautionsHtml: html,
      suitableCrops: arr(named('cropId')),
      leafletUrl: nurl,
      relatedProducts: arr(productBrief),
      shareUrl: nstr,
      contentLanguage: lang,
    }),
    FarmerCalculatorProducts: obj({
      products: arr(obj({ productId: uuid, name: str, packs: arr(obj({ packId: uuid, label: str, price: num })) })),
      fetchedAt: time,
      maxQty: int,
    }),
    FarmerGuidanceCrops: obj({ myCrops: arr(cropCard), allCrops: arr(cropCard) }),
    FarmerCropGuidance: obj({
      crop: obj({
        cropId: uuid,
        name: str,
        imageUrl: nurl,
        season: nstr,
        durationDays: nint,
        soil: nstr,
        climate: nstr,
        isPerennial: bool,
      }),
      plantations: arr(obj({ plantationId: uuid, farmName: str, plantationDate: date })),
      selectedPlantationId: nuuid,
      currentStage: nullable(stage),
      categories: arr(named('categoryId')),
      nextActivity: nullable(
        obj({ activityId: uuid, title: str, dueDate: date, status: { type: 'string', enum: ['UPCOMING', 'DUE_TODAY', 'MISSED'] } }),
      ),
      relatedProducts: arr(productBrief),
      relatedContent: arr(relatedRef),
    }),
    FarmerGuidanceCategoryContent: obj({
      category: named('categoryId'),
      currentStageId: nuuid,
      stages: arr(
        obj({
          stageId: nuuid,
          name: nstr,
          dayFrom: nint,
          dayTo: nint,
          isCurrent: bool,
          contentHtml: str,
          images: arr(url),
          pdfs: arr(obj({ fileName: str, url })),
          items: arr(obj({ id: uuid, title: str, contentHtml: html, imageUrl: nurl })),
        }),
      ),
      relatedProducts: arr(productBrief),
      relatedContent: arr(relatedRef),
      faqs: arr(obj({ id: uuid, question: str, answerHtml: html })),
      contentLanguage: lang,
      lastUpdatedAt: ntime,
    }),
    KnowledgeVideoCard: obj({
      id: uuid,
      title: str,
      thumbnailUrl: nurl,
      language: lang,
      durationSec: nint,
      publishedAt: ntime,
      isPinned: bool,
      isSaved: bool,
    }),
    KnowledgeVideoDetails: obj({
      id: uuid,
      title: str,
      videoUrl: nurl,
      youtubeUrl: { type: 'null' },
      thumbnailUrl: nurl,
      durationSec: nint,
      publishedAt: ntime,
      tags: arr(str),
      descriptionHtml: html,
      isSaved: bool,
      shareUrl: nstr,
      relatedVideos: arr(obj({ id: uuid, title: str, thumbnailUrl: nurl, durationSec: nint })),
      contentLanguage: lang,
    }),
    KnowledgeArticleCard: obj({
      id: uuid,
      title: str,
      coverUrl: nurl,
      summary: nstr,
      language: lang,
      publishedAt: ntime,
      readMinutes: nint,
      isPinned: bool,
      isSaved: bool,
    }),
    KnowledgeArticleDetails: obj({
      id: uuid,
      title: str,
      coverUrl: nurl,
      publishedAt: ntime,
      bodyHtml: html,
      language: lang,
      readMinutes: nint,
      tags: arr(str),
      isSaved: bool,
      shareUrl: nstr,
      related: arr(relatedRef),
      contentLanguage: lang,
    }),
    KnowledgeFaq: obj({ id: uuid, question: str, answerHtml: html }),
    SavedContentItem: obj(
      {
        type: kType,
        id: uuid,
        title: str,
        thumbnailUrl: { ...nurl, description: 'VIDEO only' },
        durationSec: { ...nint, description: 'VIDEO only' },
        coverUrl: { ...nurl, description: 'ARTICLE only' },
        savedAt: time,
      },
      ['type', 'id', 'title', 'savedAt'],
    ),
    SavedState: obj({ type: kType, id: uuid, isSaved: bool }),
  };
}
