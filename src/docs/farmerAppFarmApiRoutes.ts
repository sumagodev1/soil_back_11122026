import { plantationCropsQuery, scheduleActivitiesQuery, scheduleSummaryQuery } from '../modules/farmer-app/farm-extra.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Farmer App API docs: group "farm" (F5.3, F5.6, F6.1, F6.2).
 * Spread into sctApiRoutes.ts; component schemas from farmExtraSchemas() are spread into openapi.ts components (after every
 * other group, so a key defined here may also replace an existing component when the contract says so).
 */
const FARMER_APP =
  'Farmer app (role FARMER, no permission key): the caller must be linked to a live farmer profile that is ACTIVE with login on (403 otherwise).';
const STATUS =
  'Status tabs: UPCOMING (before the due date), DUE_TODAY (due date through window end), COMPLETED (late completions too, completedLate true), MISSED (a pending activity whose window ended is MISSED). Superseded activities and deleted plantations are left out; harvested plantations are included.';

export const farmExtraApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/farmer/farms/{id}',
    tag: 'Farmer App',
    summary: 'Farm details with its active and past plantations (F5.3)',
    description: `${FARMER_APP} Another farmer's farm or a deleted one: 404 "Farm not found". remainingArea = total area − area of ACTIVE plantations (never below 0). canDelete: the farm has no plantation (delete is refused otherwise). activePlantations: ACTIVE, newest plantation date first; pastPlantations: HARVESTED, latest harvest first (harvestedAt = IST date). varietyName: the variety, else the typed variety, else null. villageText is always null (not stored).`,
    auth: 'bearer',
    response: 'FarmDetail',
  },
  {
    method: 'get',
    path: '/farmer/plantation-crops',
    tag: 'Farmer App',
    summary: 'Crops for plantation registration (F5.6)',
    description: `${FARMER_APP} Active crops, sort order then name. By default only crops with a published schedule (hasSchedule true); includeWithoutSchedule=true lists every active crop (registering one without a schedule answers "Schedule for this crop will be available soon."). localName: the crop name in your language (mr / hi), for English the Marathi (else Hindi) name, or null. imageUrl: a signed download URL of the crop image, or null. Not paged.`,
    auth: 'bearer',
    query: plantationCropsQuery,
    response: 'PlantationCrop[]!',
  },
  {
    method: 'get',
    path: '/farmer/schedule/summary',
    tag: 'Farmer App',
    summary: 'Schedule tab counts: upcoming, due today, completed, missed (F6.1)',
    description: `${FARMER_APP} ${STATUS} The counts equal the totals of GET /farmer/schedule/activities for the same status and plantationId. plantationId: one of your plantations (ACTIVE or HARVESTED); another farmer's or a deleted one → 404 "Plantation not found". total = the sum of the four.`,
    auth: 'bearer',
    query: scheduleSummaryQuery,
    response: 'ScheduleSummary',
  },
  {
    method: 'get',
    path: '/farmer/schedule/activities',
    tag: 'Farmer App',
    summary: 'My schedule activities, paged, by status tab (F6.2)',
    description: `${FARMER_APP} ${STATUS} status: one value or a comma list (422 query.status otherwise). plantationId: one of your plantations (404 "Plantation not found" otherwise). Order: COMPLETED / MISSED only (history tabs) → newest due date first; otherwise oldest due date first. Default limit 20 (max 100). Titles in your language (English fallback). Items carry dayNumber (= dayOffset), cropName and plantationName ("<crop> – <farm>").`,
    auth: 'bearer',
    query: scheduleActivitiesQuery,
    response: 'FarmerScheduleItem[]',
  },
];

export function farmExtraSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const int = { type: 'integer' };
  const num = { type: 'number' };
  const nnum = { type: ['number', 'null'] };
  const bool = { type: 'boolean' };
  const date = { type: 'string', format: 'date' };
  const ndate = { type: ['string', 'null'], format: 'date' };
  const time = { type: 'string', format: 'date-time' };
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const arr = (items: unknown) => ({ type: 'array', items });
  const nnamed = { type: ['object', 'null'], properties: { id: uuid, name: str }, required: ['id', 'name'] };
  const counts = obj({ upcoming: int, dueToday: int, completed: int, missed: int });
  return {
    PlantationBrief: obj({
      plantationId: uuid,
      id: uuid,
      cropId: uuid,
      cropName: str,
      varietyName: nstr,
      season: nnamed,
      plantationDate: date,
      area: num,
      status: { type: 'string', enum: ['ACTIVE', 'HARVESTED'] },
      harvestedAt: { ...ndate, description: 'IST date of the harvest; null while ACTIVE' },
      isLateRegistration: bool,
      scheduleAssigned: bool,
      counts,
    }),
    FarmDetail: obj({
      id: uuid,
      farmId: uuid,
      name: str,
      farmName: str,
      village: {
        type: ['object', 'null'],
        properties: { id: uuid, name: str, path: { ...str, description: 'Village, Taluka, District, State' } },
        required: ['id', 'name', 'path'],
      },
      villageText: { type: 'null', description: 'Not stored (always null)' },
      totalArea: num,
      areaUnit: nnamed,
      remainingArea: num,
      irrigationSource: nnamed,
      soilType: nnamed,
      location: { type: ['object', 'null'], properties: { latitude: num, longitude: num }, required: ['latitude', 'longitude'] },
      latitude: nnum,
      longitude: nnum,
      canDelete: bool,
      createdAt: time,
      activePlantations: arr(ref('PlantationBrief')),
      pastPlantations: arr(ref('PlantationBrief')),
    }),
    PlantationCrop: obj({
      cropId: uuid,
      id: uuid,
      name: str,
      localName: nstr,
      imageUrl: nstr,
      hasSchedule: bool,
      isPerennial: bool,
    }),
    ScheduleSummary: obj({ upcoming: int, dueToday: int, completed: int, missed: int, total: int }),
    FarmDeleted: obj({ farmId: uuid }),
    PlantationDeleted: obj({ plantationId: uuid }),
  };
}
