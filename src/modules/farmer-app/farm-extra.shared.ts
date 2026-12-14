import { prisma } from '../../database/prisma';
import { signedDownloadUrl } from '../files/files.service';
import type { Counts } from '../schedules/schedules.shared';

/**
 * Farmer App API group "farm": pure helpers and small queries that decorate the existing farm / plantation /
 * activity DTOs with the doc names (additive only). No value import from farmer-app.service.ts (it imports this file).
 */

export const round2 = (n: number) => Math.round(n * 100) / 100;

/** A signed download URL for a stored file key when the request's API base is known, else null. */
export const fileUrl = (key: string | null | undefined, baseUrl?: string) => (key && baseUrl ? signedDownloadUrl(key, baseUrl) : null);

/** "Sugarcane – Home Farm" (en dash with spaces). */
export const plantationLabel = (crop: { name: string }, farm: { name: string }) => `${crop.name} – ${farm.name}`;

/** Farm area minus the area of its ACTIVE, non-deleted plantations; never below 0. */
export function remainingArea(total: number, plantations: { status: string; area: unknown; deletedAt?: Date | null }[]) {
  const used = plantations.filter((p) => p.status === 'ACTIVE' && !p.deletedAt).reduce((s, p) => s + Number(p.area), 0);
  return Math.max(0, round2(total - used));
}

// ── Farms ─────────────────────────────────────────────────────────────────────
type FarmRowLike = {
  id: string;
  villageId: string | null;
  totalArea: unknown;
  areaUnitId: string | null;
  irrigationSourceId: string | null;
  soilTypeId: string | null;
  plantations: { status: string; area: unknown; deletedAt?: Date | null }[];
};
type FarmDtoLike = {
  id: string;
  name: string;
  village: { id: string; path: string } | null;
  latitude: number | null;
  longitude: number | null;
  totalArea: number;
  plantations: PlantationDtoLike[];
};

/** F5.1 additive fields on every farm DTO (list, POST and PUT responses). Nested plantations get the F5.8 fields. */
export async function decorateFarms<D extends FarmDtoLike>(rows: FarmRowLike[], dtos: D[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const villageIds = [...new Set(dtos.map((d) => d.village?.id).filter((x): x is string => !!x))];
  const villages = villageIds.length
    ? await prisma.location.findMany({ where: { id: { in: villageIds } }, select: { id: true, name: true } })
    : [];
  const villageName = new Map(villages.map((v) => [v.id, v.name]));
  const plantations = await decoratePlantations(dtos.flatMap((d) => d.plantations));
  const decorated = new Map(plantations.map((p) => [p.id, p]));
  return dtos.map((d) => {
    const row = byId.get(d.id);
    const active = (row?.plantations ?? []).filter((p) => p.status === 'ACTIVE' && !p.deletedAt);
    return {
      ...d,
      farmId: d.id,
      farmName: d.name,
      village: d.village ? { id: d.village.id, name: villageName.get(d.village.id) ?? '', path: d.village.path } : null,
      villageText: null,
      location: d.latitude === null || d.longitude === null ? null : { latitude: d.latitude, longitude: d.longitude },
      activePlantations: active.length,
      remainingArea: remainingArea(d.totalArea, row?.plantations ?? []),
      areaUnitId: row?.areaUnitId ?? null,
      irrigationSourceId: row?.irrigationSourceId ?? null,
      soilTypeId: row?.soilTypeId ?? null,
      plantations: d.plantations.map((p) => decorated.get(p.id) ?? p),
    };
  });
}

// ── Plantations ───────────────────────────────────────────────────────────────
type PlantationDtoLike = {
  id: string;
  remarks: string | null;
  status: string;
  photoKeys: string[];
  schedule: { id: string; version: number } | null;
  counts: Counts;
};

/**
 * F5.8 additive fields on plantation DTOs: plantationId, varietyId, varietyText, otherDetails, photos [{ fileKey, url }],
 * scheduleAssigned, scheduleVersion, scheduleProgress, canDelete (no COMPLETED activity, superseded included), canHarvest.
 * Without `baseUrl` (lists, nested in farms) photos[].url is null.
 */
export async function decoratePlantations<D extends PlantationDtoLike>(dtos: D[], baseUrl?: string) {
  if (!dtos.length) return [];
  const ids = dtos.map((d) => d.id);
  const [rows, completed] = await Promise.all([
    prisma.plantation.findMany({ where: { id: { in: ids } }, select: { id: true, varietyId: true, varietyText: true } }),
    prisma.plantationActivity.groupBy({ by: ['plantationId'], where: { plantationId: { in: ids }, status: 'COMPLETED' }, _count: true }),
  ]);
  const rowOf = new Map(rows.map((r) => [r.id, r]));
  const done = new Set(completed.map((c) => c.plantationId));
  return dtos.map((d) => ({
    ...d,
    plantationId: d.id,
    varietyId: rowOf.get(d.id)?.varietyId ?? null,
    varietyText: rowOf.get(d.id)?.varietyText ?? null,
    otherDetails: d.remarks,
    photos: d.photoKeys.map((k) => ({ fileKey: k, url: fileUrl(k, baseUrl) })),
    scheduleAssigned: !!d.schedule,
    scheduleVersion: d.schedule?.version ?? null,
    scheduleProgress: { ...d.counts, total: d.counts.upcoming + d.counts.dueToday + d.counts.completed + d.counts.missed },
    canDelete: !done.has(d.id),
    canHarvest: d.status === 'ACTIVE',
  }));
}

// ── Activities ────────────────────────────────────────────────────────────────
/** F6.3 attachments: the schedule activity's attachment file, when it exists. */
export async function attachmentsOf(key: string | null, baseUrl?: string) {
  if (!key) return [];
  const f = await prisma.storedFile.findUnique({ where: { key }, select: { key: true, originalName: true, mimeType: true } });
  return f ? [{ fileKey: f.key, fileName: f.originalName, mimeType: f.mimeType, url: fileUrl(f.key, baseUrl) }] : [];
}
