import pino from 'pino';
import { env, isProduction } from '../config/env';

/**
 * Structured JSON logger. Pretty-printed in development, raw JSON in production
 * (ready for log shippers such as Loki, ELK or CloudWatch).
 * Sensitive fields are redacted wherever they appear in a log object.
 */
export const logger = pino({
  level: env.LOG_LEVEL,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'res.headers["set-cookie"]',
      '*.password',
      '*.passwordHash',
      '*.token',
      '*.refreshToken',
    ],
    censor: '[REDACTED]',
  },
  ...(isProduction
    ? {}
    : {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname' },
        },
      }),
});
