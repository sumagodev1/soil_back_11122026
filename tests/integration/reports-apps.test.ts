import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processQueued } from '../../src/modules/reports/reports.jobs';
import { api, bearer, P, prisma, type Session } from '../helpers/api';
import {
  companyOrder,
  day,
  dist,
  farmerSale,
  fetchFile,
  officer,
  officerTasks,
  post,
  rawSetting,
  reportWorld,
  retire,
  type Data,
  type Dist,
  type ReportWorld,
} from '../helpers/reports';
import { notes } from '../helpers/tasks';

/**
 * Step 20: app report endpoints — Distributor App D14 (own orders, orders received, invoices, farmer sales; 12-month
 * cap; Excel export, PDF refused) and Officer App O9.2–O9.5 (tasks, visits, enquiries, weekly reports; no cap). One tier.
 */
let w: ReportWorld;
let me: Dist;
let other: Dist;
let order: { orderId: string; orderNo: string };
let sale: Awaited<ReturnType<typeof farmerSale>>;
beforeAll(async () => {
  w = await reportWorld('Ra');
  me = await dist(w);
  other = await dist(w);
  order = await companyOrder(w, me, 2);
  sale = await farmerSale(w, me, 2);
  await companyOrder(w, other, 3);
});
afterAll(async () => {
  await rawSetting('reports.backgroundAboveRows', null);
  if (w) await retire(w);
});

const appGet = (s: Session, path: string) => api().get(`${P}${path}`).set(bearer(s.token));
const range = `from=${day(-1)}&to=${day()}`;
const details = (res: { body: Data }) => res.body.error?.details as { field: string; message: string }[];

describe('Distributor App reports (D14)', () => {
  it('D14.1 types', async () => {
    const res = await appGet(me.session, '/distributor/reports/types');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      { type: 'MY_ORDERS', name: 'My Orders' },
      { type: 'ORDERS_RECEIVED', name: 'Orders Received' },
      { type: 'MY_INVOICES', name: 'My Invoices' },
      { type: 'FARMER_SALES', name: 'Farmer Sales' },
    ]);
  });

  it('D14.2 own data only: my orders, orders received, invoices and farmer sales; never base prices', async () => {
    let res = await appGet(me.session, `/distributor/reports/MY_ORDERS?${range}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.summary).toEqual({ count: 1, totalAmount: 240 });
    expect(res.body.data.records).toHaveLength(1);
    expect(Object.keys(res.body.data.records[0]).sort()).toEqual([
      'date',
      'itemsCount',
      'orderId',
      'orderNo',
      'status',
      'supplierName',
      'totalAmount',
    ]);
    expect(res.body.data.records[0]).toMatchObject({
      orderId: order.orderId,
      orderNo: order.orderNo,
      supplierName: 'SCT Vedic',
      itemsCount: 1,
      totalAmount: 240,
      status: 'SUBMITTED',
    });
    expect(res.body.meta).toMatchObject({ page: 1, limit: 20, total: 1 });
    expect(JSON.stringify(res.body)).not.toContain('55.55');
    expect((await appGet(me.session, `/distributor/reports/MY_ORDERS?${range}&status=ACCEPTED`)).body.data.records).toHaveLength(0);
    expect((await appGet(me.session, `/distributor/reports/MY_ORDERS?${range}&productId=${w.product.id}`)).body.data.records).toHaveLength(
      1,
    );
    expect((await appGet(other.session, `/distributor/reports/MY_ORDERS?${range}`)).body.data.summary).toEqual({
      count: 1,
      totalAmount: 360,
    });

    res = await appGet(me.session, `/distributor/reports/ORDERS_RECEIVED?${range}`);
    expect(res.body.data).toEqual({ summary: { count: 0, totalAmount: 0 }, records: [] });

    res = await appGet(me.session, `/distributor/reports/MY_INVOICES?${range}`);
    expect(res.body.data.summary).toEqual({ count: 1, totalAmount: 400, cancelled: 0 });
    expect(res.body.data.records[0]).toMatchObject({
      invoiceId: sale.sale.invoice.invoiceId,
      billNo: sale.sale.invoice.billNo,
      type: 'FSI',
      totalAmount: 400,
      state: 'ACTIVE',
    });
    expect(res.body.data.records[0].counterparty).toMatch(/^Ganesh J/);

    res = await appGet(me.session, `/distributor/reports/FARMER_SALES?${range}&status=ANYTHING`);
    expect(res.status).toBe(200);
    expect(res.body.data.summary).toEqual({ count: 1, totalAmount: 400 });
    expect(res.body.data.records[0]).toMatchObject({
      saleId: sale.sale.saleId,
      saleNo: sale.sale.saleNo,
      billNo: sale.sale.invoice.billNo,
      totalAmount: 400,
      areaResult: 'WITHIN_AREA',
    });
    expect((await appGet(other.session, `/distributor/reports/FARMER_SALES?${range}`)).body.data.records).toHaveLength(0);
  });

  it('range, status and type rules; approved profile only', async () => {
    let res = await appGet(me.session, '/distributor/reports/MY_ORDERS');
    expect(details(res)).toEqual([{ field: 'query.from', message: 'Choose a date range.' }]);
    res = await appGet(me.session, '/distributor/reports/MY_ORDERS?from=2025-01-01&to=2026-01-01');
    expect(details(res)).toEqual([{ field: 'query.to', message: 'Date range cannot be more than 12 months.' }]);
    res = await appGet(me.session, `/distributor/reports/MY_ORDERS?from=${day()}&to=${day(-1)}`);
    expect(details(res)).toEqual([{ field: 'query.to', message: 'End date cannot be earlier than start date.' }]);
    res = await appGet(me.session, `/distributor/reports/MY_ORDERS?${range}&status=PAID`);
    expect(details(res)).toEqual([{ field: 'query.status', message: 'Choose one of the options.' }]);
    res = await appGet(me.session, `/distributor/reports/TASKS?${range}`);
    expect(res.status).toBe(404);
    expect(res.body.error.message).toBe('Report not found.');
    const pending = await dist(w, { verification: 'PENDING_VERIFICATION' });
    res = await appGet(pending.session, `/distributor/reports/MY_ORDERS?${range}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('PROFILE_NOT_APPROVED');
    const officerUser = await officer([w.district.id]);
    expect((await appGet(officerUser.session!, '/distributor/reports/types')).status).toBe(403);
  });

  it('D14.3 / D14.4 export: PDF refused, Excel now (200) with a file link; status of own jobs only; audited', async () => {
    let res = await post('/distributor/reports/MY_ORDERS/export', { format: 'PDF', filters: { from: day(-1), to: day() } }, me.session);
    expect(res.status).toBe(422);
    expect(details(res)).toEqual([{ field: 'body.format', message: 'PDF download is not available yet. Please download Excel.' }]);
    res = await post(
      '/distributor/reports/MY_ORDERS/export',
      { format: 'EXCEL', filters: { from: '2025-01-01', to: '2026-01-01' } },
      me.session,
    );
    expect(details(res)).toEqual([{ field: 'body.filters.to', message: 'Date range cannot be more than 12 months.' }]);
    res = await post('/distributor/reports/ORDERS_RECEIVED/export', { format: 'EXCEL', filters: { from: day(-1), to: day() } }, me.session);
    expect(res.status).toBe(422);
    expect(res.body.error.message).toBe('There is nothing to export for these filters.');

    res = await post('/distributor/reports/MY_ORDERS/export', { format: 'EXCEL', filters: { from: day(-1), to: day() } }, me.session);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toMatchObject({ expiresInSec: 300 });
    const jobId = res.body.data.jobId as string;
    const row = await prisma.reportExport.findUniqueOrThrow({ where: { id: jobId } });
    expect(row).toMatchObject({
      requesterKind: 'DISTRIBUTOR',
      distributorId: me.id,
      officerId: null,
      requestedById: me.userId,
      reportApp: 'distributor',
      format: 'XLSX',
    });
    expect(await prisma.auditLog.count({ where: { action: 'REPORT_EXPORTED', entityId: jobId, actorId: me.userId } })).toBe(1);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await fetchFile(res.body.data.fileUrl)) as never);
    const sheet = wb.getWorksheet('Report')!;
    expect((sheet.getRow(1).values as unknown[]).slice(1)).toEqual(['Order no', 'Date', 'Supplier', 'Items', 'Amount', 'Status']);
    expect(sheet.getRow(2).getCell(1).value).toBe(order.orderNo);
    expect(sheet.getRow(2).getCell(5).value).toBe(240);
    expect(sheet.getRow(2).getCell(6).value).toBe('Submitted');

    const status = await appGet(me.session, `/distributor/reports/exports/${jobId}`);
    expect(status.body.data).toMatchObject({ jobId, status: 'READY', format: 'EXCEL', expiresInSec: 300 });
    expect(status.body.data.fileUrl).toContain('/files/download/');
    const theirs = await appGet(other.session, `/distributor/reports/exports/${jobId}`);
    expect(theirs.status).toBe(404);
    expect(theirs.body.error.message).toBe('Export not found.');
    expect((await appGet(me.session, '/distributor/reports/exports/not-a-uuid')).status).toBe(404);
  });

  it('large export: 202 {jobId}, job → READY and a "report ready" notification with {jobId}', async () => {
    await rawSetting('reports.backgroundAboveRows', 0);
    const res = await post(
      '/distributor/reports/FARMER_SALES/export',
      { format: 'EXCEL', filters: { from: day(-1), to: day() } },
      me.session,
    );
    expect(res.status).toBe(202);
    expect(res.body.message).toBe('Your report is being prepared. You will be notified when it is ready.');
    expect(res.body.data).toEqual({ jobId: expect.any(String) });
    const jobId = res.body.data.jobId as string;
    expect((await appGet(me.session, `/distributor/reports/exports/${jobId}`)).body.data).toEqual({
      jobId,
      status: 'QUEUED',
      format: 'EXCEL',
    });
    await processQueued();
    expect((await appGet(me.session, `/distributor/reports/exports/${jobId}`)).body.data.status).toBe('READY');
    const bell = await notes(me.userId, 'REPORT_EXPORT_READY_DISTRIBUTOR');
    expect(bell).toHaveLength(1);
    expect(bell[0]!.message).toBe('Farmer Sales is ready to download.');
    expect(bell[0]!.deepLink).toEqual({ screen: 'REPORT_EXPORT', params: { jobId } });
    await rawSetting('reports.backgroundAboveRows', null);
  });
});

describe('Officer App reports (O9.2–O9.5)', () => {
  let o: Awaited<ReturnType<typeof officer>>;
  let taskIds: string[];
  beforeAll(async () => {
    o = await officer([w.district.id]);
    taskIds = [...(await officerTasks(w, [o.id])).taskIds, ...(await officerTasks(w, [o.id])).taskIds];
    await prisma.officerTask.update({ where: { id: taskIds[0]! }, data: { status: 'COMPLETED', completedAt: new Date() } });
  });
  const orange = `from=${day(-1)}&to=${day(3)}`;

  it('O9.2 types; O9.3 TASKS records exactly as the example, totals; no maximum range', async () => {
    expect((await appGet(o.session!, '/officer/reports/types')).body.data).toEqual([
      { type: 'TASKS', name: 'Task Report' },
      { type: 'VISITS', name: 'Visit Report' },
      { type: 'ENQUIRIES', name: 'Enquiry Report' },
      { type: 'WEEKLY_REPORTS', name: 'Weekly Report History' },
    ]);
    const res = await appGet(o.session!, `/officer/reports/TASKS?${orange}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data.totals).toEqual({ total: 2, completed: 1, completedLate: 0, inProgress: 0, pending: 1, overdue: 0, cancelled: 0 });
    expect(res.body.data.records).toHaveLength(2);
    for (const r of res.body.data.records)
      expect(Object.keys(r).sort()).toEqual(['category', 'completedAt', 'endAt', 'priority', 'source', 'status', 'taskId', 'title']);
    const done = res.body.data.records.find((r: Data) => r.taskId === taskIds[0]);
    expect(done).toMatchObject({ source: 'ADMIN_ASSIGNED', priority: w.priority.name, category: w.category.name, status: 'COMPLETED' });
    expect(done.completedAt).not.toBeNull();
    expect((await appGet(o.session!, `/officer/reports/TASKS?${orange}&status=COMPLETED`)).body.data.records).toHaveLength(1);
    expect((await appGet(o.session!, `/officer/reports/TASKS?from=2020-01-01&to=${day(3)}`)).status).toBe(200);
    const other = await officer([w.district.id]);
    expect((await appGet(other.session!, `/officer/reports/TASKS?${orange}`)).body.data.totals.total).toBe(0);

    for (const [type, totals] of [
      ['VISITS', { total: 0, existingFarmer: 0, newFarmerEnquiry: 0, adminAssigned: 0, locationMismatch: 0 }],
      ['ENQUIRIES', { total: 0, open: 0, visited: 0, closed: 0 }],
      ['WEEKLY_REPORTS', { total: 0, submitted: 0, reviewed: 0, clarificationRequired: 0 }],
    ] as const) {
      const r = await appGet(o.session!, `/officer/reports/${type}?${orange}`);
      expect(r.status, type).toBe(200);
      expect(r.body.data).toEqual({ totals, records: [] });
    }
    expect(details(await appGet(o.session!, '/officer/reports/TASKS'))).toEqual([{ field: 'query.from', message: 'Choose a date range.' }]);
    expect((await appGet(o.session!, `/officer/reports/MY_ORDERS?${orange}`)).status).toBe(404);
    expect((await appGet(me.session, '/officer/reports/types')).status).toBe(403);
  });

  it('O9.4 / O9.5 export (Excel) and job status', async () => {
    const pdf = await post('/officer/reports/TASKS/export', { format: 'PDF', filters: { from: day(-1), to: day(3) } }, o.session!);
    expect(pdf.status).toBe(422);
    const res = await post('/officer/reports/TASKS/export', { format: 'EXCEL', filters: { from: day(-1), to: day(3) } }, o.session!);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const jobId = res.body.data.jobId as string;
    expect(await prisma.reportExport.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      requesterKind: 'OFFICER',
      officerId: o.id,
      distributorId: null,
      reportApp: 'officer',
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await fetchFile(res.body.data.fileUrl)) as never);
    expect((wb.getWorksheet('Report')!.getRow(1).values as unknown[]).slice(1)).toEqual([
      'Title',
      'Source',
      'Priority',
      'Category',
      'Status',
      'End date-time',
      'Completion date-time',
    ]);
    expect(wb.getWorksheet('Report')!.rowCount).toBe(3);
    const st = await appGet(o.session!, `/officer/reports/exports/${jobId}`);
    expect(st.body.data).toMatchObject({ jobId, status: 'READY', format: 'EXCEL' });
    expect((await appGet(me.session, `/distributor/reports/exports/${jobId}`)).status).toBe(404);
  });
});
