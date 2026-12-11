import { z } from 'zod';
import { buildPaginationMeta, type PaginationMeta } from './apiResponse';

/**
 * Builds a list-query schema with paging, search, sorting and any extra filters.
 * `sortFields` is a whitelist - users can never sort by an arbitrary column.
 */
export function listQuerySchema<S extends readonly [string, ...string[]], E extends z.ZodRawShape>(
  sortFields: S,
  defaultSort: S[number],
  extra: E,
) {
  return z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(10),
    search: z.string().trim().max(100).optional().transform((v) => v || undefined),
    sortBy: z.enum(sortFields).default(defaultSort as never),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    ...extra,
  });
}

/** "true"/"false" query flag. */
export const booleanQuery = z.enum(['true', 'false']).transform((v) => v === 'true');

export function paging(page: number, limit: number) {
  return { skip: (page - 1) * limit, take: limit };
}

export interface Paginated<T> {
  items: T[];
  meta: PaginationMeta;
}

export function paginated<T>(items: T[], total: number, page: number, limit: number): Paginated<T> {
  return { items, meta: buildPaginationMeta(page, limit, total) };
}
