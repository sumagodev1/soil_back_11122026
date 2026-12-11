import type { Response } from 'express';

/** Pagination metadata returned with every list endpoint. */
export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

/** Consistent success envelope: { success: true, message?, data, meta? } */
export function sendSuccess<T>(
  res: Response,
  data: T,
  options: { statusCode?: number; message?: string; meta?: PaginationMeta } = {},
): Response {
  const { statusCode = 200, message, meta } = options;
  return res.status(statusCode).json({
    success: true,
    ...(message ? { message } : {}),
    data,
    ...(meta ? { meta } : {}),
  });
}

export function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  return { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) };
}
