import { z } from 'zod';

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Query-string date: "2026-12-01" or a full ISO timestamp.
 * For `to`, a date-only value means "until the end of that day (UTC)".
 */
export const fromDate = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date')
  .transform((v) => new Date(DATE_ONLY.test(v) ? `${v}T00:00:00.000Z` : v));

export const toDate = z
  .string()
  .trim()
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date')
  .transform((v) => new Date(DATE_ONLY.test(v) ? `${v}T23:59:59.999Z` : v));

export const timeZone = z
  .string()
  .trim()
  .max(64)
  .default('UTC')
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown time zone');
