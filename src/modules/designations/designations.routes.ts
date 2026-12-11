import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { designationsService } from './designations.service';
import {
  createDesignationSchema,
  designationStatusSchema,
  listDesignationsQuery,
  updateDesignationSchema,
  type ListDesignationsQuery,
} from './designations.validator';

/** Mounted at /api/v1/designations. SCT Officer Designations, protected by the RBAC permissions designations:*. */
export const designationsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

const controller = {
  async list(req: Request, res: Response) {
    sendSuccess(res, await designationsService.list(requireAccess(req), req.validatedQuery as ListDesignationsQuery));
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await designationsService.get(requireAccess(req), id(req)));
  },
  async create(req: Request, res: Response) {
    sendSuccess(res, await designationsService.create(requireAccess(req), req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Designation created',
    });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await designationsService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Designation updated',
    });
  },
  async setStatus(req: Request, res: Response) {
    const d = await designationsService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, d, { message: d.isActive ? 'Designation activated' : 'Designation deactivated' });
  },
  async remove(req: Request, res: Response) {
    await designationsService.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Designation deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await designationsService.restore(requireAccess(req), id(req), getClientInfo(req)), {
      message: 'Designation restored',
    });
  },
};

designationsRouter.use(authenticate);
designationsRouter.get('/', authorize('designations:list'), validate({ query: listDesignationsQuery }), controller.list);
designationsRouter.get('/:id', authorize('designations:view'), byId, controller.get);
designationsRouter.post('/', authorize('designations:create'), validate({ body: createDesignationSchema }), controller.create);
designationsRouter.put('/:id', authorize('designations:edit'), byId, validate({ body: updateDesignationSchema }), controller.update);
designationsRouter.patch(
  '/:id/status',
  authorize('designations:edit'),
  byId,
  validate({ body: designationStatusSchema }),
  controller.setStatus,
);
designationsRouter.delete('/:id', authorize('designations:delete'), byId, controller.remove);
designationsRouter.post('/:id/restore', authorize('designations:delete'), byId, controller.restore);
