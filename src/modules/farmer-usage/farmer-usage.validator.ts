import { z } from 'zod';
import { exportFormat, fromBeforeTo, istDayField, rangeIssue } from '../field-work/field.shared';

/** App usage sessions (Farmer App F12.6) and Farmer Ranking (Admin Panel §6.9), step 19. */
export const SESSIONS_MESSAGE = 'Send 1 to 100 sessions.';
export const DATE_RANGE_MESSAGE = 'Choose a date range.';
export const RANKING_PERIODS = ['today', 'last7', 'last30', 'thisMonth', 'custom', 'all'] as const;
export type RankingPeriod = (typeof RANKING_PERIODS)[number];

// ── Farmer App ──────────────────────────────────────────────────────────────
const session = z
  .object({
    startedAt: z.iso.datetime({ offset: true, message: 'Use an ISO date-time' }),
    endedAt: z.iso.datetime({ offset: true, message: 'Use an ISO date-time' }),
    foregroundSec: z.number('foregroundSec must be a whole number ≥ 0').int('foregroundSec must be a whole number ≥ 0').min(0),
  })
  .refine((s) => Date.parse(s.endedAt) >= Date.parse(s.startedAt), {
    message: 'The end must not be earlier than the start.',
    path: ['endedAt'],
  });
export const sessionsSchema = z.strictObject({
  sessions: z.array(session, SESSIONS_MESSAGE).min(1, SESSIONS_MESSAGE).max(100, SESSIONS_MESSAGE),
});
export type SessionsInput = z.infer<typeof sessionsSchema>;

// ── Admin Panel ─────────────────────────────────────────────────────────────
const rankingFields = {
  by: z.enum(['visits', 'time'], 'Use by=visits or time').default('visits'),
  period: z.enum(RANKING_PERIODS, `Use period=${RANKING_PERIODS.join(', ')}`).default('last30'),
  from: istDayField.optional(),
  to: istDayField.optional(),
  locationId: z.uuid('Invalid id').optional(),
  officerId: z.uuid('Invalid officer id').optional(),
  distributorId: z.uuid('Invalid distributor id').optional(),
};
const customRange = (v: { period: string; from?: string; to?: string }) => v.period !== 'custom' || (!!v.from && !!v.to);
const customIssue = { message: DATE_RANGE_MESSAGE, path: ['from'] };
export const rankingQuery = z
  .object({
    ...rankingFields,
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine(customRange, customIssue)
  .refine(fromBeforeTo, rangeIssue);
export type RankingQuery = z.infer<typeof rankingQuery>;
export const rankingExportQuery = z
  .object({ ...rankingFields, format: exportFormat })
  .refine(customRange, customIssue)
  .refine(fromBeforeTo, rangeIssue);
export type RankingExportQuery = z.infer<typeof rankingExportQuery>;
