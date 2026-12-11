import type { Request, Response } from 'express';
import { loadAccess } from '../../middleware/authorize';
import { menuAccess } from '../../shared/access/menuAccess';
import type { AccessContext } from '../../shared/access/accessContext';
import { sendSuccess } from '../../utils/apiResponse';

function permissionPayload(access: AccessContext) {
  return {
    isSuperAdmin: access.isSuperAdmin,
    roles: access.roles,
    permissions: access.toPermissionList(),
    modules: access.toModuleMap(),
  };
}

/**
 * The frontend reads these once after login (and after every token refresh) to build
 * route guards, <PermissionGuard>, action buttons and the sidebar.
 * They are a convenience for the UI only - the API still enforces every permission itself.
 */
export const meAccessController = {
  /** GET /me/permissions */
  async permissions(req: Request, res: Response) {
    sendSuccess(res, permissionPayload(await loadAccess(req)));
  },

  /** GET /me/menus */
  async menus(req: Request, res: Response) {
    sendSuccess(res, await menuAccess.forUser(await loadAccess(req)));
  },

  /** GET /me/access - permissions + menus in one round trip (used at app start-up). */
  async access(req: Request, res: Response) {
    const access = await loadAccess(req);
    sendSuccess(res, { ...permissionPayload(access), menus: await menuAccess.forUser(access) });
  },
};
