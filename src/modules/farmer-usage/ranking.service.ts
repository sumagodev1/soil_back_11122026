import { Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { ForbiddenError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { istDateTime, sendExport } from '../commerce/commerce.export';
import {
  monitoringDistributor,
  monitoringDistributorSelect,
  monitoringOfficer,
  monitoringOfficerSelect,
} from '../crop-results/crop-results.shared';
import { findLive } from '../farmers/farmers.shared';
import { addDays, istStart } from '../field-work/field.shared';
import { assertFieldExportSize, farmerRefs, farmerRefSelect } from '../field-work/visits.shared';
import { selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import type { RankingExportQuery, RankingPeriod, RankingQuery } from './farmer-usage.validator';
import { rankingRules } from './usage.app';

/**
 * Farmer Ranking (step 19, Admin Panel §6.9) and the farmer record's Usage tab. Computed on read from the stored
 * sessions: visits = counted sessions, time = their counted seconds; equal values share a rank (1, 1, 3). Only ACTIVE,
 * live farmers with at least one counted visit in the period are ranked. OWN scope = the farmer was created by the caller.
 */
const RECENT = 50;

/** [from, to) instants of a period in IST; nulls = unbounded. */
export function periodBounds(period: RankingPeriod, from?: string, to?: string, now = new Date()) {
  const today = todayIst(now);
  const end = istStart(addDays(today, 1));
  switch (period) {
    case 'today':
      return { gte: istStart(today), lt: end };
    case 'last7':
      return { gte: istStart(addDays(today, -6)), lt: end };
    case 'last30':
      return { gte: istStart(addDays(today, -29)), lt: end };
    case 'thisMonth':
      return { gte: istStart(`${today.slice(0, 8)}01`), lt: end };
    case 'custom':
      return { gte: istStart(from!), lt: istStart(addDays(to!, 1)) };
    default:
      return { gte: null, lt: null };
  }
}

/** "3h 05m"-style h m (Total time) and m s (Average per visit). */
export const hm = (sec: number) => `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
export const ms = (sec: number) => `${Math.floor(sec / 60)}m ${sec % 60}s`;

type Ranked = { farmer_id: string; visits: number; total_sec: number; rank: number };

async function ranked(access: AccessContext, key: string, q: RankingQuery | RankingExportQuery, page?: { skip: number; take: number }) {
  const scope = access.scopeOf(key);
  if (!scope) throw new ForbiddenError(`Missing permission: ${key}`);
  const b = periodBounds(q.period, q.from, q.to);
  const conds: Prisma.Sql[] = [Prisma.sql`s.counted`];
  if (b.gte) conds.push(Prisma.sql`s.started_at >= ${b.gte.toISOString()}::timestamptz`);
  if (b.lt) conds.push(Prisma.sql`s.started_at < ${b.lt.toISOString()}::timestamptz`);
  const farmerConds: Prisma.Sql[] = [Prisma.sql`f.status = 'ACTIVE'`, Prisma.sql`f.deleted_at IS NULL`];
  if (scope === 'OWN') farmerConds.push(Prisma.sql`f.created_by = ${access.userId}::uuid`);
  if (q.locationId) farmerConds.push(Prisma.sql`f.village_id = ANY(${await selfAndDescendants(q.locationId)}::uuid[])`);
  if (q.officerId) farmerConds.push(Prisma.sql`f.officer_id = ${q.officerId}::uuid`);
  if (q.distributorId) farmerConds.push(Prisma.sql`f.distributor_id = ${q.distributorId}::uuid`);
  const metric = q.by === 'time' ? Prisma.sql`a.total_sec` : Prisma.sql`a.visits`;
  const other = q.by === 'time' ? Prisma.sql`a.visits` : Prisma.sql`a.total_sec`;
  const base = Prisma.sql`
    WITH a AS (
      SELECT s.farmer_id, COUNT(*)::int AS visits, COALESCE(SUM(s.counted_sec), 0)::int AS total_sec
        FROM sct_app_usage_sessions s
       WHERE ${Prisma.join(conds, ' AND ')}
       GROUP BY s.farmer_id
    )
    SELECT a.farmer_id::text AS farmer_id, a.visits, a.total_sec,
           (RANK() OVER (ORDER BY ${metric} DESC))::int AS rank,
           ${other} AS other_metric, lower(concat_ws(' ', f.first_name, f.last_name)) AS sort_name, f.code
      FROM a JOIN sct_farmer_profiles f ON f.id = a.farmer_id
     WHERE a.visits > 0 AND ${Prisma.join(farmerConds, ' AND ')}`;
  const [rows, [count]] = await Promise.all([
    prisma.$queryRaw<Ranked[]>`
      SELECT farmer_id, visits, total_sec, rank FROM (${base}) r
       ORDER BY rank, other_metric DESC, sort_name, code
       ${page ? Prisma.sql`LIMIT ${page.take} OFFSET ${page.skip}` : Prisma.empty}`,
    prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM (${base}) r`,
  ]);
  return { rows, total: count?.n ?? 0 };
}

async function rankingRows(rows: Ranked[]) {
  const ids = rows.map((r) => r.farmer_id);
  if (!ids.length) return [];
  const [farmers, last] = await Promise.all([
    prisma.farmerProfile.findMany({
      where: { id: { in: ids } },
      select: {
        ...farmerRefSelect,
        photoKey: true,
        officer: { select: monitoringOfficerSelect },
        distributor: { select: monitoringDistributorSelect },
      },
    }),
    prisma.appUsageSession.groupBy({ by: ['farmerId'], where: { farmerId: { in: ids } }, _max: { endedAt: true } }),
  ]);
  const ref = await farmerRefs(farmers);
  const byId = new Map(farmers.map((f) => [f.id, f]));
  const lastOf = new Map(last.map((l) => [l.farmerId, l._max.endedAt]));
  return rows.map((r) => {
    const f = byId.get(r.farmer_id)!;
    return {
      rank: r.rank,
      farmer: { ...ref(f), photoKey: f.photoKey },
      officer: monitoringOfficer(f.officer),
      distributor: monitoringDistributor(f.distributor),
      visits: r.visits,
      totalTimeSec: r.total_sec,
      avgTimeSec: r.visits ? Math.round(r.total_sec / r.visits) : 0,
      lastActiveAt: lastOf.get(r.farmer_id) ?? null,
    };
  });
}

async function totals(farmerId: string, bounds: { gte: Date | null; lt: Date | null }) {
  const a = await prisma.appUsageSession.aggregate({
    where: {
      farmerId,
      counted: true,
      ...(bounds.gte || bounds.lt
        ? { startedAt: { ...(bounds.gte ? { gte: bounds.gte } : {}), ...(bounds.lt ? { lt: bounds.lt } : {}) } }
        : {}),
    },
    _count: { _all: true },
    _sum: { countedSec: true },
  });
  const visits = a._count._all;
  const totalTimeSec = a._sum.countedSec ?? 0;
  return { visits, totalTimeSec, avgTimeSec: visits ? Math.round(totalTimeSec / visits) : 0 };
}

export const rankingService = {
  async list(access: AccessContext, q: RankingQuery) {
    const { rows, total } = await ranked(access, 'farmer_ranking:list', q, { skip: (q.page - 1) * q.limit, take: q.limit });
    return paginated(await rankingRows(rows), total, q.page, q.limit);
  },

  async export(access: AccessContext, q: RankingExportQuery, res: Response) {
    const { rows, total } = await ranked(access, 'farmer_ranking:export', q);
    assertFieldExportSize(total);
    const out = await rankingRows(rows);
    await sendExport(
      res,
      q.format,
      'farmer-ranking',
      [
        'Rank',
        'Farmer ID',
        'Name',
        'Mobile',
        'Village',
        'Taluka',
        'District',
        'Officer',
        'Distributor',
        'Visits',
        'Total time (h m)',
        'Average per visit (m s)',
        'Last active (IST)',
      ],
      out.map((r) => {
        const [village = '', taluka = '', district = ''] = r.farmer.villagePath.split(', ');
        return [
          r.rank,
          r.farmer.code,
          r.farmer.name,
          r.farmer.mobile,
          village,
          taluka,
          district,
          r.officer ? `${r.officer.name} (${r.officer.code})` : '',
          r.distributor ? `${r.distributor.businessName} (${r.distributor.code})` : '',
          r.visits,
          hm(r.totalTimeSec),
          ms(r.avgTimeSec),
          istDateTime(r.lastActiveAt),
        ];
      }),
    );
  },

  /** GET /farmers/:id/usage: farmers:view (+OWN) and farmer_ranking:list (+OWN); any farmer status, deleted → 404. */
  async farmerUsage(access: AccessContext, farmerId: string) {
    const f = await findLive(farmerId);
    assertOwnership(access, 'farmers:view', f.createdById);
    assertOwnership(access, 'farmer_ranking:list', f.createdById);
    const [all, last30, span, rules, sessions, contacts] = await Promise.all([
      totals(farmerId, { gte: null, lt: null }),
      totals(farmerId, periodBounds('last30')),
      prisma.appUsageSession.aggregate({ where: { farmerId }, _min: { startedAt: true }, _max: { endedAt: true } }),
      rankingRules(),
      prisma.appUsageSession.findMany({
        where: { farmerId },
        orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        take: RECENT,
        select: { id: true, startedAt: true, endedAt: true, foregroundSec: true, counted: true, countedSec: true },
      }),
      prisma.distributorContactLog.findMany({
        where: { farmerId },
        orderBy: [{ at: 'desc' }, { id: 'asc' }],
        take: RECENT,
        select: { id: true, at: true, action: true, distributor: { select: { id: true, code: true, businessName: true } } },
      }),
    ]);
    return {
      allTime: { ...all, firstSessionAt: span._min.startedAt, lastActiveAt: span._max.endedAt },
      last30Days: last30,
      rules,
      sessions,
      contacts,
    };
  },
};
