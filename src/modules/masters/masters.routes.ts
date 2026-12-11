import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { mastersService } from './masters.service';
import {
  createMasterValueSchema,
  listMasterValuesQuery,
  masterTypeParam,
  masterValueParams,
  masterValueStatusSchema,
  updateMasterValueSchema,
  type ListMasterValuesQuery,
} from './masters.validator';

/** Mounted at /api/v1/masters. SCT master lists (Season, Soil Type, Land Area Unit…), protected by masters:*. */
export const mastersRouter = Router();
const p = (req: Request) => ({ type: String(req.params.type), id: String(req.params.id) });

mastersRouter.use(authenticate);
mastersRouter.get('/', authorize('masters:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await mastersService.types());
});
mastersRouter.get(
  '/:type',
  authorize('masters:list'),
  validate({ params: masterTypeParam, query: listMasterValuesQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await mastersService.list(p(req).type, req.validatedQuery as ListMasterValuesQuery));
  },
);
mastersRouter.post(
  '/:type',
  authorize('masters:create'),
  validate({ params: masterTypeParam, body: createMasterValueSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await mastersService.create(requireAccess(req), p(req).type, req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Value added',
    });
  },
);
mastersRouter.put(
  '/:type/:id',
  authorize('masters:edit'),
  validate({ params: masterValueParams, body: updateMasterValueSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await mastersService.update(requireAccess(req), p(req).type, p(req).id, req.body, getClientInfo(req)), {
      message: 'Value updated',
    });
  },
);
mastersRouter.patch(
  '/:type/:id/status',
  authorize('masters:edit'),
  validate({ params: masterValueParams, body: masterValueStatusSchema }),
  async (req: Request, res: Response) => {
    const v = await mastersService.setStatus(requireAccess(req), p(req).type, p(req).id, req.body.isActive, getClientInfo(req));
    sendSuccess(res, v, { message: v.isActive ? 'Value activated' : 'Value deactivated' });
  },
);
