import type { NextFunction, Request, Response } from 'express';
import { z, type ZodType } from 'zod';
import { ValidationError } from '../shared/errors/AppError';

export interface RequestSchemas {
  body?: ZodType;
  query?: ZodType;
  params?: ZodType;
}

/**
 * Validates and sanitises request input with Zod.
 * Parsed (coerced, defaulted, unknown-keys-stripped) values replace the raw ones,
 * so controllers only ever see validated data.
 *
 * Express 5 exposes req.query as a getter, so the parsed query is stored on req.validatedQuery.
 */
export function validate(schemas: RequestSchemas) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const issues: { field: string; message: string }[] = [];

    const run = (key: keyof RequestSchemas, value: unknown): unknown => {
      const schema = schemas[key];
      if (!schema) return value;
      const result = schema.safeParse(value);
      if (result.success) return result.data;
      for (const issue of result.error.issues) {
        issues.push({ field: [key, ...issue.path].join('.'), message: issue.message });
      }
      return value;
    };

    const body = run('body', req.body ?? {});
    const query = run('query', req.query);
    const params = run('params', req.params);

    if (issues.length > 0) return next(new ValidationError(issues));

    if (schemas.body) req.body = body;
    if (schemas.params) req.params = params as Request['params'];
    if (schemas.query) req.validatedQuery = query as Record<string, unknown>;
    next();
  };
}

/** Reusable schema pieces. */
export const commonSchemas = {
  uuidParam: z.object({ id: z.uuid('Invalid id') }),
  pagination: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    search: z.string().trim().max(100).optional(),
    sortBy: z.string().trim().max(50).optional(),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  }),
};
