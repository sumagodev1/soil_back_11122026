import { z } from 'zod';

/** Step 20 report request shapes. Per-type filters are validated by the engine from the type's filter definitions. */
const app = z.enum(['farmer', 'distributor', 'officer'], 'Choose farmer, distributor or officer.');
const filterValue = z.union([z.string(), z.number(), z.boolean()]).transform(String);

export const reportTypesQuery = z.object({ app });
export const reportLookupQuery = z.object({
  kind: z.enum(['officer', 'distributor'], 'Choose officer or distributor.'),
  search: z.string().trim().max(100).optional(),
});
const EXPORT_STATUSES = ['QUEUED', 'PROCESSING', 'READY', 'FAILED', 'EXPIRED'] as const;
export const reportExportsQuery = z.object({
  app: app.optional(),
  status: z
    .string()
    .trim()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    )
    .pipe(z.array(z.enum(EXPORT_STATUSES, 'Choose QUEUED, PROCESSING, READY, FAILED or EXPIRED.')).optional()),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
export const reportTypeParams = z.object({ type: z.string().trim().min(1).max(60) });
export const exportIdParams = z.object({ id: z.uuid('Export not found.') });
export const reportExportBody = z.object({
  format: z.enum(['csv', 'xlsx'], 'Choose CSV or Excel.'),
  filters: z.record(z.string(), filterValue).default({}),
});

// ── Apps (D14 / O9) ─────────────────────────────────────────────────────────
export const appReportTypeParams = z.object({ type: z.string().trim().min(1).max(60) });
export const appJobParams = z.object({ jobId: z.uuid('Export not found.') });
export const appExportBody = z.object({
  format: z.enum(['PDF', 'EXCEL'], 'Choose PDF or EXCEL.'),
  filters: z.record(z.string(), filterValue).default({}),
});

export type ReportExportsQuery = z.infer<typeof reportExportsQuery>;
export type ReportExportBody = z.infer<typeof reportExportBody>;
export type AppExportBody = z.infer<typeof appExportBody>;
