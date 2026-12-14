import type { ContentKind } from '@prisma/client';
import type { Request } from 'express';
import { env } from '../../config/env';
import { prisma } from '../../database/prisma';
import { AppError, NotFoundError } from '../../shared/errors/AppError';
import { IMAGE_TOKEN } from '../content/content.catalog';
import { liveOf } from '../content/content.service';
import { signedDownloadUrl } from '../files/files.service';
import { dateOf } from '../schedules/schedules.shared';
import type { OwnFarmer } from './farmer-app.service';

/**
 * Pieces shared by the Farmer App content group (F7.1–F7.15): content language, body → HTML, summaries, share links,
 * live (published) content items, the current Farmer Selling Price and the crop stage of a plantation.
 */
export const LANGS = ['en', 'mr', 'hi'] as const;
export type Lang = (typeof LANGS)[number];
export type Lang3 = Partial<Record<Lang, string>>;

/** Saved / related content type (doc §9.4) ↔ content kind. */
export const KNOWLEDGE_TYPE = { VIDEO: 'KNOWLEDGE_VIDEO', ARTICLE: 'KNOWLEDGE_ARTICLE' } as const satisfies Record<string, ContentKind>;
export type KnowledgeType = keyof typeof KNOWLEDGE_TYPE;
export const typeOfKind = (kind: ContentKind): KnowledgeType => (kind === 'KNOWLEDGE_VIDEO' ? 'VIDEO' : 'ARTICLE');

export const UNAVAILABLE = 'This content is no longer available.';
export const PRODUCT_UNAVAILABLE = 'This product is no longer available.';
export const gone = (message = UNAVAILABLE) => new AppError(410, 'CONTENT_UNAVAILABLE', message);

const isLang = (v: unknown): v is Lang => typeof v === 'string' && (LANGS as readonly string[]).includes(v);

/** Accept-Language's first tag (mr / hi / en, region ignored) → the farmer's profile language → English. */
export function contentLang(req: Request, me: Pick<OwnFarmer, 'language'>): Lang {
  const first = String(req.headers['accept-language'] ?? '')
    .split(',')[0]!
    .split(';')[0]!
    .trim()
    .toLowerCase()
    .split('-')[0];
  if (isLang(first)) return first;
  return isLang(me.language) ? me.language : 'en';
}

/** Text of a {en,mr,hi} JSON in `lang`, English fallback. */
export const textIn = (v: unknown, lang: Lang) => {
  const t = (v ?? {}) as Lang3;
  return (lang && t[lang]) || t.en || '';
};
/** Has a non-empty text in `lang`. */
export const hasLang = (v: unknown, lang: Lang) => !!((v ?? {}) as Lang3)[lang]?.trim();
/** Name of a crop / stage / master value ({ mr, hi } translations; English = name). */
export const nameIn = (row: { name: string; translations: unknown }, lang: Lang) =>
  (lang !== 'en' && ((row.translations ?? {}) as Lang3)[lang]?.trim()) || row.name;

/** Signed download URL of a file key (published content and catalogue files are for every farmer), null when none. */
export const fileUrl = (key: unknown, baseUrl: string) => (typeof key === 'string' && key ? signedDownloadUrl(key, baseUrl) : null);

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);
const tokens = () => new RegExp(IMAGE_TOKEN.source, 'g');

/** Image file keys of a body text, in order, without duplicates. */
export const imageKeysOf = (text: string | null | undefined) => [...new Set([...(text ?? '').matchAll(tokens())].map((m) => m[1]!))];

/**
 * Plain text → HTML: escaped, blocks split by a blank line in <p>, a single line break → <br>, {{image:key}} → <img>.
 * Empty → null.
 */
export function toHtml(text: string | null | undefined, baseUrl: string): string | null {
  const t = (text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!t) return null;
  const block = (b: string) => {
    let out = '';
    let last = 0;
    for (const m of b.matchAll(tokens())) {
      out += escapeHtml(b.slice(last, m.index));
      out += `<img src="${escapeHtml(signedDownloadUrl(m[1]!, baseUrl))}" alt="">`;
      last = m.index! + m[0].length;
    }
    out += escapeHtml(b.slice(last));
    return `<p>${out.replace(/\n/g, '<br>')}</p>`;
  };
  return t
    .split(/\n[ \t]*\n/)
    .map((b) => b.trim())
    .filter(Boolean)
    .map(block)
    .join('');
}

/** Plain summary: no image tokens, whitespace collapsed, cut at the last word boundary (≤ max, with …). Empty → null. */
export function summaryOf(text: string | null | undefined, max: number): string | null {
  const t = (text ?? '').replace(tokens(), ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Public share link (APP_SHARE_BASE_URL), or null when it is not configured. t: technology, p: product, k: article, v: video. */
export function shareUrl(prefix: 't' | 'p' | 'k' | 'v', id: string): string | null {
  const base = env.APP_SHARE_BASE_URL;
  return base ? `${base.replace(/\/$/, '')}/${prefix}/${id}` : null;
}

/** The live (published) snapshot fields the apps read. Never read the working-copy columns for app output. */
export interface Snap {
  title?: Lang3;
  body?: Lang3;
  tags?: string[];
  cropIds?: string[];
  productIds?: string[];
  relatedIds?: string[];
  isPinned?: boolean;
  section?: string | null;
  cropId?: string | null;
  categoryId?: string | null;
  stageId?: string | null;
  videoKey?: string | null;
  thumbnailKey?: string | null;
  durationSec?: number | null;
  readMinutes?: number | null;
}
export interface Live {
  id: string;
  kind: ContentKind;
  sequence: number;
  publishedAt: Date | null;
  s: Snap;
}

const liveSelect = { id: true, kind: true, sequence: true, publishedAt: true, isLive: true, liveSnapshot: true } as const;

/** Every live item of the kinds (volumes are small: hundreds). */
export async function liveItems(kinds: ContentKind | ContentKind[], ids?: string[]): Promise<Live[]> {
  const rows = await prisma.contentItem.findMany({
    where: { kind: { in: ([] as ContentKind[]).concat(kinds) }, isLive: true, ...(ids ? { id: { in: ids } } : {}) },
    select: liveSelect,
  });
  return rows.flatMap((r) => {
    const s = liveOf(r);
    return s ? [{ id: r.id, kind: r.kind, sequence: r.sequence, publishedAt: r.publishedAt, s: s as Snap }] : [];
  });
}

/**
 * One live item of a kind. Unknown, another kind or never published → 404 "<label> not found"; published once but
 * not live now (archived / unpublished) → 410 CONTENT_UNAVAILABLE.
 */
export async function liveItem(kind: ContentKind, id: string, label: string): Promise<Live> {
  const r = await prisma.contentItem.findUnique({ where: { id }, select: { ...liveSelect, liveVersion: true } });
  if (!r || r.kind !== kind || r.liveVersion === null) throw new NotFoundError(label);
  const s = liveOf(r);
  if (!s) throw gone();
  return { id: r.id, kind: r.kind, sequence: r.sequence, publishedAt: r.publishedAt, s: s as Snap };
}

/** The language the item is shown in: `lang` when its title (and its body, when it has one) exist in it; else English. */
export function itemLang(s: Snap, lang: Lang): Lang {
  if (lang === 'en') return 'en';
  const bodyOk = !hasLang(s.body, 'en') || hasLang(s.body, lang);
  return hasLang(s.title, lang) && bodyOk ? lang : 'en';
}

/** Ordering helpers. */
export const time = (d: Date | null) => d?.getTime() ?? 0;
export const bySequence = (a: Live, b: Live) =>
  a.sequence - b.sequence || time(a.publishedAt) - time(b.publishedAt) || a.id.localeCompare(b.id);

/** Current Farmer Selling Price of each pack (latest version effective on or before the IST date). Only farmerPrice is read. */
export async function currentFarmerPrices(packIds: string[], todayDay: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!packIds.length) return out;
  const rows = await prisma.priceVersion.findMany({
    where: { packId: { in: packIds }, effectiveFrom: { lte: dateOf(todayDay) } },
    select: { packId: true, effectiveFrom: true, farmerPrice: true },
    orderBy: { effectiveFrom: 'desc' },
  });
  for (const r of rows) if (!out.has(r.packId)) out.set(r.packId, Number(r.farmerPrice));
  return out;
}

/** Whole days from the plantation date to the IST date (negative for a future plantation date). */
export const dayNumberOf = (plantationDate: Date, todayDay: string) =>
  Math.round((dateOf(todayDay).getTime() - plantationDate.getTime()) / 86_400_000);

/** The crop stage (active stages, day ranges) on `dayNumber`; null for a future plantation date. */
export function currentStage(
  stages: { id: string; name: string; translations: unknown; startDay: number; endDay: number; isActive: boolean }[],
  plantationDate: Date,
  todayDay: string,
  lang: Lang,
) {
  const n = dayNumberOf(plantationDate, todayDay);
  if (n < 0) return null;
  const st = stages.find((s) => s.isActive && s.startDay <= n && n <= s.endDay);
  const name = st ? nameIn(st, lang) : null;
  return { dayNumber: n, stageId: st?.id ?? null, stageName: name, label: name ? `Day ${n} – ${name}` : `Day ${n}` };
}

/** ILIKE pattern of a search text (% _ \ escaped). */
export const likeOf = (search: string) => `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
