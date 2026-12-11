import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { menusService as s } from './menus.service';
import { createMenuSchema, deleteMenuQuery, menuStatusSchema, reorderMenusSchema, updateMenuSchema } from './menus.validator';

/** Mounted at /api/v1/menus */
export const menusRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const c = {
  async tree(_req: Request, res: Response) {
    sendSuccess(res, await s.tree());
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await s.get(id(req)));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await s.create(requireAccess(req), req.body, getClientInfo(req)), { statusCode: 201, message: 'Menu created' });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await s.update(requireAccess(req), id(req), req.body, getClientInfo(req)), { message: 'Menu updated' });
  },
  async setStatus(req: Request, res: Response) {
    const m = await s.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, m, { message: m.isActive ? 'Menu enabled' : 'Menu disabled' });
  },
  async reorder(req: Request, res: Response) {
    sendSuccess(res, await s.reorder(requireAccess(req), req.body.items, getClientInfo(req)), { message: 'Menus reordered' });
  },
  async deleted(_req: Request, res: Response) {
    sendSuccess(res, await s.deleted());
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await s.restore(requireAccess(req), id(req), getClientInfo(req)), { message: 'Menu restored' });
  },
  async remove(req: Request, res: Response) {
    const q = req.validatedQuery as { cascade?: boolean };
    sendSuccess(res, await s.remove(requireAccess(req), id(req), q.cascade ?? false, getClientInfo(req)), {
      message: 'Menu deleted',
    });
  },
};

menusRouter.use(authenticate);
menusRouter.get('/tree', authorize('menus:list'), c.tree);
menusRouter.get('/deleted', authorize('menus:delete'), c.deleted);
menusRouter.put('/reorder', authorize('menus:edit'), validate({ body: reorderMenusSchema }), c.reorder);
menusRouter.post('/', authorize('menus:create'), validate({ body: createMenuSchema }), c.create);
menusRouter.get('/:id', authorize('menus:view'), byId, c.get);
menusRouter.put('/:id', authorize('menus:edit'), byId, validate({ body: updateMenuSchema }), c.update);
menusRouter.patch('/:id/status', authorize('menus:edit'), byId, validate({ body: menuStatusSchema }), c.setStatus);
menusRouter.delete('/:id', authorize('menus:delete'), byId, validate({ query: deleteMenuQuery }), c.remove);
menusRouter.post('/:id/restore', authorize('menus:delete'), byId, c.restore);
