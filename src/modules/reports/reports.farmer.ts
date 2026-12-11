import { TEMPLATE_EVENTS } from '../notifications/notifications.catalog';
import {
  and,
  below,
  C,
  dayIn,
  eqId,
  F,
  groupRows,
  inList,
  istDate,
  L,
  LOC_PATHS,
  one,
  optionsOf,
  ownBy,
  pct,
  perStatus,
  personName,
  q,
  raw,
  S,
  sql,
  sumOf,
  tsIn,
  ymd,
  anyOf,
  byCountDesc,
  type ReportDef,
  type Row,
  type RunCtx,
} from './reports.catalog';

/** Farmer reports (§10.3). OWN = the farmer was created by the caller unless stated; deleted farmers are left out. */
const app = 'farmer' as const;
const farmerOwn = (ctx: RunCtx) => and([sql`f.deleted_at IS NULL`, ownBy(ctx, sql`f.created_by`)]);

// ── FARMERS ─────────────────────────────────────────────────────────────────
const FARMERS: ReportDef = {
  type: 'FARMERS',
  app,
  title: 'Farmers',
  description: 'Farmers with their village, Officer, Distributor, source and status.',
  sectionKeys: ['farmers:list'],
  date: { label: 'Registered on', required: false },
  filters: [
    F.location(),
    F.officer(),
    F.distributor(),
    F.multi('status', 'Status', optionsOf(L.profileStatus)),
    F.select('source', 'Source', optionsOf(L.source)),
  ],
  columns: [
    C.text('code', 'Farmer ID'),
    C.text('name', 'Name'),
    C.text('mobile', 'Mobile'),
    C.text('village', 'Village'),
    C.text('taluka', 'Taluka'),
    C.text('district', 'District'),
    C.text('officer', 'Officer'),
    C.text('distributor', 'Distributor'),
    C.status('source', 'Source', L.source),
    C.status('status', 'Status', L.profileStatus),
    C.date('registeredOn', 'Registered on'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT f.id::text AS id, f.code, ${personName('f')} AS name, f.mobile, lp.village, lp.taluka, lp.district,
             ${personName('o')} AS officer, d.business_name AS distributor, f.source::text AS source, f.status::text AS status,
             ${istDate(sql`f.created_at`)} AS "registeredOn"
        FROM sct_farmer_profiles f
        LEFT JOIN lp ON lp.id = f.village_id
        LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
        LEFT JOIN sct_distributor_profiles d ON d.id = f.distributor_id
       WHERE ${and([
         farmerOwn(ctx),
         tsIn(ctx, sql`f.created_at`),
         anyOf(sql`f.village_id`, await below(ctx)),
         eqId(ctx, 'officerId', sql`f.officer_id`),
         eqId(ctx, 'distributorId', sql`f.distributor_id`),
         inList(ctx, 'status', sql`f.status`),
         inList(ctx, 'source', sql`f.source`),
       ])}
       ORDER BY f.code, f.id`);
    return {
      columns: FARMERS.columns as never,
      rows,
      summary: [
        S.n('total', 'Total', rows.length),
        S.n('active', 'Active', rows.filter((r) => r.status === 'ACTIVE').length),
        S.n('app', 'App', rows.filter((r) => r.source === 'APP').length),
        S.n('manual', 'Manual', rows.filter((r) => r.source === 'MANUAL').length),
      ],
    };
  },
};

// ── FARMER_REGISTRATIONS ────────────────────────────────────────────────────
const REG_GROUPS = { date: 'Date', district: 'District', taluka: 'Taluka', officer: 'Officer', distributor: 'Distributor' };
const FARMER_REGISTRATIONS: ReportDef = {
  type: 'FARMER_REGISTRATIONS',
  app,
  title: 'Registrations',
  description: 'Farmer registrations by date, District, Taluka, Officer or Distributor, with how many are active now.',
  sectionKeys: ['farmers:list'],
  date: { label: 'Registered on', required: true },
  filters: [F.groupBy(optionsOf(REG_GROUPS), 'date'), F.location(), F.officer(), F.distributor()],
  columns: [C.date('group', 'Date'), C.num('registrations', 'Registrations'), C.num('active', 'Active now')],
  async run(ctx) {
    const by = (one(ctx, 'groupBy') ?? 'date') as keyof typeof REG_GROUPS;
    const list = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT f.id::text AS id, f.status::text AS status, ${istDate(sql`f.created_at`)} AS day,
             lp.district_id, lp.district, lp.taluka_id, lp.taluka, o.id::text AS officer_id, ${personName('o')} AS officer,
             d.id::text AS distributor_id, d.business_name AS distributor
        FROM sct_farmer_profiles f
        LEFT JOIN lp ON lp.id = f.village_id
        LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
        LEFT JOIN sct_distributor_profiles d ON d.id = f.distributor_id
       WHERE ${and([
         farmerOwn(ctx),
         tsIn(ctx, sql`f.created_at`),
         anyOf(sql`f.village_id`, await below(ctx)),
         eqId(ctx, 'officerId', sql`f.officer_id`),
         eqId(ctx, 'distributorId', sql`f.distributor_id`),
       ])}`);
    const keyOf = {
      date: ['day', 'day'],
      district: ['district_id', 'district'],
      taluka: ['taluka_id', 'taluka'],
      officer: ['officer_id', 'officer'],
      distributor: ['distributor_id', 'distributor'],
    }[by];
    const empty = { date: '', district: 'No District', taluka: 'No Taluka', officer: 'No Officer', distributor: 'No Distributor' }[by];
    let rows = groupRows(list, keyOf[0]!, keyOf[1]!, empty, (g) => ({
      registrations: g.length,
      active: g.filter((r) => r.status === 'ACTIVE').length,
    }));
    rows = by === 'date' ? rows.sort((a, b) => String(a.group).localeCompare(String(b.group))) : rows.sort(byCountDesc('registrations'));
    return {
      columns: [
        by === 'date' ? C.date('group', 'Date') : C.text('group', REG_GROUPS[by]),
        C.num('registrations', 'Registrations'),
        C.num('active', 'Active now'),
      ],
      rows,
      summary: [S.n('total', 'Total registrations', list.length)],
    };
  },
};

// ── SCHEDULE_ACTIVITIES ─────────────────────────────────────────────────────
const SCHEDULE_GROUPS = { none: 'Activities', crop: 'Crop', officer: 'Officer', district: 'District' };
const activityStatus = (ctx: RunCtx) => sql`(CASE
  WHEN a.status = 'COMPLETED' THEN 'COMPLETED'
  WHEN a.status = 'MISSED' OR a.window_end_date < ${ctx.today}::date THEN 'MISSED'
  WHEN a.due_date > ${ctx.today}::date THEN 'UPCOMING'
  ELSE 'DUE_TODAY' END)`;
const scheduleCounts = (g: Row[]) => {
  const completed = g.filter((r) => r.status === 'COMPLETED').length;
  const missed = g.filter((r) => r.status === 'MISSED').length;
  return {
    due: g.length,
    completed,
    completedLate: g.filter((r) => r.status === 'COMPLETED' && r.completedLate).length,
    upcoming: g.filter((r) => r.status === 'UPCOMING' || r.status === 'DUE_TODAY').length,
    missed,
    compliance: pct(completed, completed + missed),
  };
};
const SCHEDULE_ACTIVITIES: ReportDef = {
  type: 'SCHEDULE_ACTIVITIES',
  app,
  title: 'Schedule activities',
  description: 'Crop schedule activities due in the period: completed, completed late, upcoming and missed, with compliance %.',
  sectionKeys: ['schedule_monitoring:list'],
  date: { label: 'Due date', required: true },
  filters: [
    F.groupBy(optionsOf(SCHEDULE_GROUPS), 'none'),
    F.multi('status', 'Status', optionsOf(L.activityStatus)),
    F.crop(),
    F.officer(),
    F.location(),
  ],
  columns: [
    C.text('farmerCode', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.text('village', 'Village'),
    C.text('crop', 'Crop'),
    C.date('plantationDate', 'Plantation date'),
    C.text('activity', 'Activity'),
    C.date('dueDate', 'Due date'),
    C.date('windowEnd', 'Window end'),
    C.status('status', 'Status', L.activityStatus),
    C.dt('completedAt', 'Completed at'),
    C.bool('completedLate', 'Completed late'),
  ],
  async run(ctx) {
    const by = (one(ctx, 'groupBy') ?? 'none') as keyof typeof SCHEDULE_GROUPS;
    const st = activityStatus(ctx);
    const list = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT a.id::text AS id, f.code AS "farmerCode", ${personName('f')} AS farmer, lp.village, c.id::text AS crop_id, c.name AS crop,
             ${ymd(sql`pl.plantation_date`)} AS "plantationDate", sa.title->>'en' AS activity, ${ymd(sql`a.due_date`)} AS "dueDate",
             ${ymd(sql`a.window_end_date`)} AS "windowEnd", ${st} AS status, a.completed_at AS "completedAt", a.completed_late AS "completedLate",
             o.id::text AS officer_id, ${personName('o')} AS officer, lp.district_id, lp.district
        FROM sct_plantation_activities a
        JOIN sct_farmer_profiles f ON f.id = a.farmer_id
        JOIN sct_plantations pl ON pl.id = a.plantation_id
        JOIN sct_schedule_activities sa ON sa.id = a.schedule_activity_id
        LEFT JOIN sct_crops c ON c.id = pl.crop_id
        LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
        LEFT JOIN lp ON lp.id = f.village_id
       WHERE ${and([
         sql`a.superseded_at IS NULL AND pl.deleted_at IS NULL`,
         farmerOwn(ctx),
         dayIn(ctx, sql`a.due_date`),
         inList(ctx, 'status', st),
         eqId(ctx, 'cropId', sql`pl.crop_id`),
         eqId(ctx, 'officerId', sql`f.officer_id`),
         anyOf(sql`f.village_id`, await below(ctx)),
       ])}
       ORDER BY a.due_date, f.code, a.id`);
    const all = scheduleCounts(list);
    const summary = [
      S.n('due', 'Due', all.due),
      S.n('completed', 'Completed', all.completed),
      S.n('missed', 'Missed', all.missed),
      S.pct('compliance', 'Compliance %', all.compliance),
    ];
    if (by === 'none') return { columns: SCHEDULE_ACTIVITIES.columns as never, rows: list, summary };
    const keys = {
      crop: ['crop_id', 'crop', 'No crop'],
      officer: ['officer_id', 'officer', 'No Officer'],
      district: ['district_id', 'district', 'No District'],
    }[by];
    const rows = groupRows(list, keys[0]!, keys[1]!, keys[2]!, scheduleCounts).sort(byCountDesc('due'));
    return {
      columns: [
        C.text('group', SCHEDULE_GROUPS[by]),
        C.num('due', 'Due'),
        C.num('completed', 'Completed'),
        C.num('completedLate', 'Completed late'),
        C.num('upcoming', 'Upcoming'),
        C.num('missed', 'Missed'),
        C.pct('compliance', 'Compliance %'),
      ],
      rows,
      summary,
    };
  },
};

// ── MISSED_LATE_REGISTRATIONS ───────────────────────────────────────────────
const MISSED_LATE_REGISTRATIONS: ReportDef = {
  type: 'MISSED_LATE_REGISTRATIONS',
  app,
  title: 'Missed & late registrations',
  description: 'Schedule alerts raised in the period: missed activities, late registrations and plantations without a schedule.',
  sectionKeys: ['schedule_alerts:list'],
  date: { label: 'Raised on', required: true },
  filters: [
    F.multi('type', 'Alert type', optionsOf(L.alertType)),
    F.multi('status', 'Status', optionsOf(L.alertStatus)),
    F.crop(),
    F.officer(),
    F.location(),
  ],
  columns: [
    C.dt('raisedOn', 'Raised on'),
    C.status('type', 'Alert type', L.alertType),
    C.text('farmerCode', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.text('mobile', 'Mobile'),
    C.text('villagePath', 'Village path'),
    C.text('officer', 'Officer'),
    C.text('crop', 'Crop'),
    C.date('plantationDate', 'Plantation date'),
    C.num('missedCount', 'Missed count'),
    C.status('status', 'Status', L.alertStatus),
    C.dt('closedAt', 'Closed at'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT sa.id::text AS id, sa.created_at AS "raisedOn", sa.type::text AS type, f.code AS "farmerCode", ${personName('f')} AS farmer,
             f.mobile, lp.path AS "villagePath", ${personName('o')} AS officer, c.name AS crop,
             ${ymd(sql`pl.plantation_date`)} AS "plantationDate", sa.missed_count AS "missedCount", sa.status::text AS status,
             sa.closed_at AS "closedAt"
        FROM sct_schedule_alerts sa
        JOIN sct_farmer_profiles f ON f.id = sa.farmer_id
        JOIN sct_plantations pl ON pl.id = sa.plantation_id
        LEFT JOIN sct_crops c ON c.id = pl.crop_id
        LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
        LEFT JOIN lp ON lp.id = f.village_id
       WHERE ${and([
         farmerOwn(ctx),
         tsIn(ctx, sql`sa.created_at`),
         inList(ctx, 'type', sql`sa.type`),
         inList(ctx, 'status', sql`sa.status`),
         eqId(ctx, 'cropId', sql`pl.crop_id`),
         eqId(ctx, 'officerId', sql`f.officer_id`),
         anyOf(sql`f.village_id`, await below(ctx)),
       ])}
       ORDER BY sa.created_at DESC, sa.id`);
    return { columns: MISSED_LATE_REGISTRATIONS.columns as never, rows, summary: perStatus(rows, 'type', L.alertType) };
  },
};

// ── FARMER_EDUCATION ────────────────────────────────────────────────────────
const EDU_GROUPS = { farmer: 'Farmer', content: 'Content', district: 'District', officer: 'Officer' };
const FARMER_EDUCATION: ReportDef = {
  type: 'FARMER_EDUCATION',
  app,
  title: 'Education progress',
  description:
    'Mandatory farmer videos and articles (live versions): completed, in progress and not started per farmer, item, District or Officer. Farmers = active farmers with an app login.',
  sectionKeys: ['edu_farmer:list'],
  date: null,
  filters: [F.groupBy(optionsOf(EDU_GROUPS), 'farmer'), F.location(), F.officer()],
  columns: [
    C.text('code', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.text('district', 'District'),
    C.text('officer', 'Officer'),
    C.num('items', 'Mandatory items'),
    C.num('completed', 'Completed'),
    C.num('inProgress', 'In progress'),
    C.num('notStarted', 'Not started'),
    C.pct('completion', 'Completion %'),
  ],
  async run(ctx) {
    const by = (one(ctx, 'groupBy') ?? 'farmer') as keyof typeof EDU_GROUPS;
    const farmerWhere = and([
      farmerOwn(ctx),
      sql`f.status = 'ACTIVE' AND f.login_enabled AND u.is_active AND u.deleted_at IS NULL`,
      anyOf(sql`f.village_id`, await below(ctx)),
      eqId(ctx, 'officerId', sql`f.officer_id`),
    ]);
    const fa = sql`
      fa AS (
        SELECT f.id, f.code, ${personName('f')} AS farmer, f.user_id, lp.district_id, lp.district, o.id::text AS officer_id,
               ${personName('o')} AS officer
          FROM sct_farmer_profiles f
          JOIN users u ON u.id = f.user_id
          LEFT JOIN lp ON lp.id = f.village_id
          LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
         WHERE ${farmerWhere}
      )`;
    const [farmers, pairs] = await Promise.all([
      q(
        sql`WITH RECURSIVE ${LOC_PATHS}, ${fa} SELECT id::text AS id, code, farmer, district_id, district, officer_id, officer FROM fa ORDER BY code`,
      ),
      q(sql`
        WITH RECURSIVE ${LOC_PATHS}, ${fa},
        items AS (
          SELECT i.id, i.kind::text AS kind, COALESCE(i.required_version, 1) AS rv, i.sequence,
                 COALESCE(i.live_snapshot->'title'->>'en', i.title->>'en') AS title,
                 COALESCE((i.live_snapshot->>'isMandatory')::boolean, false) AS mandatory
            FROM sct_content_items i
           WHERE i.kind IN ('FARMER_VIDEO', 'FARMER_ARTICLE') AND i.is_live AND i.live_snapshot IS NOT NULL
        )
        SELECT fa.id::text AS farmer_id, i.id::text AS item_id, i.kind, i.title, i.mandatory, i.sequence, pr.s, pr.wp
          FROM fa CROSS JOIN items i
          LEFT JOIN LATERAL (
            SELECT CASE WHEN bool_or(cp.completed_at IS NOT NULL OR cp.status IN ('COMPLETED', 'READ')) THEN 'C'
                        WHEN COUNT(*) > 0 THEN 'P' ELSE 'N' END AS s,
                   COALESCE(MAX(cp.watched_percent), 0)::float8 AS wp
              FROM sct_content_progress cp
             WHERE cp.content_id = i.id AND cp.user_id = fa.user_id AND cp.version >= i.rv
          ) pr ON TRUE`),
    ]);
    const mandatory = pairs.filter((p) => p.mandatory);
    const byFarmer = new Map<string, Row[]>();
    for (const p of mandatory) byFarmer.set(p.farmer_id as string, [...(byFarmer.get(p.farmer_id as string) ?? []), p]);
    const farmerRow = (f: Row) => {
      const mine = byFarmer.get(f.id as string) ?? [];
      const completed = mine.filter((p) => p.s === 'C').length;
      return {
        ...f,
        items: mine.length,
        completed,
        inProgress: mine.filter((p) => p.s === 'P').length,
        notStarted: mine.filter((p) => p.s === 'N').length,
        completion: pct(completed, mine.length),
        full: mine.length > 0 && completed === mine.length,
      };
    };
    const perFarmer = farmers.map(farmerRow);
    const doneAll = mandatory.filter((p) => p.s === 'C').length;
    const summary = [
      S.n('farmers', 'Farmers', farmers.length),
      S.n('fullyCompleted', 'Fully completed', perFarmer.filter((r) => r.full).length),
      S.pct('completion', 'Completion %', pct(doneAll, mandatory.length)),
    ];
    if (by === 'farmer') return { columns: FARMER_EDUCATION.columns as never, rows: perFarmer.map(({ full: _f, ...r }) => r), summary };
    if (by === 'content') {
      const items = groupRows(pairs, 'item_id', 'title', '', (g) => {
        const completed = g.filter((p) => p.s === 'C').length;
        const video = g[0]!.kind === 'FARMER_VIDEO';
        return {
          type: g[0]!.kind,
          sequence: g[0]!.sequence,
          farmers: g.length,
          completed,
          inProgress: g.filter((p) => p.s === 'P').length,
          notStarted: g.filter((p) => p.s === 'N').length,
          completion: pct(completed, g.length),
          avgWatched: video && g.length ? Math.round((sumOf(g, 'wp') / g.length) * 10) / 10 : null,
        };
      }).sort((a, b) => Number(a.sequence) - Number(b.sequence) || String(a.group).localeCompare(String(b.group)));
      return {
        columns: [
          C.text('group', 'Title'),
          C.status('type', 'Type', L.contentType),
          C.num('farmers', 'Farmers'),
          C.num('completed', 'Completed'),
          C.num('inProgress', 'In progress'),
          C.num('notStarted', 'Not started'),
          C.pct('completion', 'Completion %'),
          C.pct('avgWatched', 'Avg watched %'),
        ],
        rows: items.map(({ sequence: _s, ...r }) => r),
        summary,
      };
    }
    const keys = by === 'district' ? ['district_id', 'district', 'No District'] : ['officer_id', 'officer', 'No Officer'];
    const rows = groupRows(perFarmer as Row[], keys[0]!, keys[1]!, keys[2]!, (g) => {
      const items = sumOf(g, 'items');
      return { farmers: g.length, fullyCompleted: g.filter((r) => r.full).length, completion: pct(sumOf(g, 'completed'), items) };
    }).sort(byCountDesc('farmers'));
    return {
      columns: [
        C.text('group', EDU_GROUPS[by]),
        C.num('farmers', 'Farmers'),
        C.num('fullyCompleted', 'Fully completed'),
        C.pct('completion', 'Completion %'),
      ],
      rows,
      summary,
    };
  },
};

// ── FARMER_NOTIFICATIONS ────────────────────────────────────────────────────
const FARMER_CODES = TEMPLATE_EVENTS.filter((t) => t.app === 'FARMER');
const FARMER_NOTIFICATIONS: ReportDef = {
  type: 'FARMER_NOTIFICATIONS',
  app,
  title: 'Notification delivery & read summary',
  description:
    'In-app notifications sent to farmers: one row per admin message and per automatic event, with how many were read. Notifications older than the retention days are not counted.',
  sectionKeys: ['notifications:list'],
  date: { label: 'Sent on', required: true },
  filters: [
    F.select(
      'type',
      'Source',
      [
        { value: 'all', label: 'All' },
        { value: 'campaign', label: 'Admin messages' },
        { value: 'automatic', label: 'Automatic' },
      ],
      'all',
    ),
  ],
  columns: [
    C.status('source', 'Source', L.notificationSource),
    C.text('title', 'Title or event'),
    C.num('sent', 'Sent'),
    C.num('read', 'Read'),
    C.pct('readPercent', 'Read %'),
  ],
  async run(ctx) {
    const type = one(ctx, 'type') ?? 'all';
    const range = tsIn(ctx, sql`n.created_at`);
    const [campaigns, automatic] = await Promise.all([
      type === 'automatic'
        ? ([] as Row[])
        : q(sql`
            SELECT c.id::text AS id, 'CAMPAIGN' AS source, c.title, COUNT(*)::int AS sent, COUNT(n.read_at)::int AS read
              FROM sct_notifications n JOIN sct_notification_campaigns c ON c.id = n.campaign_id
             WHERE ${and([sql`c.app = 'FARMER'`, range, ownBy(ctx, sql`c.created_by`)])}
             GROUP BY c.id, c.title`),
      type === 'campaign' || ctx.own
        ? ([] as Row[])
        : q(sql`
            SELECT n.type AS id, 'AUTOMATIC' AS source, n.type AS title, COUNT(*)::int AS sent, COUNT(n.read_at)::int AS read
              FROM sct_notifications n
             WHERE ${and([sql`n.campaign_id IS NULL`, sql`n.type = ANY(${FARMER_CODES.map((t) => t.code)}::text[])`, range])}
             GROUP BY n.type`),
    ]);
    const names = new Map(FARMER_CODES.map((t) => [t.code, t.name]));
    const merged: Row[] = [...campaigns, ...automatic.map((r): Row => ({ ...r, title: names.get(r.title as string) ?? r.title }))];
    const rows: Row[] = merged
      .map((r): Row => ({ ...r, readPercent: pct(Number(r.read), Number(r.sent)) }))
      .sort((a, b) => Number(b.sent) - Number(a.sent) || String(a.title).localeCompare(String(b.title)));
    const sent = sumOf(rows, 'sent');
    const read = sumOf(rows, 'read');
    return {
      columns: FARMER_NOTIFICATIONS.columns as never,
      rows,
      summary: [S.n('sent', 'Sent', sent), S.n('read', 'Read', read), S.pct('readPercent', 'Read %', pct(read, sent))],
    };
  },
};

// ── TICKETS ─────────────────────────────────────────────────────────────────
const TICKETS: ReportDef = {
  type: 'TICKETS',
  app,
  title: 'Tickets by category & status',
  description: 'Farmer complaints and queries created in the period, per category and status.',
  sectionKeys: ['support_tickets:list'],
  date: { label: 'Created on', required: true },
  filters: [
    F.select('requestType', 'Request type', optionsOf(L.requestType)),
    F.multi('status', 'Status', optionsOf(L.ticketStatus)),
    F.location(),
  ],
  columns: [
    C.status('requestType', 'Request type', L.requestType),
    C.text('category', 'Category'),
    C.num('open', 'Open'),
    C.num('inProgress', 'In progress'),
    C.num('resolved', 'Resolved'),
    C.num('closed', 'Closed'),
    C.num('total', 'Total'),
    C.num('repeated', 'Repeated'),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT concat(t.request_type::text, ':', mv.id::text) AS id, t.request_type::text AS "requestType", mv.name AS category,
             COUNT(*) FILTER (WHERE t.status = 'OPEN')::int AS open,
             COUNT(*) FILTER (WHERE t.status = 'IN_PROGRESS')::int AS "inProgress",
             COUNT(*) FILTER (WHERE t.status = 'RESOLVED')::int AS resolved,
             COUNT(*) FILTER (WHERE t.status = 'CLOSED')::int AS closed,
             COUNT(*)::int AS total, COUNT(*) FILTER (WHERE t.is_repeated)::int AS repeated
        FROM sct_support_tickets t
        JOIN sct_farmer_profiles f ON f.id = t.farmer_id
        LEFT JOIN sct_master_values mv ON mv.id = t.type_id
       WHERE ${and([
         farmerOwn(ctx),
         tsIn(ctx, sql`t.created_at`),
         inList(ctx, 'requestType', sql`t.request_type`),
         inList(ctx, 'status', sql`t.status`),
         anyOf(sql`f.village_id`, await below(ctx)),
       ])}
       GROUP BY t.request_type, mv.id, mv.name
       ORDER BY t.request_type, total DESC, mv.name`);
    return {
      columns: TICKETS.columns as never,
      rows,
      summary: [
        S.n('total', 'Total', sumOf(rows, 'total')),
        S.n('open', 'Open', sumOf(rows, 'open')),
        S.n('resolved', 'Resolved', sumOf(rows, 'resolved')),
      ],
    };
  },
};

// ── REPEATED_COMPLAINTS ─────────────────────────────────────────────────────
const REPEAT_GROUPS = { type: 'Complaint type', farmer: 'Farmer', district: 'District' };
const REPEATED_COMPLAINTS: ReportDef = {
  type: 'REPEATED_COMPLAINTS',
  app,
  title: 'Repeated complaints',
  description: 'Complaints marked as repeated, per complaint type, farmer or District.',
  sectionKeys: ['support_tickets:list'],
  date: { label: 'Created on', required: true },
  filters: [F.groupBy(optionsOf(REPEAT_GROUPS), 'type'), F.location()],
  columns: [
    C.text('group', 'Complaint type'),
    C.num('complaints', 'Repeated complaints'),
    C.num('farmers', 'Farmers'),
    C.dt('latestOn', 'Latest on'),
  ],
  async run(ctx) {
    const by = (one(ctx, 'groupBy') ?? 'type') as keyof typeof REPEAT_GROUPS;
    const list = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT t.id::text AS id, t.created_at, f.id::text AS farmer_id, concat(${personName('f')}, ' (', f.code, ')') AS farmer,
             mv.id::text AS type_id, mv.name AS type, lp.district_id, lp.district
        FROM sct_support_tickets t
        JOIN sct_farmer_profiles f ON f.id = t.farmer_id
        LEFT JOIN sct_master_values mv ON mv.id = t.type_id
        LEFT JOIN lp ON lp.id = f.village_id
       WHERE ${and([
         farmerOwn(ctx),
         sql`t.is_repeated AND t.request_type = 'COMPLAINT'`,
         tsIn(ctx, sql`t.created_at`),
         anyOf(sql`f.village_id`, await below(ctx)),
       ])}`);
    const keys = {
      type: ['type_id', 'type', 'No type'],
      farmer: ['farmer_id', 'farmer', ''],
      district: ['district_id', 'district', 'No District'],
    }[by];
    const rows = groupRows(list, keys[0]!, keys[1]!, keys[2]!, (g) => ({
      complaints: g.length,
      farmers: new Set(g.map((r) => r.farmer_id)).size,
      latestOn: g.reduce<Date | null>((m, r) => (!m || (r.created_at as Date) > m ? (r.created_at as Date) : m), null),
    })).sort(byCountDesc('complaints'));
    return {
      columns: [
        C.text('group', REPEAT_GROUPS[by]),
        C.num('complaints', 'Repeated complaints'),
        C.num('farmers', 'Farmers'),
        C.dt('latestOn', 'Latest on'),
      ],
      rows,
      summary: [S.n('total', 'Total', list.length)],
    };
  },
};

// ── DISTRIBUTOR_CONTACTS ────────────────────────────────────────────────────
const DISTRIBUTOR_CONTACTS: ReportDef = {
  type: 'DISTRIBUTOR_CONTACTS',
  app,
  title: 'Distributor Call / WhatsApp / Directions clicks',
  description: 'Every Call, WhatsApp and Directions click of farmers on their Distributor in the Farmer app.',
  sectionKeys: ['farmers:list', 'distributors:list'],
  date: { label: 'Clicked on', required: true },
  filters: [F.multi('action', 'Action', optionsOf(L.contactAction)), F.distributor(), F.location()],
  columns: [
    C.dt('time', 'Time'),
    C.text('farmerCode', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.text('distributorCode', 'Distributor code'),
    C.text('distributor', 'Distributor'),
    C.status('action', 'Action', L.contactAction),
  ],
  async run(ctx) {
    const rows = await q(sql`
      SELECT l.id::text AS id, l.at AS time, f.code AS "farmerCode", ${personName('f')} AS farmer, d.code AS "distributorCode",
             d.business_name AS distributor, l.action::text AS action
        FROM sct_distributor_contact_logs l
        JOIN sct_farmer_profiles f ON f.id = l.farmer_id
        JOIN sct_distributor_profiles d ON d.id = l.distributor_id
       WHERE ${and([
         farmerOwn(ctx),
         tsIn(ctx, sql`l.at`),
         inList(ctx, 'action', sql`l.action`),
         eqId(ctx, 'distributorId', sql`l.distributor_id`),
         anyOf(sql`f.village_id`, await below(ctx)),
       ])}
       ORDER BY l.at DESC, l.id`);
    return { columns: DISTRIBUTOR_CONTACTS.columns as never, rows, summary: perStatus(rows, 'action', L.contactAction) };
  },
};

// ── FARMER_VISIT_REQUESTS ───────────────────────────────────────────────────
const FARMER_VISIT_REQUESTS: ReportDef = {
  type: 'FARMER_VISIT_REQUESTS',
  app,
  title: 'Visits by status and Distributor',
  description: 'Farm visit requests of farmers to their Distributor by visit date: scheduled, done, not completed and cancelled.',
  sectionKeys: ['farm_visits:list'],
  date: { label: 'Visit date', required: true },
  filters: [
    F.groupBy(optionsOf({ none: 'Requests', distributor: 'Distributor' }), 'none'),
    F.multi('status', 'Status', optionsOf(L.farmerVisitStatus)),
    F.distributor(),
    F.location(),
  ],
  columns: [
    C.date('visitDate', 'Visit date'),
    C.text('farmer', 'Farmer'),
    C.text('village', 'Village'),
    C.text('distributor', 'Distributor'),
    C.status('status', 'Status', L.farmerVisitStatus),
    C.dt('farmerDoneAt', 'Farmer marked done'),
    C.dt('distributorDoneAt', 'Distributor visit'),
    C.text('cancelReason', 'Cancel reason'),
  ],
  async run(ctx) {
    const list = await q(sql`
      WITH RECURSIVE ${LOC_PATHS}
      SELECT r.id::text AS id, ${ymd(sql`r.visit_date`)} AS "visitDate", concat(${personName('f')}, ' (', f.code, ')') AS farmer, lp.village,
             d.id::text AS distributor_id, d.business_name AS distributor, r.status::text AS status, r.farmer_done_at AS "farmerDoneAt",
             r.distributor_done_at AS "distributorDoneAt", r.cancel_reason AS "cancelReason"
        FROM sct_farm_visit_requests r
        JOIN sct_farmer_profiles f ON f.id = r.farmer_id
        JOIN sct_distributor_profiles d ON d.id = r.distributor_id
        LEFT JOIN lp ON lp.id = f.village_id
       WHERE ${and([
         sql`f.deleted_at IS NULL`,
         ownBy(ctx, sql`d.created_by`),
         dayIn(ctx, sql`r.visit_date`),
         inList(ctx, 'status', sql`r.status`),
         eqId(ctx, 'distributorId', sql`r.distributor_id`),
         anyOf(sql`f.village_id`, await below(ctx)),
       ])}
       ORDER BY r.visit_date DESC, r.id`);
    const summary = perStatus(list, 'status', L.farmerVisitStatus);
    if ((one(ctx, 'groupBy') ?? 'none') === 'none') return { columns: FARMER_VISIT_REQUESTS.columns as never, rows: list, summary };
    const rows = groupRows(list, 'distributor_id', 'distributor', '', (g) => ({
      total: g.length,
      scheduled: g.filter((r) => r.status === 'SCHEDULED').length,
      visitDone: g.filter((r) => r.status === 'VISIT_DONE').length,
      notCompleted: g.filter((r) => r.status === 'NOT_COMPLETED').length,
      cancelled: g.filter((r) => r.status === 'CANCELLED').length,
    })).sort(byCountDesc('total'));
    return {
      columns: [
        C.text('group', 'Distributor'),
        C.num('total', 'Total'),
        C.num('scheduled', 'Scheduled'),
        C.num('visitDone', 'Visit done'),
        C.num('notCompleted', 'Not completed'),
        C.num('cancelled', 'Cancelled'),
      ],
      rows,
      summary,
    };
  },
};

// ── Meetings (farmer and distributor families) ──────────────────────────────
export const meetingStatus = (ctx: RunCtx) => sql`(CASE
  WHEN m.status = 'CANCELLED' THEN 'CANCELLED'
  WHEN ${ctx.now} < m.start_at THEN 'SCHEDULED'
  WHEN ${ctx.now} < m.end_at THEN 'LIVE'
  ELSE 'COMPLETED' END)`;
export async function meetingRows(ctx: RunCtx, meetingApp: 'FARMER' | 'DISTRIBUTOR') {
  const who = raw(meetingApp === 'FARMER' ? 'farmer_id' : 'distributor_id');
  const st = meetingStatus(ctx);
  return q(sql`
    SELECT m.id::text AS id, m.title, m.type::text AS type, m.start_at AS start, m.duration_minutes AS duration,
           m.audience_label AS audience, ${st} AS status, m.target_count AS targeted,
           (SELECT COUNT(DISTINCT j.${who})::int FROM sct_meeting_join_attempts j WHERE j.meeting_id = m.id AND j.${who} IS NOT NULL) AS joined
      FROM sct_meetings m
     WHERE ${and([
       sql`m.app::text = ${meetingApp}`,
       ownBy(ctx, sql`m.created_by_id`),
       tsIn(ctx, sql`m.start_at`),
       inList(ctx, 'type', sql`m.type`),
       inList(ctx, 'status', st),
     ])}
     ORDER BY m.start_at DESC, m.id`);
}
const FARMER_MEETINGS: ReportDef = {
  type: 'FARMER_MEETINGS',
  app,
  title: 'Meetings & joins',
  description: 'Farmer meetings by start date with how many targeted farmers joined.',
  sectionKeys: ['meetings:list'],
  date: { label: 'Start date', required: true },
  filters: [F.select('type', 'Type', optionsOf(L.meetingType)), F.multi('status', 'Status', optionsOf(L.meetingStatus))],
  columns: [
    C.text('title', 'Title'),
    C.status('type', 'Type', L.meetingType),
    C.dt('start', 'Start'),
    C.num('duration', 'Duration (min)'),
    C.text('audience', 'Audience'),
    C.status('status', 'Status', L.meetingStatus),
    C.num('targeted', 'Targeted'),
    C.num('joined', 'Joined'),
    C.pct('joinPercent', 'Join %'),
  ],
  async run(ctx) {
    const rows = (await meetingRows(ctx, 'FARMER')).map((r) => ({ ...r, joinPercent: pct(Number(r.joined), Number(r.targeted)) }));
    return {
      columns: FARMER_MEETINGS.columns as never,
      rows,
      summary: [S.n('meetings', 'Meetings', rows.length), S.n('joined', 'Joined', sumOf(rows, 'joined'))],
    };
  },
};

// ── DEALER_ENQUIRIES ────────────────────────────────────────────────────────
const DEALER_GROUPS = { none: 'Enquiries', status: 'Status', district: 'District' };
const DEALER_ENQUIRIES: ReportDef = {
  type: 'DEALER_ENQUIRIES',
  app,
  title: 'Dealer enquiries by status / District',
  description: '"Become an SCT dealer" enquiries of farmers submitted in the period.',
  sectionKeys: ['dealer_enquiries:list'],
  date: { label: 'Submitted on', required: true },
  filters: [F.groupBy(optionsOf(DEALER_GROUPS), 'none'), F.multi('status', 'Status', optionsOf(L.dealerStatus)), F.location()],
  columns: [
    C.text('enquiryNo', 'Enquiry ID'),
    C.dt('submittedOn', 'Submitted on'),
    C.text('applicant', 'Applicant'),
    C.text('mobile', 'Mobile'),
    C.text('taluka', 'Taluka'),
    C.text('district', 'District'),
    C.status('status', 'Status', L.dealerStatus),
    C.dt('statusChanged', 'Status changed'),
  ],
  async run(ctx) {
    const by = (one(ctx, 'groupBy') ?? 'none') as keyof typeof DEALER_GROUPS;
    const locs = await below(ctx);
    const list = await q(sql`
      SELECT e.id::text AS id, e.enquiry_no AS "enquiryNo", e.submitted_at AS "submittedOn", e.applicant_name AS applicant, e.mobile,
             tl.name AS taluka, dl.id::text AS district_id, dl.name AS district, e.status::text AS status, e.status_changed_at AS "statusChanged"
        FROM sct_dealer_enquiries e
        JOIN sct_farmer_profiles f ON f.id = e.farmer_id
        LEFT JOIN sct_locations tl ON tl.id = e.taluka_id
        LEFT JOIN sct_locations dl ON dl.id = e.district_id
       WHERE ${and([
         farmerOwn(ctx),
         tsIn(ctx, sql`e.submitted_at`),
         inList(ctx, 'status', sql`e.status`),
         locs
           ? sql`(e.village_id = ANY(${locs}::uuid[]) OR e.taluka_id = ANY(${locs}::uuid[]) OR e.district_id = ANY(${locs}::uuid[]))`
           : null,
       ])}
       ORDER BY e.submitted_at DESC, e.id`);
    const summary = perStatus(list, 'status', L.dealerStatus);
    if (by === 'none') return { columns: DEALER_ENQUIRIES.columns as never, rows: list, summary };
    const rows =
      by === 'status'
        ? groupRows(list, 'status', 'status', '', (g) => ({ enquiries: g.length })).map((r) => ({
            ...r,
            group: L.dealerStatus[r.group as keyof typeof L.dealerStatus] ?? r.group,
          }))
        : groupRows(list, 'district_id', 'district', 'No District', (g) => ({ enquiries: g.length }));
    return {
      columns: [C.text('group', DEALER_GROUPS[by]), C.num('enquiries', 'Enquiries')],
      rows: rows.sort(byCountDesc('enquiries')),
      summary,
    };
  },
};

// ── CROP_RESULTS ────────────────────────────────────────────────────────────
const CROP_RESULTS: ReportDef = {
  type: 'CROP_RESULTS',
  app,
  title: 'Crop results by crop',
  description: 'Crop result submissions of farmers (photos of their harvest), per crop or one row per submission.',
  sectionKeys: ['crop_results:list'],
  date: { label: 'Submitted on', required: true },
  filters: [F.groupBy(optionsOf({ crop: 'Crop', none: 'Submissions' }), 'crop'), F.crop(), F.location()],
  columns: [
    C.text('group', 'Crop'),
    C.num('submissions', 'Submissions'),
    C.num('farmers', 'Farmers'),
    C.num('photos', 'Photos'),
    C.num('deleted', 'Deleted by farmer'),
  ],
  async run(ctx) {
    const list = await q(sql`
      SELECT c.id::text AS id, c.submitted_at AS submitted, f.id::text AS farmer_id, f.code AS "farmerCode", ${personName('f')} AS farmer,
             COALESCE(c.crop_id::text, 'other') AS crop_key, COALESCE(cr.name, 'Other') AS crop_group,
             COALESCE(cr.name, c.other_crop_name) AS crop, cardinality(c.photo_keys) AS photos, cardinality(c.product_ids) AS products,
             (c.deleted_by_farmer_at IS NOT NULL) AS "deletedByFarmer"
        FROM sct_crop_results c
        JOIN sct_farmer_profiles f ON f.id = c.farmer_id
        LEFT JOIN sct_crops cr ON cr.id = c.crop_id
       WHERE ${and([farmerOwn(ctx), tsIn(ctx, sql`c.submitted_at`), eqId(ctx, 'cropId', sql`c.crop_id`), anyOf(sql`f.village_id`, await below(ctx))])}
       ORDER BY c.submitted_at DESC, c.id`);
    const summary = [S.n('submissions', 'Submissions', list.length), S.n('farmers', 'Farmers', new Set(list.map((r) => r.farmer_id)).size)];
    if ((one(ctx, 'groupBy') ?? 'crop') === 'none')
      return {
        columns: [
          C.dt('submitted', 'Submitted'),
          C.text('farmerCode', 'Farmer ID'),
          C.text('farmer', 'Farmer'),
          C.text('crop', 'Crop / Other crop'),
          C.num('photos', 'Photos'),
          C.num('products', 'Products'),
          C.bool('deletedByFarmer', 'Deleted by farmer'),
        ],
        rows: list,
        summary,
      };
    const rows = groupRows(list, 'crop_key', 'crop_group', 'Other', (g) => ({
      submissions: g.length,
      farmers: new Set(g.map((r) => r.farmer_id)).size,
      photos: sumOf(g, 'photos'),
      deleted: g.filter((r) => r.deletedByFarmer).length,
    })).sort(byCountDesc('submissions'));
    return { columns: CROP_RESULTS.columns as never, rows, summary };
  },
};

// ── APP_USAGE ───────────────────────────────────────────────────────────────
const APP_USAGE: ReportDef = {
  type: 'APP_USAGE',
  app,
  title: 'App usage / ranking',
  description: 'Farmer App usage ranking (counted visits and time in the period; equal values share a rank). Only active farmers.',
  sectionKeys: ['farmer_ranking:list'],
  date: { label: 'Session date', required: true },
  filters: [
    F.select(
      'by',
      'Rank by',
      [
        { value: 'visits', label: 'Most Frequent Visitors' },
        { value: 'time', label: 'Maximum Time Spent' },
      ],
      'visits',
    ),
    F.location(),
    F.officer(),
    F.distributor(),
  ],
  columns: [
    C.num('rank', 'Rank'),
    C.text('code', 'Farmer ID'),
    C.text('farmer', 'Farmer'),
    C.text('village', 'Village'),
    C.text('officer', 'Officer'),
    C.text('distributor', 'Distributor'),
    C.num('visits', 'Visits'),
    C.dur('totalTime', 'Total time'),
    C.dur('avgTime', 'Average per visit'),
    C.dt('lastActive', 'Last active'),
  ],
  async run(ctx) {
    const time = one(ctx, 'by') === 'time';
    const metric = raw(time ? 'a.total_sec' : 'a.visits');
    const other = raw(time ? 'visits' : '"totalTime"');
    const rows = await q(sql`
      WITH RECURSIVE ${LOC_PATHS},
      a AS (
        SELECT s.farmer_id, COUNT(*)::int AS visits, COALESCE(SUM(s.counted_sec), 0)::int AS total_sec
          FROM sct_app_usage_sessions s WHERE s.counted AND ${tsIn(ctx, sql`s.started_at`)} GROUP BY s.farmer_id
      ),
      r AS (
        SELECT f.id::text AS id, (RANK() OVER (ORDER BY ${metric} DESC))::int AS rank, f.code, ${personName('f')} AS farmer, lp.village,
               ${personName('o')} AS officer, d.business_name AS distributor, a.visits, a.total_sec AS "totalTime",
               CASE WHEN a.visits > 0 THEN round(a.total_sec::numeric / a.visits)::int ELSE 0 END AS "avgTime",
               (SELECT MAX(x.ended_at) FROM sct_app_usage_sessions x WHERE x.farmer_id = f.id) AS "lastActive"
          FROM a JOIN sct_farmer_profiles f ON f.id = a.farmer_id
          LEFT JOIN lp ON lp.id = f.village_id
          LEFT JOIN sct_officer_profiles o ON o.id = f.officer_id
          LEFT JOIN sct_distributor_profiles d ON d.id = f.distributor_id
         WHERE ${and([
           sql`a.visits > 0 AND f.status = 'ACTIVE'`,
           farmerOwn(ctx),
           anyOf(sql`f.village_id`, await below(ctx)),
           eqId(ctx, 'officerId', sql`f.officer_id`),
           eqId(ctx, 'distributorId', sql`f.distributor_id`),
         ])}
      )
      SELECT * FROM r ORDER BY rank, ${other} DESC, lower(farmer), code`);
    const total = sumOf(rows, 'totalTime');
    return {
      columns: APP_USAGE.columns as never,
      rows,
      summary: [
        S.n('farmers', 'Farmers ranked', rows.length),
        S.n('visits', 'Visits', sumOf(rows, 'visits')),
        S.n('totalHours', 'Total time (h)', Math.round((total / 3600) * 10) / 10),
      ],
    };
  },
};

export const FARMER_REPORTS: ReportDef[] = [
  FARMERS,
  FARMER_REGISTRATIONS,
  SCHEDULE_ACTIVITIES,
  MISSED_LATE_REGISTRATIONS,
  FARMER_EDUCATION,
  FARMER_NOTIFICATIONS,
  TICKETS,
  REPEATED_COMPLAINTS,
  DISTRIBUTOR_CONTACTS,
  FARMER_VISIT_REQUESTS,
  FARMER_MEETINGS,
  DEALER_ENQUIRIES,
  CROP_RESULTS,
  APP_USAGE,
];
