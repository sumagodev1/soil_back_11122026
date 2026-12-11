import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { apiBase } from '../files/uploads.routes';
import { weeklyReportsService } from './weekly-reports.service';
import {
  clarificationSchema,
  reviewSchema,
  weeklyReportsExportQuery,
  weeklyReportsQuery,
  type ClarificationInput,
  type ReviewInput,
  type WeeklyReportsExportQuery,
  type WeeklyReportsQuery,
} from './weekly-reports.validator';

/**
 * Step 18b admin APIs, mounted at /api/v1/weekly-reports (weekly_reports:*; OWN scope = officers the caller created).
 * Fixed sub-paths come before /:id.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const weeklyReportsRouter = Router();
weeklyReportsRouter.use(authenticate);
weeklyReportsRouter.get('/officers', authorize('weekly_reports:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await weeklyReportsService.officers(requireAccess(req)));
});
weeklyReportsRouter.get('/counts', authorize('weekly_reports:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await weeklyReportsService.counts(requireAccess(req)));
});
weeklyReportsRouter.get(
  '/',
  authorize('weekly_reports:list'),
  validate({ query: weeklyReportsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await weeklyReportsService.list(requireAccess(req), req.validatedQuery as WeeklyReportsQuery);
    sendSuccess(res, items, { meta });
  },
);
weeklyReportsRouter.get(
  '/export',
  authorize('weekly_reports:export'),
  validate({ query: weeklyReportsExportQuery }),
  async (req: Request, res: Response) => {
    await weeklyReportsService.export(requireAccess(req), req.validatedQuery as WeeklyReportsExportQuery, res);
  },
);
weeklyReportsRouter.get('/:id', authorize('weekly_reports:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await weeklyReportsService.get(requireAccess(req), id(req)));
});
weeklyReportsRouter.get('/:id/files', authorize('weekly_reports:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await weeklyReportsService.files(requireAccess(req), id(req), apiBase(req)));
});
weeklyReportsRouter.post(
  '/:id/review',
  authorize('weekly_reports:approve'),
  byId,
  validate({ body: reviewSchema }),
  async (req: Request, res: Response) => {
    const r = await weeklyReportsService.review(requireAccess(req), id(req), 'REVIEWED', req.body as ReviewInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Report marked as reviewed' });
  },
);
weeklyReportsRouter.post(
  '/:id/clarification',
  authorize('weekly_reports:approve'),
  byId,
  validate({ body: clarificationSchema }),
  async (req: Request, res: Response) => {
    const r = await weeklyReportsService.review(
      requireAccess(req),
      id(req),
      'CLARIFICATION_REQUIRED',
      req.body as ClarificationInput,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Clarification requested' });
  },
);
