import { randomUUID } from 'node:crypto';
import type { ContentItem, ContentProgress, Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { wordCount } from '../content/content.catalog';
import { liveOf } from '../content/content.service';
import { bodyToHtml, mergeRanges, rangeLength, type Range } from '../farmer-app/education.service';
import { duplicateSubmission } from '../field-work/visits.shared';
import { signedDownloadUrl } from '../files/files.service';
import { profileWhere } from '../notifications/notifications.audience';
import type { Audience } from '../notifications/notifications.validator';
import { todayIst } from '../profiles/profiles.shared';
import { inLang } from '../schedules/schedules.shared';
import { getSetting } from '../settings/settings.service';
import type { ArticleProgressInput, LearningLang, LearningListQuery, MarkReadInput, VideoProgressInput } from './learning.validator';

/**
 * Distributor App learning (D9.1–D9.9; PRD Module 11). The app reads the LIVE snapshot of DIST_VIDEO / DIST_ARTICLE
 * items whose live audience includes the caller (same audience rules as the admin progress view: later joiners
 * included). Progress lives in sct_content_progress, the rows the admin progress views / CSV and the distributor
 * reports read: only rows with version >= requiredVersion count, a done row (COMPLETED / READ) is final, and every
 * write goes to the user's "own row" (newest counted row; created at the live version when none).
 *
 * Videos: NOT_STARTED → IN_PROGRESS → SUMMARY_NOTE_PENDING (unique genuinely watched share ≥ Settings →
 * eduDistributor.completionPercent) → COMPLETED (summary note submitted; not editable). Articles: NOT_OPENED → OPENED
 * (first opening) → READ (end reached and minimum reading time spent).
 */
type Kind = 'DIST_VIDEO' | 'DIST_ARTICLE';
type Snap = Record<string, unknown>;
type Db = Prisma.TransactionClient;
type VideoStatus = 'NOT_STARTED' | 'IN_PROGRESS' | 'SUMMARY_NOTE_PENDING' | 'COMPLETED';
type ArticleStatus = 'NOT_OPENED' | 'OPENED' | 'READ';
/** The caller: user id (progress rows) and distributor profile id (audience). */
export interface LearningMe {
  userId: string;
  profileId: string;
}

export const CONTENT_GONE = 'This content is no longer available.';
export const WATCH_FIRST = 'Please watch the video before writing the summary note.';
export const NOTE_LOCKED = 'The summary note was already submitted and cannot be changed.';
export const READ_TO_END = 'Please read the complete article to mark it as Read.';
/** Reading time sent by the app may exceed the server time since the first opening by at most this much. */
export const READ_SLACK_SEC = 60;

const gone = () => new AppError(410, 'CONTENT_UNAVAILABLE', CONTENT_GONE);
const labelOf = (kind: Kind) => (kind === 'DIST_VIDEO' ? 'Video' : 'Article');
const round1 = (n: number) => Math.round(n * 10) / 10;
const rangesOf = (v: unknown): Range[] => (Array.isArray(v) ? (v as Range[]) : []);

// ── Audience ────────────────────────────────────────────────────────────────
const audienceOf = (snap: Snap | null) => ((snap?.audience as Audience | undefined) ?? { mode: 'ALL' }) as Audience;

/** The distributor is in the audience (same filter as the admin progress population: live ACTIVE profile, role, areas, selection). */
async function assigned(profileId: string, snap: Snap | null) {
  const where = (await profileWhere('DISTRIBUTOR', audienceOf(snap))) as Prisma.DistributorProfileWhereInput;
  return (await prisma.distributorProfile.count({ where: { AND: [where, { id: profileId }] } })) > 0;
}

/** Live items of a kind assigned to the distributor, in admin order (sequence, then publishing order). */
async function assignedItems(kind: Kind, profileId: string): Promise<ContentItem[]> {
  const rows = (
    await prisma.contentItem.findMany({
      where: { kind, isLive: true },
      orderBy: [{ sequence: 'asc' }, { publishedAt: 'asc' }, { id: 'asc' }],
    })
  ).filter((i) => liveOf(i));
  const ok = await Promise.all(rows.map((i) => assigned(profileId, liveOf(i))));
  return rows.filter((_, n) => ok[n]);
}

/**
 * One item for the detail / write calls: 404 when unknown, another kind, never published or not assigned to the
 * caller; 410 CONTENT_UNAVAILABLE when it was published (and assigned) but is archived now.
 */
async function findLive(kind: Kind, id: string, profileId: string): Promise<{ item: ContentItem; snap: Snap }> {
  const item = await prisma.contentItem.findUnique({ where: { id } });
  if (!item || item.kind !== kind || item.liveVersion === null) throw new NotFoundError(labelOf(kind));
  const lastLive = (item.liveSnapshot as Snap | null) ?? null;
  if (!(await assigned(profileId, lastLive))) throw new NotFoundError(labelOf(kind));
  const snap = liveOf(item);
  if (!snap) throw gone();
  return { item, snap };
}

// ── Progress rows ───────────────────────────────────────────────────────────
const requiredOf = (item: ContentItem) => item.requiredVersion ?? 1;
const isDone = (r: Pick<ContentProgress, 'completedAt' | 'status'> | undefined | null) =>
  !!r && (!!r.completedAt || r.status === 'COMPLETED' || r.status === 'READ');
/** The status row among counted rows (newest first): a done row wins, otherwise the newest. */
const statusRowOf = (rows: ContentProgress[]) => rows.find((r) => isDone(r)) ?? rows[0];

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

/**
 * Inside a transaction: the user's own row (newest counted row; created at the live version with `create` when none,
 * unless `create` is null), locked FOR UPDATE, plus the done row among the counted rows (done is final).
 */
async function lockOwnRow(tx: Db, item: ContentItem, userId: string, create: Partial<Prisma.ContentProgressCreateManyInput> | null) {
  const where = { contentId: item.id, userId, version: { gte: requiredOf(item) } };
  let own = await tx.contentProgress.findFirst({ where, orderBy: { version: 'desc' } });
  if (!own) {
    if (!create) return null;
    // ON CONFLICT DO NOTHING: a concurrent first call does not abort the transaction.
    await tx.contentProgress.createMany({
      data: [{ contentId: item.id, userId, version: item.liveVersion!, status: 'IN_PROGRESS', ...create }],
      skipDuplicates: true,
    });
    own = await tx.contentProgress.findFirstOrThrow({ where, orderBy: { version: 'desc' } });
  }
  await tx.$queryRaw`SELECT id FROM sct_content_progress WHERE id = ${own.id}::uuid FOR UPDATE`;
  const rows = await tx.contentProgress.findMany({ where, orderBy: { version: 'desc' } });
  return { row: rows.find((r) => r.id === own.id)!, doneRow: rows.find((r) => isDone(r)) ?? null };
}

function videoStatus(r: ContentProgress | undefined | null): VideoStatus {
  if (!r) return 'NOT_STARTED';
  if (isDone(r)) return 'COMPLETED';
  return r.status === 'SUMMARY_NOTE_PENDING' ? 'SUMMARY_NOTE_PENDING' : 'IN_PROGRESS';
}
const articleStatus = (r: ContentProgress | undefined | null): ArticleStatus => (!r ? 'NOT_OPENED' : isDone(r) ? 'READ' : 'OPENED');

// ── Snapshot values ─────────────────────────────────────────────────────────
const fileUrl = (key: unknown, base: string) => (typeof key === 'string' && key ? signedDownloadUrl(key, base) : null);
const durationOf = (snap: Snap) => Math.max(1, Number(snap.durationSec ?? 0) || 0);
const dueOf = (snap: Snap | null) => (snap?.dueDate as string | null | undefined) ?? null;
const overdue = (snap: Snap | null, done: boolean, today: string) => {
  const due = dueOf(snap);
  return !done && !!due && due < today;
};
type Bodies = Record<string, string | undefined>;
/** The article text in the content's own language, else English (what the minimum reading time is counted on). */
const ownText = (snap: Snap) => {
  const body = (snap.body ?? {}) as Bodies;
  const l = snap.language as string | undefined;
  return (l && body[l]?.trim() ? body[l] : body.en) ?? '';
};
/** Shown text: the requested language when the article has it, else its own language, else English. */
const shownText = (snap: Snap, lang: LearningLang) => {
  const body = (snap.body ?? {}) as Bodies;
  return body[lang]?.trim() ? body[lang]! : ownText(snap);
};
/** Per-article minimum, else word count at Settings → eduDistributor.readingWpm. */
async function minReadOf(snap: Snap) {
  if (typeof snap.minReadSeconds === 'number') return Math.max(0, snap.minReadSeconds);
  const wpm = await getSetting<number>('eduDistributor.readingWpm');
  return Math.ceil((wordCount(ownText(snap)) / Math.max(1, wpm)) * 60);
}
const readingMinOf = (snap: Snap, minRead: number) =>
  typeof snap.readMinutes === 'number' && snap.readMinutes > 0 ? snap.readMinutes : Math.max(1, Math.ceil(minRead / 60));

/** Article progress update: maxima kept; reading time capped at the server time since the first opening (+ slack). */
function readingData(row: ContentProgress, input: ArticleProgressInput, now: Date) {
  const since = Math.floor((now.getTime() - (row.firstOpenedAt ?? now).getTime()) / 1000);
  return {
    maxScrollPercent: Math.max(row.maxScrollPercent, Math.floor(input.maxScrollPercent)),
    timeSpentSec: Math.max(row.timeSpentSec, Math.min(Math.floor(input.timeSpentSec), Math.max(0, since) + READ_SLACK_SEC)),
  };
}
const canRead = (r: Pick<ContentProgress, 'maxScrollPercent' | 'timeSpentSec'>, minRead: number) =>
  r.maxScrollPercent >= 100 && r.timeSpentSec >= minRead;

function page<T>(all: T[], q: LearningListQuery) {
  const start = (q.page - 1) * q.limit;
  return paginated(all.slice(start, start + q.limit), all.length, q.page, q.limit);
}

// ── Service ─────────────────────────────────────────────────────────────────
export const distributorLearningService = {
  /** D9.1 (also usable by the dashboard's pending-learning card / banner). */
  async summary(me: LearningMe) {
    const [videos, articles] = await Promise.all([assignedItems('DIST_VIDEO', me.profileId), assignedItems('DIST_ARTICLE', me.profileId)]);
    const map = await statusMap(me.userId, [...videos, ...articles]);
    const today = todayIst();
    const done = (i: ContentItem) => isDone(map.get(i.id));
    const completedVideos = videos.filter(done).length;
    const completedArticles = articles.filter(done).length;
    return {
      pendingVideos: videos.length - completedVideos,
      completedVideos,
      pendingArticles: articles.length - completedArticles,
      completedArticles,
      overdueCount: [...videos, ...articles].filter((i) => overdue(liveOf(i), done(i), today)).length,
      totalVideos: videos.length,
      totalArticles: articles.length,
    };
  },

  /** D9.2 */
  async videos(me: LearningMe, q: LearningListQuery, lang: LearningLang, base: string) {
    const items = await assignedItems('DIST_VIDEO', me.profileId);
    const map = await statusMap(me.userId, items);
    const today = todayIst();
    const all = items.map((item) => {
      const snap = liveOf(item)!;
      const r = map.get(item.id);
      const status = videoStatus(r);
      return {
        videoId: item.id,
        title: inLang(snap.title, lang),
        language: (snap.language as string | undefined) ?? 'en',
        thumbnailUrl: fileUrl(snap.thumbnailKey, base),
        durationSec: Number(snap.durationSec ?? 0),
        watchedPercent: r ? round1(Number(r.watchedPercent)) : 0,
        status,
        dueDate: dueOf(snap),
        isOverdue: overdue(snap, status === 'COMPLETED', today),
        completedAt: status === 'COMPLETED' ? r!.completedAt : null,
      };
    });
    return page(
      all.filter((v) => !q.status || (q.status === 'COMPLETED') === (v.status === 'COMPLETED')),
      q,
    );
  },

  /** D9.3 (no side effects: viewing creates no progress row). */
  async video(me: LearningMe, id: string, lang: LearningLang, base: string) {
    const { item, snap } = await findLive('DIST_VIDEO', id, me.profileId);
    const rows = (await countedRows(me.userId, [item])).get(item.id) ?? [];
    const own = rows[0];
    const statusRow = statusRowOf(rows);
    const status = videoStatus(statusRow);
    const duration = Number(snap.durationSec ?? 0);
    const last = own?.lastPositionSec ?? 0;
    const done = status === 'COMPLETED';
    return {
      videoId: item.id,
      title: inLang(snap.title, lang),
      description: inLang(snap.body, lang) || null,
      language: (snap.language as string | undefined) ?? 'en',
      thumbnailUrl: fileUrl(snap.thumbnailKey, base),
      streamUrl: fileUrl(snap.videoKey, base),
      durationSec: duration,
      lastPositionSec: duration > 0 && last >= duration - 1 ? 0 : last,
      furthestWatchedSec: own?.furthestSec ?? 0,
      watchedPercent: statusRow ? round1(Number(statusRow.watchedPercent)) : 0,
      status,
      completionPercent: await getSetting<number>('eduDistributor.completionPercent'),
      sessionId: randomUUID(),
      dueDate: dueOf(snap),
      isOverdue: overdue(snap, done, todayIst()),
      summaryNote: done ? (statusRow!.summaryNote ?? null) : null,
      noteSubmittedAt: done ? statusRow!.completedAt : null,
    };
  },

  /**
   * D9.4: idempotent by construction (played segments are merged, sessions count once per sessionId, maxima kept), so a
   * re-sent call changes nothing. Reaching the threshold moves the video to SUMMARY_NOTE_PENDING.
   */
  async videoProgress(me: LearningMe, id: string, input: VideoProgressInput) {
    const { item, snap } = await findLive('DIST_VIDEO', id, me.profileId);
    const duration = durationOf(snap);
    const limit = duration + 2;
    const after = (field: string) => ({ field, message: `${field.split('.').pop()} cannot be after the end of the video (${duration} s)` });
    const issues = [
      ...(input.positionSec > limit ? [after('body.positionSec')] : []),
      ...(input.furthestWatchedSec > limit ? [after('body.furthestWatchedSec')] : []),
      ...input.watchedSegments.flatMap((s, n) => (s.toSec > limit ? [after(`body.watchedSegments.${n}.toSec`)] : [])),
    ];
    if (issues.length) throw new ValidationError(issues);
    const clamp = (n: number) => Math.min(Math.max(0, Math.round(n)), duration);
    const sent = input.watchedSegments.map((s) => ({ fromSec: clamp(s.fromSec), toSec: clamp(s.toSec) }));
    const position = clamp(input.positionSec);
    const percent = await getSetting<number>('eduDistributor.completionPercent');
    const now = new Date();

    return prisma.$transaction(async (tx) => {
      const { row, doneRow } = (await lockOwnRow(tx, item, me.userId, { status: 'IN_PROGRESS' }))!;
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
      const watched = mergeRanges([...rangesOf(row.watchedSegments), ...sent]);
      const unique = rangeLength(watched);
      const playedTo = watched.reduce((m, r) => Math.max(m, r.toSec), 0);
      // The furthest point is never beyond what was genuinely played, and never goes back.
      const furthest = Math.max(row.furthestSec, Math.min(clamp(input.furthestWatchedSec), playedTo));
      const [sessions, total] = await Promise.all([
        tx.contentViewSession.count({ where: { progressId: row.id } }),
        tx.contentViewSession.aggregate({ where: { progressId: row.id }, _sum: { watchedSec: true } }),
      ]);
      const reached = unique >= (duration * percent) / 100;
      const keep = !!doneRow || isDone(row);
      const updated = await tx.contentProgress.update({
        where: { id: row.id },
        data: {
          watchedSegments: watched as unknown as Prisma.InputJsonValue,
          furthestSec: furthest,
          lastPositionSec: position,
          sessions,
          totalWatchSec: total._sum.watchedSec ?? 0,
          watchedPercent: Math.min(100, round1((unique / duration) * 100)),
          ...(keep ? {} : { status: row.status === 'SUMMARY_NOTE_PENDING' || reached ? 'SUMMARY_NOTE_PENDING' : 'IN_PROGRESS' }),
        },
      });
      const final = isDone(updated) ? updated : (doneRow ?? updated);
      return {
        watchedPercent: round1(Number(updated.watchedPercent)),
        lastPositionSec: updated.lastPositionSec,
        furthestWatchedSec: updated.furthestSec,
        status: videoStatus(final),
      };
    });
  },

  /**
   * D9.5 🔒: only from SUMMARY_NOTE_PENDING (409 otherwise); the note is final. A repeat with the same note returns the
   * first result; the same Idempotency-Key with another note → 409 DUPLICATE_SUBMISSION; another note → 409 CONFLICT.
   */
  async summaryNote(me: LearningMe, id: string, note: string, key: string | undefined) {
    const { item } = await findLive('DIST_VIDEO', id, me.profileId);
    const result = (r: ContentProgress) => ({ videoId: item.id, status: 'COMPLETED' as const, noteSubmittedAt: r.completedAt! });
    const repeat = (r: ContentProgress) => {
      if (r.summaryNote === note) return result(r);
      if (key && r.readKey === key) throw duplicateSubmission();
      throw new ConflictError(NOTE_LOCKED);
    };
    return prisma.$transaction(async (tx) => {
      const own = await lockOwnRow(tx, item, me.userId, null);
      if (!own) throw new ConflictError(WATCH_FIRST);
      if (own.doneRow) return repeat(own.doneRow);
      if (own.row.status !== 'SUMMARY_NOTE_PENDING') throw new ConflictError(WATCH_FIRST);
      const updated = await tx.contentProgress.update({
        where: { id: own.row.id },
        data: {
          status: 'COMPLETED',
          completedAt: new Date(),
          summaryNote: note,
          readKey: key ?? null,
          readBody: { note } as Prisma.InputJsonValue,
        },
      });
      return result(updated);
    });
  },

  /** D9.6 */
  async articles(me: LearningMe, q: LearningListQuery, lang: LearningLang, base: string) {
    const items = await assignedItems('DIST_ARTICLE', me.profileId);
    const map = await statusMap(me.userId, items);
    const today = todayIst();
    const all = await Promise.all(
      items.map(async (item) => {
        const snap = liveOf(item)!;
        const r = map.get(item.id);
        const status = articleStatus(r);
        return {
          articleId: item.id,
          title: inLang(snap.title, lang),
          language: (snap.language as string | undefined) ?? 'en',
          thumbnailUrl: fileUrl(snap.thumbnailKey, base),
          readingTimeMin: readingMinOf(snap, await minReadOf(snap)),
          status,
          dueDate: dueOf(snap),
          isOverdue: overdue(snap, status === 'READ', today),
          readAt: status === 'READ' ? r!.completedAt : null,
        };
      }),
    );
    return page(
      all.filter((a) => !q.status || (q.status === 'COMPLETED') === (a.status === 'READ')),
      q,
    );
  },

  /** D9.7: marks the article Opened (openedCount + 1, first opening time); Read stays Read. */
  async article(me: LearningMe, id: string, lang: LearningLang, base: string) {
    const { item, snap } = await findLive('DIST_ARTICLE', id, me.profileId);
    const minRead = await minReadOf(snap);
    const now = new Date();
    const { row, doneRow } = await prisma.$transaction(async (tx) => {
      const own = (await lockOwnRow(tx, item, me.userId, { status: 'OPENED', openedCount: 0, firstOpenedAt: now }))!;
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
    const status = articleStatus(final);
    return {
      articleId: item.id,
      title: inLang(snap.title, lang),
      language: (snap.language as string | undefined) ?? 'en',
      thumbnailUrl: fileUrl(snap.thumbnailKey, base),
      bodyHtml: bodyToHtml(shownText(snap, lang), base),
      readingTimeMin: readingMinOf(snap, minRead),
      minReadingTimeSec: minRead,
      timeSpentSec: row.timeSpentSec,
      maxScrollPercent: row.maxScrollPercent,
      status,
      canMarkRead: status !== 'READ' && canRead(row, minRead),
      readAt: status === 'READ' ? final.completedAt : null,
      dueDate: dueOf(snap),
      isOverdue: overdue(snap, status === 'READ', todayIst()),
    };
  },

  /** D9.8: idempotent (maxima kept). A Read article still records progress (status unchanged). */
  async articleProgress(me: LearningMe, id: string, input: ArticleProgressInput) {
    const { item, snap } = await findLive('DIST_ARTICLE', id, me.profileId);
    const minRead = await minReadOf(snap);
    const now = new Date();
    return prisma.$transaction(async (tx) => {
      const { row, doneRow } = (await lockOwnRow(tx, item, me.userId, { status: 'OPENED', openedCount: 1, firstOpenedAt: now }))!;
      const updated = await tx.contentProgress.update({ where: { id: row.id }, data: readingData(row, input, now) });
      const status = articleStatus(isDone(updated) ? updated : (doneRow ?? updated));
      return {
        maxScrollPercent: updated.maxScrollPercent,
        timeSpentSec: updated.timeSpentSec,
        minReadingTimeSec: minRead,
        canMarkRead: status !== 'READ' && canRead(updated, minRead),
        status,
      };
    });
  },

  /**
   * D9.9 🔒: needs the end reached (scroll 100) and the minimum reading time (saved progress, after the optional last
   * update in the body); 422 otherwise. Read is final: a repeat answers the first readAt; the same Idempotency-Key with
   * a different body → 409 DUPLICATE_SUBMISSION.
   */
  async markRead(me: LearningMe, id: string, input: MarkReadInput, key: string | undefined) {
    const { item, snap } = await findLive('DIST_ARTICLE', id, me.profileId);
    const minRead = await minReadOf(snap);
    const sent = { maxScrollPercent: input.maxScrollPercent ?? null, timeSpentSec: input.timeSpentSec ?? null };
    const sameBody = (stored: unknown) => {
      const s = (stored ?? {}) as Record<string, unknown>;
      return (Object.keys(sent) as (keyof typeof sent)[]).every((k) => (s[k] ?? null) === sent[k]);
    };
    const result = (r: ContentProgress) => ({ articleId: item.id, status: 'READ' as const, readAt: r.completedAt! });
    const now = new Date();
    const out = await prisma.$transaction(async (tx) => {
      const { row, doneRow } = (await lockOwnRow(tx, item, me.userId, { status: 'OPENED', openedCount: 1, firstOpenedAt: now }))!;
      if (doneRow) {
        if (key && doneRow.readKey === key && !sameBody(doneRow.readBody)) throw duplicateSubmission();
        return { done: result(doneRow) };
      }
      let cur = row;
      if (input.maxScrollPercent !== undefined || input.timeSpentSec !== undefined)
        cur = await tx.contentProgress.update({
          where: { id: row.id },
          data: readingData(row, { maxScrollPercent: input.maxScrollPercent ?? 0, timeSpentSec: input.timeSpentSec ?? 0 }, now),
        });
      const issues = [
        ...(cur.maxScrollPercent < 100 ? [{ field: 'body.maxScrollPercent', message: READ_TO_END }] : []),
        ...(cur.timeSpentSec < minRead
          ? [{ field: 'body.timeSpentSec', message: `Minimum reading time not reached: ${minRead - cur.timeSpentSec} s left.` }]
          : []),
      ];
      // The last progress update is kept (committed) even when the article cannot be marked yet.
      if (issues.length) return { issues };
      const updated = await tx.contentProgress.update({
        where: { id: row.id },
        data: { status: 'READ', completedAt: now, readKey: key ?? null, readBody: sent as Prisma.InputJsonValue },
      });
      return { done: result(updated) };
    });
    if ('issues' in out) throw new ValidationError(out.issues!, READ_TO_END);
    return out.done;
  },
};
