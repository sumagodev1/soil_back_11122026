import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import { addDays, istDayField, istStart, nameIn } from '../field-work/field.shared';
import { istDayOf, notAssigned } from '../field-work/visits.shared';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';

/**
 * Officer App O7.1–O7.2 (step 18b): the officer's live distributors (officer_id = me) with activity counts. Counts only:
 * never farmer mobiles, prices, amounts, invoices, payments or photos. The distributor mobile is returned in full (Call).
 */
const RANGE_MESSAGE = 'End date cannot be earlier than start date.';
const page = { page: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) };
export const myDistributorsQuery = z
  .object({ from: istDayField.optional(), to: istDayField.optional(), search: z.string().trim().max(100).optional(), ...page })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: RANGE_MESSAGE, path: ['to'] });
export type MyDistributorsQuery = z.infer<typeof myDistributorsQuery>;
export const ACTIVITY_TYPES = ['TASK', 'FARM_VISIT', 'SALE'] as const;
export const activityQuery = z
  .object({
    from: istDayField.optional(),
    to: istDayField.optional(),
    type: z.enum(ACTIVITY_TYPES, `Use one of ${ACTIVITY_TYPES.join(', ')}`).optional(),
    lang: z.string().trim().max(10).default('en'),
    ...page,
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { message: RANGE_MESSAGE, path: ['to'] });
export type ActivityQuery = z.infer<typeof activityQuery>;

/** Default period from the officer.distributorActivityPeriod setting (IST dates, inclusive). */
export async function defaultPeriod(now = new Date()) {
  const today = todayIst(now);
  const mode = await getSetting<string>('officer.distributorActivityPeriod');
  const monthStart = `${today.slice(0, 7)}-01`;
  if (mode === 'last_30_days') return { from: addDays(today, -29), to: today };
  if (mode === 'last_month') {
    const lastEnd = addDays(monthStart, -1);
    return { from: `${lastEnd.slice(0, 7)}-01`, to: lastEnd };
  }
  return { from: monthStart, to: today };
}

type Period = { from: string; to: string };
const window = (p: Period) => ({ gte: istStart(p.from), lt: istStart(addDays(p.to, 1)) });

/** {division, block (taluka), village} names above each distributor's village. */
async function areasOf(villageIds: string[]) {
  const ids = [...new Set(villageIds)];
  const out = new Map<string, { division: string | null; block: string | null; village: string | null }>();
  if (!ids.length) return out;
  const rows = await prisma.$queryRaw<{ start: string; name: string; level: string }[]>`
    WITH RECURSIVE up AS (
      SELECT id AS start, id, parent_id, name, level FROM sct_locations WHERE id = ANY(${ids}::uuid[])
      UNION ALL
      SELECT up.start, l.id, l.parent_id, l.name, l.level FROM sct_locations l JOIN up ON l.id = up.parent_id
    )
    SELECT start::text AS start, name, level::text AS level FROM up`;
  for (const id of ids) out.set(id, { division: null, block: null, village: null });
  for (const r of rows) {
    const a = out.get(r.start)!;
    if (r.level === 'DIVISION') a.division = r.name;
    else if (r.level === 'TALUKA') a.block = r.name;
    else if (r.level === 'VILLAGE') a.village = r.name;
  }
  return out;
}

async function periodCounts(ids: string[], p: Period) {
  if (!ids.length) return new Map<string, { totalVisits: number; completedTasks: number; salesCount: number }>();
  const w = window(p);
  const [visits, tasks, sales] = await Promise.all([
    prisma.distributorFarmVisit.groupBy({
      by: ['distributorId'],
      where: { distributorId: { in: ids }, visitedAt: w },
      _count: { _all: true },
    }),
    prisma.distributorTask.groupBy({
      by: ['distributorId'],
      where: { distributorId: { in: ids }, status: { in: ['COMPLETED', 'COMPLETED_LATE'] }, completedAt: w },
      _count: { _all: true },
    }),
    prisma.farmerSale.groupBy({ by: ['distributorId'], where: { distributorId: { in: ids }, confirmedAt: w }, _count: { _all: true } }),
  ]);
  const of = (rows: { distributorId: string; _count: { _all: number } }[]) => new Map(rows.map((r) => [r.distributorId, r._count._all]));
  const [v, t, s] = [of(visits), of(tasks), of(sales)];
  return new Map(ids.map((id) => [id, { totalVisits: v.get(id) ?? 0, completedTasks: t.get(id) ?? 0, salesCount: s.get(id) ?? 0 }]));
}

const distributorSelect = {
  id: true,
  businessName: true,
  ownerName: true,
  mobile: true,
  villageId: true,
  tier: { select: { name: true } },
} satisfies Prisma.DistributorProfileSelect;

export const officerDistributorsService = {
  /** O7.1 */
  async list(officerId: string, q: MyDistributorsQuery) {
    const p =
      q.from && q.to
        ? { from: q.from, to: q.to }
        : { ...(await defaultPeriod()), ...(q.from ? { from: q.from } : {}), ...(q.to ? { to: q.to } : {}) };
    if (p.from > p.to) throw new ValidationError([{ field: 'query.to', message: RANGE_MESSAGE }]);
    const contains = (s: string) => ({ contains: s, mode: 'insensitive' as const });
    const where: Prisma.DistributorProfileWhereInput = {
      officerId,
      deletedAt: null,
      ...(q.search
        ? { OR: [{ businessName: contains(q.search) }, { ownerName: contains(q.search) }, { village: { name: contains(q.search) } }] }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.distributorProfile.findMany({
        where,
        select: distributorSelect,
        orderBy: [{ businessName: 'asc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.distributorProfile.count({ where }),
    ]);
    const [areas, counts] = await Promise.all([
      areasOf(rows.map((r) => r.villageId).filter((v): v is string => !!v)),
      periodCounts(
        rows.map((r) => r.id),
        p,
      ),
    ]);
    const items = rows.map((d) => ({
      distributorId: d.id,
      firmName: d.businessName,
      ownerName: d.ownerName,
      role: d.tier.name,
      area: (d.villageId && areas.get(d.villageId)) || { division: null, block: null, village: null },
      mobile: d.mobile,
      summary: counts.get(d.id)!,
    }));
    const out = paginated(items, total, q.page, q.limit);
    return { ...out, meta: { ...out.meta, from: p.from, to: p.to } };
  },

  /** O7.2: from / to required (422 body.from "Choose a date range."), not my distributor → 403 NOT_ASSIGNED. */
  async activity(officerId: string, distributorId: string, q: ActivityQuery) {
    const d = await prisma.distributorProfile.findUnique({
      where: { id: distributorId },
      select: { ...distributorSelect, officerId: true, deletedAt: true },
    });
    if (!d || d.deletedAt || d.officerId !== officerId) throw notAssigned();
    if (!q.from || !q.to) throw new ValidationError([{ field: 'body.from', message: 'Choose a date range.' }]);
    const p = { from: q.from, to: q.to };
    const w = window(p);
    const [areas, counts, pendingTasks, overdueTasks, farmerCount] = await Promise.all([
      areasOf(d.villageId ? [d.villageId] : []),
      periodCounts([d.id], p),
      prisma.distributorTask.count({ where: { distributorId, status: 'PENDING' } }),
      prisma.distributorTask.count({ where: { distributorId, status: 'OVERDUE' } }),
      prisma.farmerProfile.count({ where: { distributorId, deletedAt: null } }),
    ]);
    const type = q.type ?? null;
    const parts = [
      Prisma.sql`SELECT 'FARM_VISIT' AS kind, v.visited_at AS at, v.id::text AS id FROM sct_distributor_farm_visits v
                  WHERE v.distributor_id = ${distributorId}::uuid AND v.visited_at >= ${w.gte} AND v.visited_at < ${w.lt}`,
      Prisma.sql`SELECT 'TASK' AS kind, t.completed_at AS at, t.id::text AS id FROM sct_distributor_tasks t
                  WHERE t.distributor_id = ${distributorId}::uuid AND t.status IN ('COMPLETED', 'COMPLETED_LATE')
                    AND t.completed_at >= ${w.gte} AND t.completed_at < ${w.lt}`,
      Prisma.sql`SELECT 'SALE' AS kind, s.confirmed_at AS at, s.id::text AS id FROM sct_farmer_sales s
                  WHERE s.distributor_id = ${distributorId}::uuid AND s.confirmed_at >= ${w.gte} AND s.confirmed_at < ${w.lt}`,
    ];
    const union = Prisma.sql`(${Prisma.join(parts, ' UNION ALL ')}) x WHERE (${type}::text IS NULL OR x.kind = ${type}::text)`;
    const [rows, totals] = await Promise.all([
      prisma.$queryRaw<{ kind: (typeof ACTIVITY_TYPES)[number]; at: Date; id: string }[]>`
        SELECT kind, at, id FROM ${union} ORDER BY at DESC, id ASC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      prisma.$queryRaw<{ total: number }[]>`SELECT count(*)::int AS total FROM ${union}`,
    ]);
    const total = totals[0]?.total ?? 0;
    const idsOf = (k: string) => rows.filter((r) => r.kind === k).map((r) => r.id);
    const [visits, tasks, sales] = await Promise.all([
      prisma.distributorFarmVisit.findMany({
        where: { id: { in: idsOf('FARM_VISIT') } },
        select: {
          id: true,
          locationFlag: true,
          purpose: { select: { name: true, translations: true } },
          farmer: { select: { village: { select: { name: true } } } },
        },
      }),
      prisma.distributorTask.findMany({
        where: { id: { in: idsOf('TASK') } },
        select: { id: true, title: true, status: true, village: { select: { name: true } } },
      }),
      prisma.farmerSale.findMany({ where: { id: { in: idsOf('SALE') } }, select: { id: true, farmerVillage: { select: { name: true } } } }),
    ]);
    const vBy = new Map(visits.map((v) => [v.id, v]));
    const tBy = new Map(tasks.map((t) => [t.id, t]));
    const sBy = new Map(sales.map((s) => [s.id, s]));
    const activities = rows.map((r) => {
      const date = istDayOf(r.at);
      if (r.kind === 'FARM_VISIT') {
        const v = vBy.get(r.id)!;
        return { date, type: r.kind, title: nameIn(v.purpose, q.lang), village: v.farmer.village.name, status: v.locationFlag };
      }
      if (r.kind === 'TASK') {
        const t = tBy.get(r.id)!;
        return { date, type: r.kind, title: t.title, village: t.village?.name ?? null, status: t.status };
      }
      return { date, type: r.kind, title: 'Farmer sale invoice', village: sBy.get(r.id)!.farmerVillage.name, status: 'COMPLETED' };
    });
    const a = (d.villageId && areas.get(d.villageId)) || null;
    return {
      distributor: {
        id: d.id,
        firmName: d.businessName,
        ownerName: d.ownerName,
        role: d.tier.name,
        area: a?.village ?? null,
        mobile: d.mobile,
      },
      summary: { ...counts.get(d.id)!, pendingTasks, overdueTasks, farmerCount },
      activities,
      meta: paginated([], total, q.page, q.limit).meta,
    };
  },
};
