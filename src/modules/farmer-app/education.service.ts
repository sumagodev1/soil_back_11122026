import type { ContentItem, ContentProgress, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { AppError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { IMAGE_TOKEN, wordCount } from '../content/content.catalog';
import { liveOf } from '../content/content.service';
import { duplicateSubmission } from '../field-work/visits.shared';
import { signedDownloadUrl } from '../files/files.service';
import { inLang } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import type { OwnFarmer } from './farmer-app.service';
import type { AppLang, ArticleProgressInput, MarkReadInput, VideoProgressInput } from './education.validator';
import { APP_LANGS } from './education.validator';

/**
 * Farmer App mandatory education (F3.1–F3.8; PRD Module 4). The app always reads the LIVE snapshot of a
 * FARMER_VIDEO / FARMER_ARTICLE item whose live version is mandatory. Progress lives in sct_content_progress (the
 * same rows the admin progress views read): only rows with version >= requiredVersion count, a done row is final,
 * and every write goes to the user's "own row" (newest counted row, created at the live version when none).
 * Video completion is decided by the server only (watched share + final segment genuinely played).
 */
type Kind = 'FARMER_VIDEO' | 'FARMER_ARTICLE';
type Snap = Record<string, unknown>;
export interface Range {
  fromSec: number;
  toSec: number;
}
interface LiveItem {
  item: ContentItem;
  snap: Snap;
  sequence: number;
}
type Db = Prisma.TransactionClient;

export const CONTENT_GONE = 'This content is no longer available.';
export const READ_FULLY = 'Please read the complete article to mark it as Read.';
const gone = () => new AppError(410, 'CONTENT_UNAVAILABLE', CONTENT_GONE);
const labelOf = (kind: Kind) => (kind === 'FARMER_VIDEO' ? 'Video' : 'Article');

// ── Intervals ───────────────────────────────────────────────────────────────
/** Sorted union of ranges; ranges overlapping or within 1 s of each other are merged. */
export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges
    .filter((r) => Number.isFinite(r.fromSec) && Number.isFinite(r.toSec) && r.toSec >= r.fromSec)
    .map((r) => ({ fromSec: r.fromSec, toSec: r.toSec }))
    .sort((a, b) => a.fromSec - b.fromSec || a.toSec - b.toSec);
  const out: Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.fromSec <= last.toSec + 1) last.toSec = Math.max(last.toSec, r.toSec);
    else out.push(r);
  }
  return out;
}
/** Total length (seconds) of merged ranges. */
export const rangeLength = (ranges: Range[]) => ranges.reduce((n, r) => n + (r.toSec - r.fromSec), 0);
/** Gaps of `ranges` (merged) inside [0, end], each at least 1 s. */
export function gaps(ranges: Range[], end: number): Range[] {
  const out: Range[] = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.fromSec >= end) break;
    if (r.fromSec - cursor >= 1) out.push({ fromSec: cursor, toSec: r.fromSec });
    cursor = Math.max(cursor, r.toSec);
  }
  if (end - cursor >= 1) out.push({ fromSec: cursor, toSec: end });
  return out;
}
const rangesOf = (v: unknown): Range[] => (Array.isArray(v) ? (v as Range[]) : []);
const round1 = (n: number) => Math.round(n * 10) / 10;

// ── Items and progress rows ─────────────────────────────────────────────────
const isDone = (r: Pick<ContentProgress, 'completedAt' | 'status'> | undefined | null) =>
  !!r && (!!r.completedAt || r.status === 'COMPLETED' || r.status === 'READ');
const isMandatory = (snap: Snap | null) => !!snap && snap.isMandatory !== false;

/** Live mandatory items of a kind, in app order (sequence, then publishing order); `sequence` is the 1-based position. */
async function liveMandatory(kind: Kind): Promise<LiveItem[]> {
  const rows = await prisma.contentItem.findMany({
    where: { kind, isLive: true },
    orderBy: [{ sequence: 'asc' }, { publishedAt: 'asc' }, { id: 'asc' }],
  });
  return rows.filter((i) => isMandatory(liveOf(i))).map((item, n) => ({ item, snap: liveOf(item)!, sequence: n + 1 }));
}

/**
 * One item for the detail / write calls: 404 when it does not exist, is another kind, was never published or its live
 * version is not mandatory; 410 CONTENT_UNAVAILABLE when it was published but is archived / unpublished now.
 */
async function findLive(kind: Kind, id: string): Promise<LiveItem> {
  const item = await prisma.contentItem.findUnique({ where: { id } });
  if (!item || item.kind !== kind || item.liveVersion === null) throw new NotFoundError(labelOf(kind));
  if (!item.isLive) {
    if ((item.liveSnapshot as Snap | null)?.isMandatory === false) throw new NotFoundError(labelOf(kind));
    throw gone();
  }
  if (!isMandatory(liveOf(item))) throw new NotFoundError(labelOf(kind));
  const list = await liveMandatory(kind);
  const sequence = list.findIndex((x) => x.item.id === id) + 1;
  return { item, snap: liveOf(item)!, sequence };
}

const requiredOf = (item: ContentItem) => item.requiredVersion ?? 1;

/** The status row among counted rows (newest first): a done row wins, otherwise the newest. */
function statusRowOf(rows: ContentProgress[]): ContentProgress | undefined {
  return rows.find((r) => isDone(r)) ?? rows[0];
}

/** userId's counted rows per item (newest version first). One query. */
async function countedRows(userId: string, items: ContentItem[]) {
  const by = new Map<string, ContentProgress[]>();
  if (!items.length) return by;
  const rows = await prisma.contentProgress.findMany({
    where: { userId, contentId: { in: items.map((i) => i.id) } },
    orderBy: [{ version: 'desc' }],
  });
  const required = new Map(items.map((i) => [i.id, requiredOf(i)]));
  for (const r of rows) {
    if (r.version < (required.get(r.contentId) ?? 1)) continue;
    by.set(r.contentId, [...(by.get(r.contentId) ?? []), r]);
  }
  return by;
}

async function statusMap(userId: string, items: ContentItem[]) {
  const rows = await countedRows(userId, items);
  return new Map([...rows].map(([id, list]) => [id, statusRowOf(list)!]));
}

const videoStatus = (r: ContentProgress | undefined) => (!r ? 'NOT_STARTED' : isDone(r) ? 'COMPLETED' : 'IN_PROGRESS');
const articleStatus = (r: ContentProgress | undefined) => (!r ? 'NOT_READ' : isDone(r) ? 'READ' : 'OPENED');

/**
 * Inside a transaction: the user's own row (newest counted row; created at the live version when none, with
 * `create` defaults), locked FOR UPDATE, plus whether any counted row is done (done is final).
 */
async function lockOwnRow(tx: Db, item: ContentItem, userId: string, create: Partial<Prisma.ContentProgressCreateManyInput>) {
  const where = { contentId: item.id, userId, version: { gte: requiredOf(item) } };
  let own = await tx.contentProgress.findFirst({ where, orderBy: { version: 'desc' } });
  let created = false;
  if (!own) {
    // ON CONFLICT DO NOTHING: a concurrent first call does not abort the transaction.
    const r = await tx.contentProgress.createMany({
      data: [{ contentId: item.id, userId, version: item.liveVersion!, status: 'IN_PROGRESS', ...create }],
      skipDuplicates: true,
    });
    created = r.count === 1;
    own = await tx.contentProgress.findFirstOrThrow({ where, orderBy: { version: 'desc' } });
  }
  await tx.$queryRaw`SELECT id FROM sct_content_progress WHERE id = ${own.id}::uuid FOR UPDATE`;
  const rows = await tx.contentProgress.findMany({ where, orderBy: { version: 'desc' } });
  const row = rows.find((r) => r.id === own.id)!;
  return { row, doneRow: rows.find((r) => isDone(r)) ?? null, created };
}

// ── Mapping ─────────────────────────────────────────────────────────────────
const fileUrl = (key: unknown, base: string) => (typeof key === 'string' && key ? signedDownloadUrl(key, base) : null);
const durationOf = (snap: Snap) => Math.max(1, Number(snap.durationSec ?? 0) || 0);
const bodyIn = (snap: Snap, lang: AppLang) => {
  const body = (snap.body ?? {}) as Record<string, string | undefined>;
  return (body[lang] ?? '').trim() ? body[lang]! : (body.en ?? '');
};
const readTimeMin = (snap: Snap, lang: AppLang) =>
  typeof snap.readMinutes === 'number' && snap.readMinutes > 0
    ? snap.readMinutes
    : Math.max(1, Math.ceil(wordCount(bodyIn(snap, lang)) / 200));

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * Admin article text (multiline plain text with {{image:fileKey}} tokens) → safe HTML: escaped text, blank-line
 * separated blocks → <p>, single newlines → <br/>, each image token → its own <img> with a signed URL (outside <p>).
 */
export function bodyToHtml(text: string, base: string): string {
  const src = text.replace(/\r\n?/g, '\n');
  const out: string[] = [];
  const paragraphs = (t: string) => {
    for (const block of t.split(/\n\s*\n/)) {
      const lines = block
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      if (lines.length) out.push(`<p>${lines.map(escapeHtml).join('<br/>')}</p>`);
    }
  };
  let last = 0;
  for (const m of src.matchAll(new RegExp(IMAGE_TOKEN.source, 'g'))) {
    paragraphs(src.slice(last, m.index));
    out.push(`<img src="${escapeHtml(signedDownloadUrl(m[1]!, base))}"/>`);
    last = m.index + m[0].length;
  }
  paragraphs(src.slice(last));
  return out.join('');
}

function videoState(snap: Snap, own: ContentProgress | undefined) {
  const segments = mergeRanges(rangesOf(own?.watchedSegments));
  return { segments, skippedRanges: gaps(segments, Math.min(own?.furthestSec ?? 0, durationOf(snap))) };
}

/** Video completion: unique watched share and the final window [D − F, D − 1] genuinely played. */
function completes(segments: Range[], duration: number, percent: number) {
  const unique = rangeLength(segments);
  if (unique < (duration * percent) / 100) return false;
  const f = Math.min(10, Math.max(1, Math.ceil(duration * 0.05)));
  const from = Math.max(0, duration - f);
  const to = Math.max(0, duration - 1);
  return segments.some((s) => s.fromSec <= from && s.toSec >= to);
}

/** De-duplication identity of a video event. A device `at` (older builds) only tells events apart; it is never stored as a time. */
const eventKey = (sessionId: string, e: VideoProgressInput['events'][number]) =>
  `${sessionId}|${e.type}|${e.at ? new Date(e.at).toISOString() : ''}|${e.fromSec ?? ''}|${e.toSec ?? ''}|${e.atSec ?? ''}`.slice(0, 200);

// ── Service ─────────────────────────────────────────────────────────────────
export const educationService = {
  /** F3.1 (also the dashboard's education block). */
  async summary(me: Pick<OwnFarmer, 'userId'>) {
    const [videos, articles] = await Promise.all([liveMandatory('FARMER_VIDEO'), liveMandatory('FARMER_ARTICLE')]);
    const map = await statusMap(
      me.userId,
      [...videos, ...articles].map((x) => x.item),
    );
    const done = (list: LiveItem[]) => list.filter((x) => isDone(map.get(x.item.id))).length;
    const completedVideos = done(videos);
    const readArticles = done(articles);
    const pendingVideos = videos.length - completedVideos;
    const pendingArticles = articles.length - readArticles;
    return {
      totalVideos: videos.length,
      completedVideos,
      pendingVideos,
      totalArticles: articles.length,
      readArticles,
      pendingArticles,
      showPopup: pendingVideos + pendingArticles > 0,
    };
  },

  /** Pending mandatory videos / articles per user (reminder job). Users with nothing pending are included with zeros. */
  async pendingByUser(userIds: string[]) {
    const out = new Map<string, { videos: number; articles: number }>();
    if (!userIds.length) return out;
    const [videos, articles] = await Promise.all([liveMandatory('FARMER_VIDEO'), liveMandatory('FARMER_ARTICLE')]);
    const items = [...videos, ...articles].map((x) => x.item);
    for (const u of userIds) out.set(u, { videos: videos.length, articles: articles.length });
    if (!items.length) return out;
    const required = new Map(items.map((i) => [i.id, requiredOf(i)]));
    const kind = new Map(items.map((i) => [i.id, i.kind]));
    const rows = await prisma.contentProgress.findMany({
      where: {
        userId: { in: userIds },
        contentId: { in: items.map((i) => i.id) },
        OR: [{ completedAt: { not: null } }, { status: { in: ['COMPLETED', 'READ'] } }],
      },
      select: { userId: true, contentId: true, version: true },
    });
    const seen = new Set<string>();
    for (const r of rows) {
      if (r.version < (required.get(r.contentId) ?? 1)) continue;
      const k = `${r.userId}|${r.contentId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const p = out.get(r.userId)!;
      if (kind.get(r.contentId) === 'FARMER_VIDEO') p.videos--;
      else p.articles--;
    }
    return out;
  },

  /** F3.2 */
  async videos(me: OwnFarmer, lang: AppLang, base: string) {
    const list = await liveMandatory('FARMER_VIDEO');
    const map = await statusMap(
      me.userId,
      list.map((x) => x.item),
    );
    return list.map(({ item, snap, sequence }) => {
      const r = map.get(item.id);
      return {
        id: item.id,
        sequence,
        title: inLang(snap.title, lang),
        thumbnailUrl: fileUrl(snap.thumbnailKey, base),
        durationSec: Number(snap.durationSec ?? 0),
        status: videoStatus(r),
        watchedPercent: r ? round1(Number(r.watchedPercent)) : 0,
      };
    });
  },

  /** F3.3 (no side effects: viewing creates no row). */
  async video(me: OwnFarmer, id: string, lang: AppLang, base: string) {
    const { item, snap, sequence } = await findLive('FARMER_VIDEO', id);
    const rows = (await countedRows(me.userId, [item])).get(item.id) ?? [];
    const own = rows[0];
    const statusRow = statusRowOf(rows);
    const status = videoStatus(statusRow);
    const duration = Number(snap.durationSec ?? 0);
    const { segments, skippedRanges } = videoState(snap, own);
    const last = own?.lastPositionSec ?? 0;
    const description = inLang(snap.body, lang);
    return {
      id: item.id,
      sequence,
      title: inLang(snap.title, lang),
      description: description || null,
      durationSec: duration,
      thumbnailUrl: fileUrl(snap.thumbnailKey, base),
      streamUrl: fileUrl(snap.videoKey, base),
      lastPositionSec: duration > 0 && last >= duration - 1 ? 0 : last,
      watchedSegments: segments,
      skippedRanges,
      allowForwardSeek: status === 'COMPLETED' || !(await getSetting<boolean>('eduFarmer.disableForwardSeek')),
      status,
      watchedPercent: statusRow ? round1(Number(statusRow.watchedPercent)) : 0,
      completedAt: statusRow?.completedAt ?? null,
    };
  },

  /** F3.4: merges played ranges / sessions / events of one playback session; the server decides completion. */
  async videoProgress(me: OwnFarmer, id: string, input: VideoProgressInput) {
    const { item, snap } = await findLive('FARMER_VIDEO', id);
    const duration = durationOf(snap);
    const limit = duration + 2;
    const issues = [
      ...(input.positionSec > limit
        ? [{ field: 'body.positionSec', message: `positionSec cannot be after the end of the video (${duration} s)` }]
        : []),
      ...input.segments.flatMap((s, n) =>
        s.toSec > limit
          ? [{ field: `body.segments.${n}.toSec`, message: `toSec cannot be after the end of the video (${duration} s)` }]
          : [],
      ),
    ];
    if (issues.length) throw new ValidationError(issues);
    const clamp = (n: number) => Math.min(n, duration);
    const sent = input.segments.map((s) => ({ fromSec: clamp(s.fromSec), toSec: clamp(s.toSec) }));
    const position = clamp(input.positionSec);
    const percent = await getSetting<number>('eduFarmer.videoCompletionPercent');
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const { row, doneRow } = await lockOwnRow(tx, item, me.userId, { status: 'IN_PROGRESS' });
      // 1. Session (find-or-create, idempotent).
      await tx.contentViewSession.createMany({ data: [{ progressId: row.id, sessionId: input.sessionId }], skipDuplicates: true });
      const session = await tx.contentViewSession.findUniqueOrThrow({
        where: { progressId_sessionId: { progressId: row.id, sessionId: input.sessionId } },
      });
      const sessionSegs = mergeRanges([...rangesOf(session.segments), ...sent]);
      await tx.contentViewSession.update({
        where: { id: session.id },
        data: {
          segments: sessionSegs as unknown as Prisma.InputJsonValue,
          watchedSec: rangeLength(sessionSegs),
          lastPositionSec: position,
          lastSeenAt: now,
        },
      });
      // 2. Union of played ranges.
      const watched = mergeRanges([...rangesOf(row.watchedSegments), ...sent]);
      const unique = rangeLength(watched);
      // 4. Events (deduplicated; a re-sent batch changes nothing).
      if (input.events.length)
        await tx.contentProgressEvent.createMany({
          data: input.events.map((e) => ({
            progressId: row.id,
            sessionId: input.sessionId,
            type: e.type,
            fromSec: e.fromSec ?? null,
            toSec: e.toSec ?? null,
            atSec: e.atSec ?? null,
            occurredAt: now, // Learning is online only (SCT Q91): the server time, never the device time.
            dedupeKey: eventKey(input.sessionId, e),
          })),
          skipDuplicates: true,
        });
      const [skips, backSkips, sessions, total] = await Promise.all([
        tx.contentProgressEvent.count({ where: { progressId: row.id, type: 'SEEK_FORWARD' } }),
        tx.contentProgressEvent.count({ where: { progressId: row.id, type: 'SEEK_BACKWARD' } }),
        tx.contentViewSession.count({ where: { progressId: row.id } }),
        tx.contentViewSession.aggregate({ where: { progressId: row.id }, _sum: { watchedSec: true } }),
      ]);
      // 3. Furthest point reached (by playing or by a forward seek).
      const seekTo = input.events.filter((e) => e.type === 'SEEK_FORWARD').map((e) => clamp(e.toSec ?? 0));
      const furthest = clamp(Math.max(row.furthestSec, position, ...sent.map((s) => s.toSec), ...seekTo));
      // 6–7. Completion (server only; final once reached).
      const alreadyDone = !!doneRow;
      const nowDone = !alreadyDone && completes(watched, duration, percent);
      const updated = await tx.contentProgress.update({
        where: { id: row.id },
        data: {
          watchedSegments: watched as unknown as Prisma.InputJsonValue,
          furthestSec: furthest,
          lastPositionSec: position,
          sessions,
          skips,
          backSkips,
          totalWatchSec: total._sum.watchedSec ?? 0,
          watchedPercent: Math.min(100, round1((unique / duration) * 100)),
          ...(nowDone ? { status: 'COMPLETED', completedAt: now } : isDone(row) ? {} : { status: 'IN_PROGRESS' }),
        },
      });
      const final = isDone(updated) ? updated : (doneRow ?? updated);
      return {
        watchedPercent: round1(Number(updated.watchedPercent)),
        status: videoStatus(final),
        skippedRanges: gaps(watched, furthest),
        lastPositionSec: updated.lastPositionSec,
        completedAt: isDone(final) ? final.completedAt : null,
      };
    });
  },

  /** F3.5 */
  async articles(me: OwnFarmer, lang: AppLang, base: string) {
    const list = await liveMandatory('FARMER_ARTICLE');
    const map = await statusMap(
      me.userId,
      list.map((x) => x.item),
    );
    return list.map(({ item, snap, sequence }) => ({
      id: item.id,
      sequence,
      title: inLang(snap.title, lang),
      coverUrl: fileUrl(snap.thumbnailKey, base),
      readTimeMin: readTimeMin(snap, lang),
      status: articleStatus(map.get(item.id)),
    }));
  },

  /** F3.6: the details mark the article Opened (openedCount + 1, first opening time); Read stays Read. */
  async article(me: OwnFarmer, id: string, lang: AppLang, base: string) {
    const { item, snap, sequence } = await findLive('FARMER_ARTICLE', id);
    const now = new Date();
    const { row, doneRow } = await prisma.$transaction(async (tx) => {
      const own = await lockOwnRow(tx, item, me.userId, { status: 'OPENED', openedCount: 0, firstOpenedAt: now });
      const row = await tx.contentProgress.update({
        where: { id: own.row.id },
        data: {
          openedCount: { increment: 1 },
          firstOpenedAt: own.row.firstOpenedAt ?? now,
          ...(isDone(own.row) ? {} : { status: 'OPENED' }),
        },
      });
      return { row, doneRow: own.doneRow };
    });
    const final = isDone(row) ? row : (doneRow ?? row);
    const body = (snap.body ?? {}) as Record<string, string | undefined>;
    const has = (l: string) => !!body[l]?.trim();
    const language = has(lang) ? lang : 'en';
    const minRead =
      typeof snap.minReadSeconds === 'number' ? snap.minReadSeconds : await getSetting<number>('eduFarmer.articleMinReadSeconds');
    return {
      id: item.id,
      sequence,
      title: inLang(snap.title, lang),
      coverUrl: fileUrl(snap.thumbnailKey, base),
      language,
      availableLanguages: APP_LANGS.filter(has),
      bodyHtml: bodyToHtml(body[language] ?? '', base),
      readTimeMin: readTimeMin(snap, lang),
      minReadingTimeSec: Math.max(0, minRead ?? 0),
      status: articleStatus(final),
      readAt: isDone(final) ? final.completedAt : null,
      maxScrollPercent: row.maxScrollPercent,
      timeSpentSec: row.timeSpentSec,
    };
  },

  /** F3.7: scroll depth (max) and reading time (per reader session, max; the row keeps the sessions' sum). */
  async articleProgress(me: OwnFarmer, id: string, input: ArticleProgressInput) {
    const { item } = await findLive('FARMER_ARTICLE', id);
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      const { row, doneRow } = await lockOwnRow(tx, item, me.userId, { status: 'OPENED', openedCount: 1, firstOpenedAt: now });
      const sessionId = input.sessionId ?? '_';
      await tx.contentViewSession.createMany({ data: [{ progressId: row.id, sessionId }], skipDuplicates: true });
      const session = await tx.contentViewSession.findUniqueOrThrow({ where: { progressId_sessionId: { progressId: row.id, sessionId } } });
      await tx.contentViewSession.update({
        where: { id: session.id },
        data: { timeSpentSec: Math.max(session.timeSpentSec, input.timeSpentSec), lastSeenAt: now },
      });
      const total = await tx.contentViewSession.aggregate({ where: { progressId: row.id }, _sum: { timeSpentSec: true } });
      const updated = await tx.contentProgress.update({
        where: { id: row.id },
        data: {
          maxScrollPercent: Math.max(row.maxScrollPercent, Math.floor(input.maxScrollPercent)),
          timeSpentSec: Math.max(row.timeSpentSec, total._sum.timeSpentSec ?? 0),
        },
      });
      const final = isDone(updated) ? updated : (doneRow ?? updated);
      return { status: articleStatus(final), maxScrollPercent: updated.maxScrollPercent, timeSpentSec: updated.timeSpentSec };
    });
  },

  /** F3.8 🔒: Read is final; a repeat returns the stored result (same Idempotency-Key with another body → 409). */
  async markRead(me: OwnFarmer, id: string, input: MarkReadInput, key: string | undefined) {
    const { item, snap } = await findLive('FARMER_ARTICLE', id);
    const sentBody = {
      maxScrollPercent: input.maxScrollPercent,
      timeSpentSec: input.timeSpentSec,
    };
    // jsonb does not keep key order: compare field by field.
    const sameBody = (stored: unknown) => {
      const s = (stored ?? {}) as Record<string, unknown>;
      return (Object.keys(sentBody) as (keyof typeof sentBody)[]).every((k) => (s[k] ?? null) === sentBody[k]);
    };
    const repeat = (done: ContentProgress) => {
      if (key && done.readKey === key && !sameBody(done.readBody)) throw duplicateSubmission();
      return { status: 'READ' as const, readAt: done.completedAt! };
    };
    const before = statusRowOf((await countedRows(me.userId, [item])).get(item.id) ?? []);
    if (before && isDone(before)) return repeat(before);
    const minRead =
      typeof snap.minReadSeconds === 'number' ? snap.minReadSeconds : await getSetting<number>('eduFarmer.articleMinReadSeconds');
    if (input.maxScrollPercent < 100) throw new ValidationError([{ field: 'body.maxScrollPercent', message: READ_FULLY }], READ_FULLY);
    if (minRead > 0 && input.timeSpentSec < minRead)
      throw new ValidationError([{ field: 'body.timeSpentSec', message: READ_FULLY }], READ_FULLY);
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      // A row created here has no opening time yet: firstOpenedAt becomes the Read time.
      const { row, doneRow } = await lockOwnRow(tx, item, me.userId, { status: 'OPENED', openedCount: 1 });
      if (doneRow) return repeat(doneRow);
      // Learning is online only (SCT Q91): the Read time is the server time; readAtDevice is ignored.
      const readAt = now;
      const updated = await tx.contentProgress.update({
        where: { id: row.id },
        data: {
          status: 'READ',
          completedAt: readAt,
          maxScrollPercent: 100,
          timeSpentSec: Math.max(row.timeSpentSec, input.timeSpentSec),
          firstOpenedAt: row.firstOpenedAt ?? readAt,
          openedCount: Math.max(row.openedCount, 1),
          readKey: key ?? null,
          readBody: sentBody as Prisma.InputJsonValue,
        },
      });
      return { status: 'READ' as const, readAt: updated.completedAt! };
    });
  },
};
