import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { areaAlertsService } from './area-alerts.service';
import {
  areaAlertsExportQuery,
  areaAlertsQuery,
  reviewSchema,
  type AreaAlertsExportQuery,
  type AreaAlertsQuery,
  type ReviewInput,
} from './area-alerts.validator';

/**
 * Step 19 admin APIs, mounted at /api/v1/area-alerts (area_alerts:*; OWN scope = either Distributor of the alert was
 * created by the caller). Fixed sub-paths come before /:id.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const areaAlertsRouter = Router();
areaAlertsRouter.use(authenticate);
areaAlertsRouter.get('/counts', authorize('area_alerts:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await areaAlertsService.counts(requireAccess(req)));
});
areaAlertsRouter.get('/', authorize('area_alerts:list'), validate({ query: areaAlertsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await areaAlertsService.list(requireAccess(req), req.validatedQuery as AreaAlertsQuery);
  sendSuccess(res, items, { meta });
});
areaAlertsRouter.get(
  '/export',
  authorize('area_alerts:export'),
  validate({ query: areaAlertsExportQuery }),
  async (req: Request, res: Response) => {
    await areaAlertsService.export(requireAccess(req), req.validatedQuery as AreaAlertsExportQuery, res);
  },
);
areaAlertsRouter.get('/:id', authorize('area_alerts:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await areaAlertsService.get(requireAccess(req), id(req)));
});
areaAlertsRouter.patch(
  '/:id/review',
  authorize('area_alerts:approve'),
  byId,
  validate({ body: reviewSchema }),
  async (req: Request, res: Response) => {
    const r = await areaAlertsService.review(requireAccess(req), id(req), req.body as ReviewInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Alert review saved' });
  },
);
