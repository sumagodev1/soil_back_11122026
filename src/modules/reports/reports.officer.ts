import { prisma } from '../../database/prisma';
import { people } from '../farmers/farmers.shared';
import { dailyWorkLines } from '../officer-tasks/daily-work.service';
import {
  and,
  below,
  C,
  eqId,
  F,
  inList,
  L,
  many,
  officerAreaIn,
  one,
  optionsOf,
  overlapping,
  ownBy,
  perStatus,
  personName,
  q,
  raw,
  S,
  sql,
  sumOf,
  tsIn,
  ymd,
  type Column,
  type ReportDef,
  type Row,
  type RunCtx,
} from './reports.catalog';

/**
 * Officer reports (A17). OWN = the Officer was created by the caller unless stated; deleted officers are left out. Task
 * reports always show the end and the completion date-time in separate columns. No scores, rankings or KPIs.
 */
const app = 'officer' as const;
const officerOwn = (ctx: RunCtx) => and([sql`o.deleted_at IS NULL`, ownBy(ctx, sql`o.created_by`)]);
const taskFilters = [
  F.officer(),
  F.designation(),
  F.select('source', 'Source', optionsOf(L.taskSource)),
  F.master('priorityId', 'Priority', 'task_priority'),
  F.master('categoryId', 'Category', 'task_category'),
];
const taskColumns: Column[] = [
  C.text('title', 'Title'),
  C.text('officer', 'Officer'),
  C.text('position', 'Position'),
  C.status('source', 'Source', L.taskSource),
  C.text('priority', 'Priority'),
  C.text('category', 'Category'),
  C.dt('start', 'Start'),
  C.dt('endAt', 'End date-time'),
  C.dt('completedAt', 'Completion date-time'),
  C.status('status', 'Status', L.officerTaskStatus),
];

async function taskRows(ctx: RunCtx, extra: ReturnType<typeof sql>[], statuses?: string[]) {
  return q(sql`
    SELECT t.id::text AS id, t.title, ${personName('o')} AS officer, ds.name AS position, t.source::text AS source, pr.name AS priority,
           ca.name AS category, t.start_at AS start, t.end_at AS "endAt", t.completed_at AS "completedAt", t.status::text AS status,
           round((EXTRACT(EPOCH FROM (COALESCE(t.completed_at, ${ctx.now}) - t.end_at)) / 3600)::numeric, 1)::float8 AS delay
      FROM sct_officer_tasks t
      JOIN sct_officer_profiles o ON o.id = t.officer_id
      LEFT JOIN sct_designations ds ON ds.id = o.designation_id
      LEFT JOIN sct_master_values pr ON pr.id = t.priority_id
      LEFT JOIN sct_master_values ca ON ca.id = t.category_id
     WHERE ${and([
       officerOwn(ctx),
       tsIn(ctx, sql`t.end_at`),
       eqId(ctx, 'officerId', sql`t.officer_id`),
       eqId(ctx, 'designationId', sql`o.designation_id`),
       statuses ? sql`t.status::text = ANY(${statuses}::text[])` : inList(ctx, 'status', sql`t.status`),
       inList(ctx, 'source', sql`t.source`),
       eqId(ctx, 'priorityId', sql`t.priority_id`),
       eqId(ctx, 'categoryId', sql`t.category_id`),
       ...extra,
     ])}
     ORDER BY t.end_at DESC, t.id`);
}

// ── OFFICER_TASKS ───────────────────────────────────────────────────────────
const OFFICER_TASKS: ReportDef = {
  type: 'OFFICER_TASKS',
  app,
  title: 'Officer task',
  description: 'Officer tasks by end date with priority, category, end and completion date-times and status.',
  sectionKeys: ['officer_tasks:list'],
  date: { label: 'Task end date', required: true },
  filters: [
    F.officer(),
    F.designation(),
    F.location('Officer district'),
    F.multi('status', 'Status', optionsOf(L.officerTaskStatus)),
    ...taskFilters.slice(2),
  ],
  columns: taskColumns,
  async run(ctx) {
    const rows = (await taskRows(ctx, [officerAreaIn('o', await overlapping(ctx)) ?? sql`TRUE`])).map(({ delay: _d, ...r }) => r);
    return {
      columns: taskColumns,
      rows,
      summary: [
        S.n('total', 'Total', rows.length),
        ...perStatus(rows, 'status', L.officerTaskStatus, [
          'PENDING',
          'IN_PROGRESS',
          'COMPLETED',
          'COMPLETED_LATE',
          'OVERDUE',
          'CANCELLED',
        ]),
      ],
    };
  },
};

// ── OVERDUE_LATE_TASKS ──────────────────────────────────────────────────────
const OVERDUE_LATE_TASKS: ReportDef = {
  type: 'OVERDUE_LATE_TASKS',
  app,
  title: 'Overdue & late completion',
  description: 'Officer tasks that are overdue or were completed late, with the delay in hours (completion or now − end).',
  sectionKeys: ['officer_tasks:list'],
  date: { label: 'Task end date', required: true },
  filters: [
    F.officer(),
    F.designation(),
    F.multi('status', 'Status', optionsOf(L.officerTaskStatus, ['OVERDUE', 'COMPLETED_LATE'])),
    ...taskFilters.slice(2),
  ],
  columns: [...taskColumns, C.num('delay', 'Delay (h)')],
  async run(ctx) {
    const rows = await taskRows(ctx, [], many(ctx, 'status')?.length ? many(ctx, 'status') : ['OVERDUE', 'COMPLETED_LATE']);
    return {
      columns: [...taskColumns, C.num('delay', 'Delay (h)')],
      rows,
      summary: perStatus(rows, 'status', L.officerTaskStatus, ['OVERDUE', 'COMPLETED_LATE']),
    };
  },
};

// ── DAILY_WORK ──────────────────────────────────────────────────────────────
const DAILY_WORK: ReportDef = {
  type: 'DAILY_WORK',
  app,
  title: 'Daily work',
  description:
    'One row per officer and day with at least one task, counted by the status at the end of that day (Daily Work Report rules).',
  sectionKeys: ['officer_daily_reports:list'],
  date: { label: 'Date', required: true },
  filters: [F.officer(), F.designation()],
  columns: [
    C.date('date', 'Date'),
    C.text('officer', 'Officer'),
    C.text('position', 'Position'),
    C.num('tasks', 'Tasks'),
    C.num('completed', 'Completed'),
    C.num('completedLate', 'Completed late'),
    C.num('inProgress', 'In progress'),
    C.num('pending', 'Pending'),
    C.num('overdue', 'Overdue'),
  ],
  async run(ctx) {
    const officerId = one(ctx, 'officerId');
    const designationId = one(ctx, 'designationId');
    const officers = await prisma.officerProfile.findMany({
      where: {
        deletedAt: null,
        ...(ctx.own ? { createdById: ctx.own } : {}),
        ...(officerId ? { id: officerId } : {}),
        ...(designationId ? { designationId } : {}),
      },
      select: { id: true, firstName: true, lastName: true, designation: { select: { name: true } } },
    });
    const byId = new Map(officers.map((o) => [o.id, o]));
    const lines = await dailyWorkLines(
      officers.map((o) => o.id),
      ctx.from!,
      ctx.to!,
      ctx.now,
    );
    const groups = new Map<string, Row>();
    const key = {
      COMPLETED: 'completed',
      COMPLETED_LATE: 'completedLate',
      IN_PROGRESS: 'inProgress',
      PENDING: 'pending',
      OVERDUE: 'overdue',
    } as const;
    for (const l of lines) {
      const k = `${l.day}:${l.officerId}`;
      let g = groups.get(k);
      if (!g) {
        const o = byId.get(l.officerId)!;
        g = {
          id: k,
          date: l.day,
          officer: [o.firstName, o.lastName].filter(Boolean).join(' '),
          position: o.designation?.name ?? null,
          tasks: 0,
          completed: 0,
          completedLate: 0,
          inProgress: 0,
          pending: 0,
          overdue: 0,
        };
        groups.set(k, g);
      }
      g.tasks = Number(g.tasks) + 1;
      g[key[l.status]] = Number(g[key[l.status]]) + 1;
    }
    const rows = [...groups.values()].sort(
      (a, b) => String(b.date).localeCompare(String(a.date)) || String(a.officer).localeCompare(String(b.officer)),
    );
    return {
      columns: DAILY_WORK.columns as Column[],
      rows,
      summary: [S.n('officerDays', 'Officer-days', rows.length), S.n('tasks', 'Tasks', sumOf(rows, 'tasks'))],
    };
  },
};

// ── OFFICER_VISITS ──────────────────────────────────────────────────────────
const OFFICER_VISITS: ReportDef = {
  type: 'OFFICER_VISITS',
  app,
  title: 'Farmer visit (with proof & flags)',
  description: 'Officer farm visits with purpose, outcome, photos, location check and follow-up.',
  sectionKeys: ['officer_visits:list'],
  date: { label: 'Visited on', required: true },
  filters: [
    F.officer(),
    F.designation(),
    F.multi('visitType', 'Visit type', optionsOf(L.visitType)),
    F.master('purposeId', 'Purpose', 'visit_purpose_officer'),
    F.multi('locationFlag', 'Location flag', optionsOf(L.locationFlag)),
  ],
  columns: [
    C.dt('visitedAt', 'Visited at'),
    C.text('officer', 'Officer'),
    C.status('visitType', 'Visit type', L.visitType),
    C.text('person', 'Farmer / enquiry'),
    C.text('village', 'Village'),
    C.text('purpose', 'Purpose'),
    C.text('outcome', 'Outcome'),
    C.num('photos', 'Photos'),
    C.status('locationFlag', 'Location flag', L.locationFlag),
    C.num('distance', 'Distance (m)'),
    C.bool('criticalFollowUp', 'Critical follow-up'),
    C.date('nextFollowUp', 'Next follow-up'),
    C.text('adminRemarks', 'Admin remarks'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT v.id::text AS id, v.visited_at AS "visitedAt", ${personName('o')} AS officer, v.visit_type::text AS "visitType",
             CASE WHEN f.id IS NOT NULL THEN concat(${personName('f')}, ' (', f.code, ')') ELSE e.person_name END AS person,
             COALESCE(fv.name, e.village_text) AS village, mv.name AS purpose, v.outcome,
             CASE WHEN jsonb_typeof(v.photos) = 'array' THEN jsonb_array_length(v.photos) ELSE 0 END AS photos,
             v.location_flag::text AS "locationFlag", v.distance_from_farm_m AS distance, v.critical_follow_up AS "criticalFollowUp",
             ${ymd(sql`v.next_follow_up_date`)} AS "nextFollowUp", v.admin_remarks AS "adminRemarks"
        FROM sct_officer_visits v
        JOIN sct_officer_profiles o ON o.id = v.officer_id
        LEFT JOIN sct_farmer_profiles f ON f.id = v.farmer_id
        LEFT JOIN sct_locations fv ON fv.id = f.village_id
        LEFT JOIN sct_farmer_enquiries e ON e.id = v.enquiry_id
        LEFT JOIN sct_master_values mv ON mv.id = v.purpose_id
       WHERE ${and([
         officerOwn(ctx),
         tsIn(ctx, sql`v.visited_at`),
         eqId(ctx, 'officerId', sql`v.officer_id`),
         eqId(ctx, 'designationId', sql`o.designation_id`),
         inList(ctx, 'visitType', sql`v.visit_type`),
         eqId(ctx, 'purposeId', sql`v.purpose_id`),
         inList(ctx, 'locationFlag', sql`v.location_flag`),
       ])}
       ORDER BY v.visited_at DESC, v.id`);
    return {
      columns: OFFICER_VISITS.columns as Column[],
      rows,
      summary: [
        S.n('visits', 'Visits', rows.length),
        S.n('locationMismatch', 'Location mismatch', rows.filter((r) => r.locationFlag === 'LOCATION_MISMATCH').length),
      ],
    };
  },
};

// ── FARMER_ENQUIRIES ────────────────────────────────────────────────────────
const FARMER_ENQUIRIES: ReportDef = {
  type: 'FARMER_ENQUIRIES',
  app,
  title: 'Farmer enquiry',
  description: 'New farmer enquiries recorded by Officers, with their status.',
  sectionKeys: ['officer_visits:list'],
  date: { label: 'Created on', required: true },
  filters: [F.officer(), F.multi('status', 'Status', optionsOf(L.enquiryStatus)), F.location('District / Taluka')],
  columns: [
    C.dt('created', 'Created'),
    C.text('officer', 'Officer'),
    C.text('person', 'Person'),
    C.text('mobile', 'Mobile'),
    C.text('district', 'District'),
    C.text('taluka', 'Taluka'),
    C.text('village', 'Village'),
    C.text('crops', 'Crops of interest'),
    C.status('status', 'Status', L.enquiryStatus),
    C.dt('closedAt', 'Closed at'),
  ],
  async run(ctx) {
    const locs = await below(ctx);
    const rows = await q(sql`
      SELECT e.id::text AS id, e.created_at AS created, ${personName('o')} AS officer, e.person_name AS person, e.mobile,
             dl.name AS district, tl.name AS taluka, e.village_text AS village, e.crops_of_interest AS crops, e.status::text AS status,
             e.closed_at AS "closedAt"
        FROM sct_farmer_enquiries e
        JOIN sct_officer_profiles o ON o.id = e.officer_id
        LEFT JOIN sct_locations dl ON dl.id = e.district_id
        LEFT JOIN sct_locations tl ON tl.id = e.taluka_id
       WHERE ${and([
         officerOwn(ctx),
         tsIn(ctx, sql`e.created_at`),
         eqId(ctx, 'officerId', sql`e.officer_id`),
         inList(ctx, 'status', sql`e.status`),
         locs ? sql`(e.taluka_id = ANY(${locs}::uuid[]) OR e.district_id = ANY(${locs}::uuid[]))` : null,
       ])}
       ORDER BY e.created_at DESC, e.id`);
    return { columns: FARMER_ENQUIRIES.columns as Column[], rows, summary: perStatus(rows, 'status', L.enquiryStatus) };
  },
};

// ── CRITICAL_FOLLOW_UPS ─────────────────────────────────────────────────────
const CRITICAL_FOLLOW_UPS: ReportDef = {
  type: 'CRITICAL_FOLLOW_UPS',
  app,
  title: 'Critical follow-up',
  description: 'Follow-ups of high-priority and critical farmers by Officers. OWN = farmers you created.',
  sectionKeys: ['critical_farmers:list'],
  date: { label: 'Follow-up date', required: true },
  filters: [
    F.officer(),
    F.multi('priority', 'Priority', optionsOf(L.priority, ['HIGH', 'CRITICAL'])),
    F.multi('followUpStatus', 'Follow-up status', optionsOf(L.followUpStatus)),
    F.multi('type', 'Type', optionsOf(L.followUpType)),
  ],
  columns: [
    C.dt('followUpAt', 'Follow-up at'),
    C.text('farmerCode', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.status('priority', 'Priority (current)', L.priority),
    C.text('officer', 'Officer'),
    C.status('type', 'Type', L.followUpType),
    C.text('details', 'Details'),
    C.status('followUpStatus', 'Follow-up status', L.followUpStatus),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT pf.id::text AS id, pf.at AS "followUpAt", f.id::text AS farmer_id, f.code AS "farmerCode", ${personName('f')} AS farmer,
             COALESCE(pr.priority::text, 'NORMAL') AS priority, ${personName('o')} AS officer, pf.type::text AS type, pf.details,
             pr.follow_up_status::text AS "followUpStatus"
        FROM sct_priority_follow_ups pf
        JOIN sct_farmer_profiles f ON f.id = pf.farmer_id
        LEFT JOIN sct_farmer_priorities pr ON pr.farmer_id = f.id
        LEFT JOIN sct_officer_profiles o ON o.id = pf.officer_id
       WHERE ${and([
         sql`f.deleted_at IS NULL`,
         ownBy(ctx, sql`f.created_by`),
         tsIn(ctx, sql`pf.at`),
         eqId(ctx, 'officerId', sql`pf.officer_id`),
         inList(ctx, 'priority', sql`COALESCE(pr.priority::text, 'NORMAL')`),
         inList(ctx, 'followUpStatus', sql`pr.follow_up_status`),
         inList(ctx, 'type', sql`pf.type`),
       ])}
       ORDER BY pf.at DESC, pf.id`);
    return {
      columns: CRITICAL_FOLLOW_UPS.columns as Column[],
      rows: rows.map(({ farmer_id: _f, ...r }) => r),
      summary: [S.n('followUps', 'Follow-ups', rows.length), S.n('farmers', 'Farmers', new Set(rows.map((r) => r.farmer_id)).size)],
    };
  },
};

// ── DISTRIBUTOR_ACTIVITY ────────────────────────────────────────────────────
const DISTRIBUTOR_ACTIVITY: ReportDef = {
  type: 'DISTRIBUTOR_ACTIVITY',
  app,
  title: 'Distributor activity by Officer',
  description:
    'For each Officer and the Distributors mapped to them now: orders, farmer sales, farm visits and completed tasks in the period (no scores).',
  sectionKeys: ['officer_distributor_map:list', 'distributors:list'],
  date: { label: 'Activity date', required: true },
  filters: [F.officer(), F.distributor()],
  columns: [
    C.text('officer', 'Officer'),
    C.text('distributor', 'Distributor'),
    C.text('role', 'Role'),
    C.num('orders', 'Orders'),
    C.money('orderValue', 'Order value'),
    C.num('sales', 'Farmer sales'),
    C.money('salesValue', 'Sales value'),
    C.num('farmVisits', 'Farm visits'),
    C.num('tasksCompleted', 'Tasks completed'),
  ],
  async run(ctx) {
    const x = (col: string) => tsIn(ctx, raw(`x.${col}`));
    const rows = await q(sql`
      SELECT d.id::text AS id, ${personName('o')} AS officer, d.business_name AS distributor, t.name AS role,
             (SELECT COUNT(*)::int FROM sct_orders x WHERE x.buyer_id = d.id AND x.status <> 'DRAFT' AND ${x('submitted_at')}) AS orders,
             (SELECT COALESCE(SUM(x.total_amount), 0)::float8 FROM sct_orders x WHERE x.buyer_id = d.id AND x.status <> 'DRAFT' AND ${x('submitted_at')}) AS "orderValue",
             (SELECT COUNT(*)::int FROM sct_farmer_sales x WHERE x.distributor_id = d.id AND ${x('confirmed_at')}) AS sales,
             (SELECT COALESCE(SUM(x.total_amount), 0)::float8 FROM sct_farmer_sales x WHERE x.distributor_id = d.id AND ${x('confirmed_at')}) AS "salesValue",
             (SELECT COUNT(*)::int FROM sct_distributor_farm_visits x WHERE x.distributor_id = d.id AND ${x('visited_at')}) AS "farmVisits",
             (SELECT COUNT(*)::int FROM sct_distributor_tasks x WHERE x.distributor_id = d.id AND x.status IN ('COMPLETED', 'COMPLETED_LATE')
                AND x.completed_at IS NOT NULL AND ${x('completed_at')}) AS "tasksCompleted"
        FROM sct_distributor_profiles d
        JOIN sct_officer_profiles o ON o.id = d.officer_id
        LEFT JOIN sct_tiers t ON t.id = d.tier_id
       WHERE ${and([
         sql`d.deleted_at IS NULL AND o.deleted_at IS NULL`,
         ownBy(ctx, sql`d.created_by`),
         eqId(ctx, 'officerId', sql`d.officer_id`),
         eqId(ctx, 'distributorId', sql`d.id`),
       ])}
       ORDER BY lower(concat_ws(' ', o.first_name, o.last_name)), d.code`);
    return {
      columns: DISTRIBUTOR_ACTIVITY.columns as Column[],
      rows,
      summary: [
        S.n('distributors', 'Distributors', rows.length),
        S.money('orderValue', 'Order value', sumOf(rows, 'orderValue')),
        S.money('salesValue', 'Sales value', sumOf(rows, 'salesValue')),
      ],
    };
  },
};

// ── WEEKLY_REPORT_REGISTER ──────────────────────────────────────────────────
const WEEKLY_REPORT_REGISTER: ReportDef = {
  type: 'WEEKLY_REPORT_REGISTER',
  app,
  title: 'Weekly report register',
  description: 'Weekly reports submitted by Officers with the Distributors covered and the review.',
  sectionKeys: ['weekly_reports:list'],
  date: { label: 'Submitted on', required: true },
  filters: [F.officer(), F.multi('status', 'Status', optionsOf(L.weeklyStatus)), F.distributor('Distributor covered')],
  columns: [
    C.dt('submittedAt', 'Submitted at'),
    C.text('officer', 'Officer'),
    C.num('files', 'Files'),
    C.text('covered', 'Distributors covered'),
    C.status('status', 'Status', L.weeklyStatus),
    C.text('reviewedBy', 'Reviewed by'),
    C.dt('reviewedAt', 'Reviewed at'),
    C.text('clarificationRemarks', 'Clarification remarks'),
  ],
  async run(ctx) {
    const dist = one(ctx, 'distributorId');
    const list = await q(sql`
      SELECT w.id::text AS id, w.submitted_at AS "submittedAt", ${personName('o')} AS officer, cardinality(w.file_keys) AS files,
             (SELECT string_agg(x.business_name, ', ' ORDER BY x.business_name) FROM sct_distributor_profiles x
               WHERE x.id = ANY(w.covered_distributor_ids)) AS covered,
             w.status::text AS status, w.reviewed_by_id::text AS reviewed_by_id, w.reviewed_at AS "reviewedAt",
             w.clarification_remarks AS "clarificationRemarks"
        FROM sct_weekly_reports w
        JOIN sct_officer_profiles o ON o.id = w.officer_id
       WHERE ${and([
         officerOwn(ctx),
         tsIn(ctx, sql`w.submitted_at`),
         eqId(ctx, 'officerId', sql`w.officer_id`),
         inList(ctx, 'status', sql`w.status`),
         dist ? sql`${dist}::uuid = ANY(w.covered_distributor_ids)` : null,
       ])}
       ORDER BY w.submitted_at DESC, w.id`);
    const users = await people(list.map((r) => r.reviewed_by_id as string | null));
    const rows = list.map(({ reviewed_by_id, ...r }): Row => ({
      ...r,
      reviewedBy: reviewed_by_id ? (users.get(reviewed_by_id as string)?.name ?? null) : null,
    }));
    return { columns: WEEKLY_REPORT_REGISTER.columns as Column[], rows, summary: perStatus(rows, 'status', L.weeklyStatus) };
  },
};

// ── RECOGNITIONS ────────────────────────────────────────────────────────────
const RECOGNITIONS: ReportDef = {
  type: 'RECOGNITIONS',
  app,
  title: 'Recognition history',
  description: 'Officer recognitions sent in the period with the recipients and how many read them. OWN = sent by you.',
  sectionKeys: ['recognitions:list'],
  date: { label: 'Sent on', required: true },
  filters: [F.select('category', 'Category', optionsOf(L.recognition)), F.officer('Officer recognised')],
  columns: [
    C.dt('sentAt', 'Sent at'),
    C.status('category', 'Category', L.recognition),
    C.text('period', 'Period'),
    C.text('officer', 'Officer'),
    C.text('title', 'Title'),
    C.num('recipients', 'Recipients'),
    C.num('read', 'Read'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT r.id::text AS id, r.sent_at AS "sentAt", r.category::text AS category, r.period, ${personName('o')} AS officer, r.title,
             (SELECT COUNT(*)::int FROM sct_recognition_recipients rr WHERE rr.recognition_id = r.id) AS recipients,
             (SELECT COUNT(*)::int FROM sct_recognition_recipients rr WHERE rr.recognition_id = r.id AND rr.read_at IS NOT NULL) AS read
        FROM sct_recognitions r
        JOIN sct_officer_profiles o ON o.id = r.officer_id
       WHERE ${and([
         ownBy(ctx, sql`r.sent_by_id`),
         tsIn(ctx, sql`r.sent_at`),
         inList(ctx, 'category', sql`r.category`),
         eqId(ctx, 'officerId', sql`r.officer_id`),
       ])}
       ORDER BY r.sent_at DESC, r.id`);
    return { columns: RECOGNITIONS.columns as Column[], rows, summary: [S.n('recognitions', 'Recognitions', rows.length)] };
  },
};

// ── OFFICER_LIST ────────────────────────────────────────────────────────────
const OFFICER_LIST: ReportDef = {
  type: 'OFFICER_LIST',
  app,
  title: 'Officer list',
  description: 'Officers with their position, districts, status, login and how many Distributors and farmers they have.',
  sectionKeys: ['officers:list'],
  date: { label: 'Created on', required: false },
  filters: [F.designation(), F.location('District'), F.multi('status', 'Status', optionsOf(L.officerStatus))],
  columns: [
    C.text('code', 'Code'),
    C.text('name', 'Name'),
    C.text('mobile', 'Mobile'),
    C.text('employeeId', 'Employee ID'),
    C.text('position', 'Position'),
    C.text('districts', 'Districts'),
    C.status('status', 'Status', L.profileStatus),
    C.bool('loginAllowed', 'Login allowed'),
    C.dt('lastLogin', 'Last login'),
    C.num('distributors', 'Distributors assigned'),
    C.num('farmers', 'Farmers'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT o.id::text AS id, o.code, ${personName('o')} AS name, o.mobile, o.employee_id AS "employeeId", ds.name AS position,
             (SELECT string_agg(l.name, ', ' ORDER BY l.name) FROM sct_officer_areas oa JOIN sct_locations l ON l.id = oa.location_id
               WHERE oa.officer_id = o.id) AS districts,
             o.status::text AS status, o.login_enabled AS "loginAllowed", u.last_login_at AS "lastLogin",
             (SELECT COUNT(*)::int FROM sct_distributor_profiles d WHERE d.officer_id = o.id AND d.deleted_at IS NULL) AS distributors,
             (SELECT COUNT(*)::int FROM sct_farmer_profiles f WHERE f.officer_id = o.id AND f.deleted_at IS NULL) AS farmers
        FROM sct_officer_profiles o
        LEFT JOIN sct_designations ds ON ds.id = o.designation_id
        LEFT JOIN users u ON u.id = o.user_id
       WHERE ${and([
         officerOwn(ctx),
         tsIn(ctx, sql`o.created_at`),
         eqId(ctx, 'designationId', sql`o.designation_id`),
         officerAreaIn('o', await overlapping(ctx)),
         inList(ctx, 'status', sql`o.status`),
       ])}
       ORDER BY o.code, o.id`);
    const n = (s: string) => rows.filter((r) => r.status === s).length;
    return {
      columns: OFFICER_LIST.columns as Column[],
      rows,
      summary: [
        S.n('total', 'Total', rows.length),
        S.n('active', 'Active', n('ACTIVE')),
        S.n('suspended', 'Suspended', n('SUSPENDED')),
        S.n('deactivated', 'Deactivated', n('DEACTIVATED')),
      ],
    };
  },
};

export const OFFICER_REPORTS: ReportDef[] = [
  OFFICER_TASKS,
  OVERDUE_LATE_TASKS,
  DAILY_WORK,
  OFFICER_VISITS,
  FARMER_ENQUIRIES,
  CRITICAL_FOLLOW_UPS,
  DISTRIBUTOR_ACTIVITY,
  WEEKLY_REPORT_REGISTER,
  RECOGNITIONS,
  OFFICER_LIST,
];
