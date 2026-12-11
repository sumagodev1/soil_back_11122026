import type { Request, Response } from 'express';
import { requireAuth } from '../../middleware/authenticate';
import { AppError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { clearRefreshCookie, readRefreshCookie, setRefreshCookie } from './auth.cookies';
import { authService, type SessionTokens } from './auth.service';

/** The refresh token goes only into the HTTP-only cookie; the body carries the access token. */
function publicTokens(res: Response, tokens: SessionTokens) {
  setRefreshCookie(res, tokens.refreshToken, tokens.refreshTokenExpiresAt);
  return { accessToken: tokens.accessToken, tokenType: tokens.tokenType, expiresIn: tokens.expiresIn };
}

/** Controllers only translate HTTP <-> service calls. All rules live in auth.service.ts. */
export const authController = {
  async login(req: Request, res: Response) {
    const { user, tokens } = await authService.login(req.body, getClientInfo(req));
    sendSuccess(res, { ...publicTokens(res, tokens), user }, { message: 'Login successful' });
  },

  async refresh(req: Request, res: Response) {
    const raw = readRefreshCookie(req);
    if (!raw) throw new AppError(401, 'MISSING_REFRESH_TOKEN', 'No active session, please log in');
    try {
      const tokens = await authService.refresh(raw, getClientInfo(req));
      sendSuccess(res, publicTokens(res, tokens));
    } catch (err) {
      clearRefreshCookie(res); // a refresh failure always ends the browser session
      throw err;
    }
  },

  async logout(req: Request, res: Response) {
    await authService.logout(readRefreshCookie(req), getClientInfo(req));
    clearRefreshCookie(res);
    sendSuccess(res, null, { message: 'Logged out' });
  },

  async logoutAll(req: Request, res: Response) {
    const count = await authService.logoutAll(requireAuth(req).userId, getClientInfo(req));
    clearRefreshCookie(res);
    sendSuccess(res, { sessionsRevoked: count }, { message: 'Logged out from all devices' });
  },

  async forgotPassword(req: Request, res: Response) {
    await authService.forgotPassword(req.body, getClientInfo(req));
    sendSuccess(res, null, {
      message: 'If an active account exists for this email, a password reset link has been sent.',
    });
  },

  async resetPassword(req: Request, res: Response) {
    await authService.resetPassword(req.body, getClientInfo(req));
    clearRefreshCookie(res);
    sendSuccess(res, null, { message: 'Password has been reset. Please log in with your new password.' });
  },

  async changePassword(req: Request, res: Response) {
    const result = await authService.changePassword(requireAuth(req), req.body, getClientInfo(req));
    sendSuccess(res, result, { message: 'Password changed. Other sessions have been logged out.' });
  },
};
