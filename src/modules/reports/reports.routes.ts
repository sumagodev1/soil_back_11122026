import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorizeAny, loadAccess, requireAccess } from '../../shared/access';
import { ForbiddenError } from '../../shared/errors/AppError';
import { buildPaginationMeta, sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { apiBase } from '../files/uploads.routes';
import { exportKey, listKey, REPORT_APPS, type ReportApp } from './reports.catalog';
import {
  assertReportAccess,
  findReport,
  mayUse,
  notFound,
  parseFilters,
  REPORTS,
  reportLookup,
  reportOptions,
  runReport,
  typeInfo,
} from './reports.engine';
import { BACKGROUND_EXPORT_MESSAGE, reportExportsService } from './reports.exports';
import {
  reportExportBody,
  reportExportsQuery,
  reportLookupQuery,
  reportTypesQuery,
  type ReportExportBody,
  type ReportExportsQuery,
} from './reports.validator';

/**
 * Mounted at /api/v1/reports (step 20, DA31 / A17 / §10.3). A report needs reports_<app>:list (view) or :export
 * (download) AND the list permission of every section it shows; OWN scope follows those permissions. Fixed sub-paths
 * come before /:type.
 */
export const reportsRouter = Router();
reportsRouter.use(authenticate);

const anyList = authorizeAny(...REPORT_APPS.map(listKey));
const anyExport = authorizeAny(...REPORT_APPS.map(exportKey));
const isUuid = (v: string) => z.uuid().safeParse(v).success;
const viewQuery = z.looseObject({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/** 404 unknown type, then 403 without the report / section permissions: before any validation. */
const guard = (action: 'list' | 'export') => async (req: Request, _res: Response, next: NextFunction) => {
  assertReportAccess(await loadAccess(req), findReport(String(req.params.type)), action);
  next();
};

reportsRouter.get('/types', validate({ query: reportTypesQuery }), async (req: Request, res: Response) => {
  const { app } = req.validatedQuery as { app: ReportApp };
  const access = await loadAccess(req);
  if (!access.can(listKey(app))) throw new ForbiddenError(`Missing permission: ${listKey(app)}`);
  const defs = REPORTS.filter((d) => d.app === app && mayUse(access, d, 'list'));
  sendSuccess(res, await Promise.all(defs.map((d) => typeInfo(access, d))));
});
reportsRouter.get('/options', anyList, async (_req: Request, res: Response) => {
  sendSuccess(res, await reportOptions());
});
reportsRouter.get('/lookup', anyList, validate({ query: reportLookupQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await reportLookup(requireAccess(req), req.validatedQuery as { kind: 'officer' | 'distributor'; search?: string }));
});
reportsRouter.get('/exports', anyExport, validate({ query: reportExportsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await reportExportsService.list(requireAccess(req), req.validatedQuery as ReportExportsQuery);
  sendSuccess(res, items, { meta });
});
reportsRouter.get('/exports/:id', anyExport, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!isUuid(id)) throw notFound('Export not found.');
  sendSuccess(res, await reportExportsService.get(requireAccess(req), id));
});
reportsRouter.post('/exports/:id/download', anyExport, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!isUuid(id)) throw notFound('Export not found.');
  sendSuccess(res, await reportExportsService.download(requireAccess(req), id, apiBase(req), getClientInfo(req)));
});
reportsRouter.get('/:type', guard('list'), validate({ query: viewQuery }), async (req: Request, res: Response) => {
  const access = requireAccess(req);
  const def = findReport(String(req.params.type));
  const raw = req.validatedQuery as Record<string, unknown> & { page: number; limit: number };
  const parsed = await parseFilters(def, raw, 'query');
  const now = new Date();
  const r = await runReport(access, def, parsed, 'list', now);
  const start = (raw.page - 1) * raw.limit;
  sendSuccess(
    res,
    {
      type: def.type,
      app: def.app,
      title: def.title,
      period: { from: parsed.from, to: parsed.to },
      columns: r.columns,
      summary: r.summary,
      rows: r.rows.slice(start, start + raw.limit),
      generatedAt: now.toISOString(),
    },
    { meta: buildPaginationMeta(raw.page, raw.limit, r.rows.length) },
  );
});
reportsRouter.post('/:type/export', guard('export'), validate({ body: reportExportBody }), async (req: Request, res: Response) => {
  const r = await reportExportsService.request(
    requireAccess(req),
    String(req.params.type),
    req.body as ReportExportBody,
    getClientInfo(req),
  );
  if (r.background) sendSuccess(res, r.data, { statusCode: 202, message: BACKGROUND_EXPORT_MESSAGE });
  else sendSuccess(res, r.data, { message: 'Report ready.' });
});
