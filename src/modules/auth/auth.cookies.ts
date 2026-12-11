import type { CookieOptions, Request, Response } from 'express';
import { env, isProduction } from '../../config/env';

/**
 * Refresh token cookie:
 *  - httpOnly: unreadable by JavaScript (XSS cannot steal it)
 *  - secure:   HTTPS only in production
 *  - sameSite strict: never sent on cross-site requests (CSRF protection)
 *  - path:     only sent to /api/v1/auth/*, not to every API call
 */
const baseOptions = (): CookieOptions => ({
  httpOnly: true,
  secure: isProduction,
  sameSite: 'strict',
  path: `${env.API_PREFIX}/auth`,
});

export function setRefreshCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(env.REFRESH_COOKIE_NAME, token, { ...baseOptions(), expires: expiresAt });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(env.REFRESH_COOKIE_NAME, baseOptions());
}

export function readRefreshCookie(req: Request): string | null {
  const value: unknown = req.cookies?.[env.REFRESH_COOKIE_NAME];
  return typeof value === 'string' && value.length > 0 && value.length <= 200 ? value : null;
}
