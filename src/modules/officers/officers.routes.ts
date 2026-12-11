import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { profileController, searchOnlyQuery } from '../profiles/profiles.controller';
import { linkUserSchema, statusSchema } from '../profiles/profiles.shared';
import { officersService } from './officers.service';
import {
  createOfficerSchema,
  deactivatePreviewSchema,
  deactivateSchema,
  listOfficersQuery,
  updateOfficerSchema,
} from './officers.validator';

/** Mounted at /api/v1/officers. SCT Officer profiles, protected by the RBAC permissions officers:*. */
export const officersRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const c = profileController('Officer', officersService);

officersRouter.use(authenticate);
officersRouter.get('/', authorize('officers:list'), validate({ query: listOfficersQuery }), c.list);
officersRouter.get('/options', authorize('officers:list'), validate({ query: searchOnlyQuery }), c.options);
officersRouter.get('/linkable-users', authorize('officers:edit'), validate({ query: searchOnlyQuery }), c.linkableUsers);
officersRouter.get('/:id', authorize('officers:view'), byId, c.get);
officersRouter.post('/', authorize('officers:create'), validate({ body: createOfficerSchema }), c.create);
officersRouter.put('/:id', authorize('officers:edit'), byId, validate({ body: updateOfficerSchema }), c.update);
officersRouter.patch('/:id/status', authorize('officers:edit'), byId, validate({ body: statusSchema }), c.setStatus);
officersRouter.get('/:id/activity', authorize('officers:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await officersService.activity(requireAccess(req), String(req.params.id)));
});
// Deactivate Officer & Reassignment (A05).
officersRouter.post(
  '/:id/deactivate/preview',
  authorize('officers:edit'),
  byId,
  validate({ body: deactivatePreviewSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officersService.deactivatePreview(requireAccess(req), String(req.params.id), req.body.replacementOfficerId));
  },
);
officersRouter.post(
  '/:id/deactivate',
  authorize('officers:edit'),
  byId,
  validate({ body: deactivateSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officersService.deactivate(requireAccess(req), String(req.params.id), req.body, getClientInfo(req)), {
      message: 'Officer deactivated; farmers and distributors moved to the replacement',
    });
  },
);
officersRouter.put('/:id/user', authorize('officers:edit'), byId, validate({ body: linkUserSchema }), c.linkUser);
officersRouter.delete('/:id', authorize('officers:delete'), byId, c.remove);
officersRouter.post('/:id/restore', authorize('officers:delete'), byId, c.restore);
