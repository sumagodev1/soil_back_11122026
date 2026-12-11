import { z } from 'zod';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { AppError, ForbiddenError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { RANGE_MESSAGE } from '../field-work/field.shared';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import {
  exportKey,
  listKey,
  MAX_RANGE_SETTING,
  REPORT_MASTER_LISTS,
  type Column,
  type FilterDef,
  type FilterValues,
  type ReportApp,
  type ReportDef,
  type RunResult,
} from './reports.catalog';
import { DISTRIBUTOR_REPORTS } from './reports.distributor';
import { FARMER_REPORTS } from './reports.farmer';
import { OFFICER_REPORTS } from './reports.officer';

/**
 * The report engine (step 20): the catalog of the 36 report types, access (report permission + the sections the
 * report shows, OWN scope), filter validation (from the type's filter definitions) and running a report.
 */
export const REPORTS: ReportDef[] = [...FARMER_REPORTS, ...DISTRIBUTOR_REPORTS, ...OFFICER_REPORTS];
export const REPORT_BY_TYPE = new Map(REPORTS.map((r) => [r.type, r]));

export const notFound = (message: string) => new AppError(404, 'NOT_FOUND', message);

export function findReport(type: string) {
  const def = REPORT_BY_TYPE.get(type);
  if (!def) throw notFound('Report not found.');
  return def;
}

/** reports_<app>:<action> and every section key, else 403 "Missing permission: …" (the missing keys). */
export function assertReportAccess(access: AccessContext, def: ReportDef, action: 'list' | 'export') {
  const key = action === 'list' ? listKey(def.app) : exportKey(def.app);
  const missing = [key, ...def.sectionKeys].filter((k) => !access.can(k));
  if (missing.length) throw new ForbiddenError(`Missing permission: ${missing.join(', ')}`);
}
export const mayUse = (access: AccessContext, def: ReportDef, action: 'list' | 'export') =>
  access.can(action === 'list' ? listKey(def.app) : exportKey(def.app)) && access.canAll(def.sectionKeys);

/** OWN when the report permission or any section permission is OWN for the caller. */
export function ownFor(access: AccessContext, def: ReportDef, action: 'list' | 'export') {
  const keys = [action === 'list' ? listKey(def.app) : exportKey(def.app), ...def.sectionKeys];
  return keys.some((k) => access.scopeOf(k) === 'OWN') ? access.userId : null;
}

// ── Filters ─────────────────────────────────────────────────────────────────
export interface ParsedFilters {
  from: string | null;
  to: string | null;
  f: FilterValues;
  /** Normalised filters (strings only, dates included) as stored on an export. */
  normalized: Record<string, string>;
}

const isDay = (v: string) => z.iso.date().safeParse(v).success;
const isUuid = (v: string) => z.uuid().safeParse(v).success;

/** `day` + n calendar months (day of month clamped). */
export function addMonths(day: string, n: number) {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7)) - 1 + n;
  const d = Number(day.slice(8, 10));
  const ty = y + Math.floor(m / 12);
  const tm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return `${ty}-${String(tm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** The family's maximum range in months (null = none). */
export async function maxRangeMonths(app: ReportApp) {
  const v = await getSetting<number>(MAX_RANGE_SETTING[app]).catch(() => 0);
  return v > 0 ? v : null;
}

/** from / to rules: required → "Choose a date range."; to < from; longer than `months`. Issues use `prefix`. */
export function rangeIssues(prefix: string, from: string | undefined, to: string | undefined, required: boolean, months: number | null) {
  const issues: ErrorDetail[] = [];
  if (from !== undefined && !isDay(from)) issues.push({ field: `${prefix}.from`, message: 'Use YYYY-MM-DD' });
  if (to !== undefined && !isDay(to)) issues.push({ field: `${prefix}.to`, message: 'Use YYYY-MM-DD' });
  if (issues.length) return issues;
  if (required && (!from || !to)) return [{ field: `${prefix}.from`, message: 'Choose a date range.' }];
  if (from && to && to < from) return [{ field: `${prefix}.to`, message: RANGE_MESSAGE }];
  if (from && to && months && to >= addMonths(from, months))
    return [{ field: `${prefix}.to`, message: `Date range cannot be more than ${months} months.` }];
  return [];
}

const text = (raw: Record<string, unknown>, key: string) => {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  const s = String(Array.isArray(v) ? v[0] : v).trim();
  return s === '' ? undefined : s;
};

/** Validates the filters of a report (unknown keys ignored). Issues are reported as `<prefix>.<key>`. */
export async function parseFilters(def: ReportDef, raw: Record<string, unknown>, prefix: 'query' | 'body.filters'): Promise<ParsedFilters> {
  const issues: ErrorDetail[] = [];
  const f: FilterValues = {};
  const normalized: Record<string, string> = {};
  let from: string | null = null;
  let to: string | null = null;
  if (def.date) {
    const a = text(raw, 'from');
    const b = text(raw, 'to');
    const r = rangeIssues(prefix, a, b, def.date.required, await maxRangeMonths(def.app));
    issues.push(...r);
    if (!r.length) {
      from = a ?? null;
      to = b ?? null;
      if (from) normalized.from = from;
      if (to) normalized.to = to;
    }
  }
  for (const d of def.filters) {
    const field = `${prefix}.${d.key}`;
    const v = text(raw, d.key);
    const values = d.options?.map((o) => o.value) ?? [];
    if (d.kind === 'select') {
      if (v === undefined) {
        if (d.defaultValue) f[d.key] = d.defaultValue;
      } else if (!values.includes(v)) issues.push({ field, message: 'Choose one of the options.' });
      else f[d.key] = v;
    } else if (d.kind === 'multi') {
      if (v === undefined) continue;
      const list = [
        ...new Set(
          v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        ),
      ];
      if (list.some((x) => !values.includes(x))) issues.push({ field, message: 'Choose one of the options.' });
      else if (list.length) f[d.key] = list;
    } else {
      if (v === undefined) continue;
      if (d.kind === 'location') {
        const ok = isUuid(v) && (await prisma.location.findFirst({ where: { id: v, deletedAt: null }, select: { id: true } }));
        if (!ok) issues.push({ field, message: 'Choose a location.' });
        else f[d.key] = v;
      } else if (!isUuid(v)) issues.push({ field, message: 'Invalid id' });
      else f[d.key] = v;
    }
    const got = f[d.key];
    if (got !== undefined) normalized[d.key] = Array.isArray(got) ? got.join(',') : got;
  }
  if (issues.length) throw new ValidationError(issues);
  return { from, to, f, normalized };
}

export async function runReport(
  access: AccessContext,
  def: ReportDef,
  p: ParsedFilters,
  action: 'list' | 'export',
  now = new Date(),
): Promise<RunResult> {
  return def.run({ access, own: ownFor(access, def, action), from: p.from, to: p.to, today: todayIst(now), now, f: p.f });
}

export const columnsOf = async (def: ReportDef): Promise<Column[]> => (typeof def.columns === 'function' ? def.columns() : def.columns);

/** ReportTypeInfo of one type for the caller. */
export async function typeInfo(access: AccessContext, def: ReportDef) {
  return {
    type: def.type,
    app: def.app,
    title: def.title,
    description: def.description,
    sectionKeys: def.sectionKeys,
    date: def.date,
    maxRangeMonths: def.date ? await maxRangeMonths(def.app) : null,
    filters: def.filters,
    columns: await columnsOf(def),
    formats: ['csv', 'xlsx'],
    canExport: access.can(exportKey(def.app)),
  };
}

// ── Human filters (file Summary sheet) ──────────────────────────────────────
async function nameOf(d: FilterDef, id: string): Promise<string> {
  switch (d.kind) {
    case 'location':
      return (await prisma.location.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    case 'officer': {
      const o = await prisma.officerProfile.findUnique({ where: { id }, select: { code: true, firstName: true, lastName: true } });
      return o ? `${[o.firstName, o.lastName].filter(Boolean).join(' ')} (${o.code})` : id;
    }
    case 'distributor': {
      const o = await prisma.distributorProfile.findUnique({ where: { id }, select: { code: true, businessName: true } });
      return o ? `${o.businessName} (${o.code})` : id;
    }
    case 'tier':
      return (await prisma.tier.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    case 'designation':
      return (await prisma.designation.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    case 'crop':
      return (await prisma.crop.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    case 'product':
      return (await prisma.product.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    case 'master':
      return (await prisma.masterValue.findUnique({ where: { id }, select: { name: true } }))?.name ?? id;
    default:
      return id;
  }
}
/** "Label: value" for every filter that is set (dates excluded: the Period row shows them). */
export async function humanFilters(def: ReportDef, normalized: Record<string, string>) {
  const out: string[] = [];
  for (const d of def.filters) {
    const v = normalized[d.key];
    if (!v) continue;
    if (d.kind === 'select' || d.kind === 'multi') {
      const labels = v.split(',').map((x) => d.options?.find((o) => o.value === x)?.label ?? x);
      out.push(`${d.label}: ${labels.join(', ')}`);
    } else out.push(`${d.label}: ${await nameOf(d, v)}`);
  }
  return out;
}

// ── Options & lookup ────────────────────────────────────────────────────────
export async function reportOptions() {
  const [tiers, designations, crops, products, masters] = await Promise.all([
    prisma.tier.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.designation.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.crop.findMany({ select: { id: true, name: true, isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    prisma.product.findMany({
      select: { id: true, code: true, name: true, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
    prisma.masterValue.findMany({
      where: { type: { in: REPORT_MASTER_LISTS } },
      select: { id: true, type: true, name: true, isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    }),
  ]);
  return {
    tiers,
    designations,
    crops,
    products,
    masters: Object.fromEntries(
      REPORT_MASTER_LISTS.map((t) => [t, masters.filter((m) => m.type === t).map(({ type: _t, ...m }) => m)]),
    ) as Record<(typeof REPORT_MASTER_LISTS)[number], { id: string; name: string; isActive: boolean }[]>,
  };
}

const LOOKUP_SECTION = { officer: 'officers:list', distributor: 'distributors:list' } as const;

/**
 * The Officer / Distributor picker of the report filters. 403 unless the caller may use (view or download) at least one
 * report with a filter of that kind. Name / code match every live profile (the report rows already show those names);
 * the mobile match, which would tell whether a number belongs to someone, follows the section permission
 * (officers:list / distributors:list): ALL → every profile, OWN → profiles the caller created, none → no mobile match.
 */
export async function reportLookup(access: AccessContext, q: { kind: 'officer' | 'distributor'; search?: string }) {
  const usable = REPORTS.some(
    (d) => d.filters.some((f) => f.kind === q.kind) && (mayUse(access, d, 'list') || mayUse(access, d, 'export')),
  );
  if (!usable) throw new ForbiddenError(`No report you can use filters by ${q.kind === 'officer' ? 'Officer' : 'Distributor'}.`);
  const scope = access.scopeOf(LOOKUP_SECTION[q.kind]);
  const s = q.search;
  const byMobile = s && scope ? [{ mobile: { contains: s }, ...(scope === 'OWN' ? { createdById: access.userId } : {}) }] : [];
  if (q.kind === 'officer') {
    const rows = await prisma.officerProfile.findMany({
      where: {
        deletedAt: null,
        ...(s
          ? {
              OR: [
                { firstName: { contains: s, mode: 'insensitive' } },
                { lastName: { contains: s, mode: 'insensitive' } },
                { code: { contains: s, mode: 'insensitive' } },
                ...byMobile,
              ],
            }
          : {}),
      },
      select: { id: true, code: true, firstName: true, lastName: true, designation: { select: { name: true } } },
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { code: 'asc' }],
      take: 20,
    });
    return rows.map((o) => ({
      id: o.id,
      code: o.code,
      name: [o.firstName, o.lastName].filter(Boolean).join(' '),
      detail: o.designation?.name ?? null,
    }));
  }
  const rows = await prisma.distributorProfile.findMany({
    where: {
      deletedAt: null,
      ...(s
        ? {
            OR: [
              { businessName: { contains: s, mode: 'insensitive' } },
              { ownerName: { contains: s, mode: 'insensitive' } },
              { code: { contains: s, mode: 'insensitive' } },
              ...byMobile,
            ],
          }
        : {}),
    },
    select: { id: true, code: true, businessName: true, tier: { select: { name: true } } },
    orderBy: [{ businessName: 'asc' }, { code: 'asc' }],
    take: 20,
  });
  return rows.map((d) => ({ id: d.id, code: d.code, name: d.businessName, detail: d.tier?.name ?? null }));
}
