import type { OfficerTaskSource, Prisma } from '@prisma/client';
import type { Response } from 'express';
import { prisma } from '../../database/prisma';
import { ownershipFilter, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ValidationError } from '../../shared/errors/AppError';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { assertExportSize, istDateTime, sendExport } from '../commerce/commerce.export';
import { daysBetween, fullName, nameIn } from '../field-work/field.shared';
import { todayIst } from '../profiles/profiles.shared';
import { OfficerTaskAudit, officerRef, officerRefSelect, SOURCE_LABEL, STATUS_LABEL, TASK_ENTITY } from './officer-tasks.shared';
import type { DailyReportsQuery, DailySummaryQuery, ExportDailyReportsQuery } from './officer-tasks.validator';

/**
 * Officer Daily Work Reports (Admin Panel A10, Officer app O3.1), built from the tasks — never stored. A task appears on
 * IST date D from its start date until today, until the date it was completed (inclusive) and before the date it was
 * cancelled. Its status on D is the status at the end of D (or now for today).
 */
export type DailyStatus = 'COMPLETED' | 'COMPLETED_LATE' | 'IN_PROGRESS' | 'PENDING' | 'OVERDUE';
export const DAILY_ORDER: DailyStatus[] = ['OVERDUE', 'IN_PROGRESS', 'PENDING', 'COMPLETED_LATE', 'COMPLETED'];
const MAX_DAYS = 31;

type LineRow = { taskId: string; officerId: string; day: string; status: DailyStatus };

/** One SQL: (task, IST date, status as of that date) for these officers between fromDate and toDate (≤ today). */
export async function dailyWorkLines(officerIds: string[], fromDate: string, toDate: string, now: Date = new Date()): Promise<LineRow[]> {
  if (!officerIds.length) return [];
  const today = todayIst(now);
  const last = toDate < today ? toDate : today;
  if (fromDate > last) return [];
  return prisma.$queryRaw<LineRow[]>`
    WITH days AS (
      SELECT d::date AS day, LEAST((d::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata', ${now}::timestamptz) AS as_of
        FROM generate_series(${fromDate}::date, ${last}::date, interval '1 day') AS d
    )
    SELECT t.id::text AS "taskId", t.officer_id::text AS "officerId", to_char(days.day, 'YYYY-MM-DD') AS day,
           CASE
             WHEN t.completed_at IS NOT NULL AND t.completed_at <= days.as_of
               THEN CASE WHEN t.completed_at > t.end_at THEN 'COMPLETED_LATE' ELSE 'COMPLETED' END
             WHEN t.end_at <= days.as_of THEN 'OVERDUE'
             WHEN t.started_at IS NOT NULL AND t.started_at <= days.as_of THEN 'IN_PROGRESS'
             ELSE 'PENDING'
           END AS status
      FROM days
      JOIN sct_officer_tasks t
        ON t.officer_id = ANY(${officerIds}::uuid[])
       AND (t.start_at AT TIME ZONE 'Asia/Kolkata')::date <= days.day
       AND (t.completed_at IS NULL OR (t.completed_at AT TIME ZONE 'Asia/Kolkata')::date >= days.day)
       AND (t.cancelled_at IS NULL OR (t.cancelled_at AT TIME ZONE 'Asia/Kolkata')::date > days.day)
     ORDER BY days.day DESC, t.officer_id, t.start_at, t.id`;
}

const zero = () => ({ completed: 0, completedLate: 0, inProgress: 0, pending: 0, overdue: 0 });
const COUNT_KEY: Record<DailyStatus, keyof ReturnType<typeof zero>> = {
  COMPLETED: 'completed',
  COMPLETED_LATE: 'completedLate',
  IN_PROGRESS: 'inProgress',
  PENDING: 'pending',
  OVERDUE: 'overdue',
};

/** Line details (task fields, priority / category names in `lang`, completion), keyed by task id. */
async function taskDetails(ids: string[]) {
  const rows = await prisma.officerTask.findMany({
    where: { id: { in: [...new Set(ids)] } },
    select: {
      id: true,
      title: true,
      source: true,
      startAt: true,
      endAt: true,
      completedAt: true,
      priority: { select: { id: true, name: true, translations: true } },
      category: { select: { id: true, name: true, translations: true } },
      completion: { select: { completionRemarks: true, reviewStatus: true } },
    },
  });
  return new Map(rows.map((r) => [r.id, r]));
}
type Detail = NonNullable<Awaited<ReturnType<typeof taskDetails>> extends Map<string, infer V> ? V : never>;

export function lineOf(l: LineRow, t: Detail, lang = 'en') {
  const done = l.status === 'COMPLETED' || l.status === 'COMPLETED_LATE';
  return {
    taskId: t.id,
    title: t.title,
    source: t.source as OfficerTaskSource,
    priority: { id: t.priority.id, name: nameIn(t.priority, lang) },
    category: { id: t.category.id, name: nameIn(t.category, lang) },
    startAt: t.startAt,
    endAt: t.endAt,
    status: l.status,
    completedAt: done ? t.completedAt : null,
    completionRemarks: done ? (t.completion?.completionRemarks ?? null) : null,
    reviewStatus: done ? (t.completion?.reviewStatus ?? null) : null,
  };
}

/** Lines of one (officer, date), ordered by status group then start time, with their counts. */
export async function groupLines(lines: LineRow[], lang = 'en', known?: Map<string, Detail>) {
  const details = known ?? (await taskDetails(lines.map((l) => l.taskId)));
  const counts = zero();
  const out = lines
    .filter((l) => details.has(l.taskId))
    .map((l) => {
      counts[COUNT_KEY[l.status]]++;
      return lineOf(l, details.get(l.taskId)!, lang);
    })
    .sort((a, b) => DAILY_ORDER.indexOf(a.status) - DAILY_ORDER.indexOf(b.status) || a.startAt.getTime() - b.startAt.getTime());
  return { counts, tasks: out };
}

// ── Admin (A10) ─────────────────────────────────────────────────────────────
/** from / to defaults (today), to ≤ today, ≤ 31 days. */
function range(q: { from?: string; to?: string }) {
  const today = todayIst();
  const to = q.to ?? (q.from && q.from > today ? q.from : today);
  const from = q.from ?? (to < today ? to : today);
  if (to > today) throw new ValidationError([{ field: 'query.to', message: 'Reports are available for today and earlier dates.' }]);
  if (from > to) throw new ValidationError([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
  if (daysBetween(from, to) + 1 > MAX_DAYS)
    throw new ValidationError([{ field: 'query.to', message: 'Choose a range of 31 days or fewer.' }]);
  return { from, to };
}

function officerWhere(
  access: AccessContext,
  q: { officerId?: string; designationId?: string },
  key: string,
): Prisma.OfficerProfileWhereInput {
  const own = ownershipFilter(access, key).createdById;
  return {
    deletedAt: null,
    ...(own ? { createdById: own } : {}),
    ...(q.officerId ? { id: q.officerId } : {}),
    ...(q.designationId ? { designationId: q.designationId } : {}),
  };
}

/** Every (officer, date) report of the filters, newest date first, then officer name. */
async function reports(access: AccessContext, q: DailySummaryQuery, key: string) {
  const { from, to } = range(q);
  const officers = await prisma.officerProfile.findMany({ where: officerWhere(access, q, key), select: officerRefSelect });
  const byId = new Map(officers.map((o) => [o.id, o]));
  const lines = await dailyWorkLines([...byId.keys()], from, to);
  const groups = new Map<string, LineRow[]>();
  for (const l of lines) {
    const k = `${l.day}|${l.officerId}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(l);
  }
  return [...groups.entries()]
    .map(([k, ls]) => {
      const [day, officerId] = k.split('|') as [string, string];
      return { day, officer: byId.get(officerId)!, lines: ls };
    })
    .sort((a, b) =>
      a.day === b.day
        ? fullName(a.officer).localeCompare(fullName(b.officer)) || a.officer.id.localeCompare(b.officer.id)
        : a.day < b.day
          ? 1
          : -1,
    );
}

export const dailyWorkService = {
  /** Live officers of every status (deactivated ones keep their history), scope applied. */
  async officers(access: AccessContext) {
    const rows = await prisma.officerProfile.findMany({
      where: officerWhere(access, {}, 'officer_daily_reports:list'),
      select: officerRefSelect,
      orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }, { id: 'asc' }],
    });
    return rows.map(officerRef);
  },

  async list(access: AccessContext, q: DailyReportsQuery) {
    const all = await reports(access, q, 'officer_daily_reports:list');
    const page = all.slice((q.page - 1) * q.limit, q.page * q.limit);
    const details = await taskDetails(page.flatMap((r) => r.lines.map((l) => l.taskId)));
    const items = [];
    for (const r of page) items.push({ date: r.day, officer: officerRef(r.officer), ...(await groupLines(r.lines, 'en', details)) });
    return paginated(items, all.length, q.page, q.limit);
  },

  async summary(access: AccessContext, q: DailySummaryQuery) {
    const all = await reports(access, q, 'officer_daily_reports:list');
    const counts = zero();
    for (const r of all) for (const l of r.lines) counts[COUNT_KEY[l.status]]++;
    return counts;
  },

  async export(access: AccessContext, q: ExportDailyReportsQuery, res: Response, client: ClientInfo) {
    const all = await reports(access, q, 'officer_daily_reports:export');
    assertExportSize(all.reduce((n, r) => n + r.lines.length, 0));
    const rows: (string | number | null)[][] = [];
    const details = await taskDetails(all.flatMap((r) => r.lines.map((l) => l.taskId)));
    for (const r of all) {
      const { tasks } = await groupLines(r.lines, 'en', details);
      for (const t of tasks)
        rows.push([
          r.day.split('-').reverse().join('/'),
          r.officer.code,
          fullName(r.officer),
          t.title,
          SOURCE_LABEL[t.source],
          t.priority.name,
          t.category.name,
          istDateTime(t.startAt),
          istDateTime(t.endAt),
          STATUS_LABEL[t.status],
          istDateTime(t.completedAt),
          t.completionRemarks ?? '',
          t.reviewStatus === 'REVIEWED' ? 'Reviewed' : t.reviewStatus === 'NOT_REVIEWED' ? 'Not Reviewed' : '',
        ]);
    }
    await sendExport(
      res,
      q.format,
      'daily-work-reports',
      [
        'Date',
        'Officer code',
        'Officer',
        'Task',
        'Source',
        'Priority',
        'Category',
        'Start',
        'End',
        'Status',
        'Completed at',
        'Remarks',
        'Review status',
      ],
      rows,
    );
    const { format, ...filters } = q;
    await auditService.log({
      actorId: access.userId,
      action: OfficerTaskAudit.DAILY_EXPORTED,
      entityType: TASK_ENTITY,
      newValues: { format, rows: rows.length, filters },
      client,
    });
  },
};
