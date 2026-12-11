import type { ContentKind } from '@prisma/client';

/**
 * Content sections (Admin Panel §7.2–7.4). Each kind has its URL slug, the RBAC module that protects it
 * (list / view / create / edit; approve = publish, archive, restore) and, for educational content, the app
 * whose users must complete it.
 */
export interface KindInfo {
  kind: ContentKind;
  slug: string;
  module: string;
  label: string;
  /** Educational content: whose progress is tracked. */
  app: 'FARMER' | 'DISTRIBUTOR' | null;
  media: 'VIDEO' | 'ARTICLE' | null;
}

export const KINDS: KindInfo[] = [
  { kind: 'FARMER_VIDEO', slug: 'farmer-videos', module: 'edu_farmer', label: 'Farmer video', app: 'FARMER', media: 'VIDEO' },
  { kind: 'FARMER_ARTICLE', slug: 'farmer-articles', module: 'edu_farmer', label: 'Farmer article', app: 'FARMER', media: 'ARTICLE' },
  {
    kind: 'DIST_VIDEO',
    slug: 'distributor-videos',
    module: 'edu_distributor',
    label: 'Distributor video',
    app: 'DISTRIBUTOR',
    media: 'VIDEO',
  },
  {
    kind: 'DIST_ARTICLE',
    slug: 'distributor-articles',
    module: 'edu_distributor',
    label: 'Distributor article',
    app: 'DISTRIBUTOR',
    media: 'ARTICLE',
  },
  { kind: 'KNOWLEDGE_VIDEO', slug: 'knowledge-videos', module: 'knowledge', label: 'Knowledge video', app: null, media: 'VIDEO' },
  { kind: 'KNOWLEDGE_ARTICLE', slug: 'knowledge-articles', module: 'knowledge', label: 'Knowledge article', app: null, media: 'ARTICLE' },
  { kind: 'FAQ', slug: 'faqs', module: 'knowledge', label: 'FAQ', app: null, media: null },
  { kind: 'TECHNOLOGY', slug: 'technology', module: 'technology', label: 'Technology card', app: null, media: null },
  { kind: 'CROP_GUIDANCE', slug: 'crop-guidance', module: 'crop_guidance', label: 'Crop guidance', app: null, media: null },
  { kind: 'BANNER', slug: 'banners', module: 'banners', label: 'Banner', app: null, media: null },
];
export const KIND_BY_SLUG = new Map(KINDS.map((k) => [k.slug, k]));
export const KIND_BY_KIND = new Map(KINDS.map((k) => [k.kind, k]));
export const SLUGS = KINDS.map((k) => k.slug) as [string, ...string[]];
export const CONTENT_MODULES = [...new Set(KINDS.map((k) => k.module))];

/** Technology cards: one overview, 4 pillars and 3 principles may be live at a time. */
export const TECH_LIMITS: Record<string, number> = { OVERVIEW: 1, PILLAR: 4, PRINCIPLE: 3 };

/** Farmer app screens a banner may open, and the params each needs (Development Plan §13.1.6 style). */
export const BANNER_SCREENS: Record<string, string[]> = {
  NONE: [],
  HOME: [],
  EDU_CONTENT: ['tab'],
  KNOWLEDGE: [],
  KNOWLEDGE_VIDEO: ['contentId'],
  KNOWLEDGE_ARTICLE: ['contentId'],
  TECHNOLOGY: [],
  PRODUCTS: [],
  PRODUCT_DETAILS: ['productId'],
  CROP_GUIDANCE: ['cropId'],
  MY_SCHEDULE: [],
  MEETINGS: [],
  FARM_VISIT: [],
  SUPPORT: [],
  CALCULATOR: [],
};

/** Images inside a body are written as {{image:fileKey}}. */
export const IMAGE_TOKEN = /\{\{image:([^}\s]{5,200})\}\}/g;
export function bodyImageKeys(body: Record<string, string | undefined>): string[] {
  return [...new Set(Object.values(body).flatMap((t) => [...(t ?? '').matchAll(IMAGE_TOKEN)].map((m) => m[1]!)))];
}
export function wordCount(text: string | undefined): number {
  return (text ?? '').replace(IMAGE_TOKEN, ' ').split(/\s+/).filter(Boolean).length;
}
