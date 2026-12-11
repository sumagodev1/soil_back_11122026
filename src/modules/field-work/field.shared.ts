import type { LocationFlag, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import type { ErrorDetail } from '../../shared/errors/AppError';
import { istDateTime } from '../commerce/commerce.export';
import { villagePaths } from '../farmers/farmers.shared';
import { notify, type DeepLink } from '../notifications/notifications.engine';
import { getSetting } from '../settings/settings.service';

/**
 * Pieces shared by the step 18a field-work modules (Distributor tasks, Officer tasks and reports, Daily Work Reports,
 * the Officer–Distributor mapping, the Officer app): messages, the live-camera photo, dates, recipients.
 */
export const STALE_TASK = 'This task was changed by someone else. Reload it and try again.';
export const REMINDED_RECENTLY = 'A reminder was sent less than 10 minutes ago.';
/** Send Reminder at most once per 10 minutes. */
export const REMIND_GAP_MS = 10 * 60_000;
/** A live photo may be stamped up to 5 minutes ahead of the server clock. */
const CLOCK_SKEW_MS = 5 * 60_000;

export const RANGE_MESSAGE = 'End date cannot be earlier than start date.';
export const fromBeforeTo = (v: { from?: string; to?: string }) => !v.from || !v.to || v.from <= v.to;
export const rangeIssue = { message: RANGE_MESSAGE, path: ['to'] };
export const istDayField = z.iso.date('Use YYYY-MM-DD');
export const exportFormat = z.enum(['csv', 'xlsx'], 'Use format=csv or format=xlsx');
/** Trimmed text of min–max characters. */
export const textOf = (label: string, min: number, max: number) =>
  z.string(`${label} is required`).trim().min(min, `${label}: ${min}–${max} characters`).max(max, `${label}: ${min}–${max} characters`);
/** Optional trimmed text ≤ max ('' → undefined). */
export const optionalText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label}: at most ${max} characters`)
    .optional()
    .transform((v) => v || undefined);
export const searchField = z
  .string()
  .trim()
  .max(100)
  .optional()
  .transform((v) => v || undefined);
/** The app language for master names (en, mr, hi; English when a name has no translation). */
export const langField = z.enum(['en', 'mr', 'hi'], 'Use lang=en, mr or hi').default('en');

// ── Live-camera photo (Distributor App API §1.9) ───────────────────────────
export const livePhotoSchema = z.strictObject({
  /** A TASK_REPORT_PHOTO upload of the caller. */
  fileKey: z.string('Take a photo').trim().min(1).max(200),
  source: z.literal('CAMERA', 'Use the in-app camera to take the photo.'),
  latitude: z.number('Latitude is required').min(-90).max(90),
  longitude: z.number('Longitude is required').min(-180).max(180),
  accuracyM: z.number('accuracyM is required').min(0).max(100_000),
  capturedAt: z.iso.datetime({ offset: true, message: 'Retake the photo.' }),
});
export type LivePhotoInput = z.infer<typeof livePhotoSchema>;

/**
 * Rules of a live photo that depend on settings and time: accuracy within Settings → visits.gpsAccuracyMeters;
 * captured not later than now + 5 minutes and not before `notBefore` (the task's creation).
 */
export async function livePhotoIssues(
  photo: LivePhotoInput,
  path: string,
  notBefore: Date,
  now: Date,
  db: Prisma.TransactionClient = prisma,
): Promise<ErrorDetail[]> {
  const max = await getSetting<number>('visits.gpsAccuracyMeters', db);
  const issues: ErrorDetail[] = [];
  if (photo.accuracyM > max) {
    const m = Math.round(photo.accuracyM * 10) / 10;
    issues.push({
      field: `${path}.accuracyM`,
      message: `Location is not accurate enough (${m} m). Move to an open area and retake the photo.`,
    });
  }
  const at = new Date(photo.capturedAt).getTime();
  if (at > now.getTime() + CLOCK_SKEW_MS || at < notBefore.getTime())
    issues.push({ field: `${path}.capturedAt`, message: 'Retake the photo.' });
  return issues;
}

/** Stored live photo → response shape. */
export function livePhotoDto(p: {
  fileKey: string;
  latitude: number | string | Prisma.Decimal;
  longitude: number | string | Prisma.Decimal;
  accuracyM: number | string | Prisma.Decimal;
  capturedAt: string | Date;
}) {
  return {
    fileKey: p.fileKey,
    latitude: Number(p.latitude),
    longitude: Number(p.longitude),
    accuracyM: Number(p.accuracyM),
    capturedAt: new Date(p.capturedAt).toISOString(),
  };
}

// ── Geo (step 18b visits) ───────────────────────────────────────────────
export type GeoPoint = { latitude: number; longitude: number };

/** Great-circle distance in metres (rounded). */
export function haversineM(a: GeoPoint, b: GeoPoint): number {
  const R = 6_371_008.8;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

/** The farmer's saved farm pin (registration farm location), or null. */
export function farmPinOf(f: { farmLatitude: Prisma.Decimal | number | null; farmLongitude: Prisma.Decimal | number | null }) {
  return f.farmLatitude === null || f.farmLongitude === null
    ? null
    : { latitude: Number(f.farmLatitude), longitude: Number(f.farmLongitude) };
}

/**
 * Where a visit was recorded compared with the farm pin: NOT_APPLICABLE without a pin (or for an enquiry), else
 * LOCATION_MISMATCH when the first photo is farther than `thresholdM`, else OK. A mismatch is saved, never refused.
 */
export function visitLocation(photos: GeoPoint[], farmPin: GeoPoint | null, thresholdM: number) {
  const perPhotoDistances = photos.map((p) => (farmPin ? haversineM(p, farmPin) : null));
  const distanceFromFarmM = perPhotoDistances[0] ?? null;
  const locationFlag: LocationFlag =
    !farmPin || distanceFromFarmM === null ? 'NOT_APPLICABLE' : distanceFromFarmM > thresholdM ? 'LOCATION_MISMATCH' : 'OK';
  return { distanceFromFarmM, locationFlag, perPhotoDistances };
}

// ── Dates ───────────────────────────────────────────────────────────────────
/** dd/mm/yyyy HH:mm (IST), for notification text. */
export const istText = (d: Date) => istDateTime(d);
/** Start of an IST calendar day as an instant. */
export const istStart = (day: string) => new Date(`${day}T00:00:00+05:30`);
/** The IST calendar date `n` days after `day`. */
export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Whole days from `from` to `to` (IST dates). */
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

// ── Names ───────────────────────────────────────────────────────────────────
/** A master value's name in a language (translations { mr, hi }; English = name). */
export const nameIn = (v: { name: string; translations: unknown }, lang: string | null | undefined) =>
  (lang && (v.translations as Record<string, string | undefined> | null)?.[lang]) || v.name;
export const fullName = (p: { firstName: string; lastName: string | null }) => [p.firstName, p.lastName].filter(Boolean).join(' ');
/** "A, B, C and 2 more". */
export function namesLabel(names: string[]) {
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

/** Villages with their path "Village, Taluka, District" (latitude / longitude when asked). */
export async function villageRefs(ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  const out = new Map<string, { id: string; name: string; path: string; latitude: number | null; longitude: number | null }>();
  if (!wanted.length) return out;
  const [rows, paths] = await Promise.all([
    prisma.location.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true, latitude: true, longitude: true } }),
    villagePaths(wanted),
  ]);
  for (const r of rows) {
    out.set(r.id, {
      id: r.id,
      name: r.name,
      path: (paths.get(r.id) ?? r.name).split(', ').slice(0, 3).join(', '),
      latitude: r.latitude === null ? null : Number(r.latitude),
      longitude: r.longitude === null ? null : Number(r.longitude),
    });
  }
  return out;
}

// ── Recipients ──────────────────────────────────────────────────────────────
async function activeUsers(db: Prisma.TransactionClient, userIds: string[]) {
  if (!userIds.length) return new Set<string>();
  const users = await db.user.findMany({ where: { id: { in: userIds }, isActive: true, deletedAt: null }, select: { id: true } });
  return new Set(users.map((u) => u.id));
}

/** Distributor id → its linked user, when the account is ACTIVE, login is on and the user is active. */
export async function distributorUsers(db: Prisma.TransactionClient, distributorIds: string[]) {
  const out = new Map<string, string>();
  if (!distributorIds.length) return out;
  const rows = await db.distributorProfile.findMany({
    where: {
      id: { in: [...new Set(distributorIds)] },
      deletedAt: null,
      accountStatus: 'ACTIVE',
      loginEnabled: true,
      userId: { not: null },
    },
    select: { id: true, userId: true },
  });
  const live = await activeUsers(
    db,
    rows.map((r) => r.userId!),
  );
  for (const r of rows) if (live.has(r.userId!)) out.set(r.id, r.userId!);
  return out;
}

/** Officer id → its linked user, when the profile is live, ACTIVE, login is on and the user is active. */
export async function officerUsers(db: Prisma.TransactionClient, officerIds: string[]) {
  const out = new Map<string, string>();
  if (!officerIds.length) return out;
  const rows = await db.officerProfile.findMany({
    where: { id: { in: [...new Set(officerIds)] }, deletedAt: null, status: 'ACTIVE', loginEnabled: true, userId: { not: null } },
    select: { id: true, userId: true },
  });
  const live = await activeUsers(
    db,
    rows.map((r) => r.userId!),
  );
  for (const r of rows) if (live.has(r.userId!)) out.set(r.id, r.userId!);
  return out;
}

/**
 * One notification per item, each with its own text variables and deep link. Items of the same user go out in
 * separate rounds (a user may have several tasks in one job batch). Returns how many were stored.
 */
export async function notifyEach(
  tx: Prisma.TransactionClient,
  template: string,
  items: { userId: string; vars: Record<string, string>; deepLink: DeepLink | null }[],
) {
  const rounds: Map<string, (typeof items)[number]>[] = [];
  for (const it of items) {
    let r = rounds.find((m) => !m.has(it.userId));
    if (!r) rounds.push((r = new Map()));
    r.set(it.userId, it);
  }
  let sent = 0;
  for (const r of rounds) {
    sent += await notify({ template, userIds: [...r.keys()], vars: (u) => r.get(u)!.vars, deepLink: (u) => r.get(u)!.deepLink }, tx);
  }
  return sent;
}

/**
 * Notifies the distributors of task copies, each with its own deep link TASK_DETAILS { taskId: copy id } and its own
 * title / due time. Returns how many were stored.
 */
export async function notifyCopies(
  tx: Prisma.TransactionClient,
  template: string,
  copies: { id: string; distributorId: string; title: string; dueAt: Date }[],
) {
  const users = await distributorUsers(
    tx,
    copies.map((c) => c.distributorId),
  );
  return notifyEach(
    tx,
    template,
    copies
      .filter((c) => users.has(c.distributorId))
      .map((c) => ({
        userId: users.get(c.distributorId)!,
        vars: { title: c.title, dueAt: istText(c.dueAt) },
        deepLink: { screen: 'TASK_DETAILS', params: { taskId: c.id } },
      })),
  );
}

/** Notifies the officers of tasks (deep link TASK_DETAILS { taskId }, vars title / endAt). */
export async function notifyOfficerTasks(
  tx: Prisma.TransactionClient,
  template: string,
  tasks: { id: string; officerId: string; title: string; endAt: Date }[],
) {
  const users = await officerUsers(
    tx,
    tasks.map((t) => t.officerId),
  );
  return notifyEach(
    tx,
    template,
    tasks
      .filter((t) => users.has(t.officerId))
      .map((t) => ({
        userId: users.get(t.officerId)!,
        vars: { title: t.title, endAt: istText(t.endAt) },
        deepLink: { screen: 'TASK_DETAILS', params: { taskId: t.id } },
      })),
  );
}
