import type { Request, Response } from 'express';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { usersService } from './users.service';
import type { ListUsersQuery } from './users.validator';

const id = (req: Request) => String(req.params.id);

export const usersController = {
  async list(req: Request, res: Response) {
    const { items, meta } = await usersService.list(requireAccess(req), req.validatedQuery as ListUsersQuery);
    sendSuccess(res, items, { meta });
  },
  async get(req: Request, res: Response) {
    sendSuccess(res, await usersService.get(requireAccess(req), id(req)));
  },
  async getAccess(req: Request, res: Response) {
    sendSuccess(res, await usersService.getAccess(requireAccess(req), id(req)));
  },
  async create(req: Request, res: Response) {
    const user = await usersService.create(requireAccess(req), req.body, getClientInfo(req));
    sendSuccess(res, user, { statusCode: 201, message: 'User created' });
  },
  async update(req: Request, res: Response) {
    const user = await usersService.update(requireAccess(req), id(req), req.body, getClientInfo(req));
    sendSuccess(res, user, { message: 'User updated' });
  },
  async setStatus(req: Request, res: Response) {
    const user = await usersService.setStatus(requireAccess(req), id(req), req.body.isActive, getClientInfo(req));
    sendSuccess(res, user, { message: user.isActive ? 'User activated' : 'User deactivated' });
  },
  async setRoles(req: Request, res: Response) {
    const user = await usersService.setRoles(requireAccess(req), id(req), req.body.roleIds, getClientInfo(req));
    sendSuccess(res, user, { message: 'Roles updated' });
  },
  async resetPassword(req: Request, res: Response) {
    await usersService.resetPassword(requireAccess(req), id(req), req.body.newPassword, getClientInfo(req));
    sendSuccess(res, null, { message: 'Password reset. The user has been logged out of all sessions.' });
  },
  async unlock(req: Request, res: Response) {
    sendSuccess(res, await usersService.unlock(requireAccess(req), id(req), getClientInfo(req)), {
      message: 'User unlocked',
    });
  },
  async remove(req: Request, res: Response) {
    await usersService.remove(requireAccess(req), id(req), getClientInfo(req));
    sendSuccess(res, null, { message: 'User deleted' });
  },
  async restore(req: Request, res: Response) {
    sendSuccess(res, await usersService.restore(requireAccess(req), id(req), getClientInfo(req)), {
      message: 'User restored (inactive until activated)',
    });
  },
};
