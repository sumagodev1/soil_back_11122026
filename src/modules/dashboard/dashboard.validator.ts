import { z } from 'zod';
import { timeZone } from '../../utils/dateRange';

export const statsQuery = z.object({ tz: timeZone });

export const loginActivityQuery = z.object({
  days: z.coerce.number().int().min(1).max(90).default(14),
  /** IANA time zone used to bucket days, e.g. Asia/Kolkata. */
  tz: timeZone,
});

export const recentActivityQuery = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
});
