import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { actionsService } from './actions.service';
import { createActionSchema, listActionsQuery, updateActionSchema } from './actions.validator';

/** Mounted at /api/v1/actions. Actions are part of permission management, so they use permissions:* keys. */
export const actionsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const controller = {
  async list(req: Request, res: Response) {
    const q = req.validatedQuery as { deleted?: boolean };
    sendSuccess(res, await actionsService.list(requireAccess(req), q.deleted ?? false));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await actionsService.create(requireAccess(req), req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Action created',
    });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await actionsService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Action updated',
    });
  },
  async remove(req: Request, res: Response) {
    await actionsService.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Action deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await actionsService.restore(requireAccess(req), id(req), getClientInfo(req)), { message: 'Action restored' });
  },
};

actionsRouter.use(authenticate);
actionsRouter.get('/', authorize('permissions:list'), validate({ query: listActionsQuery }), controller.list);
actionsRouter.post('/', authorize('permissions:create'), validate({ body: createActionSchema }), controller.create);
actionsRouter.put('/:id', authorize('permissions:edit'), byId, validate({ body: updateActionSchema }), controller.update);
actionsRouter.delete('/:id', authorize('permissions:delete'), byId, controller.remove);
actionsRouter.post('/:id/restore', authorize('permissions:delete'), byId, controller.restore);
