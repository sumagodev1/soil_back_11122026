import { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { overlapIds } from '../dashboard/dashboard.sct';
import { addDays, istStart } from '../field-work/field.shared';
import { selfAndDescendants } from '../profiles/profiles.shared';

/**
 * Reports & Downloads (build step 20): the report catalog's building blocks. Every report type is a `ReportDef`
 * (reports.farmer.ts / reports.distributor.ts / reports.officer.ts); the engine (reports.engine.ts) validates the
 * filters, checks the permissions, runs the report and pages / exports its rows. Cells are raw values: status enum
 * values (the column carries the labels), ISO date-times, `YYYY-MM-DD` dates, numbers (money in rupees, percent with 1
 * decimal, duration in seconds).
 */
export type ReportApp = 'farmer' | 'distributor' | 'officer';
export const REPORT_APPS: ReportApp[] = ['farmer', 'distributor', 'officer'];
export const REPORT_APP_LABEL: Record<ReportApp, string> = {
  farmer: 'Farmer Reports',
  distributor: 'Distributor Reports',
  officer: 'Officer Reports',
};
/** The Settings key of each family's maximum range (0 / missing = none). */
export const MAX_RANGE_SETTING: Record<ReportApp, string> = {
  farmer: 'reports.farmerMaxRangeMonths',
  distributor: 'reports.distributorMaxRangeMonths',
  officer: 'reports.officerMaxRangeMonths',
};
export const listKey = (app: ReportApp) => `reports_${app}:list`;
export const exportKey = (app: ReportApp) => `reports_${app}:export`;

export type ReportMasterList =
  | 'complaint_type'
  | 'query_type'
  | 'task_priority'
  | 'task_category'
  | 'distributor_task_type'
  | 'visit_purpose_officer'
  | 'visit_purpose_distributor';
export const REPORT_MASTER_LISTS: ReportMasterList[] = [
  'complaint_type',
  'query_type',
  'task_priority',
  'task_category',
  'distributor_task_type',
  'visit_purpose_officer',
  'visit_purpose_distributor',
];

export type FilterKind =
  'location' | 'officer' | 'distributor' | 'tier' | 'designation' | 'crop' | 'product' | 'master' | 'select' | 'multi';
export interface ReportOption {
  value: string;
  label: string;
}
export interface FilterDef {
  key: string;
  label: string;
  kind: FilterKind;
  options?: ReportOption[];
  master?: ReportMasterList;
  required?: boolean;
  defaultValue?: string;
}

export type ColumnKind = 'text' | 'number' | 'money' | 'percent' | 'duration' | 'date' | 'datetime' | 'boolean' | 'status';
export interface Column {
  key: string;
  label: string;
  kind: ColumnKind;
  labels?: Record<string, string>;
}
export type Cell = string | number | boolean | Date | null;
export type Row = Record<string, Cell | undefined>;
export interface SummaryItem {
  key: string;
  label: string;
  value: number;
  kind: 'number' | 'money' | 'percent';
}

/** Parsed filter values: a string (select / uuid kinds) or a list (multi). */
export type FilterValues = Record<string, string | string[] | undefined>;

export interface RunCtx {
  access: AccessContext;
  /** The caller's user id when the report is OWN for them (report or any section permission OWN), else null. */
  own: string | null;
  from: string | null;
  to: string | null;
  today: string;
  now: Date;
  f: FilterValues;
}
export interface RunResult {
  columns: Column[];
  rows: Row[];
  summary: SummaryItem[];
}

export interface ReportDef {
  type: string;
  app: ReportApp;
  title: string;
  description: string;
  sectionKeys: string[];
  date: { label: string; required: boolean } | null;
  filters: FilterDef[];
  /** Columns of the default layout (a result's own columns are authoritative). */
  columns: Column[] | (() => Promise<Column[]>);
  run(ctx: RunCtx): Promise<RunResult>;
}

// ── Labels (the enum labels of the screens) ──────────────────────────────────
export const L = {
  profileStatus: { PENDING: 'Pending', ACTIVE: 'Active', REJECTED: 'Rejected', SUSPENDED: 'Suspended', DEACTIVATED: 'Deactivated' },
  officerStatus: { ACTIVE: 'Active', SUSPENDED: 'Suspended', DEACTIVATED: 'Deactivated' },
  source: { MANUAL: 'Manual', APP: 'App' },
  activityStatus: { UPCOMING: 'Upcoming', DUE_TODAY: 'Due today', COMPLETED: 'Completed', MISSED: 'Missed' },
  alertType: { MISSED_ACTIVITY: 'Missed activity', LATE_REGISTRATION: 'Late registration', NO_SCHEDULE: 'No schedule' },
  alertStatus: { OPEN: 'Open', FOLLOWED_UP: 'Followed up', CLOSED: 'Closed' },
  requestType: { COMPLAINT: 'Complaint', QUERY: 'Query' },
  ticketStatus: { OPEN: 'Open', IN_PROGRESS: 'In progress', RESOLVED: 'Resolved', CLOSED: 'Closed' },
  contactAction: { CALL: 'Call', WHATSAPP: 'WhatsApp', DIRECTIONS: 'Directions' },
  farmerVisitStatus: { SCHEDULED: 'Scheduled', VISIT_DONE: 'Visit done', NOT_COMPLETED: 'Not completed', CANCELLED: 'Cancelled' },
  seniorVisitStatus: { PENDING: 'Pending', ACCEPTED: 'Accepted', REJECTED: 'Rejected', COMPLETED: 'Completed', CANCELLED: 'Cancelled' },
  meetingType: { GROUP: 'Group', ONE_TO_ONE: 'One-to-one' },
  meetingStatus: { SCHEDULED: 'Scheduled', LIVE: 'Live', COMPLETED: 'Completed', CANCELLED: 'Cancelled' },
  dealerStatus: { NEW: 'New', UNDER_REVIEW: 'Under review', CONTACTED: 'Contacted', APPROVED: 'Approved', REJECTED: 'Rejected' },
  accountStatus: { PENDING_ACTIVATION: 'Pending activation', ACTIVE: 'Active', SUSPENDED: 'Suspended', DEACTIVATED: 'Deactivated' },
  verification: {
    NOT_STARTED: 'Not started',
    DRAFT: 'Draft',
    PENDING_VERIFICATION: 'Pending verification',
    APPROVED: 'Approved',
    REJECTED: 'Rejected',
  },
  areaResult: { WITHIN_AREA: 'Within area', OUTSIDE_AREA: 'Outside area', AREA_NOT_VERIFIED: 'Area not verified' },
  orderStatus: { SUBMITTED: 'Submitted', ACCEPTED: 'Accepted', INVOICED: 'Invoiced', REJECTED: 'Rejected', CANCELLED: 'Cancelled' },
  supplierType: { COMPANY: 'SCT Vedic', DISTRIBUTOR: 'Distributor' },
  invoiceType: { POI: 'Product Order Invoices', FSI: 'Farmer Sales Invoices' },
  invoiceState: { ACTIVE: 'Active', CANCELLED: 'Cancelled' },
  locationFlag: { OK: 'OK', LOCATION_MISMATCH: 'Location mismatch', NOT_APPLICABLE: 'Not applicable' },
  distTaskStatus: {
    PENDING: 'Pending',
    OVERDUE: 'Overdue',
    COMPLETED: 'Completed',
    COMPLETED_LATE: 'Completed late',
    CANCELLED: 'Cancelled',
  },
  reviewStatus: { NOT_REVIEWED: 'Not reviewed', REVIEWED: 'Reviewed' },
  areaAlertType: { OUTSIDE_AREA: 'Outside area', AREA_NOT_VERIFIED: 'Area not verified', CROSS_AREA: 'Cross area' },
  alertReview: { NEW: 'New', REVIEWED: 'Reviewed' },
  officerTaskStatus: {
    PENDING: 'Pending',
    IN_PROGRESS: 'In progress',
    OVERDUE: 'Overdue',
    COMPLETED: 'Completed',
    COMPLETED_LATE: 'Completed late',
    CANCELLED: 'Cancelled',
  },
  taskSource: { ADMIN_ASSIGNED: 'Assigned by Admin', OFFICER_CREATED: 'Created by Officer' },
  visitType: { EXISTING_FARMER: 'Existing farmer', NEW_FARMER_ENQUIRY: 'New farmer enquiry', ADMIN_ASSIGNED: 'Admin assigned' },
  enquiryStatus: { OPEN: 'Open', VISITED: 'Visited', CLOSED: 'Closed' },
  priority: { NORMAL: 'Normal', HIGH: 'High', CRITICAL: 'Critical' },
  followUpStatus: { PENDING: 'Pending', FOLLOW_UP_DONE: 'Follow-up done', RESOLVED: 'Resolved' },
  followUpType: { VISIT: 'Visit', CALL: 'Call', OTHER: 'Other' },
  weeklyStatus: { SUBMITTED: 'Submitted', REVIEWED: 'Reviewed', CLARIFICATION_REQUIRED: 'Clarification required' },
  recognition: {
    EMPLOYEE_OF_THE_MONTH: 'Employee of the Month',
    EMPLOYEE_OF_THE_QUARTER: 'Employee of the Quarter',
    EMPLOYEE_OF_THE_YEAR: 'Employee of the Year',
  },
  contentType: { FARMER_VIDEO: 'Video', FARMER_ARTICLE: 'Article', DIST_VIDEO: 'Video', DIST_ARTICLE: 'Article' },
  notificationSource: { CAMPAIGN: 'Admin message', AUTOMATIC: 'Automatic' },
} satisfies Record<string, Record<string, string>>;

export const optionsOf = (labels: Record<string, string>, only?: string[]): ReportOption[] =>
  Object.entries(labels)
    .filter(([v]) => !only || only.includes(v))
    .map(([value, label]) => ({ value, label }));

// ── Filter / column constructors ────────────────────────────────────────────
export const F = {
  location: (label = 'Location'): FilterDef => ({ key: 'locationId', label, kind: 'location' }),
  officer: (label = 'Officer'): FilterDef => ({ key: 'officerId', label, kind: 'officer' }),
  distributor: (label = 'Distributor'): FilterDef => ({ key: 'distributorId', label, kind: 'distributor' }),
  tier: (): FilterDef => ({ key: 'tierId', label: 'Role', kind: 'tier' }),
  designation: (): FilterDef => ({ key: 'designationId', label: 'Position', kind: 'designation' }),
  crop: (): FilterDef => ({ key: 'cropId', label: 'Crop', kind: 'crop' }),
  product: (): FilterDef => ({ key: 'productId', label: 'Product', kind: 'product' }),
  master: (key: string, label: string, master: ReportMasterList): FilterDef => ({ key, label, kind: 'master', master }),
  select: (key: string, label: string, options: ReportOption[], def?: string): FilterDef => ({
    key,
    label,
    kind: 'select',
    options,
    ...(def ? { required: true, defaultValue: def } : {}),
  }),
  multi: (key: string, label: string, options: ReportOption[]): FilterDef => ({ key, label, kind: 'multi', options }),
  groupBy: (options: ReportOption[], def: string, key = 'groupBy', label = 'Group by'): FilterDef => ({
    key,
    label,
    kind: 'select',
    options,
    required: true,
    defaultValue: def,
  }),
};

export const C = {
  text: (key: string, label: string): Column => ({ key, label, kind: 'text' }),
  num: (key: string, label: string): Column => ({ key, label, kind: 'number' }),
  money: (key: string, label: string): Column => ({ key, label, kind: 'money' }),
  pct: (key: string, label: string): Column => ({ key, label, kind: 'percent' }),
  dur: (key: string, label: string): Column => ({ key, label, kind: 'duration' }),
  date: (key: string, label: string): Column => ({ key, label, kind: 'date' }),
  dt: (key: string, label: string): Column => ({ key, label, kind: 'datetime' }),
  bool: (key: string, label: string): Column => ({ key, label, kind: 'boolean' }),
  status: (key: string, label: string, labels: Record<string, string>): Column => ({ key, label, kind: 'status', labels }),
};

export const S = {
  n: (key: string, label: string, value: number): SummaryItem => ({ key, label, value, kind: 'number' }),
  money: (key: string, label: string, value: number): SummaryItem => ({ key, label, value: round2(value), kind: 'money' }),
  pct: (key: string, label: string, value: number | null): SummaryItem => ({ key, label, value: value ?? 0, kind: 'percent' }),
};
/** One summary item per status value (count of rows whose `col` equals it). */
export const perStatus = (rows: Row[], col: string, labels: Record<string, string>, only?: string[]) =>
  Object.entries(labels)
    .filter(([v]) => !only || only.includes(v))
    .map(([v, label]) => S.n(v, label, rows.filter((r) => r[col] === v).length));
export const sumOf = (rows: Row[], col: string) => rows.reduce((s, r) => s + Number(r[col] ?? 0), 0);

export const round2 = (n: number) => Math.round(n * 100) / 100;
/** a ÷ b × 100, 1 decimal (null when b is 0). */
export const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);

// ── SQL helpers ─────────────────────────────────────────────────────────────
export const sql = Prisma.sql;
export const raw = Prisma.raw;
export const and = (parts: (Prisma.Sql | null | false | undefined)[]) => {
  const p = parts.filter((x): x is Prisma.Sql => !!x);
  return p.length ? Prisma.join(p, ' AND ') : sql`TRUE`;
};
/** `col` (timestamptz) within the ctx range (IST days); TRUE without dates. */
export const tsIn = (ctx: RunCtx, col: Prisma.Sql) =>
  and([ctx.from ? sql`${col} >= ${istStart(ctx.from)}` : null, ctx.to ? sql`${col} < ${istStart(addDays(ctx.to, 1))}` : null]);
/** `col` (date) within the ctx range. */
export const dayIn = (ctx: RunCtx, col: Prisma.Sql) =>
  and([ctx.from ? sql`${col} >= ${ctx.from}::date` : null, ctx.to ? sql`${col} <= ${ctx.to}::date` : null]);
export const one = (ctx: RunCtx, key: string) => ctx.f[key] as string | undefined;
export const many = (ctx: RunCtx, key: string) => ctx.f[key] as string[] | undefined;
/** `col = value` (uuid) when the filter is set. */
export const eqId = (ctx: RunCtx, key: string, col: Prisma.Sql) => {
  const v = one(ctx, key);
  return v ? sql`${col} = ${v}::uuid` : null;
};
/** `col::text IN (values)` when the multi / select filter is set. */
export const inList = (ctx: RunCtx, key: string, col: Prisma.Sql) => {
  const v = ctx.f[key];
  if (!v || (Array.isArray(v) && !v.length)) return null;
  return sql`${col}::text = ANY(${Array.isArray(v) ? v : [v]}::text[])`;
};
export const ownBy = (ctx: RunCtx, col: Prisma.Sql) => (ctx.own ? sql`${col} = ${ctx.own}::uuid` : null);
/** "First Last" of a profile alias (null when the joined row is missing). */
export const personName = (alias: string) =>
  sql`(CASE WHEN ${raw(alias)}.id IS NULL THEN NULL ELSE concat_ws(' ', ${raw(alias)}.first_name, ${raw(alias)}.last_name) END)`;
export const q = <T = Row>(s: Prisma.Sql) => prisma.$queryRaw<T[]>(s);
/** The location filter `key` as the location and everything under it (villages of farmers…), or null. */
export async function below(ctx: RunCtx, key = 'locationId') {
  const v = one(ctx, key);
  return v ? selfAndDescendants(v) : null;
}
/** Locations an assigned area may hold to match the filter (it, under it or containing it — the Distributor Map rule). */
export async function overlapping(ctx: RunCtx, key = 'locationId') {
  const v = one(ctx, key);
  return v ? overlapIds(v) : null;
}
export const anyOf = (col: Prisma.Sql, ids: string[] | null) => (ids ? sql`${col} = ANY(${ids}::uuid[])` : null);
/** Distributor alias `d` has an assigned area among `ids`. */
export const areaIn = (alias: string, ids: string[] | null) =>
  ids
    ? sql`EXISTS (SELECT 1 FROM sct_distributor_areas da WHERE da.distributor_id = ${raw(alias)}.id AND da.location_id = ANY(${ids}::uuid[]))`
    : null;
/** Officer alias has an area among `ids`. */
export const officerAreaIn = (alias: string, ids: string[] | null) =>
  ids
    ? sql`EXISTS (SELECT 1 FROM sct_officer_areas oa WHERE oa.officer_id = ${raw(alias)}.id AND oa.location_id = ANY(${ids}::uuid[]))`
    : null;
/** IST date (YYYY-MM-DD) of a timestamptz column. */
export const istDate = (col: Prisma.Sql) => sql`to_char(${col} AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD')`;
export const ymd = (col: Prisma.Sql) => sql`to_char(${col}, 'YYYY-MM-DD')`;

/** Groups rows by `key` (label `label`, '' / null → `empty`) and builds one row per group with `agg`. */
export function groupRows(rows: Row[], key: string, label: string, empty: string, agg: (rows: Row[]) => Row): Row[] {
  const groups = new Map<string, { label: string; rows: Row[] }>();
  for (const r of rows) {
    const k = String(r[key] ?? '');
    const g = groups.get(k) ?? { label: (r[label] as string | null) || empty, rows: [] };
    g.rows.push(r);
    groups.set(k, g);
  }
  return [...groups.entries()].map(([k, g]) => ({ id: k || null, group: g.label, ...agg(g.rows) }));
}

/**
 * CTE `lp` (needs WITH RECURSIVE): every location id → its village / taluka / district names (and ids) and its full
 * path "Village, Taluka, District, State".
 */
export const LOC_PATHS = sql`
  lp_up AS (
    SELECT l.id AS start, l.id, l.parent_id, l.level::text AS level, l.name, 0 AS depth FROM sct_locations l
    UNION ALL
    SELECT u.start, l.id, l.parent_id, l.level::text, l.name, u.depth + 1 FROM sct_locations l JOIN lp_up u ON l.id = u.parent_id
  ),
  lp AS (
    SELECT start AS id,
           MAX(name) FILTER (WHERE level = 'VILLAGE') AS village,
           MAX(name) FILTER (WHERE level = 'TALUKA') AS taluka,
           MAX(name) FILTER (WHERE level = 'DISTRICT') AS district,
           MAX(id::text) FILTER (WHERE level = 'TALUKA') AS taluka_id,
           MAX(id::text) FILTER (WHERE level = 'DISTRICT') AS district_id,
           string_agg(name, ', ' ORDER BY depth) AS path
      FROM lp_up GROUP BY start
  )`;

/** Group-by rows sorted by a count column desc, then label. */
export const byCountDesc =
  (col: string, label = 'group') =>
  (a: Row, b: Row) =>
    Number(b[col]) - Number(a[col]) || String(a[label] ?? '').localeCompare(String(b[label] ?? ''));
