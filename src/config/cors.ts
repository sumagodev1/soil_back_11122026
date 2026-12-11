import type { CorsOptions } from 'cors';
import { env } from './env';
import { ForbiddenError } from '../shared/errors/AppError';

/**
 * Only explicitly whitelisted origins may call the API with credentials (refresh-token cookie).
 * Requests without an Origin header (curl, Postman, server-to-server) are allowed;
 * they cannot carry a browser's cookies cross-site anyway.
 */
export const corsOptions: CorsOptions = {
  origin(origin, callback) {
    if (!origin || env.CORS_ORIGINS.includes(origin)) {
      return callback(null, true);
    }
    return callback(new ForbiddenError(`Origin ${origin} is not allowed by CORS`));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
  // Content-Disposition: lets a cross-origin Admin Panel read the server's export / document file name.
  exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy', 'Content-Disposition'],
  maxAge: 600,
};
