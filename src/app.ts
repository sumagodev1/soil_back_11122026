import express, { type Express } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { env } from './config/env';
import { corsOptions } from './config/cors';
import { requestId } from './middleware/requestId';
import { httpLogger } from './middleware/httpLogger';
import { apiRateLimiter } from './middleware/rateLimiter';
import { notFound } from './middleware/notFound';
import { errorHandler } from './middleware/errorHandler';
import { healthRouter } from './modules/health/health.routes';
import { apiRouter } from './routes';

/**
 * Builds the Express app without starting a server, so tests can import it directly.
 * Middleware order matters: security headers -> correlation id -> logging -> CORS
 * -> rate limiting -> body parsing -> routes -> 404 -> error handler.
 */
export function createApp(): Express {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY); // correct client IP for rate limiting & audit logs
  app.set('query parser', 'simple'); // no nested objects from query strings

  app.use(helmet());
  app.use(requestId);
  app.use(httpLogger);
  app.use(cors(corsOptions));

  app.use('/health', healthRouter);

  app.use(env.API_PREFIX, apiRateLimiter);
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use(cookieParser());

  app.use(env.API_PREFIX, apiRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
