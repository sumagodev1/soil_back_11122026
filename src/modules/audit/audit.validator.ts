import { z } from 'zod';
import { fromDate, toDate } from '../../utils/dateRange';
import { booleanQuery } from '../../utils/pagination';

const csvList = z
  .string()
  .trim()
  .max(1000)
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/)).max(50));

/** Shared by list and export. */
export const auditFilters = {
  /** One action or a comma-separated list: AUTH_LOGIN,AUTH_LOGOUT */
  action: csvList.optional(),
  entityType: z.string().trim().max(50).optional(),
  entityId: z.string().trim().max(100).optional(),
  actorId: z.uuid().optional(),
  from: fromDate.optional(),
  to: toDate.optional(),
  search: z.string().trim().max(100).optional().transform((v) => v || undefined),
};

const refineRange = <T extends { from?: Date; to?: Date }>(v: T) => !v.from || !v.to || v.from <= v.to;

export const listAuditQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
    ...auditFilters,
  })
  .refine(refineRange, { message: '"from" must be before "to"', path: ['from'] });

export const exportAuditQuery = z
  .object({ sortOrder: z.enum(['asc', 'desc']).default('desc'), ...auditFilters })
  .refine(refineRange, { message: '"from" must be before "to"', path: ['from'] });

export const listLoginAttemptsQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    success: booleanQuery.optional(),
    email: z.string().trim().max(255).optional(),
    ipAddress: z.string().trim().max(45).optional(),
    userId: z.uuid().optional(),
    from: fromDate.optional(),
    to: toDate.optional(),
  })
  .refine(refineRange, { message: '"from" must be before "to"', path: ['from'] });

export type ListAuditQuery = z.infer<typeof listAuditQuery>;
export type ExportAuditQuery = z.infer<typeof exportAuditQuery>;
export type ListLoginAttemptsQuery = z.infer<typeof listLoginAttemptsQuery>;
