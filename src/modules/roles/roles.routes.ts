import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize } from '../../shared/access';
import { rolesController as c } from './roles.controller';
import {
  createRoleSchema,
  listRolesQuery,
  roleMenusSchema,
  rolePermissionsSchema,
  roleStatusSchema,
  roleUsersQuery,
  updateRoleSchema,
} from './roles.validator';

/** Mounted at /api/v1/roles */
export const rolesRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });

rolesRouter.use(authenticate);

rolesRouter.get('/', authorize('roles:list'), validate({ query: listRolesQuery }), c.list);
rolesRouter.post('/', authorize('roles:create'), validate({ body: createRoleSchema }), c.create);
rolesRouter.get('/menu-template', authorize('roles:create'), c.menuTemplate);
rolesRouter.get('/:id', authorize('roles:view'), byId, c.get);
rolesRouter.put('/:id', authorize('roles:edit'), byId, validate({ body: updateRoleSchema }), c.update);
rolesRouter.patch('/:id/status', authorize('roles:edit'), byId, validate({ body: roleStatusSchema }), c.setStatus);
rolesRouter.get('/:id/permissions', authorize('roles:view'), byId, c.getPermissions);
rolesRouter.put('/:id/permissions', authorize('roles:edit'), byId, validate({ body: rolePermissionsSchema }), c.setPermissions);
// Listing a role's members exposes user details, so it also needs users:list.
rolesRouter.get('/:id/menus', authorize('roles:view'), byId, c.getMenus);
rolesRouter.put('/:id/menus', authorize('roles:edit'), byId, validate({ body: roleMenusSchema }), c.setMenus);
rolesRouter.get('/:id/users', authorize('roles:view', 'users:list'), byId, validate({ query: roleUsersQuery }), c.listUsers);
rolesRouter.delete('/:id', authorize('roles:delete'), byId, c.remove);
rolesRouter.post('/:id/restore', authorize('roles:delete'), byId, c.restore);
