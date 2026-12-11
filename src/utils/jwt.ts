import jwt, { type SignOptions } from 'jsonwebtoken';
import { env } from '../config/env';
import { AppError } from '../shared/errors/AppError';

/**
 * Access-token claims.
 *  sub - user id
 *  sid - session id (refresh-token family). Lets the API reject tokens of a revoked session.
 *  pv  - user's permission version at issue time. A role/permission change makes older tokens stale.
 */
export interface AccessTokenPayload {
  sub: string;
  sid: string;
  pv: number;
  iat: number;
  exp: number;
}

const ALGORITHM = 'HS256' as const;

export function signAccessToken(input: { userId: string; sessionId: string; permVersion: number }): {
  token: string;
  expiresIn: number;
} {
  const token = jwt.sign({ sid: input.sessionId, pv: input.permVersion }, env.JWT_ACCESS_SECRET, {
    algorithm: ALGORITHM,
    subject: input.userId,
    issuer: env.JWT_ISSUER,
    audience: env.JWT_AUDIENCE,
    expiresIn: env.JWT_ACCESS_EXPIRES_IN as SignOptions['expiresIn'],
  });
  const decoded = jwt.decode(token) as AccessTokenPayload;
  return { token, expiresIn: decoded.exp - decoded.iat };
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  try {
    const payload = jwt.verify(token, env.JWT_ACCESS_SECRET, {
      algorithms: [ALGORITHM], // never accept "none" or an attacker-chosen algorithm
      issuer: env.JWT_ISSUER,
      audience: env.JWT_AUDIENCE,
    });
    if (
      typeof payload === 'string' ||
      typeof payload.sub !== 'string' ||
      typeof payload.sid !== 'string' ||
      typeof payload.pv !== 'number'
    ) {
      throw new AppError(401, 'INVALID_TOKEN', 'Invalid access token');
    }
    return payload as AccessTokenPayload;
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err instanceof jwt.TokenExpiredError) {
      throw new AppError(401, 'TOKEN_EXPIRED', 'Access token has expired');
    }
    throw new AppError(401, 'INVALID_TOKEN', 'Invalid access token');
  }
}
