import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { cropResultsAdminService } from './crop-results.admin';
import { cropResultsExportQuery, cropResultsQuery, type CropResultsExportQuery, type CropResultsQuery } from './crop-results.validator';

/**
 * Step 19 admin APIs, mounted at /api/v1/crop-results (crop_results:*, read-only; OWN scope = farmers the caller
 * created). Fixed sub-paths come before /:id. The Farmer App routes are on /farmer (farmer-app.routes.ts).
 */
const byId = validate({ params: commonSchemas.uuidParam });

export const cropResultsRouter = Router();
cropResultsRouter.use(authenticate);
cropResultsRouter.get('/options', authorize('crop_results:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await cropResultsAdminService.options());
});
cropResultsRouter.get('/', authorize('crop_results:list'), validate({ query: cropResultsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await cropResultsAdminService.list(requireAccess(req), req.validatedQuery as CropResultsQuery);
  sendSuccess(res, items, { meta });
});
cropResultsRouter.get(
  '/export',
  authorize('crop_results:export'),
  validate({ query: cropResultsExportQuery }),
  async (req: Request, res: Response) => {
    await cropResultsAdminService.export(requireAccess(req), req.validatedQuery as CropResultsExportQuery, res);
  },
);
cropResultsRouter.get('/:id', authorize('crop_results:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await cropResultsAdminService.get(requireAccess(req), String(req.params.id)));
});
