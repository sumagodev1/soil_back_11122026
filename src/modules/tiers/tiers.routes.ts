import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { tiersService } from './tiers.service';
import { createTierSchema, listTiersQuery, tierStatusSchema, updateTierSchema, type ListTiersQuery } from './tiers.validator';

/** Mounted at /api/v1/tiers. SCT Distributor Tiers, protected by the RBAC permissions tiers:*. */
export const tiersRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const controller = {
  async list(req: Request, res: Response) {
    sendSuccess(res, await tiersService.list(requireAccess(req), req.validatedQuery as ListTiersQuery));
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await tiersService.get(requireAccess(req), id(req)));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await tiersService.create(requireAccess(req), req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Tier created',
    });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await tiersService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), { message: 'Tier updated' });
  },
  async setStatus(req: Request, res: Response) {
    const t = await tiersService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, t, { message: t.isActive ? 'Tier activated' : 'Tier deactivated' });
  },
  async remove(req: Request, res: Response) {
    await tiersService.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Tier deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await tiersService.restore(requireAccess(req), id(req), getClientInfo(req)), { message: 'Tier restored' });
  },
};

tiersRouter.use(authenticate);
tiersRouter.get('/', authorize('tiers:list'), validate({ query: listTiersQuery }), controller.list);
tiersRouter.get('/:id', authorize('tiers:view'), byId, controller.get);
tiersRouter.post('/', authorize('tiers:create'), validate({ body: createTierSchema }), controller.create);
tiersRouter.put('/:id', authorize('tiers:edit'), byId, validate({ body: updateTierSchema }), controller.update);
tiersRouter.patch('/:id/status', authorize('tiers:edit'), byId, validate({ body: tierStatusSchema }), controller.setStatus);
tiersRouter.delete('/:id', authorize('tiers:delete'), byId, controller.remove);
tiersRouter.post('/:id/restore', authorize('tiers:delete'), byId, controller.restore);
