import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { ValidationError } from '../../shared/errors/AppError';
import { newSince } from '../farmers/farmers.shared';
import { reasonsSql } from '../farmers/farmers.management';
import { addDays, daysBetween, istStart, RANGE_MESSAGE } from '../field-work/field.shared';
import { packPricing, pricingTiers, productPricingComplete } from '../products/products.pricing';
import { selfAndAncestors, selfAndDescendants, todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import type { DistributorDashboardQuery, FarmerDashboardQuery, OfficerDashboardQuery } from './dashboard.sct.validator';

/**
 * SCT dashboard (build step 20: Admin Panel §5, DA01, A01). Three read-only views; every widget needs `dashboard:view`
 * (route) AND the list permission(s) of its section (DASHBOARD_WIDGETS, same table as the frontend); without them the
 * widget is null and nothing of its section is queried. OWN scope follows each section's list endpoint. Deleted
 * profiles are excluded; transactions (orders, sales, bills, payments) are counted whatever became of their parties.
 * A few aggregate queries per widget, the widgets of a view in parallel.
 */
export const DASHBOARD_WIDGETS = {
  farmers: {
    farmers: ['farmers:list'],
    registrations: ['farmers:list'],
    unassigned: ['farmers:list'],
    byDistrict: ['farmers:list'],
    'network.activeOfficers': ['officers:list'],
    'network.activeDistributors': ['distributors:list'],
    pendingContent: ['edu_farmer:list'],
    schedule: ['schedule_monitoring:list'],
    lateRegistrations: ['schedule_alerts:list'],
    tickets: ['support_tickets:list'],
    visitRequests: ['farm_visits:list'],
    cropResults: ['crop_results:list'],
    dealerEnquiries: ['dealer_enquiries:list'],
    topFarmers: ['farmer_ranking:list'],
  },
  distributors: {
    network: ['distributors:list'],
    verification: ['distributors:list'],
    farmersLinked: ['distributors:list', 'farmers:list'],
    products: ['products:list'],
    orders: ['orders:list'],
    farmerSales: ['invoices:list'],
    invoices: ['invoices:list'],
    payments: ['payments:list'],
    tasks: ['distributor_tasks:list'],
    farmVisits: ['farm_visits:list'],
    visitRequests: ['farm_visits:list'],
    learning: ['edu_distributor:list'],
    meetings: ['meetings:list'],
    queries: ['distributor_queries:list'],
    areaAlerts: ['area_alerts:list'],
    map: ['distributors:list'],
  },
  officers: {
    officers: ['officers:list'],
    tasksToday: ['officer_tasks:list'],
    taskReports: ['officer_task_reports:list'],
    visits: ['officer_visits:list'],
    criticalFarmers: ['critical_farmers:list'],
    distributors: ['officer_distributor_map:list'],
    weeklyReports: ['weekly_reports:list'],
    recognitions: ['recognitions:list'],
  },
} as const;

type View = keyof typeof DASHBOARD_WIDGETS;
type Widget<V extends View> = keyof (typeof DASHBOARD_WIDGETS)[V];

const sql = Prisma.sql;
const and = (parts: Prisma.Sql[]) => (parts.length ? Prisma.join(parts, ' AND ') : sql`TRUE`);
const rows = <T>(q: Prisma.Sql) => prisma.$queryRaw<T[]>(q);
async function one<T>(q: Prisma.Sql): Promise<T> {
  return (await prisma.$queryRaw<T[]>(q))[0]!;
}
/** Rupees with 2 decimals. */
export const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
/** a ÷ b × 100 with 1 decimal (null when b is 0). */
export const percent = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);

/** The caller's user id when `key` is OWN for them (the section's own filter), else null. */
export const ownOf = (access: AccessContext, key: string) => (access.scopeOf(key) === 'OWN' ? access.userId : null);

function gate<V extends View, T>(access: AccessContext, view: V, widget: Widget<V>, fn: () => Promise<T>): Promise<T | null> {
  const keys = DASHBOARD_WIDGETS[view][widget] as readonly string[];
  return access.canAll([...keys]) ? fn() : Promise.resolve(null);
}

// ── Period ──────────────────────────────────────────────────────────────────
interface Period {
  from: string;
  to: string;
  today: string;
  /** [fromTs, toTs) instants. */
  fromTs: Date;
  toTs: Date;
  todayTs: Date;
  tomorrowTs: Date;
}

/** Monday of the IST week of `day`. */
export function mondayOf(day: string) {
  const dow = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((dow + 6) % 7));
}

function periodOf(q: { from?: string; to?: string }, defaultFrom: string, today: string): Period {
  const from = q.from ?? defaultFrom;
  const to = q.to ?? today;
  if (to < from) throw new ValidationError([{ field: 'query.to', message: RANGE_MESSAGE }]);
  if (daysBetween(from, to) + 1 > 366) throw new ValidationError([{ field: 'query.to', message: 'Choose a period of at most 12 months.' }]);
  return {
    from,
    to,
    today,
    fromTs: istStart(from),
    toTs: istStart(addDays(to, 1)),
    todayTs: istStart(today),
    tomorrowTs: istStart(addDays(today, 1)),
  };
}
const publicPeriod = (p: Period) => ({ from: p.from, to: p.to, today: p.today });

async function checkLocation(locationId?: string) {
  if (!locationId) return;
  const l = await prisma.location.findFirst({ where: { id: locationId, deletedAt: null }, select: { id: true } });
  if (!l) throw new ValidationError([{ field: 'query.locationId', message: 'Choose a location.' }]);
}

/** Location ids a Distributor area may hold to match `locationId` (the area is it, lies under it or contains it). */
export async function overlapIds(locationId: string) {
  const [down, up] = await Promise.all([selfAndDescendants(locationId), selfAndAncestors(locationId)]);
  return [...new Set([...down, ...up])];
}

// ── Scope fragments ─────────────────────────────────────────────────────────
/** Live farmers (alias f), OWN, village under the location. */
function farmerCond(own: string | null, villages: string[] | null, alias = 'f') {
  const a = Prisma.raw(alias);
  const c = [sql`${a}.deleted_at IS NULL`];
  if (own) c.push(sql`${a}.created_by = ${own}::uuid`);
  if (villages) c.push(sql`${a}.village_id = ANY(${villages}::uuid[])`);
  return and(c);
}

interface DistFilter {
  tierId: string | null;
  areas: string[] | null;
}
/** Distributor (alias) filtered by tier / overlapping area; `live` adds deleted_at IS NULL; `own` its creator. */
function distCond(alias: string, own: string | null, f: DistFilter, opts: { live?: boolean; tier?: boolean } = {}) {
  const a = Prisma.raw(alias);
  const c: Prisma.Sql[] = [];
  if (opts.live !== false) c.push(sql`${a}.deleted_at IS NULL`);
  if (own) c.push(sql`${a}.created_by = ${own}::uuid`);
  if (f.tierId && opts.tier !== false) c.push(sql`${a}.tier_id = ${f.tierId}::uuid`);
  if (f.areas)
    c.push(
      sql`EXISTS (SELECT 1 FROM sct_distributor_areas da WHERE da.distributor_id = ${a}.id AND da.location_id = ANY(${f.areas}::uuid[]))`,
    );
  return and(c);
}
/** Tier / area filter only (no deleted / own), for transactions. */
const distFilterOnly = (alias: string, f: DistFilter, tier = true) => distCond(alias, null, f, { live: false, tier });

const inRange = (col: Prisma.Sql, p: Period) => sql`${col} >= ${p.fromTs} AND ${col} < ${p.toTs}`;
const dayInRange = (col: Prisma.Sql, p: Period) => sql`${col} BETWEEN ${p.from}::date AND ${p.to}::date`;

// ── Farmers view ────────────────────────────────────────────────────────────
function monthsBetween(from: string, to: string) {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const end = to.slice(0, 7);
  for (;;) {
    const label = `${y}-${String(m).padStart(2, '0')}`;
    out.push(label);
    if (label >= end || out.length > 240) break;
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

async function farmerWidgets(access: AccessContext, p: Period, villages: string[] | null) {
  const F = (key: string) => farmerCond(ownOf(access, key), villages);

  const farmers = gate(access, 'farmers', 'farmers', async () => {
    const [since, days] = await Promise.all([newSince(), getSetting<number>('farmer.newBadgeDays')]);
    const r = await one<{ total: number; active: number; new_in_period: number; new_badge: number }>(sql`
      SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE f.status = 'ACTIVE')::int AS active,
             COUNT(*) FILTER (WHERE ${inRange(sql`f.created_at`, p)})::int AS new_in_period,
             ${since ? sql`COUNT(*) FILTER (WHERE f.created_at >= ${since})::int` : sql`0`} AS new_badge
        FROM sct_farmer_profiles f WHERE ${F('farmers:list')}`);
    return {
      total: r.total,
      active: r.active,
      inactive: r.total - r.active,
      newInPeriod: r.new_in_period,
      newBadge: r.new_badge,
      newBadgeDays: days,
    };
  });

  const registrations = gate(access, 'farmers', 'registrations', async () => {
    const bucket: 'day' | 'month' = daysBetween(p.from, p.to) + 1 <= 62 ? 'day' : 'month';
    const fmt = bucket === 'day' ? 'YYYY-MM-DD' : 'YYYY-MM';
    const found = await rows<{ label: string; n: number }>(sql`
      SELECT to_char(f.created_at AT TIME ZONE 'Asia/Kolkata', ${fmt}) AS label, COUNT(*)::int AS n
        FROM sct_farmer_profiles f WHERE ${F('farmers:list')} AND ${inRange(sql`f.created_at`, p)} GROUP BY 1`);
    const by = new Map(found.map((r) => [r.label, r.n]));
    const labels: string[] = [];
    if (bucket === 'day') for (let d = p.from; d <= p.to; d = addDays(d, 1)) labels.push(d);
    else labels.push(...monthsBetween(p.from, p.to));
    return { bucket, points: labels.map((label) => ({ label, count: by.get(label) ?? 0 })) };
  });

  const unassigned = gate(access, 'farmers', 'unassigned', async () => {
    const r = await one<{ total: number; no_officer: number; no_distributor: number }>(sql`
      ${reasonsSql(F('farmers:list'))}
      SELECT COUNT(*) FILTER (WHERE r1 OR r2 OR r3 OR r4 OR r5 OR r6)::int AS total,
             COUNT(*) FILTER (WHERE r1 OR r2 OR r3)::int AS no_officer,
             COUNT(*) FILTER (WHERE r4 OR r5 OR r6)::int AS no_distributor
        FROM flagged`);
    return { total: r.total, noOfficer: r.no_officer, noDistributor: r.no_distributor };
  });

  const byDistrict = gate(access, 'farmers', 'byDistrict', async () => {
    const list = await rows<{ id: string | null; name: string | null; n: number }>(sql`
      WITH RECURSIVE fv AS (
        SELECT f.village_id, COUNT(*)::int AS n FROM sct_farmer_profiles f WHERE ${F('farmers:list')} GROUP BY f.village_id
      ),
      up AS (
        SELECT fv.village_id AS start, l.id, l.parent_id, l.level, l.name FROM fv JOIN sct_locations l ON l.id = fv.village_id
        UNION ALL
        SELECT up.start, l.id, l.parent_id, l.level, l.name FROM sct_locations l JOIN up ON l.id = up.parent_id
         WHERE up.level <> 'DISTRICT'
      )
      SELECT d.id::text AS id, d.name, SUM(fv.n)::int AS n
        FROM fv LEFT JOIN up d ON d.start = fv.village_id AND d.level = 'DISTRICT'
       GROUP BY d.id, d.name
       ORDER BY n DESC, d.name NULLS LAST, d.id`);
    const top = list.slice(0, 10).map((r) => ({ district: r.id ? { id: r.id, name: r.name! } : null, count: r.n }));
    return { top, others: list.slice(10).reduce((s, r) => s + r.n, 0) };
  });

  const activeOfficers = gate(access, 'farmers', 'network.activeOfficers', async () => {
    const own = ownOf(access, 'officers:list');
    const r = await one<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM sct_officer_profiles o
       WHERE o.deleted_at IS NULL AND o.status = 'ACTIVE' ${own ? sql`AND o.created_by = ${own}::uuid` : sql``}`);
    return r.n;
  });
  const activeDistributors = gate(access, 'farmers', 'network.activeDistributors', async () => {
    const own = ownOf(access, 'distributors:list');
    const r = await one<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM sct_distributor_profiles d
       WHERE d.deleted_at IS NULL AND d.account_status = 'ACTIVE' ${own ? sql`AND d.created_by = ${own}::uuid` : sql``}`);
    return r.n;
  });

  const pendingContent = gate(access, 'farmers', 'pendingContent', async () => {
    const r = await one<{ items: number; farmers: number }>(sql`
      WITH items AS (
        SELECT i.id, COALESCE(i.required_version, 1) AS rv FROM sct_content_items i
         WHERE i.kind IN ('FARMER_VIDEO', 'FARMER_ARTICLE') AND i.is_live AND i.live_snapshot IS NOT NULL
           AND COALESCE((i.live_snapshot->>'isMandatory')::boolean, false)
      ),
      fa AS (
        SELECT f.user_id FROM sct_farmer_profiles f JOIN users u ON u.id = f.user_id
         WHERE ${F('edu_farmer:list')} AND f.status = 'ACTIVE' AND f.login_enabled AND u.is_active AND u.deleted_at IS NULL
      )
      SELECT (SELECT COUNT(*)::int FROM items) AS items,
             (SELECT COUNT(*)::int FROM fa WHERE EXISTS (
                SELECT 1 FROM items i WHERE NOT EXISTS (
                  SELECT 1 FROM sct_content_progress cp
                   WHERE cp.content_id = i.id AND cp.user_id = fa.user_id AND cp.version >= i.rv
                     AND (cp.completed_at IS NOT NULL OR cp.status IN ('COMPLETED', 'READ'))))) AS farmers`);
    return { farmers: r.farmers, items: r.items };
  });

  const schedule = gate(access, 'farmers', 'schedule', async () => {
    const due = dayInRange(sql`a.due_date`, p);
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE ${due})::int AS due,
             COUNT(*) FILTER (WHERE ${due} AND a.status = 'COMPLETED')::int AS completed,
             COUNT(*) FILTER (WHERE ${due} AND a.status = 'COMPLETED' AND a.completed_late)::int AS completed_late,
             COUNT(*) FILTER (WHERE ${due} AND (a.status = 'MISSED' OR (a.status = 'PENDING' AND a.window_end_date < ${p.today}::date)))::int AS missed,
             COUNT(*) FILTER (WHERE ${due} AND a.status = 'PENDING' AND a.window_end_date >= ${p.today}::date)::int AS upcoming,
             COUNT(*) FILTER (WHERE a.status = 'PENDING' AND a.due_date <= ${p.today}::date AND a.window_end_date >= ${p.today}::date)::int AS due_today,
             COUNT(*) FILTER (WHERE a.status = 'COMPLETED' AND a.completed_at >= ${p.todayTs} AND a.completed_at < ${p.tomorrowTs})::int AS completed_today,
             COUNT(*) FILTER (WHERE a.status = 'MISSED' AND a.missed_on = ${p.today}::date)::int AS missed_today
        FROM sct_plantation_activities a
        JOIN sct_farmer_profiles f ON f.id = a.farmer_id
        JOIN sct_plantations pl ON pl.id = a.plantation_id
       WHERE a.superseded_at IS NULL AND pl.deleted_at IS NULL AND ${F('schedule_monitoring:list')}`);
    return {
      dueInPeriod: r.due!,
      completed: r.completed!,
      completedLate: r.completed_late!,
      missed: r.missed!,
      upcoming: r.upcoming!,
      compliancePercent: percent(r.completed!, r.completed! + r.missed!),
      dueToday: r.due_today!,
      completedToday: r.completed_today!,
      missedToday: r.missed_today!,
    };
  });

  const lateRegistrations = gate(access, 'farmers', 'lateRegistrations', async () => {
    const r = await one<{ open: number; in_period: number }>(sql`
      SELECT COUNT(*) FILTER (WHERE sa.status <> 'CLOSED')::int AS open,
             COUNT(*) FILTER (WHERE ${inRange(sql`sa.created_at`, p)})::int AS in_period
        FROM sct_schedule_alerts sa JOIN sct_farmer_profiles f ON f.id = sa.farmer_id
       WHERE sa.type = 'LATE_REGISTRATION' AND ${F('schedule_alerts:list')}`);
    return { open: r.open, inPeriod: r.in_period };
  });

  const tickets = gate(access, 'farmers', 'tickets', async () => {
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE t.status = 'OPEN')::int AS open,
             COUNT(*) FILTER (WHERE t.status = 'IN_PROGRESS')::int AS in_progress,
             COUNT(*) FILTER (WHERE t.status IN ('OPEN', 'IN_PROGRESS') AND t.assignee_id IS NULL)::int AS unassigned,
             COUNT(*) FILTER (WHERE t.is_repeated AND t.request_type = 'COMPLAINT' AND t.status <> 'CLOSED')::int AS repeated_open,
             COUNT(*) FILTER (WHERE ${inRange(sql`t.created_at`, p)})::int AS created,
             COUNT(*) FILTER (WHERE t.resolved_at IS NOT NULL AND ${inRange(sql`t.resolved_at`, p)})::int AS resolved
        FROM sct_support_tickets t JOIN sct_farmer_profiles f ON f.id = t.farmer_id
       WHERE ${F('support_tickets:list')}`);
    return {
      open: r.open!,
      inProgress: r.in_progress!,
      unassigned: r.unassigned!,
      repeatedOpen: r.repeated_open!,
      createdInPeriod: r.created!,
      resolvedInPeriod: r.resolved!,
    };
  });

  const visitRequests = gate(access, 'farmers', 'visitRequests', async () => {
    const own = ownOf(access, 'farm_visits:list');
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE r.status = 'SCHEDULED')::int AS scheduled,
             COUNT(*) FILTER (WHERE r.status = 'VISIT_DONE' AND ${dayInRange(sql`r.visit_date`, p)})::int AS done,
             COUNT(*) FILTER (WHERE r.status = 'NOT_COMPLETED' AND ${dayInRange(sql`r.visit_date`, p)})::int AS not_completed
        FROM sct_farm_visit_requests r
        JOIN sct_farmer_profiles f ON f.id = r.farmer_id
        JOIN sct_distributor_profiles d ON d.id = r.distributor_id
       WHERE ${farmerCond(null, villages)} ${own ? sql`AND d.created_by = ${own}::uuid` : sql``}`);
    return { scheduled: r.scheduled!, doneInPeriod: r.done!, notCompletedInPeriod: r.not_completed! };
  });

  const cropResults = gate(access, 'farmers', 'cropResults', async () => {
    const r = await one<{ n: number; farmers: number }>(sql`
      SELECT COUNT(*)::int AS n, COUNT(DISTINCT c.farmer_id)::int AS farmers
        FROM sct_crop_results c JOIN sct_farmer_profiles f ON f.id = c.farmer_id
       WHERE ${F('crop_results:list')} AND ${inRange(sql`c.submitted_at`, p)}`);
    return { inPeriod: r.n, farmers: r.farmers };
  });

  const dealerEnquiries = gate(access, 'farmers', 'dealerEnquiries', async () => {
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE e.status = 'NEW')::int AS new,
             COUNT(*) FILTER (WHERE e.status IN ('NEW', 'UNDER_REVIEW', 'CONTACTED'))::int AS active,
             COUNT(*) FILTER (WHERE ${inRange(sql`e.submitted_at`, p)})::int AS in_period
        FROM sct_dealer_enquiries e JOIN sct_farmer_profiles f ON f.id = e.farmer_id
       WHERE ${F('dealer_enquiries:list')}`);
    return { new: r.new!, active: r.active!, inPeriod: r.in_period! };
  });

  const topFarmers = gate(access, 'farmers', 'topFarmers', async () => {
    const list = await rows<{ id: string; code: string; name: string; visits: number; total_sec: number; rank: number }>(sql`
      WITH a AS (
        SELECT s.farmer_id, COUNT(*)::int AS visits, COALESCE(SUM(s.counted_sec), 0)::int AS total_sec
          FROM sct_app_usage_sessions s
         WHERE s.counted AND ${inRange(sql`s.started_at`, p)}
         GROUP BY s.farmer_id
      ),
      r AS (
        SELECT f.id::text AS id, f.code, concat_ws(' ', f.first_name, f.last_name) AS name, a.visits, a.total_sec,
               (RANK() OVER (ORDER BY a.visits DESC))::int AS rank
          FROM a JOIN sct_farmer_profiles f ON f.id = a.farmer_id
         WHERE a.visits > 0 AND f.status = 'ACTIVE' AND ${F('farmer_ranking:list')}
      )
      SELECT * FROM r ORDER BY rank, total_sec DESC, lower(name), code LIMIT 5`);
    return list.map((r) => ({
      rank: r.rank,
      farmer: { id: r.id, code: r.code, name: r.name },
      visits: r.visits,
      totalTimeSec: r.total_sec,
    }));
  });

  const [f1, f2, f3, f4, o, d, f5, f6, f7, f8, f9, f10, f11, f12] = await Promise.all([
    farmers,
    registrations,
    unassigned,
    byDistrict,
    activeOfficers,
    activeDistributors,
    pendingContent,
    schedule,
    lateRegistrations,
    tickets,
    visitRequests,
    cropResults,
    dealerEnquiries,
    topFarmers,
  ]);
  return {
    farmers: f1,
    registrations: f2,
    unassigned: f3,
    byDistrict: f4,
    network: { activeOfficers: o, activeDistributors: d },
    pendingContent: f5,
    schedule: f6,
    lateRegistrations: f7,
    tickets: f8,
    visitRequests: f9,
    cropResults: f10,
    dealerEnquiries: f11,
    topFarmers: f12,
  };
}

// ── Distributors view ───────────────────────────────────────────────────────
const ORDER_STATUSES = ['SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED'] as const;
const AREA_RESULTS = ['WITHIN_AREA', 'OUTSIDE_AREA', 'AREA_NOT_VERIFIED'] as const;
const ALERT_TYPES = ['OUTSIDE_AREA', 'AREA_NOT_VERIFIED', 'CROSS_AREA'] as const;

/** The 6 IST months (YYYY-MM) ending with the month of `day`, oldest first. */
export function sixMonths(day: string) {
  let y = Number(day.slice(0, 4));
  let m = Number(day.slice(5, 7));
  const out: string[] = [];
  for (let i = 0; i < 6; i++) {
    out.unshift(`${y}-${String(m).padStart(2, '0')}`);
    m--;
    if (m === 0) {
      m = 12;
      y--;
    }
  }
  return out;
}
const nextMonth = (ym: string) => {
  const y = Number(ym.slice(0, 4));
  const m = Number(ym.slice(5, 7));
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
};

async function distributorWidgets(access: AccessContext, p: Period, f: DistFilter) {
  const D = (key: string, alias = 'd') => distCond(alias, ownOf(access, key), f);
  const now = new Date();

  const counts = (alias: string) => sql`
    COUNT(${Prisma.raw(alias)}.id)::int AS total,
    COUNT(${Prisma.raw(alias)}.id) FILTER (WHERE ${Prisma.raw(alias)}.account_status = 'ACTIVE')::int AS active,
    COUNT(${Prisma.raw(alias)}.id) FILTER (WHERE ${Prisma.raw(alias)}.account_status = 'PENDING_ACTIVATION')::int AS pending,
    COUNT(${Prisma.raw(alias)}.id) FILTER (WHERE ${Prisma.raw(alias)}.account_status = 'SUSPENDED')::int AS suspended,
    COUNT(${Prisma.raw(alias)}.id) FILTER (WHERE ${Prisma.raw(alias)}.account_status = 'DEACTIVATED')::int AS deactivated`;
  type Counts = { total: number; active: number; pending: number; suspended: number; deactivated: number };
  const statusCounts = (r: Counts) => ({
    total: r.total,
    active: r.active,
    pendingActivation: r.pending,
    suspended: r.suspended,
    deactivated: r.deactivated,
  });

  const network = gate(access, 'distributors', 'network', async () => {
    const list = await rows<Counts & { id: string; name: string; is_active: boolean }>(sql`
      SELECT t.id::text AS id, t.name, t.is_active, ${counts('d')}
        FROM sct_tiers t LEFT JOIN sct_distributor_profiles d ON d.tier_id = t.id AND ${D('distributors:list')}
       WHERE t.deleted_at IS NULL
       GROUP BY t.id ORDER BY t.sort_order, t.name, t.id`);
    const byTier = list.filter((r) => r.is_active || r.total > 0).map((r) => ({ tier: { id: r.id, name: r.name }, ...statusCounts(r) }));
    const totals = statusCounts(
      list.reduce(
        (s, r) => ({
          total: s.total + r.total,
          active: s.active + r.active,
          pending: s.pending + r.pending,
          suspended: s.suspended + r.suspended,
          deactivated: s.deactivated + r.deactivated,
        }),
        {
          total: 0,
          active: 0,
          pending: 0,
          suspended: 0,
          deactivated: 0,
        },
      ),
    );
    return { byTier, totals };
  });

  const verification = gate(access, 'distributors', 'verification', async () => {
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE d.verification_status = 'PENDING_VERIFICATION')::int AS pv,
             COUNT(*) FILTER (WHERE d.account_status = 'PENDING_ACTIVATION')::int AS pa,
             (SELECT COUNT(*)::int FROM sct_profile_change_requests c JOIN sct_distributor_profiles d ON d.id = c.distributor_id
               WHERE c.status = 'PENDING' AND ${D('distributors:list')}) AS cr
        FROM sct_distributor_profiles d WHERE ${D('distributors:list')}`);
    return { pendingVerification: r.pv!, pendingActivation: r.pa!, pendingChangeRequests: r.cr! };
  });

  const farmersLinked = gate(access, 'distributors', 'farmersLinked', async () => {
    const ownF = ownOf(access, 'farmers:list');
    const fc = farmerCond(ownF, null);
    const [list, without] = await Promise.all([
      rows<{ id: string; code: string; business_name: string; tier_id: string | null; tier_name: string | null; n: number }>(sql`
        SELECT d.id::text AS id, d.code, d.business_name, t.id::text AS tier_id, t.name AS tier_name, COUNT(*)::int AS n
          FROM sct_farmer_profiles f
          JOIN sct_distributor_profiles d ON d.id = f.distributor_id
          LEFT JOIN sct_tiers t ON t.id = d.tier_id
         WHERE ${fc} AND ${D('distributors:list')}
         GROUP BY d.id, t.id ORDER BY n DESC, d.code`),
      one<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM sct_farmer_profiles f WHERE ${fc} AND f.distributor_id IS NULL`),
    ]);
    return {
      totalFarmers: list.reduce((s, r) => s + r.n, 0),
      withoutDistributor: without.n,
      top: list.slice(0, 10).map((r) => ({
        distributor: {
          id: r.id,
          code: r.code,
          businessName: r.business_name,
          tier: r.tier_id ? { id: r.tier_id, name: r.tier_name! } : null,
        },
        farmers: r.n,
      })),
    };
  });

  const products = gate(access, 'distributors', 'products', async () => {
    const [list, tiers] = await Promise.all([
      prisma.product.findMany({ select: { id: true, isActive: true, packs: { select: { id: true, isActive: true } } } }),
      pricingTiers(),
    ]);
    const pricing = await packPricing(
      list.flatMap((r) => r.packs.map((k) => k.id)),
      tiers,
    );
    const active = list.filter((r) => r.isActive);
    return {
      active: active.length,
      inactive: list.length - active.length,
      pricingIncomplete: active.filter((r) => !productPricingComplete(r.packs, pricing)).length,
    };
  });

  const orders = gate(access, 'distributors', 'orders', async () => {
    const own = ownOf(access, 'orders:list');
    const scope = and([
      sql`o.status <> 'DRAFT'`,
      ...(own ? [sql`(b.created_by = ${own}::uuid OR s.created_by = ${own}::uuid)`] : []),
      ...(f.tierId ? [sql`o.buyer_tier_id = ${f.tierId}::uuid`] : []),
      distFilterOnly('b', f, false),
    ]);
    const statusCols = ORDER_STATUSES.map(
      (st) => sql`COUNT(*) FILTER (WHERE ${inRange(sql`o.submitted_at`, p)} AND o.status::text = ${st})::int AS ${Prisma.raw(`"${st}"`)}`,
    );
    const r = await one<Record<string, number | null>>(sql`
      SELECT COUNT(*) FILTER (WHERE ${inRange(sql`o.submitted_at`, p)})::int AS n,
             COALESCE(SUM(o.total_amount) FILTER (WHERE ${inRange(sql`o.submitted_at`, p)}), 0)::float8 AS value,
             ${Prisma.join(statusCols, ', ')},
             COUNT(*) FILTER (WHERE o.supplier_type = 'COMPANY' AND o.status = 'SUBMITTED')::int AS to_process
        FROM sct_orders o
        JOIN sct_distributor_profiles b ON b.id = o.buyer_id
        LEFT JOIN sct_distributor_profiles s ON s.id = o.supplier_id
       WHERE ${scope}`);
    return {
      count: r.n!,
      value: money(r.value),
      byStatus: Object.fromEntries(ORDER_STATUSES.map((st) => [st, r[st] ?? 0])) as Record<(typeof ORDER_STATUSES)[number], number>,
      toProcess: r.to_process!,
    };
  });

  const salesScope = (own: string | null) =>
    and([
      ...(own ? [sql`d.created_by = ${own}::uuid`] : []),
      ...(f.tierId ? [sql`s.seller_tier_id = ${f.tierId}::uuid`] : []),
      distFilterOnly('d', f, false),
    ]);

  const farmerSales = gate(access, 'distributors', 'farmerSales', async () => {
    const scope = salesScope(ownOf(access, 'invoices:list'));
    const months = sixMonths(p.to);
    const trendFrom = istStart(`${months[0]}-01`);
    const trendTo = istStart(`${nextMonth(months[5]!)}-01`);
    const [r, trend] = await Promise.all([
      one<Record<string, number>>(sql`
        SELECT COUNT(*)::int AS n, COALESCE(SUM(s.total_amount), 0)::float8 AS value,
               ${Prisma.join(
                 AREA_RESULTS.map((a) => sql`COUNT(*) FILTER (WHERE s.area_result::text = ${a})::int AS ${Prisma.raw(`"${a}"`)}`),
                 ', ',
               )}
          FROM sct_farmer_sales s JOIN sct_distributor_profiles d ON d.id = s.distributor_id
         WHERE ${scope} AND ${inRange(sql`s.confirmed_at`, p)}`),
      rows<{ month: string; n: number; value: number }>(sql`
        SELECT to_char(s.confirmed_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') AS month, COUNT(*)::int AS n,
               COALESCE(SUM(s.total_amount), 0)::float8 AS value
          FROM sct_farmer_sales s JOIN sct_distributor_profiles d ON d.id = s.distributor_id
         WHERE ${scope} AND s.confirmed_at >= ${trendFrom} AND s.confirmed_at < ${trendTo}
         GROUP BY 1`),
    ]);
    const byMonth = new Map(trend.map((t) => [t.month, t]));
    return {
      count: r.n!,
      value: money(r.value),
      byArea: Object.fromEntries(AREA_RESULTS.map((a) => [a, r[a] ?? 0])) as Record<(typeof AREA_RESULTS)[number], number>,
      trend: months.map((m) => ({ month: m, count: byMonth.get(m)?.n ?? 0, value: money(byMonth.get(m)?.value ?? 0) })),
    };
  });

  const invoices = gate(access, 'distributors', 'invoices', async () => {
    const own = ownOf(access, 'invoices:list');
    const c: Prisma.Sql[] = [inRange(sql`i.issued_at`, p)];
    if (own)
      c.push(
        sql`(CASE WHEN i.type = 'POI' THEN (sl.created_by = ${own}::uuid OR bu.created_by = ${own}::uuid) ELSE sl.created_by = ${own}::uuid END)`,
      );
    if (f.tierId)
      c.push(sql`(CASE WHEN i.type = 'POI' THEN o.buyer_tier_id = ${f.tierId}::uuid ELSE fs.seller_tier_id = ${f.tierId}::uuid END)`);
    if (f.areas)
      c.push(sql`EXISTS (SELECT 1 FROM sct_distributor_areas da WHERE da.distributor_id = (CASE WHEN i.type = 'POI' THEN i.buyer_id ELSE i.seller_id END)
                          AND da.location_id = ANY(${f.areas}::uuid[]))`);
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE i.type = 'POI' AND i.state = 'ACTIVE')::int AS poi_n,
             COALESCE(SUM(i.total_amount) FILTER (WHERE i.type = 'POI' AND i.state = 'ACTIVE'), 0)::float8 AS poi_v,
             COUNT(*) FILTER (WHERE i.type = 'FSI' AND i.state = 'ACTIVE')::int AS fsi_n,
             COALESCE(SUM(i.total_amount) FILTER (WHERE i.type = 'FSI' AND i.state = 'ACTIVE'), 0)::float8 AS fsi_v,
             COUNT(*) FILTER (WHERE i.state = 'CANCELLED')::int AS cancelled
        FROM sct_invoices i
        LEFT JOIN sct_distributor_profiles sl ON sl.id = i.seller_id
        LEFT JOIN sct_distributor_profiles bu ON bu.id = i.buyer_id
        LEFT JOIN sct_orders o ON o.id = i.order_id
        LEFT JOIN sct_farmer_sales fs ON fs.id = i.sale_id
       WHERE ${and(c)}`);
    return {
      poi: { count: r.poi_n!, value: money(r.poi_v) },
      fsi: { count: r.fsi_n!, value: money(r.fsi_v) },
      cancelled: r.cancelled!,
    };
  });

  const payments = gate(access, 'distributors', 'payments', async () => {
    const own = ownOf(access, 'payments:list');
    const c: Prisma.Sql[] = [];
    if (own) c.push(sql`(d.created_by = ${own}::uuid OR pd.created_by = ${own}::uuid)`);
    if (f.tierId) c.push(sql`(o.buyer_tier_id = ${f.tierId}::uuid OR fs.seller_tier_id = ${f.tierId}::uuid)`);
    if (f.areas) c.push(distFilterOnly('d', { tierId: null, areas: f.areas }));
    const from = sql`
      FROM sct_payments p
      JOIN sct_distributor_profiles d ON d.id = p.distributor_id
      LEFT JOIN sct_distributor_profiles pd ON pd.id = p.payee_distributor_id
      LEFT JOIN sct_orders o ON o.id = p.order_id
      LEFT JOIN sct_farmer_sales fs ON fs.id = p.sale_id`;
    const [modes, rev] = await Promise.all([
      rows<{ mode: string; n: number; amount: number }>(sql`
        SELECT CASE WHEN p.mode = 'CASH' THEN 'CASH' ELSE COALESCE(p.online_type::text, 'UPI') END AS mode,
               COUNT(*)::int AS n, COALESCE(SUM(p.amount), 0)::float8 AS amount
          ${from} WHERE ${and([...c, inRange(sql`p.recorded_at`, p)])} GROUP BY 1`),
      one<{ n: number; amount: number }>(sql`
        SELECT COUNT(*)::int AS n, COALESCE(SUM(r.amount), 0)::float8 AS amount
          ${from} JOIN sct_payment_reversals r ON r.payment_id = p.id
         WHERE ${and([...c, inRange(sql`r.reversed_at`, p)])}`),
    ]);
    const by = new Map(modes.map((m) => [m.mode, m]));
    const count = modes.reduce((s, m) => s + m.n, 0);
    const amount = money(modes.reduce((s, m) => s + Number(m.amount), 0));
    return {
      count,
      amount,
      byMode: (['CASH', 'UPI', 'CARD'] as const).map((mode) => {
        const m = by.get(mode);
        const a = money(m?.amount ?? 0);
        return { mode, count: m?.n ?? 0, amount: a, percent: percent(a, amount) ?? 0 };
      }),
      reversed: { count: rev.n, amount: money(rev.amount) },
    };
  });

  const tasks = gate(access, 'distributors', 'tasks', async () => {
    const own = ownOf(access, 'distributor_tasks:list');
    const scope = and([...(own ? [sql`b.created_by_id = ${own}::uuid`] : []), distFilterOnly('d', f)]);
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE ${inRange(sql`t.due_at`, p)} AND t.status = 'PENDING')::int AS pending,
             COUNT(*) FILTER (WHERE ${inRange(sql`t.due_at`, p)} AND t.status = 'OVERDUE')::int AS overdue,
             COUNT(*) FILTER (WHERE ${inRange(sql`t.due_at`, p)} AND t.status = 'COMPLETED')::int AS completed,
             COUNT(*) FILTER (WHERE ${inRange(sql`t.due_at`, p)} AND t.status = 'COMPLETED_LATE')::int AS completed_late,
             COUNT(*) FILTER (WHERE ${inRange(sql`t.due_at`, p)} AND t.status = 'CANCELLED')::int AS cancelled,
             COUNT(*) FILTER (WHERE t.status IN ('COMPLETED', 'COMPLETED_LATE') AND t.review_status = 'NOT_REVIEWED')::int AS to_review
        FROM sct_distributor_tasks t
        JOIN sct_distributor_task_batches b ON b.id = t.batch_id
        JOIN sct_distributor_profiles d ON d.id = t.distributor_id
       WHERE ${scope}`);
    return {
      pending: r.pending!,
      overdue: r.overdue!,
      completed: r.completed!,
      completedLate: r.completed_late!,
      cancelled: r.cancelled!,
      toReview: r.to_review!,
    };
  });

  const farmVisits = gate(access, 'distributors', 'farmVisits', async () => {
    const own = ownOf(access, 'farm_visits:list');
    const r = await one<{ n: number; mismatch: number }>(sql`
      SELECT COUNT(*)::int AS n, COUNT(*) FILTER (WHERE v.location_flag = 'LOCATION_MISMATCH')::int AS mismatch
        FROM sct_distributor_farm_visits v JOIN sct_distributor_profiles d ON d.id = v.distributor_id
       WHERE ${distCond('d', own, f, { live: false })} AND ${inRange(sql`v.visited_at`, p)}`);
    return { visits: r.n, locationMismatch: r.mismatch };
  });

  const visitRequests = gate(access, 'distributors', 'visitRequests', async () => {
    const own = ownOf(access, 'farm_visits:list');
    const dc = distCond('d', own, f, { live: false });
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE r.status = 'SCHEDULED')::int AS scheduled,
             COUNT(*) FILTER (WHERE r.status = 'NOT_COMPLETED' AND ${dayInRange(sql`r.visit_date`, p)})::int AS not_completed,
             (SELECT COUNT(*)::int FROM sct_senior_visit_requests sr JOIN sct_distributor_profiles d ON d.id = sr.requester_id
               WHERE sr.status = 'PENDING' AND ${dc}) AS senior
        FROM sct_farm_visit_requests r JOIN sct_distributor_profiles d ON d.id = r.distributor_id
       WHERE ${dc}`);
    return { scheduled: r.scheduled!, notCompletedInPeriod: r.not_completed!, seniorPending: r.senior! };
  });

  const learning = gate(access, 'distributors', 'learning', async () => {
    const own = ownOf(access, 'edu_distributor:list');
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE i.kind = 'DIST_VIDEO' AND cp.completed_at IS NOT NULL AND ${inRange(sql`cp.completed_at`, p)})::int AS videos,
             COUNT(*) FILTER (WHERE i.kind = 'DIST_ARTICLE' AND cp.completed_at IS NOT NULL AND ${inRange(sql`cp.completed_at`, p)})::int AS articles,
             COUNT(*) FILTER (WHERE cp.status = 'SUMMARY_NOTE_PENDING' AND cp.completed_at IS NULL AND i.is_live
                                AND cp.version >= COALESCE(i.required_version, 1))::int AS notes
        FROM sct_content_progress cp
        JOIN sct_content_items i ON i.id = cp.content_id AND i.kind IN ('DIST_VIDEO', 'DIST_ARTICLE')
        JOIN sct_distributor_profiles d ON d.user_id = cp.user_id AND d.deleted_at IS NULL
       ${own ? sql`WHERE d.created_by = ${own}::uuid` : sql``}`);
    return { videosCompleted: r.videos!, summaryNotesPending: r.notes!, articlesRead: r.articles! };
  });

  const meetings = gate(access, 'distributors', 'meetings', async () => {
    const own = ownOf(access, 'meetings:list');
    const scope = sql`m.app = 'DISTRIBUTOR' AND m.status = 'SCHEDULED' ${own ? sql`AND m.created_by_id = ${own}::uuid` : sql``}`;
    const [up, next, last] = await Promise.all([
      one<{ n: number }>(sql`SELECT COUNT(*)::int AS n FROM sct_meetings m WHERE ${scope} AND m.end_at > ${now}`),
      rows<{ id: string; title: string; start_at: Date }>(sql`
        SELECT m.id::text AS id, m.title, m.start_at FROM sct_meetings m WHERE ${scope} AND m.end_at > ${now}
         ORDER BY m.start_at, m.id LIMIT 3`),
      rows<{ id: string; title: string; start_at: Date; targeted: number; joined: number }>(sql`
        SELECT m.id::text AS id, m.title, m.start_at, m.target_count AS targeted,
               (SELECT COUNT(DISTINCT j.distributor_id)::int FROM sct_meeting_join_attempts j
                 WHERE j.meeting_id = m.id AND j.distributor_id IS NOT NULL) AS joined
          FROM sct_meetings m WHERE ${scope} AND m.end_at <= ${now}
         ORDER BY m.end_at DESC, m.id LIMIT 1`),
    ]);
    const l = last[0];
    return {
      upcoming: up.n,
      next: next.map((m) => ({ id: m.id, title: m.title, startAt: m.start_at })),
      last: l
        ? {
            id: l.id,
            title: l.title,
            startAt: l.start_at,
            targeted: l.targeted,
            joined: l.joined,
            notJoined: Math.max(0, l.targeted - l.joined),
          }
        : null,
    };
  });

  const queries = gate(access, 'distributors', 'queries', async () => {
    const r = await one<{ open: number; replied: number }>(sql`
      SELECT COUNT(*) FILTER (WHERE q.status = 'OPEN')::int AS open, COUNT(*) FILTER (WHERE q.status = 'REPLIED')::int AS replied
        FROM sct_distributor_queries q JOIN sct_distributor_profiles d ON d.id = q.distributor_id
       WHERE ${distCond('d', ownOf(access, 'distributor_queries:list'), f, { live: false })}`);
    return r;
  });

  const areaAlerts = gate(access, 'distributors', 'areaAlerts', async () => {
    const own = ownOf(access, 'area_alerts:list');
    const scope = and([...(own ? [sql`(d.created_by = ${own}::uuid OR rd.created_by = ${own}::uuid)`] : []), distFilterOnly('d', f)]);
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE a.review_status = 'NEW')::int AS new,
             ${Prisma.join(
               ALERT_TYPES.map(
                 (t) => sql`COUNT(*) FILTER (WHERE a.review_status = 'NEW' AND a.type::text = ${t})::int AS ${Prisma.raw(`"${t}"`)}`,
               ),
               ', ',
             )},
             COUNT(*) FILTER (WHERE ${inRange(sql`a.sale_at`, p)})::int AS in_period
        FROM sct_area_alerts a
        JOIN sct_distributor_profiles d ON d.id = a.distributor_id
        LEFT JOIN sct_distributor_profiles rd ON rd.id = a.related_distributor_id
       WHERE ${scope}`);
    return {
      new: r.new!,
      newByType: Object.fromEntries(ALERT_TYPES.map((t) => [t, r[t] ?? 0])) as Record<(typeof ALERT_TYPES)[number], number>,
      inPeriod: r.in_period!,
    };
  });

  const [a, b, c, d2, e, g, h, i, j, k, l, m, n, o, q] = await Promise.all([
    network,
    verification,
    farmersLinked,
    products,
    orders,
    farmerSales,
    invoices,
    payments,
    tasks,
    farmVisits,
    visitRequests,
    learning,
    meetings,
    queries,
    areaAlerts,
  ]);
  return {
    network: a,
    verification: b,
    farmersLinked: c,
    products: d2,
    orders: e,
    farmerSales: g,
    invoices: h,
    payments: i,
    tasks: j,
    farmVisits: k,
    visitRequests: l,
    learning: m,
    meetings: n,
    queries: o,
    areaAlerts: q,
  };
}

// ── Officers view ───────────────────────────────────────────────────────────
async function officerWidgets(access: AccessContext, p: Period) {
  /** Live officers (alias o), OWN = created by the caller. */
  const O = (key: string) => {
    const own = ownOf(access, key);
    return sql`o.deleted_at IS NULL ${own ? sql`AND o.created_by = ${own}::uuid` : sql``}`;
  };

  const officers = gate(access, 'officers', 'officers', async () => {
    const [r, des] = await Promise.all([
      one<Record<string, number>>(sql`
        SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE o.status = 'ACTIVE')::int AS active,
               COUNT(*) FILTER (WHERE o.status = 'SUSPENDED')::int AS suspended,
               COUNT(*) FILTER (WHERE o.status = 'DEACTIVATED')::int AS deactivated
          FROM sct_officer_profiles o WHERE ${O('officers:list')}`),
      rows<{ id: string | null; name: string | null; n: number }>(sql`
        SELECT ds.id::text AS id, ds.name, COUNT(*)::int AS n
          FROM sct_officer_profiles o LEFT JOIN sct_designations ds ON ds.id = o.designation_id
         WHERE ${O('officers:list')} AND o.status <> 'DEACTIVATED'
         GROUP BY ds.id ORDER BY ds.sort_order NULLS LAST, ds.name, ds.id`),
    ]);
    return {
      total: r.total!,
      byStatus: { ACTIVE: r.active!, SUSPENDED: r.suspended!, DEACTIVATED: r.deactivated! },
      byDesignation: des.map((d) => ({ designation: d.id ? { id: d.id, name: d.name! } : null, count: d.n })),
    };
  });

  const tasksToday = gate(access, 'officers', 'tasksToday', async () => {
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE t.status = 'PENDING')::int AS pending,
             COUNT(*) FILTER (WHERE t.status = 'IN_PROGRESS')::int AS in_progress,
             COUNT(*) FILTER (WHERE t.status = 'COMPLETED')::int AS completed,
             COUNT(*) FILTER (WHERE t.status = 'COMPLETED_LATE')::int AS completed_late,
             COUNT(*) FILTER (WHERE t.status = 'OVERDUE')::int AS overdue
        FROM sct_officer_tasks t JOIN sct_officer_profiles o ON o.id = t.officer_id
       WHERE ${O('officer_tasks:list')} AND t.status <> 'CANCELLED'
         AND ((t.start_at < ${p.tomorrowTs} AND t.end_at >= ${p.todayTs})
              OR (t.completed_at >= ${p.todayTs} AND t.completed_at < ${p.tomorrowTs}))`);
    return {
      pending: r.pending!,
      inProgress: r.in_progress!,
      completed: r.completed!,
      completedLate: r.completed_late!,
      overdue: r.overdue!,
    };
  });

  const taskReports = gate(access, 'officers', 'taskReports', async () => {
    const r = await one<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM sct_officer_task_completions c
        JOIN sct_officer_tasks t ON t.id = c.task_id JOIN sct_officer_profiles o ON o.id = t.officer_id
       WHERE ${O('officer_task_reports:list')} AND c.review_status = 'NOT_REVIEWED'`);
    return { awaitingReview: r.n };
  });

  const visits = gate(access, 'officers', 'visits', async () => {
    const scope = O('officer_visits:list');
    const r = await one<Record<string, number>>(sql`
      SELECT (SELECT COUNT(*)::int FROM sct_officer_visits v JOIN sct_officer_profiles o ON o.id = v.officer_id
               WHERE ${scope} AND v.visited_at >= ${p.todayTs} AND v.visited_at < ${p.tomorrowTs}) AS today,
             (SELECT COUNT(*)::int FROM sct_officer_visits v JOIN sct_officer_profiles o ON o.id = v.officer_id
               WHERE ${scope} AND ${inRange(sql`v.visited_at`, p)}) AS in_period,
             (SELECT COUNT(*)::int FROM sct_officer_visits v JOIN sct_officer_profiles o ON o.id = v.officer_id
               WHERE ${scope} AND ${inRange(sql`v.visited_at`, p)} AND v.location_flag = 'LOCATION_MISMATCH') AS mismatch,
             (SELECT COUNT(*)::int FROM sct_farmer_enquiries e JOIN sct_officer_profiles o ON o.id = e.officer_id
               WHERE ${scope} AND e.status = 'OPEN') AS enquiries,
             (SELECT COUNT(*)::int FROM sct_assigned_visits av JOIN sct_officer_profiles o ON o.id = av.officer_id
               WHERE ${scope} AND av.status = 'ASSIGNED') AS assigned`);
    return {
      today: r.today!,
      inPeriod: r.in_period!,
      locationMismatchInPeriod: r.mismatch!,
      openEnquiries: r.enquiries!,
      pendingAssigned: r.assigned!,
    };
  });

  const criticalFarmers = gate(access, 'officers', 'criticalFarmers', async () => {
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE pr.priority = 'CRITICAL')::int AS critical,
             COUNT(*) FILTER (WHERE pr.priority = 'HIGH')::int AS high,
             COUNT(*) FILTER (WHERE pr.priority IN ('HIGH', 'CRITICAL') AND pr.follow_up_status = 'PENDING')::int AS pending
        FROM sct_farmer_priorities pr JOIN sct_farmer_profiles f ON f.id = pr.farmer_id
       WHERE ${farmerCond(ownOf(access, 'critical_farmers:list'), null)}`);
    return { critical: r.critical!, high: r.high!, pendingFollowUp: r.pending! };
  });

  const distributors = gate(access, 'officers', 'distributors', async () => {
    const own = ownOf(access, 'officer_distributor_map:list');
    const r = await one<{ assigned: number; unassigned: number }>(sql`
      SELECT COUNT(*) FILTER (WHERE d.officer_id IS NOT NULL)::int AS assigned, COUNT(*) FILTER (WHERE d.officer_id IS NULL)::int AS unassigned
        FROM sct_distributor_profiles d
       WHERE d.deleted_at IS NULL AND d.account_status <> 'DEACTIVATED' ${own ? sql`AND d.created_by = ${own}::uuid` : sql``}`);
    return r;
  });

  const weeklyReports = gate(access, 'officers', 'weeklyReports', async () => {
    const r = await one<Record<string, number>>(sql`
      SELECT COUNT(*) FILTER (WHERE w.status = 'SUBMITTED')::int AS awaiting,
             COUNT(*) FILTER (WHERE w.status = 'CLARIFICATION_REQUIRED')::int AS clarification,
             COUNT(*) FILTER (WHERE ${inRange(sql`w.submitted_at`, p)})::int AS in_period
        FROM sct_weekly_reports w JOIN sct_officer_profiles o ON o.id = w.officer_id
       WHERE ${O('weekly_reports:list')}`);
    return { awaitingReview: r.awaiting!, clarificationRequired: r.clarification!, submittedInPeriod: r.in_period! };
  });

  const recognitions = gate(access, 'officers', 'recognitions', async () => {
    const own = ownOf(access, 'recognitions:list');
    const list = await rows<{ id: string; title: string; category: string; sent_at: Date; oid: string; code: string; name: string }>(sql`
      SELECT r.id::text AS id, r.title, r.category::text AS category, r.sent_at, o.id::text AS oid, o.code,
             concat_ws(' ', o.first_name, o.last_name) AS name
        FROM sct_recognitions r JOIN sct_officer_profiles o ON o.id = r.officer_id
       ${own ? sql`WHERE r.sent_by_id = ${own}::uuid` : sql``}
       ORDER BY r.sent_at DESC, r.id LIMIT 5`);
    return list.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category as 'EMPLOYEE_OF_THE_MONTH' | 'EMPLOYEE_OF_THE_QUARTER' | 'EMPLOYEE_OF_THE_YEAR',
      officer: { id: r.oid, code: r.code, name: r.name },
      sentAt: r.sent_at,
    }));
  });

  const [a, b, c, d, e, g, h, i] = await Promise.all([
    officers,
    tasksToday,
    taskReports,
    visits,
    criticalFarmers,
    distributors,
    weeklyReports,
    recognitions,
  ]);
  return { officers: a, tasksToday: b, taskReports: c, visits: d, criticalFarmers: e, distributors: g, weeklyReports: h, recognitions: i };
}

// ── Service ─────────────────────────────────────────────────────────────────
export const sctDashboardService = {
  async farmers(access: AccessContext, q: FarmerDashboardQuery, now = new Date()) {
    const today = todayIst(now);
    const p = periodOf(q, `${today.slice(0, 8)}01`, today);
    await checkLocation(q.locationId);
    const villages = q.locationId ? await selfAndDescendants(q.locationId) : null;
    const widgets = await farmerWidgets(access, p, villages);
    return { period: publicPeriod(p), generatedAt: now, filters: { locationId: q.locationId ?? null }, ...widgets };
  },

  async distributors(access: AccessContext, q: DistributorDashboardQuery, now = new Date()) {
    const today = todayIst(now);
    const p = periodOf(q, `${today.slice(0, 8)}01`, today);
    if (q.tierId && !(await prisma.tier.findFirst({ where: { id: q.tierId, deletedAt: null }, select: { id: true } })))
      throw new ValidationError([{ field: 'query.tierId', message: 'Choose a role.' }]);
    await checkLocation(q.locationId);
    const f: DistFilter = { tierId: q.tierId ?? null, areas: q.locationId ? await overlapIds(q.locationId) : null };
    const widgets = await distributorWidgets(access, p, f);
    return {
      period: publicPeriod(p),
      generatedAt: now,
      filters: { tierId: q.tierId ?? null, locationId: q.locationId ?? null },
      ...widgets,
    };
  },

  async officers(access: AccessContext, q: OfficerDashboardQuery, now = new Date()) {
    const today = todayIst(now);
    const p = periodOf(q, mondayOf(today), today);
    const widgets = await officerWidgets(access, p);
    return { period: publicPeriod(p), generatedAt: now, ...widgets };
  },
};
