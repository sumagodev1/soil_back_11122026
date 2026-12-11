import type { ContentItem, ContentProgress } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { BadRequestError, NotFoundError } from '../../shared/errors/AppError';
import { csvRow } from '../../utils/csv';
import { paginated } from '../../utils/pagination';
import { resolveAudience } from '../notifications/notifications.audience';
import type { Audience } from '../notifications/notifications.validator';
import { todayIst } from '../profiles/profiles.shared';
import { KIND_BY_KIND, type KindInfo } from './content.catalog';
import { liveOf } from './content.service';
import type { ProgressQuery } from './content.validator';

/**
 * Progress views for educational content (Admin Panel §7.2–7.3). The apps write sct_content_progress
 * (steps 2.4 and 3.11); here everyone who must complete an item is listed, including those who have not
 * started. Completions on versions older than `requiredVersion` do not count.
 */
type Person = { userId: string; profileId: string; code: string; name: string; mobile: string };
type Status = 'NOT_STARTED' | 'IN_PROGRESS' | 'SUMMARY_NOTE_PENDING' | 'COMPLETED';

/** The live version's audience and due date (a draft's changes do not count until published). */
const liveAudience = (item: ContentItem) => (liveOf(item)?.audience ?? { mode: 'ALL' }) as Audience;
const liveDue = (item: ContentItem) => (liveOf(item)?.dueDate as string | null | undefined) ?? null;

/** Masks a mobile number for users who may not list the people themselves: 98XXXXXX10. */
export const maskMobile = (m: string) => (m.length > 4 ? `${m.slice(0, 2)}${'X'.repeat(m.length - 4)}${m.slice(-2)}` : m);

/** Users who must complete the item: every farmer, or the distributors in its live audience (later joiners included). */
async function population(item: ContentItem): Promise<Person[]> {
  const info = KIND_BY_KIND.get(item.kind)!;
  if (info.app === 'FARMER') {
    const { userIds } = await resolveAudience('FARMER', { mode: 'ALL' });
    const rows = await prisma.farmerProfile.findMany({
      where: { userId: { in: userIds }, deletedAt: null },
      select: { id: true, userId: true, code: true, firstName: true, lastName: true, mobile: true },
      orderBy: { code: 'asc' },
    });
    return rows.map((r) => ({
      userId: r.userId!,
      profileId: r.id,
      code: r.code,
      name: [r.firstName, r.lastName].filter(Boolean).join(' '),
      mobile: r.mobile,
    }));
  }
  const { userIds } = await resolveAudience('DISTRIBUTOR', liveAudience(item));
  const rows = await prisma.distributorProfile.findMany({
    where: { userId: { in: userIds }, deletedAt: null },
    select: { id: true, userId: true, code: true, businessName: true, ownerName: true, mobile: true },
    orderBy: { code: 'asc' },
  });
  return rows.map((r) => ({
    userId: r.userId!,
    profileId: r.id,
    code: r.code,
    name: `${r.businessName} (${r.ownerName})`,
    mobile: r.mobile,
  }));
}

const done = (r: ContentProgress) => !!r.completedAt || r.status === 'COMPLETED' || r.status === 'READ';

/**
 * The row that tells a user's status, among counted versions (>= requiredVersion): a completed row wins
 * (a completion on a version that still counts is not undone by opening a newer version); otherwise the
 * newest row.
 */
async function latestRows(item: ContentItem, userIds: string[]) {
  const rows = await prisma.contentProgress.findMany({
    where: { contentId: item.id, userId: { in: userIds }, version: { gte: item.requiredVersion ?? 1 } },
    orderBy: { version: 'desc' },
  });
  const by = new Map<string, ContentProgress>();
  for (const r of rows) {
    const had = by.get(r.userId);
    if (!had || (!done(had) && done(r))) by.set(r.userId, r);
  }
  return by;
}

function statusOf(r: ContentProgress | undefined): Status {
  if (!r) return 'NOT_STARTED';
  if (done(r)) return 'COMPLETED';
  if (r.status === 'SUMMARY_NOTE_PENDING') return 'SUMMARY_NOTE_PENDING';
  return 'IN_PROGRESS';
}

function rowDto(item: ContentItem, p: Person, r: ContentProgress | undefined, today: string) {
  const status = statusOf(r);
  const due = liveDue(item);
  return {
    ...p,
    status,
    isOverdue: !!due && due < today && status !== 'COMPLETED',
    version: r?.version ?? null,
    watchedPercent: r ? Number(r.watchedPercent) : 0,
    lastPositionSec: r?.lastPositionSec ?? 0,
    sessions: r?.sessions ?? 0,
    skips: r?.skips ?? 0,
    openedCount: r?.openedCount ?? 0,
    firstOpenedAt: r?.firstOpenedAt ?? null,
    maxScrollPercent: r?.maxScrollPercent ?? 0,
    timeSpentSec: r?.timeSpentSec ?? 0,
    summaryNote: r?.summaryNote ?? null,
    completedAt: r?.completedAt ?? null,
  };
}

export const progressService = {
  /** `showMobile` false masks mobile numbers (the caller may not list farmers / distributors) and disables search by mobile. */
  async forItem(info: KindInfo, id: string, q: ProgressQuery, showMobile = true) {
    if (!info.app) throw new BadRequestError('Progress is kept for educational content only');
    const item = await prisma.contentItem.findUnique({ where: { id } });
    if (!item || item.kind !== info.kind) throw new NotFoundError(info.label);
    const people = item.liveVersion === null ? [] : await population(item);
    const rows = await latestRows(
      item,
      people.map((p) => p.userId),
    );
    const today = todayIst();
    const all = people.map((p) => rowDto(item, showMobile ? p : { ...p, mobile: maskMobile(p.mobile) }, rows.get(p.userId), today));
    const count = (s: Status) => all.filter((r) => r.status === s).length;
    const summary = {
      total: all.length,
      notStarted: count('NOT_STARTED'),
      inProgress: count('IN_PROGRESS'),
      summaryNotePending: count('SUMMARY_NOTE_PENDING'),
      completed: count('COMPLETED'),
      overdue: all.filter((r) => r.isOverdue).length,
    };
    const s = q.search?.toLowerCase();
    const filtered = all.filter(
      (r) =>
        (!q.status || (q.status === 'OVERDUE' ? r.isOverdue : r.status === q.status)) &&
        (!s || r.name.toLowerCase().includes(s) || r.code.toLowerCase().includes(s) || (showMobile && r.mobile.includes(s))),
    );
    const start = (q.page - 1) * q.limit;
    return {
      published: item.liveVersion !== null,
      requiredVersion: item.requiredVersion,
      summary,
      all: filtered,
      ...paginated(filtered.slice(start, start + q.limit), filtered.length, q.page, q.limit),
    };
  },

  exportCsv(res: Response, info: KindInfo, title: string, rows: ReturnType<typeof rowDto>[]) {
    const video = info.media === 'VIDEO';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="progress-${info.slug}-${todayIst()}.csv"`);
    let out = '﻿' + csvRow([`Progress: ${title}`]);
    out += csvRow([
      'ID',
      'Name',
      'Mobile',
      'Status',
      'Overdue',
      ...(video ? ['Watched %', 'Last position (s)', 'Sessions', 'Skips'] : ['Opened', 'First opened', 'Max scroll %', 'Time spent (s)']),
      ...(info.app === 'DISTRIBUTOR' && video ? ['Summary note'] : []),
      'Completed at',
    ]);
    for (const r of rows)
      out += csvRow([
        r.code,
        r.name,
        r.mobile,
        r.status,
        r.isOverdue ? 'Yes' : 'No',
        ...(video
          ? [r.watchedPercent, r.lastPositionSec, r.sessions, r.skips]
          : [r.openedCount, r.firstOpenedAt?.toISOString() ?? '', r.maxScrollPercent, r.timeSpentSec]),
        ...(info.app === 'DISTRIBUTOR' && video ? [r.summaryNote ?? ''] : []),
        r.completedAt?.toISOString() ?? '',
      ]);
    res.send(out);
  },

  /** One farmer's or distributor's status on every live item they must complete. */
  async forProfile(app: 'farmer' | 'distributor', profileId: string) {
    const profile =
      app === 'farmer'
        ? await prisma.farmerProfile.findFirst({ where: { id: profileId, deletedAt: null }, select: { userId: true } })
        : await prisma.distributorProfile.findFirst({ where: { id: profileId, deletedAt: null }, select: { userId: true } });
    if (!profile) throw new NotFoundError(app === 'farmer' ? 'Farmer' : 'Distributor');
    const kinds = app === 'farmer' ? (['FARMER_VIDEO', 'FARMER_ARTICLE'] as const) : (['DIST_VIDEO', 'DIST_ARTICLE'] as const);
    const items = await prisma.contentItem.findMany({
      where: { kind: { in: [...kinds] }, isLive: true },
      orderBy: [{ kind: 'asc' }, { sequence: 'asc' }],
    });
    if (!profile.userId) return { hasLogin: false, items: [] };
    const userId = profile.userId;
    const mine = [];
    for (const item of items) {
      if (app === 'distributor') {
        const { userIds } = await resolveAudience('DISTRIBUTOR', liveAudience(item));
        if (!userIds.includes(userId)) continue;
      }
      mine.push(item);
    }
    const today = todayIst();
    const rows = await Promise.all(mine.map((i) => latestRows(i, [userId])));
    return {
      hasLogin: true,
      items: mine.map((i, n) => {
        const r = rows[n]!.get(userId);
        const d = rowDto(i, { userId, profileId, code: '', name: '', mobile: '' }, r, today);
        return {
          contentId: i.id,
          kind: i.kind,
          kindSlug: KIND_BY_KIND.get(i.kind)!.slug,
          title: i.title,
          dueDate: liveDue(i),
          status: d.status,
          isOverdue: d.isOverdue,
          watchedPercent: d.watchedPercent,
          openedCount: d.openedCount,
          completedAt: d.completedAt,
          summaryNote: d.summaryNote,
        };
      }),
    };
  },
};
