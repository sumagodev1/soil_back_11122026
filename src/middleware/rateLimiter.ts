import { rateLimit } from 'express-rate-limit';
import { env, isTest } from '../config/env';
import { TooManyRequestsError } from '../shared/errors/AppError';

const windowMs = env.RATE_LIMIT_WINDOW_MINUTES * 60 * 1000;

/**
 * Note: the default store is in-memory (per process). When running several instances
 * behind a load balancer, plug in a shared store (e.g. rate-limit-redis).
 */

/** Applied to the whole API. */
export const apiRateLimiter = rateLimit({
  windowMs,
  limit: env.RATE_LIMIT_MAX,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => isTest,
  handler: (_req, _res, next) => next(new TooManyRequestsError()),
});

/** Stricter limiter for login / refresh / forgot-password / reset-password (brute-force protection). */
export const authRateLimiter = rateLimit({
  windowMs,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skip: () => isTest,
  handler: (_req, _res, next) =>
    next(new TooManyRequestsError('Too many authentication attempts, please try again later')),
});

/**
 * Login limiter: counts only FAILED logins per IP, so a busy office behind one NAT address
 * is not blocked by successful logins. Per-account lockout is handled separately in auth.service.
 */
export const loginRateLimiter = rateLimit({
  windowMs,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  skip: () => isTest,
  handler: (_req, _res, next) =>
    next(new TooManyRequestsError('Too many failed login attempts from this network, please try again later')),
});
