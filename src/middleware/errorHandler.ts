import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { isProduction } from '../config/env';
import { AppError, type ErrorDetail } from '../shared/errors/AppError';
import { logger } from '../utils/logger';

/** Translates known Prisma errors into meaningful HTTP errors. */
function fromPrisma(err: Prisma.PrismaClientKnownRequestError): AppError | null {
  switch (err.code) {
    case 'P2002': {
      const target = (err.meta?.target as string[] | string | undefined) ?? [];
      const fields = Array.isArray(target) ? target : [target];
      return new AppError(
        409,
        'CONFLICT',
        `A record with this ${fields.join(', ') || 'value'} already exists`,
        fields.map((field) => ({ field, message: 'Already exists' })),
      );
    }
    case 'P2025':
      return new AppError(404, 'NOT_FOUND', 'Record not found');
    case 'P2003':
      return new AppError(409, 'CONFLICT', 'Operation violates a relation constraint');
    default:
      return null;
  }
}

function normalize(err: unknown): AppError {
  if (err instanceof AppError) return err;

  if (err instanceof ZodError) {
    const details: ErrorDetail[] = err.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
    return new AppError(422, 'VALIDATION_ERROR', 'Validation failed', details);
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    const mapped = fromPrisma(err);
    if (mapped) return mapped;
  }

  // Errors raised by express.json() (malformed JSON, body too large)
  if (typeof err === 'object' && err !== null && 'type' in err) {
    const type = (err as { type: string }).type;
    if (type === 'entity.parse.failed') return new AppError(400, 'INVALID_JSON', 'Malformed JSON body');
    if (type === 'entity.too.large') return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
  }

  return new AppError(500, 'INTERNAL_SERVER_ERROR', 'An unexpected error occurred');
}

/**
 * Centralised error handler — the ONLY place that turns errors into HTTP responses.
 * Express 5 forwards rejected promises from async handlers here automatically.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction): void {
  const appError = normalize(err);

  if (appError.statusCode >= 500) {
    logger.error({ err, requestId: req.id }, 'Unhandled error');
  }

  if (res.headersSent) return;

  res.status(appError.statusCode).json({
    success: false,
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details.length ? { details: appError.details } : {}),
      requestId: req.id,
      ...(!isProduction && appError.statusCode >= 500 && err instanceof Error ? { stack: err.stack } : {}),
    },
  });
}
