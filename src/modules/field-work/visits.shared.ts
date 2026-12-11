import type { LocationFlag, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import { AppError, type ErrorDetail } from '../../shared/errors/AppError';
import { fullName, villagePaths } from '../farmers/farmers.shared';
import { getSetting } from '../settings/settings.service';
import { livePhotoIssues, livePhotoSchema, type LivePhotoInput } from './field.shared';
export { farmPinOf, haversineM, visitLocation, type GeoPoint } from './field.shared';

/**
 * Pieces shared by the step 18b visit modules (farm visits and visit requests, senior visit requests, Officer visits,
 * assigned visits, enquiries, critical farmers, weekly reports, recognition): geo distance and the location flag, the
 * visit photos, IST dates, the 403 NOT_ASSIGNED / 409 DUPLICATE_SUBMISSION errors and the admin reference shapes.
 */

// ── Errors ──────────────────────────────────────────────────────────────────
export const NOT_ASSIGNED = 'This record is no longer assigned to you.';
export const REQUEST_NOT_ASSIGNED = 'This farm visit request is no longer assigned to you.';
export const notAssigned = (message = NOT_ASSIGNED) => new AppError(403, 'NOT_ASSIGNED', message);
/** Same Idempotency-Key with a different body (Distributor / Farmer / Officer App API §1.10). */
export const duplicateSubmission = () =>
  new AppError(409, 'DUPLICATE_SUBMISSION', 'This request was already submitted with different details. Reload and try again.');
/** 404 with a full sentence (the default NotFoundError says "<resource> not found"). */
export const notFound = (message: string) => new AppError(404, 'NOT_FOUND', message);
export const isUniqueViolation = (e: unknown) => !!e && typeof e === 'object' && (e as { code?: string }).code === 'P2002';

// ── Visit photos ────────────────────────────────────────────────────────────
export const PHOTOS_MESSAGE = 'Take 1 to 3 photos.';
/** 1–3 live-camera FARM_VISIT_PHOTO objects. */
export const visitPhotosSchema = z.array(livePhotoSchema, PHOTOS_MESSAGE).min(1, PHOTOS_MESSAGE).max(3, PHOTOS_MESSAGE);
/** Visit photos must be captured within the last 2 hours. */
export const PHOTO_WINDOW_MS = 2 * 3_600_000;

/** Accuracy (Settings → visits.gpsAccuracyMeters) and capture time (now − 2 h … now) of every photo. */
export async function visitPhotoIssues(photos: LivePhotoInput[], now: Date, db: Prisma.TransactionClient = prisma) {
  const issues: ErrorDetail[] = [];
  const notBefore = new Date(now.getTime() - PHOTO_WINDOW_MS);
  for (const [i, p] of photos.entries()) issues.push(...(await livePhotoIssues(p, `body.photos.${i}`, notBefore, now, db)));
  const keys = photos.map((p) => p.fileKey);
  if (new Set(keys).size !== keys.length) issues.push({ field: 'body.photos', message: 'Each photo can be used once.' });
  return issues;
}

export type StoredVisitPhoto = {
  fileKey: string;
  latitude: number;
  longitude: number;
  accuracyM: number;
  capturedAt: string;
  distanceFromFarmM: number | null;
};
export const storePhotos = (photos: LivePhotoInput[], distances: (number | null)[]): StoredVisitPhoto[] =>
  photos.map((p, i) => ({
    fileKey: p.fileKey,
    latitude: p.latitude,
    longitude: p.longitude,
    accuracyM: p.accuracyM,
    capturedAt: new Date(p.capturedAt).toISOString(),
    distanceFromFarmM: distances[i] ?? null,
  }));
/** Stored photos → VisitPhoto[] (numbers coerced). */
export const visitPhotos = (json: Prisma.JsonValue): StoredVisitPhoto[] =>
  (Array.isArray(json) ? (json as unknown as StoredVisitPhoto[]) : []).map((p) => ({
    fileKey: p.fileKey,
    latitude: Number(p.latitude),
    longitude: Number(p.longitude),
    accuracyM: Number(p.accuracyM),
    capturedAt: p.capturedAt,
    distanceFromFarmM: p.distanceFromFarmM === null || p.distanceFromFarmM === undefined ? null : Number(p.distanceFromFarmM),
  }));
export const firstPhotoKey = (json: Prisma.JsonValue) => visitPhotos(json)[0]?.fileKey ?? null;
export const photoCount = (json: Prisma.JsonValue) => (Array.isArray(json) ? json.length : 0);

export const mismatchThreshold = (db: Prisma.TransactionClient = prisma) => getSetting<number>('visits.locationMismatchMeters', db);

// ── Dates (IST calendar days stored as DATE) ────────────────────────────────
/** A DATE column value → YYYY-MM-DD. */
export const dayOf = (d: Date) => d.toISOString().slice(0, 10);
export const ndayOf = (d: Date | null | undefined) => (d ? dayOf(d) : null);
/** YYYY-MM-DD → the value for a DATE column. */
export const dateOnly = (day: string) => new Date(`${day}T00:00:00.000Z`);
/** "Saturday". */
export const dayName = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
/** "12 Dec 2026". */
export const dayLabel = (day: string) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
/** The IST calendar day of an instant. */
export const istDayOf = (at: Date) => new Date(at.getTime() + 330 * 60_000).toISOString().slice(0, 10);

// ── Masters ─────────────────────────────────────────────────────────────────
export const PURPOSE_LISTS = {
  distributor: 'visit_purpose_distributor',
  request: 'visit_request_purpose',
  officer: 'visit_purpose_officer',
} as const;
/** An active value of the list, or false. */
export async function activeMaster(db: Prisma.TransactionClient, id: string, type: string) {
  const v = await db.masterValue.findUnique({ where: { id }, select: { type: true, isActive: true } });
  return !!v && v.type === type && v.isActive;
}
/** Every value of a list (inactive ones flagged: they still name old records). */
export function masterOptions(type: string) {
  return prisma.masterValue.findMany({
    where: { type },
    orderBy: [{ isActive: 'desc' }, { sortOrder: 'asc' }, { name: 'asc' }],
    select: { id: true, name: true, isActive: true },
  });
}

// ── Reference shapes (frontend/src/api/tasks.api.ts, schedules.api.ts) ─────
export const distributorRefSelect = {
  id: true,
  code: true,
  businessName: true,
  ownerName: true,
  mobile: true,
  accountStatus: true,
  createdById: true,
  tier: { select: { id: true, name: true } },
} satisfies Prisma.DistributorProfileSelect;
export type DistributorRefRow = Prisma.DistributorProfileGetPayload<{ select: typeof distributorRefSelect }>;
/** TaskDistributorRef. */
export const distributorRef = (d: DistributorRefRow) => ({
  id: d.id,
  code: d.code,
  businessName: d.businessName,
  ownerName: d.ownerName,
  tier: d.tier,
  mobile: d.mobile,
  accountStatus: d.accountStatus,
});

export const farmerRefSelect = {
  id: true,
  code: true,
  firstName: true,
  lastName: true,
  mobile: true,
  villageId: true,
} satisfies Prisma.FarmerProfileSelect;
export type FarmerRefRow = Prisma.FarmerProfileGetPayload<{ select: typeof farmerRefSelect }>;
/** FarmerRef builder: loads the village paths of the farmers once. */
export async function farmerRefs(rows: (FarmerRefRow | null | undefined)[]) {
  const paths = await villagePaths(rows.filter((r): r is FarmerRefRow => !!r).map((r) => r.villageId));
  return (f: FarmerRefRow) => ({ id: f.id, code: f.code, name: fullName(f), mobile: f.mobile, villagePath: paths.get(f.villageId) ?? '' });
}

/** Location id → its name. */
export async function locationNames(ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Map<string, string>();
  const rows = await prisma.location.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** Farmer id → its linked user, when the profile is live, ACTIVE, login is on and the user is active. */
export async function farmerUsers(db: Prisma.TransactionClient, farmerIds: string[]) {
  const out = new Map<string, string>();
  if (!farmerIds.length) return out;
  const rows = await db.farmerProfile.findMany({
    where: { id: { in: [...new Set(farmerIds)] }, deletedAt: null, status: 'ACTIVE', loginEnabled: true, userId: { not: null } },
    select: { id: true, userId: true },
  });
  if (!rows.length) return out;
  const users = await db.user.findMany({
    where: { id: { in: rows.map((r) => r.userId!) }, isActive: true, deletedAt: null },
    select: { id: true },
  });
  const live = new Set(users.map((u) => u.id));
  for (const r of rows) if (live.has(r.userId!)) out.set(r.id, r.userId!);
  return out;
}

export const yesNo = (b: boolean) => (b ? 'Yes' : 'No');
export const FLAG_LABEL: Record<LocationFlag, string> = {
  OK: 'OK',
  LOCATION_MISMATCH: 'Location Mismatch',
  NOT_APPLICABLE: 'Not Applicable',
};

/** Live officer names by profile id. */
export async function officerNames(ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  if (!wanted.length) return new Map<string, string>();
  const rows = await prisma.officerProfile.findMany({
    where: { id: { in: wanted } },
    select: { id: true, firstName: true, lastName: true },
  });
  return new Map(rows.map((r) => [r.id, fullName(r)]));
}

// ── Idempotency (same key + same body → the first result; different body → 409) ──
/** Compares the stored fields of a repeated submission with the new body (both built by the same function). */
export function assertSameSubmission(stored: unknown, sent: unknown) {
  if (JSON.stringify(stored) !== JSON.stringify(sent)) throw duplicateSubmission();
}

// ── Exports ─────────────────────────────────────────────────────────────────
export const MAX_FIELD_EXPORT_ROWS = 10_000;
export function assertFieldExportSize(count: number) {
  if (count > MAX_FIELD_EXPORT_ROWS) {
    const message = `Too many rows to export (${count}). Narrow the filters to 10,000 or fewer.`;
    throw new AppError(422, 'VALIDATION_ERROR', message, [{ field: 'query', message }]);
  }
}

/** Locks rows of a table by id (FOR UPDATE, id order). */
export async function lockRows(tx: Prisma.TransactionClient, table: string, ids: string[]) {
  if (!ids.length) return;
  await tx.$queryRawUnsafe(`SELECT id FROM ${table} WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, ids);
}
