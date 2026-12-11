import type { Request, Response } from 'express';
import { requireAuth } from '../../middleware/authenticate';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { meService } from './me.service';

export const meController = {
  async getProfile(req: Request, res: Response) {
    sendSuccess(res, await meService.getProfile(requireAuth(req).userId));
  },

  async updateProfile(req: Request, res: Response) {
    const user = await meService.updateProfile(requireAuth(req).userId, req.body, getClientInfo(req));
    sendSuccess(res, user, { message: 'Profile updated' });
  },

  async listSessions(req: Request, res: Response) {
    const auth = requireAuth(req);
    sendSuccess(res, await meService.listSessions(auth.userId, auth.sessionId));
  },

  async revokeSession(req: Request, res: Response) {
    await meService.revokeSession(requireAuth(req).userId, String(req.params.id), getClientInfo(req));
    sendSuccess(res, null, { message: 'Session revoked' });
  },
};
