import type { Request, Response } from 'express';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { rolesService } from './roles.service';
import { roleSidebarService } from './roleSidebar.service';
import type { ListRolesQuery, RoleUsersQuery } from './roles.validator';

const id = (req: Request) => String(req.params.id);

export const rolesController = {
  async list(req: Request, res: Response) {
    const { items, meta } = await rolesService.list(requireAccess(req), req.validatedQuery as ListRolesQuery);
    sendSuccess(res, items, { meta });
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await rolesService.get(id(req)));
  },
  async create(req: Request, res: Response) {
    const role = await rolesService.create(requireAccess(req), req.body, getClientInfo(req));
    sendSuccess(res, role, { statusCode: 201, message: 'Role created' });
  },
  async update(req: Request, res: Response) {
    sendSuccess(res, await rolesService.update(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Role updated',
    });
  },
  async setStatus(req: Request, res: Response) {
    const role = await rolesService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, role, { message: role.isActive ? 'Role activated' : 'Role deactivated' });
  },
  async getPermissions(req: Request, res: Response) {
    sendSuccess(res, await rolesService.getPermissions(id(req)));
  },
  async setPermissions(req: Request, res: Response) {
    const result = await rolesService.setPermissions(requireAccess(req), id(req), req.body.permissions, getClientInfo(req));
    sendSuccess(res, result, { message: 'Role permissions updated' });
  },
  /** GET /roles/menu-template - the blank menu tree a new role starts from. */
  async menuTemplate(_req: Request, res: Response) {
    sendSuccess(res, await roleSidebarService.get(null));
  },
  async getMenus(req: Request, res: Response) {
    sendSuccess(res, await roleSidebarService.get(id(req)));
  },
  async setMenus(req: Request, res: Response) {
    const result = await roleSidebarService.set(requireAccess(req), id(req), req.body.menuIds, getClientInfo(req));
    sendSuccess(res, result, { message: 'Sidebar updated' });
  },
  async listUsers(req: Request, res: Response) {
    const { items, meta } = await rolesService.listUsers(id(req), req.validatedQuery as RoleUsersQuery);
    sendSuccess(res, items, { meta });
  },
  async remove(req: Request, res: Response) {
    await rolesService.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'Role deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await rolesService.restore(requireAccess(req), id(req), getClientInfo(req)), {
      message: 'Role restored',
    });
  },
};
