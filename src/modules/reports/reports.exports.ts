import type { Prisma, ReportExport, ReportFileFormat, ReportRequesterKind } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { istNow } from '../../jobs/dailyJobs';
import { permissionResolver, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ConflictError, ForbiddenError, ValidationError } from '../../shared/errors/AppError';
import { logger } from '../../utils/logger';
import { paginated } from '../../utils/pagination';
import type { ClientInfo } from '../../utils/requestContext';
import { DOWNLOAD_URL_TTL_SEC, registerFileAccess, signedDownloadUrl } from '../files/files.service';
import { storage } from '../files/files.storage';
import { notify } from '../notifications/notifications.engine';
import { todayIst } from '../profiles/profiles.shared';
import { getSetting } from '../settings/settings.service';
import { appOfKind, findAppReport, liveAppProfile, parseAppQuery, type AppKind, type AppReportDef } from './reports.app';
import type { ReportApp } from './reports.catalog';
import { assertReportAccess, findReport, humanFilters, mayUse, notFound, parseFilters, REPORT_BY_TYPE, runReport } from './reports.engine';
import { CSV_MIME, csvBytes, reportFileName, XLSX_MIME, xlsxBytes, type FileInput } from './reports.files';
import type { AppExportBody, ReportExportBody, ReportExportsQuery } from './reports.validator';

/**
 * Report downloads (step 20). Every export is a ReportExport row (audited REPORT_EXPORTED); small ones are prepared in
 * the request (READY), larger ones are QUEUED for the report job. The file is a StoredFile (REPORT_EXPORT) that only
 * the requester (or a Super Admin) may open, kept Settings → reports.exportRetentionDays days.
 */
export const ENTITY = 'report_export';
export const BACKGROUND_EXPORT_MESSAGE = 'Your report is being prepared. You will be notified when it is ready.';
export const GENERIC_FAILURE = 'The report could not be prepared. Please try again.';
export const NO_ACCESS = 'You no longer have access to this report.';
export const ACCOUNT_GONE = 'Your account can no longer download this report.';
export const MAX_PENDING = 3;
export const AuditAction = { EXPORTED: 'REPORT_EXPORTED', DOWNLOADED: 'REPORT_EXPORT_DOWNLOADED' } as const;

registerFileAccess(ENTITY, async (access, refId) => {
  const e = await prisma.reportExport.findUnique({ where: { id: refId }, select: { requestedById: true } });
  return !!e && e.requestedById === access.userId;
});

export function exportDto(e: ReportExport) {
  return {
    id: e.id,
    app: e.reportApp as ReportApp,
    type: e.reportType,
    title: e.title,
    format: e.format === 'CSV' ? ('csv' as const) : ('xlsx' as const),
    status: e.status,
    filters: e.filters as Record<string, string>,
    rowCount: e.rowCount,
    fileName: e.fileName,
    sizeBytes: e.sizeBytes,
    error: e.error,
    requestedAt: e.createdAt,
    completedAt: e.completedAt,
    expiresAt: e.expiresAt,
  };
}

type Requester = { kind: 'ADMIN' } | { kind: 'DISTRIBUTOR'; distributorId: string } | { kind: 'OFFICER'; officerId: string };

// ── Files ───────────────────────────────────────────────────────────────────
/** Writes the file, records it as a StoredFile and marks the export READY. */
async function produce(e: ReportExport, file: FileInput, now = new Date()) {
  const ext = e.format === 'CSV' ? 'csv' : 'xlsx';
  const bytes = ext === 'csv' ? csvBytes(file) : await xlsxBytes(file);
  const { date } = istNow(now);
  const key = `reports/${date.slice(0, 4)}/${date.slice(5, 7)}/${e.id}.${ext}`;
  const name = reportFileName(e.reportType, file.period.from, file.period.to, todayIst(now), ext);
  const days = await getSetting<number>('reports.exportRetentionDays');
  await storage.put(key, bytes);
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.storedFile.create({
        data: {
          key,
          purpose: 'REPORT_EXPORT',
          originalName: name,
          mimeType: ext === 'csv' ? CSV_MIME : XLSX_MIME,
          sizeBytes: bytes.length,
          status: 'ATTACHED',
          refType: ENTITY,
          refId: e.id,
          uploadedById: e.requestedById,
          uploadedAt: now,
        },
      });
      return tx.reportExport.update({
        where: { id: e.id },
        data: {
          status: 'READY',
          rowCount: file.rows.length,
          fileKey: key,
          fileName: name,
          sizeBytes: bytes.length,
          error: null,
          completedAt: now,
          expiresAt: new Date(now.getTime() + days * 86_400_000),
        },
      });
    });
  } catch (err) {
    await storage.remove(key).catch(() => undefined);
    throw err;
  }
}

async function fail(id: string, error: string, now = new Date()) {
  return prisma.reportExport.update({ where: { id }, data: { status: 'FAILED', error: error.slice(0, 500), completedAt: now } });
}

/** The checks and the audited insert shared by admin and app exports; small exports are produced right away. */
async function createExport(o: {
  userId: string;
  requester: Requester;
  app: ReportApp;
  type: string;
  title: string;
  format: ReportFileFormat;
  filters: Record<string, string>;
  file: FileInput;
  client: ClientInfo;
}) {
  const rowCount = o.file.rows.length;
  if (!rowCount) {
    const message = 'There is nothing to export for these filters.';
    throw new ValidationError([{ field: 'body.filters', message }], message);
  }
  const [max, background] = await Promise.all([
    getSetting<number>('reports.maxExportRows'),
    getSetting<number>('reports.backgroundAboveRows'),
  ]);
  if (rowCount > max) {
    const message = `Too many rows to export (${rowCount.toLocaleString('en-US')}). Narrow the filters to ${max.toLocaleString('en-US')} or fewer.`;
    throw new ValidationError([{ field: 'body.filters', message }], message);
  }
  const mode = rowCount > background ? 'BACKGROUND' : 'IMMEDIATE';
  const kind: ReportRequesterKind = o.requester.kind;
  const e = await prisma.$transaction(async (tx) => {
    // One requester at a time: two simultaneous requests cannot both pass the "MAX_PENDING in preparation" count.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sct_report_exports:${o.userId}`}))`;
    const pending = await tx.reportExport.count({ where: { requestedById: o.userId, status: { in: ['QUEUED', 'PROCESSING'] } } });
    if (pending >= MAX_PENDING)
      throw new ConflictError(`You already have ${MAX_PENDING} reports being prepared. Please wait until one is ready.`);
    const row = await tx.reportExport.create({
      data: {
        requesterKind: kind,
        requestedById: o.userId,
        distributorId: o.requester.kind === 'DISTRIBUTOR' ? o.requester.distributorId : null,
        officerId: o.requester.kind === 'OFFICER' ? o.requester.officerId : null,
        reportApp: o.app,
        reportType: o.type,
        title: o.title.slice(0, 120),
        format: o.format,
        filters: o.filters as Prisma.InputJsonObject,
      },
    });
    await auditService.log(
      {
        actorId: o.userId,
        action: AuditAction.EXPORTED,
        entityType: ENTITY,
        entityId: row.id,
        newValues: { app: o.app, type: o.type, format: o.format, filters: o.filters, rowCount, mode },
        client: o.client,
      },
      tx,
    );
    return row;
  });
  if (mode === 'BACKGROUND') return { export: e, background: true };
  try {
    return { export: await produce(e, o.file), background: false };
  } catch (err) {
    logger.error({ err, exportId: e.id }, 'Report export failed');
    await fail(e.id, GENERIC_FAILURE).catch(() => undefined);
    throw err;
  }
}

// ── Admin Panel ─────────────────────────────────────────────────────────────
async function adminFile(access: AccessContext, type: string, filters: Record<string, unknown>, now = new Date()) {
  const def = findReport(type);
  const parsed = await parseFilters(def, filters, 'body.filters');
  const result = await runReport(access, def, parsed, 'export', now);
  const file: FileInput = {
    title: def.title,
    columns: result.columns,
    rows: result.rows,
    summary: result.summary,
    period: { from: parsed.from, to: parsed.to },
    filters: await humanFilters(def, parsed.normalized),
    generatedAt: now,
  };
  return { def, parsed, file };
}

const ownExport = async (access: AccessContext, id: string) => {
  const e = await prisma.reportExport.findUnique({ where: { id } });
  if (!e || e.requestedById !== access.userId || e.requesterKind !== 'ADMIN') throw notFound('Export not found.');
  return e;
};

export const reportExportsService = {
  /** POST /reports/:type/export → 200 READY or 202 QUEUED. */
  async request(access: AccessContext, type: string, body: ReportExportBody, client: ClientInfo) {
    const def = findReport(type);
    assertReportAccess(access, def, 'export');
    const { parsed, file } = await adminFile(access, type, body.filters);
    const r = await createExport({
      userId: access.userId,
      requester: { kind: 'ADMIN' },
      app: def.app,
      type: def.type,
      title: def.title,
      format: body.format === 'csv' ? 'CSV' : 'XLSX',
      filters: parsed.normalized,
      file,
      client,
    });
    return { background: r.background, data: exportDto(r.export) };
  },

  async list(access: AccessContext, q: ReportExportsQuery) {
    const where: Prisma.ReportExportWhereInput = {
      requestedById: access.userId,
      requesterKind: 'ADMIN',
      ...(q.app ? { reportApp: q.app } : {}),
      ...(q.status?.length ? { status: { in: q.status } } : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.reportExport.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.limit,
        take: q.limit,
      }),
      prisma.reportExport.count({ where }),
    ]);
    return paginated(rows.map(exportDto), total, q.page, q.limit);
  },

  async get(access: AccessContext, id: string) {
    return exportDto(await ownExport(access, id));
  },

  /** A 5-minute signed link to the READY file (the report permission and its sections are checked again). */
  async download(access: AccessContext, id: string, baseUrl: string, client: ClientInfo) {
    const e = await ownExport(access, id);
    const def = REPORT_BY_TYPE.get(e.reportType);
    if (def) assertReportAccess(access, def, 'export');
    else if (!access.can(`reports_${e.reportApp}:export`)) throw new ForbiddenError(`Missing permission: reports_${e.reportApp}:export`);
    if (e.status === 'EXPIRED') throw new ConflictError('This file has expired. Prepare the report again.');
    if (e.status !== 'READY' || !e.fileKey) throw new ConflictError('This file is not ready yet.');
    await prisma.$transaction(async (tx) => {
      await tx.reportExport.update({ where: { id: e.id }, data: { lastDownloadedAt: new Date() } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.DOWNLOADED,
          entityType: ENTITY,
          entityId: e.id,
          newValues: { app: e.reportApp, type: e.reportType, fileName: e.fileName },
          client,
        },
        tx,
      );
    });
    return { fileUrl: signedDownloadUrl(e.fileKey, baseUrl), expiresInSec: DOWNLOAD_URL_TTL_SEC };
  },
};

// ── Apps (D14.3 / D14.4, O9.4 / O9.5) ───────────────────────────────────────
function appFile(
  def: AppReportDef,
  q: { from: string; to: string; status?: string; productId?: string },
  run: Awaited<ReturnType<AppReportDef['run']>>,
  now: Date,
): FileInput {
  const filters: string[] = [];
  if (q.status) {
    const c = def.columns.find((x) => x.key === 'status' || x.key === 'state');
    filters.push(`Status: ${c?.labels?.[q.status] ?? q.status}`);
  }
  if (q.productId) filters.push(`Product: ${q.productId}`);
  return {
    title: def.name,
    columns: def.columns,
    rows: run.records,
    summary: def.summaryItems(run.summary),
    period: { from: q.from, to: q.to },
    filters,
    generatedAt: now,
  };
}

export type AppOwner = { kind: 'DISTRIBUTOR'; distributorId: string } | { kind: 'OFFICER'; officerId: string };
const ownerIdOf = (o: AppOwner) => (o.kind === 'DISTRIBUTOR' ? o.distributorId : o.officerId);

export const appReportExportsService = {
  /** POST /<app>/reports/:type/export: PDF → 422; Excel small → 200 {jobId, fileUrl}, large → 202 {jobId}. */
  async request(access: AccessContext, owner: AppOwner, type: string, body: AppExportBody, baseUrl: string, client: ClientInfo) {
    const def = findAppReport(owner.kind, type);
    if (body.format === 'PDF')
      throw new ValidationError([{ field: 'body.format', message: 'PDF download is not available yet. Please download Excel.' }]);
    const q = await parseAppQuery(def, body.filters, 'body.filters');
    const now = new Date();
    const run = await def.run(ownerIdOf(owner), q, now);
    const r = await createExport({
      userId: access.userId,
      requester: owner,
      app: appOfKind(owner.kind),
      type: def.type,
      title: def.name,
      format: 'XLSX',
      filters: { from: q.from, to: q.to, ...(q.status ? { status: q.status } : {}), ...(q.productId ? { productId: q.productId } : {}) },
      file: appFile(def, q, run, now),
      client,
    });
    if (r.background) return { background: true, data: { jobId: r.export.id } };
    return {
      background: false,
      data: { jobId: r.export.id, fileUrl: signedDownloadUrl(r.export.fileKey!, baseUrl), expiresInSec: DOWNLOAD_URL_TTL_SEC },
    };
  },

  /** GET /<app>/reports/exports/:jobId (own job only). */
  async status(access: AccessContext, owner: AppOwner, jobId: string, baseUrl: string) {
    const e = await prisma.reportExport.findUnique({ where: { id: jobId } });
    const mine =
      !!e &&
      e.requestedById === access.userId &&
      e.requesterKind === owner.kind &&
      (owner.kind === 'DISTRIBUTOR' ? e.distributorId === owner.distributorId : e.officerId === owner.officerId);
    if (!mine) throw notFound('Export not found.');
    const ready = e.status === 'READY' && !!e.fileKey;
    return {
      jobId: e.id,
      status: e.status,
      format: 'EXCEL' as const,
      ...(ready ? { fileUrl: signedDownloadUrl(e.fileKey!, baseUrl), expiresInSec: DOWNLOAD_URL_TTL_SEC } : {}),
    };
  },
};

// ── Background generation (report job) ─────────────────────────────────────
class Refused extends Error {}

/** Prepares one claimed export with the requester's access at processing time; notifies READY / FAILED. */
export async function generateExport(e: ReportExport, now = new Date()) {
  try {
    const user = await prisma.user.findUnique({ where: { id: e.requestedById }, select: { isActive: true, deletedAt: true } });
    if (!user || !user.isActive || user.deletedAt) throw new Refused(NO_ACCESS);
    let file: FileInput;
    if (e.requesterKind === 'ADMIN') {
      const access = await permissionResolver.resolveForUser(e.requestedById);
      const def = REPORT_BY_TYPE.get(e.reportType);
      if (!access || !def || !mayUse(access, def, 'export')) throw new Refused(NO_ACCESS);
      file = (await adminFile(access, e.reportType, e.filters as Record<string, unknown>, now)).file;
    } else {
      const kind = e.requesterKind as AppKind;
      const ownerId = kind === 'DISTRIBUTOR' ? e.distributorId! : e.officerId!;
      if (!(await liveAppProfile(kind, ownerId))) throw new Refused(ACCOUNT_GONE);
      const def = findAppReport(kind, e.reportType);
      const q = await parseAppQuery(def, e.filters as Record<string, unknown>, 'body.filters');
      file = appFile(def, q, await def.run(ownerId, q, now), now);
    }
    const done = await produce(e, file, now);
    await notifyReady(done);
    return done;
  } catch (err) {
    const refused = err instanceof Refused;
    if (!refused) logger.error({ err, exportId: e.id }, 'Background report export failed');
    const failed = await fail(e.id, refused ? err.message : GENERIC_FAILURE, now);
    if (!refused || failed.requesterKind === 'ADMIN') await notifyFailed(failed).catch(() => undefined);
    return failed;
  }
}

async function notifyReady(e: ReportExport) {
  if (e.requesterKind === 'ADMIN')
    await notify({
      template: 'REPORT_EXPORT_READY_ADMIN',
      userIds: [e.requestedById],
      vars: { title: e.title, fileName: e.fileName ?? '' },
      deepLink: { screen: 'REPORT_EXPORT', params: { exportId: e.id, app: e.reportApp } },
    });
  else
    await notify({
      template: e.requesterKind === 'DISTRIBUTOR' ? 'REPORT_EXPORT_READY_DISTRIBUTOR' : 'REPORT_EXPORT_READY_OFFICER',
      userIds: [e.requestedById],
      vars: { title: e.title },
      deepLink: { screen: 'REPORT_EXPORT', params: { jobId: e.id } },
    });
}

/** Only Admin Panel requesters get a failure notification (the apps poll the job status). */
export async function notifyFailed(e: ReportExport) {
  if (e.requesterKind !== 'ADMIN') return;
  const user = await prisma.user.findUnique({ where: { id: e.requestedById }, select: { isActive: true, deletedAt: true } });
  if (!user || !user.isActive || user.deletedAt) return;
  await notify({
    template: 'REPORT_EXPORT_FAILED_ADMIN',
    userIds: [e.requestedById],
    vars: { title: e.title },
    deepLink: { screen: 'REPORT_EXPORT', params: { exportId: e.id, app: e.reportApp } },
  });
}

export type { AppKind };
