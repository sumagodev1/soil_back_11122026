import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { meAccessController } from './me.access.controller';
import { meController } from './me.controller';
import { sessionIdParam, updateProfileSchema } from './me.validator';

/**
 * Mounted at /api/v1/me - the logged-in user's own account. Requires authentication only;
 * no RBAC permission is needed to manage yourself or to read your own permissions and menus.
 */
export const meRouter = Router();

meRouter.use(authenticate);

meRouter.get('/', meController.getProfile);
meRouter.put('/profile', validate({ body: updateProfileSchema }), meController.updateProfile);
meRouter.get('/sessions', meController.listSessions);
meRouter.delete('/sessions/:id', validate({ params: sessionIdParam }), meController.revokeSession);
meRouter.get('/permissions', meAccessController.permissions);
meRouter.get('/menus', meAccessController.menus);
meRouter.get('/access', meAccessController.access);
