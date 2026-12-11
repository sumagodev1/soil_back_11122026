import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import { getSetting } from '../settings/settings.service';
import { and, C, L, q, sql, tsIn, type Column, type Row, type RunCtx, type SummaryItem } from './reports.catalog';
import { notFound, rangeIssues } from './reports.engine';

/**
 * App reports (step 20): Distributor App D14 (MY_ORDERS, ORDERS_RECEIVED, MY_INVOICES, FARMER_SALES) and Officer App
 * O9.2–O9.5 (TASKS, VISITS, ENQUIRIES, WEEKLY_REPORTS). Own data only (the caller's live profile); never Base Price,
 * other roles' prices or margins. Records follow the "proposed" examples of D14.2 / O9.3; downloads are Excel files
 * of the same records made by the report engine's export rules.
 */
export type AppKind = 'DISTRIBUTOR' | 'OFFICER';
export interface AppQuery {
  from: string;
  to: string;
  status?: string;
  productId?: string;
}
export interface AppReportDef {
  type: string;
  name: string;
  kind: AppKind;
  /** Allowed `status` values (null = the filter is ignored). */
  statuses: string[] | null;
  product: boolean;
  /** Excel columns (keys = record keys). */
  columns: Column[];
  /** Summary / totals of the records, and the same as file summary items. */
  run(ownerId: string, q: AppQuery, now: Date): Promise<{ records: Row[]; summary: Record<string, number> }>;
  summaryItems(s: Record<string, number>): SummaryItem[];
}

const ctxOf = (q: AppQuery, now: Date): RunCtx =>
  ({ access: null as never, own: null, from: q.from, to: q.to, today: q.to, now, f: {} }) satisfies RunCtx;
const money = (n: number) => Math.round(n * 100) / 100;
const totalOf = (rows: Row[], k: string) => money(rows.reduce((s, r) => s + Number(r[k] ?? 0), 0));
const statusIn = (col: ReturnType<typeof sql>, q: AppQuery) => (q.status ? sql`${col}::text = ${q.status}` : null);

const ORDER_STATUSES = ['DRAFT', 'SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED'];
const ORDER_LABELS = { DRAFT: 'Draft', ...L.orderStatus };
const orderProduct = (q: AppQuery) =>
  q.productId ? sql`EXISTS (SELECT 1 FROM sct_order_items it WHERE it.order_id = o.id AND it.product_id = ${q.productId}::uuid)` : null;
const countSummary = (s: Record<string, number>): SummaryItem[] => [
  { key: 'count', label: 'Count', value: s.count ?? 0, kind: 'number' },
  { key: 'totalAmount', label: 'Total amount', value: s.totalAmount ?? 0, kind: 'money' },
];

const MY_ORDERS: AppReportDef = {
  type: 'MY_ORDERS',
  name: 'My Orders',
  kind: 'DISTRIBUTOR',
  statuses: ORDER_STATUSES,
  product: true,
  columns: [
    C.text('orderNo', 'Order no'),
    C.dt('date', 'Date'),
    C.text('supplierName', 'Supplier'),
    C.num('itemsCount', 'Items'),
    C.money('totalAmount', 'Amount'),
    C.status('status', 'Status', ORDER_LABELS),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT o.id::text AS "orderId", o.order_no AS "orderNo", o.submitted_at AS date,
             CASE WHEN o.supplier_type = 'COMPANY' THEN 'SCT Vedic' ELSE s.business_name END AS "supplierName",
             (SELECT COUNT(*)::int FROM sct_order_items it WHERE it.order_id = o.id) AS "itemsCount",
             o.total_amount::float8 AS "totalAmount", o.status::text AS status
        FROM sct_orders o LEFT JOIN sct_distributor_profiles s ON s.id = o.supplier_id
       WHERE ${and([sql`o.buyer_id = ${me}::uuid AND o.status <> 'DRAFT'`, tsIn(ctxOf(query, now), sql`o.submitted_at`), statusIn(sql`o.status`, query), orderProduct(query)])}
       ORDER BY o.submitted_at DESC, o.id`);
    return { records, summary: { count: records.length, totalAmount: totalOf(records, 'totalAmount') } };
  },
  summaryItems: countSummary,
};

const ORDERS_RECEIVED: AppReportDef = {
  type: 'ORDERS_RECEIVED',
  name: 'Orders Received',
  kind: 'DISTRIBUTOR',
  statuses: ORDER_STATUSES,
  product: true,
  columns: [
    C.text('orderNo', 'Order no'),
    C.dt('date', 'Date'),
    C.text('buyerCode', 'Buyer code'),
    C.text('buyerName', 'Buyer'),
    C.num('itemsCount', 'Items'),
    C.money('totalAmount', 'Amount'),
    C.status('status', 'Status', ORDER_LABELS),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT o.id::text AS "orderId", o.order_no AS "orderNo", o.submitted_at AS date, b.code AS "buyerCode", b.business_name AS "buyerName",
             (SELECT COUNT(*)::int FROM sct_order_items it WHERE it.order_id = o.id) AS "itemsCount",
             o.total_amount::float8 AS "totalAmount", o.status::text AS status
        FROM sct_orders o JOIN sct_distributor_profiles b ON b.id = o.buyer_id
       WHERE ${and([sql`o.supplier_id = ${me}::uuid AND o.status <> 'DRAFT'`, tsIn(ctxOf(query, now), sql`o.submitted_at`), statusIn(sql`o.status`, query), orderProduct(query)])}
       ORDER BY o.submitted_at DESC, o.id`);
    return { records, summary: { count: records.length, totalAmount: totalOf(records, 'totalAmount') } };
  },
  summaryItems: countSummary,
};

const MY_INVOICES: AppReportDef = {
  type: 'MY_INVOICES',
  name: 'My Invoices',
  kind: 'DISTRIBUTOR',
  statuses: ['ACTIVE', 'CANCELLED'],
  product: true,
  columns: [
    C.text('billNo', 'Bill no'),
    C.status('type', 'Type', { POI: 'Product Order Invoice', FSI: 'Farmer Sales Invoice' }),
    C.dt('date', 'Date'),
    C.text('counterparty', 'Party'),
    C.money('totalAmount', 'Amount'),
    C.status('state', 'State', L.invoiceState),
  ],
  async run(me, query, now) {
    const product = query.productId
      ? sql`(EXISTS (SELECT 1 FROM sct_order_items it WHERE it.order_id = i.order_id AND it.product_id = ${query.productId}::uuid)
             OR EXISTS (SELECT 1 FROM sct_farmer_sale_items it WHERE it.sale_id = i.sale_id AND it.product_id = ${query.productId}::uuid))`
      : null;
    const records = await q(sql`
      SELECT i.id::text AS "invoiceId", i.bill_no AS "billNo", i.type::text AS type, i.issued_at AS date,
             CASE WHEN i.type = 'FSI' THEN concat_ws(' ', f.first_name, f.last_name)
                  WHEN i.buyer_id = ${me}::uuid THEN (CASE WHEN i.seller_type = 'COMPANY' THEN 'SCT Vedic' ELSE sl.business_name END)
                  ELSE bu.business_name END AS counterparty,
             i.total_amount::float8 AS "totalAmount", i.state::text AS state
        FROM sct_invoices i
        LEFT JOIN sct_distributor_profiles sl ON sl.id = i.seller_id
        LEFT JOIN sct_distributor_profiles bu ON bu.id = i.buyer_id
        LEFT JOIN sct_farmer_profiles f ON f.id = i.farmer_id
       WHERE ${and([
         sql`((i.type = 'POI' AND (i.buyer_id = ${me}::uuid OR i.seller_id = ${me}::uuid)) OR (i.type = 'FSI' AND i.seller_id = ${me}::uuid))`,
         tsIn(ctxOf(query, now), sql`i.issued_at`),
         statusIn(sql`i.state`, query),
         product,
       ])}
       ORDER BY i.issued_at DESC, i.id`);
    const active = records.filter((r) => r.state === 'ACTIVE');
    return {
      records,
      summary: { count: records.length, totalAmount: totalOf(active, 'totalAmount'), cancelled: records.length - active.length },
    };
  },
  summaryItems: (s) => [...countSummary(s), { key: 'cancelled', label: 'Cancelled', value: s.cancelled ?? 0, kind: 'number' }],
};

const FARMER_SALES: AppReportDef = {
  type: 'FARMER_SALES',
  name: 'Farmer Sales',
  kind: 'DISTRIBUTOR',
  statuses: null,
  product: true,
  columns: [
    C.text('saleNo', 'Sale no'),
    C.dt('date', 'Date'),
    C.text('farmerName', 'Farmer'),
    C.text('billNo', 'Bill no'),
    C.money('totalAmount', 'Amount'),
    C.status('areaResult', 'Area', L.areaResult),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT s.id::text AS "saleId", s.sale_no AS "saleNo", s.confirmed_at AS date, concat_ws(' ', f.first_name, f.last_name) AS "farmerName",
             (SELECT i.bill_no FROM sct_invoices i WHERE i.sale_id = s.id ORDER BY (i.state = 'ACTIVE') DESC, i.issued_at DESC LIMIT 1) AS "billNo",
             s.total_amount::float8 AS "totalAmount", s.area_result::text AS "areaResult"
        FROM sct_farmer_sales s JOIN sct_farmer_profiles f ON f.id = s.farmer_id
       WHERE ${and([
         sql`s.distributor_id = ${me}::uuid`,
         tsIn(ctxOf(query, now), sql`s.confirmed_at`),
         query.productId
           ? sql`EXISTS (SELECT 1 FROM sct_farmer_sale_items it WHERE it.sale_id = s.id AND it.product_id = ${query.productId}::uuid)`
           : null,
       ])}
       ORDER BY s.confirmed_at DESC, s.id`);
    return { records, summary: { count: records.length, totalAmount: totalOf(records, 'totalAmount') } };
  },
  summaryItems: countSummary,
};

// ── Officer (O9) ────────────────────────────────────────────────────────────
const n = (key: string, label: string, s: Record<string, number>): SummaryItem => ({ key, label, value: s[key] ?? 0, kind: 'number' });
const TASKS: AppReportDef = {
  type: 'TASKS',
  name: 'Task Report',
  kind: 'OFFICER',
  statuses: Object.keys(L.officerTaskStatus),
  product: false,
  columns: [
    C.text('title', 'Title'),
    C.status('source', 'Source', L.taskSource),
    C.text('priority', 'Priority'),
    C.text('category', 'Category'),
    C.status('status', 'Status', L.officerTaskStatus),
    C.dt('endAt', 'End date-time'),
    C.dt('completedAt', 'Completion date-time'),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT t.id::text AS "taskId", t.title, t.source::text AS source, pr.name AS priority, ca.name AS category, t.status::text AS status,
             t.end_at AS "endAt", t.completed_at AS "completedAt"
        FROM sct_officer_tasks t
        LEFT JOIN sct_master_values pr ON pr.id = t.priority_id
        LEFT JOIN sct_master_values ca ON ca.id = t.category_id
       WHERE ${and([sql`t.officer_id = ${me}::uuid`, tsIn(ctxOf(query, now), sql`t.end_at`), statusIn(sql`t.status`, query)])}
       ORDER BY t.end_at DESC, t.id`);
    const c = (s: string) => records.filter((r) => r.status === s).length;
    return {
      records,
      summary: {
        total: records.length,
        completed: c('COMPLETED'),
        completedLate: c('COMPLETED_LATE'),
        inProgress: c('IN_PROGRESS'),
        pending: c('PENDING'),
        overdue: c('OVERDUE'),
        cancelled: c('CANCELLED'),
      },
    };
  },
  summaryItems: (s) => [
    n('total', 'Total', s),
    n('completed', 'Completed', s),
    n('completedLate', 'Completed late', s),
    n('inProgress', 'In progress', s),
    n('pending', 'Pending', s),
    n('overdue', 'Overdue', s),
    n('cancelled', 'Cancelled', s),
  ],
};

const VISITS: AppReportDef = {
  type: 'VISITS',
  name: 'Visit Report',
  kind: 'OFFICER',
  statuses: null,
  product: false,
  columns: [
    C.dt('visitedAt', 'Visited at'),
    C.status('visitType', 'Visit type', L.visitType),
    C.text('personName', 'Farmer / enquiry'),
    C.text('village', 'Village'),
    C.text('purpose', 'Purpose'),
    C.text('outcome', 'Outcome'),
    C.status('locationFlag', 'Location flag', L.locationFlag),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT v.id::text AS "visitId", v.visited_at AS "visitedAt", v.visit_type::text AS "visitType",
             CASE WHEN f.id IS NOT NULL THEN concat_ws(' ', f.first_name, f.last_name) ELSE e.person_name END AS "personName",
             COALESCE(l.name, e.village_text) AS village, mv.name AS purpose, v.outcome, v.location_flag::text AS "locationFlag"
        FROM sct_officer_visits v
        LEFT JOIN sct_farmer_profiles f ON f.id = v.farmer_id
        LEFT JOIN sct_locations l ON l.id = f.village_id
        LEFT JOIN sct_farmer_enquiries e ON e.id = v.enquiry_id
        LEFT JOIN sct_master_values mv ON mv.id = v.purpose_id
       WHERE ${and([sql`v.officer_id = ${me}::uuid`, tsIn(ctxOf(query, now), sql`v.visited_at`)])}
       ORDER BY v.visited_at DESC, v.id`);
    const c = (k: string, v: string) => records.filter((r) => r[k] === v).length;
    return {
      records,
      summary: {
        total: records.length,
        existingFarmer: c('visitType', 'EXISTING_FARMER'),
        newFarmerEnquiry: c('visitType', 'NEW_FARMER_ENQUIRY'),
        adminAssigned: c('visitType', 'ADMIN_ASSIGNED'),
        locationMismatch: c('locationFlag', 'LOCATION_MISMATCH'),
      },
    };
  },
  summaryItems: (s) => [
    n('total', 'Total', s),
    n('existingFarmer', 'Existing farmer', s),
    n('newFarmerEnquiry', 'New farmer enquiry', s),
    n('adminAssigned', 'Admin assigned', s),
    n('locationMismatch', 'Location mismatch', s),
  ],
};

const ENQUIRIES: AppReportDef = {
  type: 'ENQUIRIES',
  name: 'Enquiry Report',
  kind: 'OFFICER',
  statuses: Object.keys(L.enquiryStatus),
  product: false,
  columns: [
    C.dt('createdAt', 'Created'),
    C.text('personName', 'Person'),
    C.text('mobile', 'Mobile'),
    C.text('village', 'Village'),
    C.status('status', 'Status', L.enquiryStatus),
    C.dt('closedAt', 'Closed at'),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT e.id::text AS "enquiryId", e.created_at AS "createdAt", e.person_name AS "personName", e.mobile, e.village_text AS village,
             e.status::text AS status, e.closed_at AS "closedAt"
        FROM sct_farmer_enquiries e
       WHERE ${and([sql`e.officer_id = ${me}::uuid`, tsIn(ctxOf(query, now), sql`e.created_at`), statusIn(sql`e.status`, query)])}
       ORDER BY e.created_at DESC, e.id`);
    const c = (s: string) => records.filter((r) => r.status === s).length;
    return { records, summary: { total: records.length, open: c('OPEN'), visited: c('VISITED'), closed: c('CLOSED') } };
  },
  summaryItems: (s) => [n('total', 'Total', s), n('open', 'Open', s), n('visited', 'Visited', s), n('closed', 'Closed', s)],
};

const WEEKLY_REPORTS: AppReportDef = {
  type: 'WEEKLY_REPORTS',
  name: 'Weekly Report History',
  kind: 'OFFICER',
  statuses: Object.keys(L.weeklyStatus),
  product: false,
  columns: [
    C.dt('submittedAt', 'Submitted at'),
    C.num('filesCount', 'Files'),
    C.num('distributorsCount', 'Distributors covered'),
    C.status('status', 'Status', L.weeklyStatus),
    C.dt('reviewedAt', 'Reviewed at'),
  ],
  async run(me, query, now) {
    const records = await q(sql`
      SELECT w.id::text AS "reportId", w.submitted_at AS "submittedAt", cardinality(w.file_keys) AS "filesCount",
             cardinality(w.covered_distributor_ids) AS "distributorsCount", w.status::text AS status, w.reviewed_at AS "reviewedAt"
        FROM sct_weekly_reports w
       WHERE ${and([sql`w.officer_id = ${me}::uuid`, tsIn(ctxOf(query, now), sql`w.submitted_at`), statusIn(sql`w.status`, query)])}
       ORDER BY w.submitted_at DESC, w.id`);
    const c = (s: string) => records.filter((r) => r.status === s).length;
    return {
      records,
      summary: {
        total: records.length,
        submitted: c('SUBMITTED'),
        reviewed: c('REVIEWED'),
        clarificationRequired: c('CLARIFICATION_REQUIRED'),
      },
    };
  },
  summaryItems: (s) => [
    n('total', 'Total', s),
    n('submitted', 'Submitted', s),
    n('reviewed', 'Reviewed', s),
    n('clarificationRequired', 'Clarification required', s),
  ],
};

export const APP_REPORTS: AppReportDef[] = [
  MY_ORDERS,
  ORDERS_RECEIVED,
  MY_INVOICES,
  FARMER_SALES,
  TASKS,
  VISITS,
  ENQUIRIES,
  WEEKLY_REPORTS,
];
export const appReportsOf = (kind: AppKind) => APP_REPORTS.filter((r) => r.kind === kind);
export function findAppReport(kind: AppKind, type: string) {
  const def = APP_REPORTS.find((r) => r.kind === kind && r.type === type);
  if (!def) throw notFound('Report not found.');
  return def;
}
/** reportApp of the export rows. */
export const appOfKind = (kind: AppKind) => (kind === 'DISTRIBUTOR' ? 'distributor' : 'officer');

const text = (raw: Record<string, unknown>, key: string) => {
  const v = raw[key];
  if (v === undefined || v === null) return undefined;
  const s = String(Array.isArray(v) ? v[0] : v).trim();
  return s === '' ? undefined : s;
};

/** from / to required (Distributor ≤ reports.distributorMaxRangeMonths, Officer no maximum), status, productId. */
export async function parseAppQuery(def: AppReportDef, raw: Record<string, unknown>, prefix: 'query' | 'body.filters'): Promise<AppQuery> {
  const from = text(raw, 'from');
  const to = text(raw, 'to');
  const months = def.kind === 'DISTRIBUTOR' ? await getSetting<number>('reports.distributorMaxRangeMonths') : 0;
  const issues: ErrorDetail[] = rangeIssues(prefix, from, to, true, months > 0 ? months : null);
  const status = def.statuses ? text(raw, 'status') : undefined;
  if (status !== undefined && !def.statuses!.includes(status))
    issues.push({ field: `${prefix}.status`, message: 'Choose one of the options.' });
  const productId = def.product ? text(raw, 'productId') : undefined;
  if (productId !== undefined && !z.uuid().safeParse(productId).success)
    issues.push({ field: `${prefix}.productId`, message: 'Invalid id' });
  if (issues.length) throw new ValidationError(issues);
  return { from: from!, to: to!, ...(status ? { status } : {}), ...(productId ? { productId } : {}) };
}

/** The caller's app profile for background generation: null when it can no longer use the app reports. */
export async function liveAppProfile(kind: AppKind, id: string) {
  if (kind === 'DISTRIBUTOR') {
    const d = await prisma.distributorProfile.findUnique({
      where: { id },
      select: { deletedAt: true, accountStatus: true, loginEnabled: true, verificationStatus: true },
    });
    return (
      !!d &&
      !d.deletedAt &&
      d.loginEnabled &&
      d.verificationStatus === 'APPROVED' &&
      !['SUSPENDED', 'DEACTIVATED'].includes(d.accountStatus)
    );
  }
  const o = await prisma.officerProfile.findUnique({ where: { id }, select: { deletedAt: true, status: true, loginEnabled: true } });
  return !!o && !o.deletedAt && o.status === 'ACTIVE' && o.loginEnabled;
}
