import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { buildPaginationMeta, sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { assertApproved } from '../distributor-app/distributor-app.service';
import { distributorAppRouter } from '../distributor-app/distributor-app.routes';
import { apiBase } from '../files/uploads.routes';
import { officerAppRouter } from '../officer-app/officer-app.routes';
import { appReportsOf, findAppReport, parseAppQuery, type AppKind } from './reports.app';
import { notFound } from './reports.engine';
import { appReportExportsService, BACKGROUND_EXPORT_MESSAGE, type AppOwner } from './reports.exports';
import { appExportBody, type AppExportBody } from './reports.validator';

/**
 * App report endpoints (step 20): Distributor App D14 on /distributor (caller's live profile, approved — the same gate
 * as the commerce endpoints) and Officer App O9.2–O9.5 on /officer (ownOfficer). Registered on the existing routers
 * (whose authenticate + own-profile middleware already ran); /reports/exports/:jobId before /reports/:type.
 */
const paging = z.looseObject({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
const isUuid = (v: string) => z.uuid().safeParse(v).success;

function approved(_req: Request, res: Response, next: NextFunction) {
  assertApproved(res.locals.verificationStatus);
  next();
}
const ownerOf = (kind: AppKind, res: Response): AppOwner =>
  kind === 'DISTRIBUTOR' ? { kind, distributorId: String(res.locals.distributorId) } : { kind, officerId: String(res.locals.officerId) };

// ── Distributor App D14 ─────────────────────────────────────────────────────
{
  const gate = [approved];
  const totalsKey = 'summary';
  distributorAppRouter.get('/reports/types', ...gate, async (_req: Request, res: Response) => {
    sendSuccess(
      res,
      appReportsOf('DISTRIBUTOR').map((r) => ({ type: r.type, name: r.name })),
    );
  });
  distributorAppRouter.get('/reports/exports/:jobId', ...gate, async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    if (!isUuid(jobId)) throw notFound('Export not found.');
    sendSuccess(res, await appReportExportsService.status(requireAccess(req), ownerOf('DISTRIBUTOR', res), jobId, apiBase(req)));
  });
  distributorAppRouter.get('/reports/:type', ...gate, validate({ query: paging }), async (req: Request, res: Response) => {
    await view('DISTRIBUTOR', totalsKey, req, res);
  });
  distributorAppRouter.post('/reports/:type/export', ...gate, validate({ body: appExportBody }), async (req: Request, res: Response) => {
    await exportReport('DISTRIBUTOR', req, res);
  });
}

// ── Officer App O9.2–O9.5 ───────────────────────────────────────────────────
{
  const totalsKey = 'totals';
  officerAppRouter.get('/reports/types', async (_req: Request, res: Response) => {
    sendSuccess(
      res,
      appReportsOf('OFFICER').map((r) => ({ type: r.type, name: r.name })),
    );
  });
  officerAppRouter.get('/reports/exports/:jobId', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId);
    if (!isUuid(jobId)) throw notFound('Export not found.');
    sendSuccess(res, await appReportExportsService.status(requireAccess(req), ownerOf('OFFICER', res), jobId, apiBase(req)));
  });
  officerAppRouter.get('/reports/:type', validate({ query: paging }), async (req: Request, res: Response) => {
    await view('OFFICER', totalsKey, req, res);
  });
  officerAppRouter.post('/reports/:type/export', validate({ body: appExportBody }), async (req: Request, res: Response) => {
    await exportReport('OFFICER', req, res);
  });
}

async function view(kind: AppKind, totalsKey: string, req: Request, res: Response) {
  const def = findAppReport(kind, String(req.params.type));
  const raw = req.validatedQuery as Record<string, unknown> & { page: number; limit: number };
  const q = await parseAppQuery(def, raw, 'query');
  const owner = ownerOf(kind, res);
  const r = await def.run(owner.kind === 'DISTRIBUTOR' ? owner.distributorId : owner.officerId, q, new Date());
  const start = (raw.page - 1) * raw.limit;
  sendSuccess(
    res,
    { [totalsKey]: r.summary, records: r.records.slice(start, start + raw.limit) },
    {
      meta: buildPaginationMeta(raw.page, raw.limit, r.records.length),
    },
  );
}

async function exportReport(kind: AppKind, req: Request, res: Response) {
  // 404 for an unknown type before the format / filter checks.
  findAppReport(kind, String(req.params.type));
  const r = await appReportExportsService.request(
    requireAccess(req),
    ownerOf(kind, res),
    String(req.params.type),
    req.body as AppExportBody,
    apiBase(req),
    getClientInfo(req),
  );
  if (r.background) sendSuccess(res, r.data, { statusCode: 202, message: BACKGROUND_EXPORT_MESSAGE });
  else sendSuccess(res, r.data, { message: 'Report ready.' });
}
