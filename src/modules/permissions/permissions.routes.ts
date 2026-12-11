import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { permissionsService as s } from './permissions.service';
import {
  createPermissionSchema,
  listPermissionsQuery,
  matrixQuery,
  permissionStatusSchema,
  updatePermissionSchema,
  type ListPermissionsQuery,
} from './permissions.validator';

/** Mounted at /api/v1/permissions */
export const permissionsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const c = {
  async list(req: Request, res: Response) {
    const { items, meta } = await s.list(requireAccess(req), req.validatedQuery as ListPermissionsQuery);
    sendSuccess(res, items, { meta });
  },
  async matrix(req: Request, res: Response) {
    const q = req.validatedQuery as { roleId?: string };
    sendSuccess(res, await s.matrix(requireAccess(req), q.roleId));
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await s.get(id(req)));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await s.create(requireAccess(req), req.body, getClientInfo(req)), { statusCode: 201, message: 'Permission created' });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await s.update(requireAccess(req), id(req), req.body.description, getClientInfo(req)), {
      message: 'Permission updated',
    });
  },
  async setStatus(req: Request, res: Response) {
    const p = await s.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, p, { message: p.isActive ? 'Permission activated' : 'Permission deactivated' });
  },
  async remove(req: Request, res: Response) {
    await s.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Permission deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await s.restore(requireAccess(req), id(req), getClientInfo(req)), { message: 'Permission restored' });
  },
};

permissionsRouter.use(authenticate);
permissionsRouter.get('/', authorize('permissions:list'), validate({ query: listPermissionsQuery }), c.list);
permissionsRouter.get('/matrix', authorize('permissions:list'), validate({ query: matrixQuery }), c.matrix);
permissionsRouter.post('/', authorize('permissions:create'), validate({ body: createPermissionSchema }), c.create);
permissionsRouter.get('/:id', authorize('permissions:view'), byId, c.get);
permissionsRouter.put('/:id', authorize('permissions:edit'), byId, validate({ body: updatePermissionSchema }), c.update);
permissionsRouter.patch('/:id/status', authorize('permissions:edit'), byId, validate({ body: permissionStatusSchema }), c.setStatus);
permissionsRouter.delete('/:id', authorize('permissions:delete'), byId, c.remove);
permissionsRouter.post('/:id/restore', authorize('permissions:delete'), byId, c.restore);
