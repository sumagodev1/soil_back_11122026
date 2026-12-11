import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { modulesService as s } from './modules.service';
import { createModuleSchema, listModulesQuery, moduleStatusSchema, updateModuleSchema, type ListModulesQuery } from './modules.validator';

/** Mounted at /api/v1/modules */
export const modulesRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const c = {
  async list(req: Request, res: Response) {
    const { items, meta } = await s.list(requireAccess(req), req.validatedQuery as ListModulesQuery);
    sendSuccess(res, items, { meta });
  },
  async tree(_req: Request, res: Response) {
    sendSuccess(res, await s.tree());
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await s.get(id(req)));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await s.create(requireAccess(req), req.body, getClientInfo(req)), { statusCode: 201, message: 'Module created' });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await s.update(requireAccess(req), id(req), req.body, getClientInfo(req)), { message: 'Module updated' });
  },
  async setStatus(req: Request, res: Response) {
    const m = await s.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, m, { message: m.isActive ? 'Module activated' : 'Module deactivated' });
  },
  async remove(req: Request, res: Response) {
    await s.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Module deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await s.restore(requireAccess(req), id(req), getClientInfo(req)), { message: 'Module restored' });
  },
};

modulesRouter.use(authenticate);
modulesRouter.get('/', authorize('modules:list'), validate({ query: listModulesQuery }), c.list);
modulesRouter.get('/tree', authorize('modules:list'), c.tree);
modulesRouter.post('/', authorize('modules:create'), validate({ body: createModuleSchema }), c.create);
modulesRouter.get('/:id', authorize('modules:view'), byId, c.get);
modulesRouter.put('/:id', authorize('modules:edit'), byId, validate({ body: updateModuleSchema }), c.update);
modulesRouter.patch('/:id/status', authorize('modules:edit'), byId, validate({ body: moduleStatusSchema }), c.setStatus);
modulesRouter.delete('/:id', authorize('modules:delete'), byId, c.remove);
modulesRouter.post('/:id/restore', authorize('modules:delete'), byId, c.restore);
