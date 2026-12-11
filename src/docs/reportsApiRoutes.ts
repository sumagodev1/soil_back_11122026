import { z } from 'zod';
import { distributorDashboardQuery, farmerDashboardQuery, officerDashboardQuery } from '../modules/dashboard/dashboard.sct.validator';
import {
  appExportBody,
  reportExportBody,
  reportExportsQuery,
  reportLookupQuery,
  reportTypesQuery,
} from '../modules/reports/reports.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Step 20: Dashboard (all widgets, DA01 / A01) and Reports & Downloads (§10.3, DA31, A17), plus the Distributor App
 * D14 and Officer App O9.2–O9.5 report endpoints (shared engine, own data only).
 */
const DB = 'Dashboard';
const RP = 'Reports';
const DAPP = 'Distributor App';
const OAPP = 'Officer App';
const PERIOD =
  'from / to are IST dates (default: the current month, Officers view: this week Monday–today); to < from → 422 query.to "End date cannot be earlier than start date."; more than 12 months → 422 query.to "Choose a period of at most 12 months.".';
const WIDGETS =
  'Each widget is null unless the caller holds dashboard:view and the list permission(s) of its section; counts follow the OWN scope of that section. "Now" figures (open, pending, unassigned) ignore the period. No scores, rankings or KPIs for Officers.';
const ACCESS =
  'Needs reports_<app>:list (view) or reports_<app>:export (download) AND the list permission of every section in the type\'s sectionKeys (403 "Missing permission: …" naming the missing keys). OWN when any of those permissions is OWN for the caller.';
const RANGE =
  'Dates: from / to are IST dates (YYYY-MM-DD). Required range missing → 422 "Choose a date range." (from); to < from → "End date cannot be earlier than start date."; longer than the family maximum (Settings reports.farmerMaxRangeMonths / reports.distributorMaxRangeMonths / reports.officerMaxRangeMonths, 0 = none) → "Date range cannot be more than N months." (to).';
const EXPORTS =
  'Rows: 0 → 422 "There is nothing to export for these filters."; above Settings reports.maxExportRows → 422 "Too many rows to export (N). Narrow the filters to M or fewer."; 3 exports already QUEUED / PROCESSING → 409 (counted under a per-user lock, so simultaneous requests cannot pass it together). Up to Settings reports.backgroundAboveRows rows → 200 READY (file ready now); more → 202 QUEUED "Your report is being prepared. You will be notified when it is ready." (prepared by the report job, bell notification). Audited REPORT_EXPORTED. Files are kept Settings reports.exportRetentionDays days.';
const DAPP_GATE =
  "The caller's own live, approved distributor profile (the same gate as the commerce endpoints). Own data only; never Base Price, other roles' prices or margins.";
const OAPP_GATE = "The caller's own live, ACTIVE officer profile with login on. Own data only.";
const APP_RANGE = (cap: string) =>
  `from / to required (422 query.from "Choose a date range."); to < from → 422 query.to "End date cannot be earlier than start date."; ${cap}`;
const APP_EXPORT =
  'Body {format: PDF | EXCEL, filters: {from, to, status?, productId?}}. PDF → 422 body.format "PDF download is not available yet. Please download Excel.". EXCEL: small → 200 {jobId, fileUrl, expiresInSec: 300}; large → 202 {jobId} "Your report is being prepared. You will be notified when it is ready." (push / bell when ready). Same row limits and 3-pending rule as the Admin Panel; audited REPORT_EXPORTED.';
const appView = z.looseObject({
  from: z.string().optional(),
  to: z.string().optional(),
  status: z.string().optional(),
  productId: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const officerView = appView.omit({ productId: true });
const reportView = z.looseObject({
  from: z.string().optional(),
  to: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const reportsApiRoutes: RouteDoc[] = [
  // ── Dashboard views (DA01 / A01) ──────────────────────────────────────────
  {
    method: 'get',
    path: '/dashboard/farmers',
    tag: DB,
    summary: 'Farmers view: farmers, registrations, unassigned, network, content, schedules, tickets, visits, results, enquiries',
    description: `${PERIOD} locationId: any location level (422 "Choose a location." when unknown). ${WIDGETS}`,
    auth: 'bearer',
    permissions: ['dashboard:view'],
    query: farmerDashboardQuery,
    response: 'FarmerDashboard',
  },
  {
    method: 'get',
    path: '/dashboard/distributors',
    tag: DB,
    summary: 'Distributors view: network by role, verification, farmers linked, products, orders, sales, invoices, payments …',
    description: `${PERIOD} tierId (Role; 422 "Choose a role." when unknown), locationId (assigned area at any level). ${WIDGETS}`,
    auth: 'bearer',
    permissions: ['dashboard:view'],
    query: distributorDashboardQuery,
    response: 'DistributorDashboard',
  },
  {
    method: 'get',
    path: '/dashboard/officers',
    tag: DB,
    summary: 'Officers view: officers, tasks today, task reports, visits, critical farmers, distributors, weekly reports',
    description: `${PERIOD} ${WIDGETS}`,
    auth: 'bearer',
    permissions: ['dashboard:view'],
    query: officerDashboardQuery,
    response: 'OfficerDashboard',
  },

  // ── Reports (Admin Panel) ─────────────────────────────────────────────────
  {
    method: 'get',
    path: '/reports/types',
    tag: RP,
    summary: 'Report types of one family the caller may view (section-filtered)',
    description: `Needs reports_<app>:list. Only types whose sectionKeys the caller can all list. ${RANGE}`,
    auth: 'bearer',
    query: reportTypesQuery,
    response: 'ReportTypeInfo[]!',
    operationId: 'adminReportTypes',
  },
  {
    method: 'get',
    path: '/reports/options',
    tag: RP,
    summary: 'Filter choices: roles, positions, crops, products and master lists (inactive included, marked)',
    description: 'Any reports_*:list.',
    auth: 'bearer',
    response: 'ReportOptions',
  },
  {
    method: 'get',
    path: '/reports/lookup',
    tag: RP,
    summary: 'Officer / Distributor picker (≤ 20 live records by name, code or mobile)',
    description:
      'Any reports_*:list, and at least one report with a filter of that kind that the caller may view or download (else 403 "No report you can use filters by Officer." / "… Distributor."). Name / code match every live profile; the mobile match follows officers:list / distributors:list (ALL: every profile, OWN: profiles the caller created, not held: no mobile match).',
    auth: 'bearer',
    query: reportLookupQuery,
    response: 'ReportPartyRef[]!',
  },
  {
    method: 'get',
    path: '/reports/exports',
    tag: RP,
    summary: "My downloads: the caller's own Admin Panel exports, newest first",
    description: 'Any reports_*:export. Own exports only (also for a Super Admin). status: comma list; limit ≤ 50 (default 10).',
    auth: 'bearer',
    query: reportExportsQuery,
    response: 'ReportExport[]',
  },
  {
    method: 'get',
    path: '/reports/exports/{id}',
    tag: RP,
    summary: "One of the caller's exports",
    description: 'Any reports_*:export. Another user\'s export → 404 "Export not found.".',
    auth: 'bearer',
    response: 'ReportExport',
  },
  {
    method: 'post',
    path: '/reports/exports/{id}/download',
    tag: RP,
    summary: 'A 5-minute signed link to a READY file',
    description:
      'The report permission and its sections are checked again (403 when lost). Own exports only (404). EXPIRED → 409 "This file has expired. Prepare the report again."; not READY → 409 "This file is not ready yet.". Audited REPORT_EXPORT_DOWNLOADED.',
    auth: 'bearer',
    response: '{ fileUrl: string, expiresInSec: number }',
  },
  {
    method: 'get',
    path: '/reports/{type}',
    tag: RP,
    summary: 'View a report on screen: columns, summary and one page of rows',
    description: `${ACCESS} Unknown type → 404 "Report not found.". Query: from, to and the type's filter keys (select: one option, multi: comma list, ids: uuid; unknown option → 422 "Choose one of the options."; unknown location → 422 "Choose a location."), page, limit (≤ 100, default 20). ${RANGE}`,
    auth: 'bearer',
    query: reportView,
    response: 'ReportResult',
    operationId: 'adminReportView',
  },
  {
    method: 'post',
    path: '/reports/{type}/export',
    tag: RP,
    summary: 'Download a report as CSV or Excel (immediately or in the background)',
    description: `${ACCESS} Body {format: csv | xlsx, filters} (filter errors as body.filters.<key>). ${EXPORTS}`,
    auth: 'bearer',
    body: reportExportBody,
    response: 'ReportExport',
    example: { format: 'xlsx', filters: { from: '2026-12-01', to: '2026-12-10' } },
    operationId: 'adminReportExport',
  },

  // ── Distributor App D14 ───────────────────────────────────────────────────
  {
    method: 'get',
    path: '/distributor/reports/types',
    tag: DAPP,
    summary: 'D14.1 Report types: My Orders, Orders Received, My Invoices, Farmer Sales',
    description: DAPP_GATE,
    auth: 'bearer',
    response: 'AppReportType[]!',
    operationId: 'distributorReportTypes',
  },
  {
    method: 'get',
    path: '/distributor/reports/exports/{jobId}',
    tag: DAPP,
    summary: 'D14.4 Export status (fileUrl when READY)',
    description: `${DAPP_GATE} Own job only (404 "Export not found.").`,
    auth: 'bearer',
    response: 'AppReportJob',
    operationId: 'distributorReportExportStatus',
  },
  {
    method: 'get',
    path: '/distributor/reports/{type}',
    tag: DAPP,
    summary: 'D14.2 Report: {summary, records} for the period',
    description: `${DAPP_GATE} ${APP_RANGE('at most Settings reports.distributorMaxRangeMonths months (422 query.to "Date range cannot be more than 12 months.").')} status (MY_ORDERS / ORDERS_RECEIVED: order status; MY_INVOICES: ACTIVE | CANCELLED; FARMER_SALES: ignored), productId (records with an item of that product). Unknown type → 404 "Report not found.". Newest first.`,
    auth: 'bearer',
    query: appView,
    response: 'DistributorAppReport',
    operationId: 'distributorReportView',
  },
  {
    method: 'post',
    path: '/distributor/reports/{type}/export',
    tag: DAPP,
    summary: 'D14.3 Download the report (Excel)',
    description: `${DAPP_GATE} ${APP_EXPORT}`,
    auth: 'bearer',
    body: appExportBody,
    response: 'AppReportJob',
    example: { format: 'EXCEL', filters: { from: '2026-12-01', to: '2026-12-10' } },
    operationId: 'distributorReportExport',
  },

  // ── Officer App O9.2–O9.5 ─────────────────────────────────────────────────
  {
    method: 'get',
    path: '/officer/reports/types',
    tag: OAPP,
    summary: 'O9.2 Report types: Task, Visit, Enquiry, Weekly Report History',
    description: OAPP_GATE,
    auth: 'bearer',
    response: 'AppReportType[]!',
    operationId: 'officerReportTypes',
  },
  {
    method: 'get',
    path: '/officer/reports/exports/{jobId}',
    tag: OAPP,
    summary: 'O9.5 Export status (fileUrl when READY)',
    description: `${OAPP_GATE} Own job only (404 "Export not found.").`,
    auth: 'bearer',
    response: 'AppReportJob',
    operationId: 'officerReportExportStatus',
  },
  {
    method: 'get',
    path: '/officer/reports/{type}',
    tag: OAPP,
    summary: 'O9.3 Report: {totals, records} for the period',
    description: `${OAPP_GATE} ${APP_RANGE('no maximum.')} status (TASKS: task status; ENQUIRIES: enquiry status; WEEKLY_REPORTS: report status; VISITS: ignored). Unknown type → 404 "Report not found.". Newest first.`,
    auth: 'bearer',
    query: officerView,
    response: 'OfficerAppReport',
    operationId: 'officerReportView',
  },
  {
    method: 'post',
    path: '/officer/reports/{type}/export',
    tag: OAPP,
    summary: 'O9.4 Download the report (Excel)',
    description: `${OAPP_GATE} ${APP_EXPORT}`,
    auth: 'bearer',
    body: appExportBody,
    response: 'AppReportJob',
    example: { format: 'EXCEL', filters: { from: '2026-12-01', to: '2026-12-10' } },
    operationId: 'officerReportExport',
  },
];
