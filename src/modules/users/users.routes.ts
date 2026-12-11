import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate, commonSchemas } from '../../middleware/validate';
import { authorize } from '../../shared/access';
import { usersController as c } from './users.controller';
import {
  adminResetPasswordSchema,
  createUserSchema,
  listUsersQuery,
  updateUserSchema,
  userRolesSchema,
  userStatusSchema,
} from './users.validator';

/** Mounted at /api/v1/users */
export const usersRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });

usersRouter.use(authenticate);

usersRouter.get('/', authorize('users:list'), validate({ query: listUsersQuery }), c.list);
usersRouter.post('/', authorize('users:create'), validate({ body: createUserSchema }), c.create);
usersRouter.get('/:id', authorize('users:view'), byId, c.get);
usersRouter.get('/:id/access', authorize('users:view'), byId, c.getAccess);
usersRouter.put('/:id', authorize('users:edit'), byId, validate({ body: updateUserSchema }), c.update);
usersRouter.patch('/:id/status', authorize('users:edit'), byId, validate({ body: userStatusSchema }), c.setStatus);
usersRouter.put('/:id/roles', authorize('users:edit'), byId, validate({ body: userRolesSchema }), c.setRoles);
usersRouter.post('/:id/reset-password', authorize('users:edit'), byId, validate({ body: adminResetPasswordSchema }), c.resetPassword);
usersRouter.post('/:id/unlock', authorize('users:edit'), byId, c.unlock);
usersRouter.delete('/:id', authorize('users:delete'), byId, c.remove);
usersRouter.post('/:id/restore', authorize('users:delete'), byId, c.restore);
