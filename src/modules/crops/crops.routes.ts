import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { cropsService } from './crops.service';
import {
  childParams,
  cropSchema,
  listCropsQuery,
  stageSchema,
  statusSchema,
  updateCropSchema,
  updateStageSchema,
  updateVarietySchema,
  varietySchema,
} from './crops.validator';

/** Mounted at /api/v1/crops. Crop, Crop Variety and Crop Stage masters, protected by crops:*. */
export const cropsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const byChild = validate({ params: childParams });
const id = (req: Request) => String(req.params.id);
const child = (req: Request) => String(req.params.childId);

cropsRouter.use(authenticate);
cropsRouter.get('/', authorize('crops:list'), validate({ query: listCropsQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await cropsService.list(req.validatedQuery as { search?: string; status?: 'active' | 'inactive' }));
});
cropsRouter.get('/:id', authorize('crops:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await cropsService.get(id(req)));
});
cropsRouter.post('/', authorize('crops:create'), validate({ body: cropSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await cropsService.create(requireAccess(req), req.body, getClientInfo(req)), { statusCode: 201, message: 'Crop added' });
});
cropsRouter.put('/:id', authorize('crops:edit'), byId, validate({ body: updateCropSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await cropsService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), { message: 'Crop updated' });
});
cropsRouter.patch('/:id/status', authorize('crops:edit'), byId, validate({ body: statusSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await cropsService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req)));
});
cropsRouter.post(
  '/:id/varieties',
  authorize('crops:edit'),
  byId,
  validate({ body: varietySchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await cropsService.saveVariety(requireAccess(req), id(req), null, req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Variety added',
    });
  },
);
cropsRouter.put(
  '/:id/varieties/:childId',
  authorize('crops:edit'),
  byChild,
  validate({ body: updateVarietySchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await cropsService.saveVariety(requireAccess(req), id(req), child(req), req.body, getClientInfo(req)));
  },
);
cropsRouter.patch(
  '/:id/varieties/:childId/status',
  authorize('crops:edit'),
  byChild,
  validate({ body: statusSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await cropsService.saveVariety(requireAccess(req), id(req), child(req), req.body, getClientInfo(req)));
  },
);
cropsRouter.post('/:id/stages', authorize('crops:edit'), byId, validate({ body: stageSchema }), async (req: Request, res: Response) => {
  sendSuccess(res, await cropsService.saveStage(requireAccess(req), id(req), null, req.body, getClientInfo(req)), {
    statusCode: 201,
    message: 'Stage added',
  });
});
cropsRouter.put(
  '/:id/stages/:childId',
  authorize('crops:edit'),
  byChild,
  validate({ body: updateStageSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await cropsService.saveStage(requireAccess(req), id(req), child(req), req.body, getClientInfo(req)));
  },
);
cropsRouter.patch(
  '/:id/stages/:childId/status',
  authorize('crops:edit'),
  byChild,
  validate({ body: statusSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await cropsService.saveStage(requireAccess(req), id(req), child(req), req.body, getClientInfo(req)));
  },
);
