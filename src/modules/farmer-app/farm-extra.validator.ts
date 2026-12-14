import { z } from 'zod';
import { booleanQuery } from '../../utils/pagination';
import { scheduleQuery } from './farmer-app.validator';

/**
 * Farmer App API group "farm": F5.3 farm details, F5.6 crops for plantation, F6.1 schedule summary, F6.2 paged
 * activity list, plus the optional harvest body (F5.9) and the doc request aliases (documentation only).
 */

/** F5.6: by default only crops with a published schedule; `includeWithoutSchedule=true` lists every active crop. */
export const plantationCropsQuery = z.object({
  includeWithoutSchedule: booleanQuery.optional().default(false),
});
export type PlantationCropsQuery = z.infer<typeof plantationCropsQuery>;

/** F6.1: one plantation of yours (ACTIVE or HARVESTED), else every plantation. */
export const scheduleSummaryQuery = z.object({
  plantationId: z.uuid('Invalid plantation id').optional(),
});
export type ScheduleSummaryQuery = z.infer<typeof scheduleSummaryQuery>;

/** F6.2: the activity list with a status tab filter and paging (default 20 per page). */
export const scheduleActivitiesQuery = z.object({
  /** One status or a comma list of UPCOMING, DUE_TODAY, COMPLETED, MISSED. */
  status: scheduleQuery.shape.status,
  plantationId: z.uuid('Invalid plantation id').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export type ScheduleActivitiesQuery = z.infer<typeof scheduleActivitiesQuery>;

/** F5.9: optional harvest date (IST); today when omitted. Not before the plantation date, not in the future. */
export const harvestSchema = z.strictObject({
  harvestDate: z.iso.date('Use YYYY-MM-DD').nullable().optional(),
});
export type HarvestInput = z.infer<typeof harvestSchema>;

/** Doc request names accepted next to the existing ones (rewritten before the existing validators run). */
export const farmBodyAliasDoc = {
  farmName: 'Home Farm',
  villageId: null,
  villageText: 'Other village (accepted and ignored: the registered village is used)',
  location: { latitude: 18.52, longitude: 73.85 },
  totalArea: 3.5,
  areaUnitId: '00000000-0000-0000-0000-000000000000',
};
export const plantationBodyAliasDoc = {
  farmId: '00000000-0000-0000-0000-000000000000',
  cropId: '00000000-0000-0000-0000-000000000000',
  seasonId: '00000000-0000-0000-0000-000000000000',
  plantationDate: '2026-10-20',
  plantationArea: 2,
  otherDetails: 'Drip installed',
  photoFileKeys: ['plantation_photo/2026/12/abc.png'],
};
