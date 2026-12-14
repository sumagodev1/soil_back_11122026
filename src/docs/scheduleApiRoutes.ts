import {
  completeSchema,
  farmSchema,
  plantationSchema,
  plantationsQuery,
  scheduleQuery,
  updateFarmSchema,
} from '../modules/farmer-app/farmer-app.validator';
import {
  alertsQuery,
  closeAlertSchema,
  correctionSchema,
  exportMonitoringQuery,
  farmerScheduleQuery,
  activityRemarkSchema,
  monitoringQuery,
  remarkSchema,
} from '../modules/schedules/schedules.validator';
import { harvestSchema } from '../modules/farmer-app/farm-extra.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Step 14: the schedule engine (Farmer App farms, plantations and schedule), Schedule Monitoring, the Missed &
 * Late Registration queue, plantation corrections and the farmer record's Farms & Plantations / Schedules tabs.
 */
const FARMER_APP =
  'Farmer app (role FARMER, no permission key): the caller must be linked to a live farmer profile that is ACTIVE with login on (403 otherwise). Remarks, alerts and private data are never returned.';
const OWN_MONITORING = 'OWN scope: only activities of farmers you created (403 / filtered otherwise).';
const STATUS =
  'Activity status: UPCOMING (today IST before the due date), DUE_TODAY (from the due date through the window end), COMPLETED, MISSED; UPCOMING and DUE_TODAY are worked out from today, COMPLETED and MISSED are stored. A pending activity whose window has ended is always reported MISSED (lists, filters, counts, detail), never DUE_TODAY — the Missed job stores that on its next run (harvested plantations: reported only).';
const REMARK =
  'Follow-up remark, 10–500 characters after trimming (422 body.body otherwise). Remarks are immutable and never shown to the farmer. Audited as ACTIVITY_REMARK_ADDED.';
const ACTIVITY_REMARK = `${REMARK} Body { body, alertId? }. With alertId (the activity was opened from that alert, e.g. a Late Registration alert): an alert of the same plantation (422 body.alertId otherwise) that is not closed (409); the remark is linked to it and it moves OPEN → FOLLOWED_UP. Without alertId the remark is linked to the activity's own open alert, if any. The activity's own OPEN alerts become FOLLOWED_UP too. A superseded activity: 409.`;
const ID = '00000000-0000-4000-8000-000000000000';
/** Farmer App API doc names (group "farm"): accepted request aliases, rewritten before validation when the existing key is absent. */
const FARM_ALIASES =
  'Doc names also accepted: farmName (= name), location { latitude, longitude } or null (= latitude / longitude), villageText (accepted and ignored: the farm uses villageId or your registered village). Sending a doc name together with its existing name → 422 (unknown key). The response carries farmId, farmName, village { id, name, path }, villageText null, location, activePlantations (count), remainingArea and areaUnitId / irrigationSourceId / soilTypeId next to the existing fields.';
const IDEMPOTENCY =
  '🔒 Optional header Idempotency-Key (1–64 characters, 422 headers.Idempotency-Key otherwise): the same key with the same body replays the first successful response without doing anything again; the same key with another body → 409 DUPLICATE_SUBMISSION; while the first request is still running → 409 CONFLICT. A failed request (any non-2xx) frees the key. Keys are kept 30 days.';
const PLANTATION_EXTRAS =
  'Doc fields next to the existing ones: plantationId, varietyId, varietyText, otherDetails (= remarks), photos [{ fileKey, url }] (url signed on the details / harvest responses, null in lists), scheduleAssigned, scheduleVersion, scheduleProgress { completed, missed, dueToday, upcoming, total }, canDelete (no activity completed), canHarvest (ACTIVE).';

export const scheduleApiRoutes: RouteDoc[] = [
  // ── Farmer app ─────────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmer/plantation-options',
    tag: 'Farmer App',
    summary:
      'Lists for the farm and plantation forms: crops (with varieties and hasSchedule), seasons, land units, irrigation sources, soil types',
    description: `${FARMER_APP} Active values only. A crop with hasSchedule false shows "Schedule for this crop will be available soon."`,
    auth: 'bearer',
    response: 'PlantationOptions',
  },
  {
    method: 'get',
    path: '/farmer/farms',
    tag: 'Farmer App',
    summary: 'My farms with their plantations',
    description: `${FARMER_APP} Each farm also carries farmId, farmName, village { id, name, path }, villageText (always null), location { latitude, longitude } | null, activePlantations (number of ACTIVE plantations), remainingArea (total area − ACTIVE plantation area, never below 0) and areaUnitId / irrigationSourceId / soilTypeId (edit prefill). ${PLANTATION_EXTRAS}`,
    auth: 'bearer',
    response: 'Farm[]!',
  },
  {
    method: 'post',
    path: '/farmer/farms',
    tag: 'Farmer App',
    status: 201,
    summary: 'Add a farm',
    description: `${FARMER_APP} Name 2–40 characters, unique among your live farms (409, case-insensitive). Village defaults to your registered village. GPS: both or neither. Total area > 0, ≤ 9,999, 2 decimals. Area unit (land_unit), irrigation source and soil type are master values (422 when not in the list). At most Settings → farms.maxPerFarmer live farms (422 field "body" "You can add up to <n> farms"); 0 (the default) = no limit. ${FARM_ALIASES}`,
    auth: 'bearer',
    body: farmSchema,
    response: 'Farm',
    example: { name: 'River side', totalArea: 2.5, areaUnitId: ID },
  },
  {
    method: 'put',
    path: '/farmer/farms/{id}',
    tag: 'Farmer App',
    summary: 'Edit a farm (only the fields sent)',
    description: `${FARMER_APP} Same rules as adding; the total area may not drop below the area of the farm's ACTIVE plantations (422 body.totalArea). villageId null = your registered village. ${FARM_ALIASES}`,
    auth: 'bearer',
    body: updateFarmSchema,
    response: 'Farm',
    example: { totalArea: 3 },
  },
  {
    method: 'delete',
    path: '/farmer/farms/{id}',
    tag: 'Farmer App',
    summary: 'Delete a farm (soft delete)',
    description: `${FARMER_APP} 409 while the farm has plantations (any status). 200 data: { farmId } (the deleted farm).`,
    auth: 'bearer',
    response: 'FarmDeleted',
  },
  {
    method: 'get',
    path: '/farmer/plantations',
    tag: 'Farmer App',
    summary: 'My plantations (live), newest plantation date first',
    description: `${FARMER_APP} Each with counts (upcoming, dueToday, completed, missed) and compliancePercent. ${PLANTATION_EXTRAS}`,
    auth: 'bearer',
    query: plantationsQuery,
    response: 'Plantation[]!',
  },
  {
    method: 'post',
    path: '/farmer/plantations',
    tag: 'Farmer App',
    status: 201,
    summary: 'Register a plantation: its schedule is generated in the same transaction',
    description: `${FARMER_APP} The farm must be yours; crop active; variety of that crop (or typed, not both); season a master value. Plantation date ≤ today + 30 days and ≥ today − the published schedule's duration (1,095 days without one; perennial crops of the Crop Master at least 1,095 days) (422 body.plantationDate). Area > 0, 2 decimals; the ACTIVE plantations of the farm may not exceed the farm area (422 body.area "Plantation area exceeds available farm area"). The same crop + variety + season ACTIVE on the farm: 409. 1–3 PLANTATION_PHOTO uploads. Generation: due = plantation date + day offset, window end = due + completion window; activities whose window ended before today are MISSED (missed before registration): the plantation is a late registration, a LATE_REGISTRATION alert is raised and the Officer gets LATE_REGISTRATION_OFFICER. The farmer gets SCHEDULE_CREATED. A crop without a published schedule: scheduleAssigned false and a NO_SCHEDULE alert (the schedule is generated when one is published). Response message (and data.message): "Plantation registered successfully. Your crop schedule has been created." or, without a schedule, "Schedule for this crop will be available soon." (still 201). Registration holds the crop row, so a schedule published at the same moment is always applied to the new plantation. Audited as PLANTATION_REGISTERED. Doc names also accepted: plantationArea (= area), otherDetails (= remarks); sending both names → 422. ${IDEMPOTENCY}`,
    auth: 'bearer',
    body: plantationSchema,
    response: 'PlantationRegistered',
    example: {
      farmId: ID,
      cropId: ID,
      seasonId: ID,
      plantationDate: '2026-10-20',
      area: 1.5,
      photoFileKeys: ['uploads/pp/2026/12/photo.jpg'],
    },
  },
  {
    method: 'get',
    path: '/farmer/plantations/{id}',
    tag: 'Farmer App',
    summary: 'One of my plantations with its counts',
    description: `${FARMER_APP} ${PLANTATION_EXTRAS}`,
    auth: 'bearer',
    response: 'Plantation',
  },
  {
    method: 'patch',
    path: '/farmer/plantations/{id}/harvest',
    tag: 'Farmer App',
    summary: 'Mark a plantation harvested',
    description: `${FARMER_APP} Missed marking and reminders stop. Activities not yet due (due after the harvest day) no longer apply: they are superseded (kept as history, never counted). Activities already due stay pending: Due Today until their window ends, then reported Missed. Already harvested: 409. Optional body { harvestDate: YYYY-MM-DD (IST) }: today when omitted; not in the future (422 body.harvestDate "The harvest date cannot be in the future") and not before the plantation date (422 "The harvest date cannot be before the plantation date"). An earlier date: harvestedAt = 00:00 IST of that day and pending activities due after it are superseded (MISSED / COMPLETED rows stay). ${PLANTATION_EXTRAS}`,
    auth: 'bearer',
    body: harvestSchema,
    response: 'Plantation',
    example: { harvestDate: '2026-12-01' },
  },
  {
    method: 'delete',
    path: '/farmer/plantations/{id}',
    tag: 'Farmer App',
    summary: 'Delete a plantation (soft delete)',
    description: `${FARMER_APP} 409 "This plantation has schedule records. Please contact your Officer." once any activity is completed. Its open alerts close. 200 data: { plantationId } (the deleted plantation).`,
    auth: 'bearer',
    response: 'PlantationDeleted',
  },
  {
    method: 'get',
    path: '/farmer/schedule',
    tag: 'Farmer App',
    summary: 'My schedule activities (by due date)',
    description: `${FARMER_APP} ${STATUS} Titles in the farmer's language (English fallback). Unpaged; GET /farmer/schedule/activities is the paged list. Items also carry dayNumber (= dayOffset), cropName, plantationName ("<crop> – <farm>") and plantation.name / plantation.cropName.`,
    auth: 'bearer',
    query: scheduleQuery,
    response: 'FarmerScheduleItem[]!',
  },
  {
    method: 'get',
    path: '/farmer/schedule/activities/{id}',
    tag: 'Farmer App',
    summary: 'One activity with its completion form',
    description: `${FARMER_APP} formFields, instructions and labels in the farmer's language (English fallback); minPhotos 1 when a photo is required, else 0; maxPhotos 3; canComplete follows the completion rules; products: the SCT products linked to the activity [{ id, name }] (name in the farmer's language); officer: the farmer's Officer { name, mobile, phone } for "Call Officer", or null (mobile / phone null when Settings → schedule.showOfficerPhone is off). Doc fields: dayNumber, cropName, plantationName, titleI18n / instructionsI18n ({ en, mr?, hi? }), attachments [{ fileKey, fileName, mimeType, url }] (the schedule attachment), linkedProducts [{ productId, name, imageUrl }], completion { formData, photos [{ fileKey, url }], note, completedAt, completedLate } once COMPLETED (else null), missedOn (YYYY-MM-DD) when MISSED (else null).`,
    auth: 'bearer',
    response: 'FarmerActivityDetail',
  },
  {
    method: 'post',
    path: '/farmer/schedule/activities/{id}/complete',
    tag: 'Farmer App',
    summary: 'Complete an activity',
    description: `${FARMER_APP} Only a PENDING activity of an ACTIVE plantation (not superseded). Before the due date: 409 "This activity is scheduled for <DD/MM/YYYY>. You can complete it on or after that date." unless Settings allow early completion. After the window (or a MISSED activity): 409 "The completion window for this activity has ended." unless Settings allow late submission (then completedLate true; a MISSED activity's alert closes). formData is checked against the template fields: required, NUMBER a finite number, DROPDOWN one of the option values, unknown keys refused (422 body.formData.<key>). ACTIVITY_PROOF_PHOTO uploads: 1–3 when a photo is required, else 0–3 (422 body.photoFileKeys). Completing twice: 409. Online only (SCT Q140): completedAt is always the server time, and the server's IST date decides the early / window / late checks. submittedAtDevice (ISO date-time) is still accepted from older app builds and ignored. The plantation row is locked before the activity, and the row is re-checked (409 "This activity changed. Reload it and try again." when a correction changed it meanwhile). The Officer gets ACTIVITY_COMPLETED_OFFICER. Audited as ACTIVITY_COMPLETED. ${IDEMPOTENCY}`,
    auth: 'bearer',
    body: completeSchema,
    response: 'CompletionResult',
    example: { formData: { quantity_l: 2 }, photoFileKeys: ['uploads/ap/2026/12/proof.jpg'], note: 'Sprayed in the morning' },
  },

  // ── Schedule Monitoring ────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/schedule-monitoring',
    tag: 'Schedule Monitoring',
    summary: 'All generated plantation activities with filters',
    description: `${STATUS} search: farmer name / mobile / code or the activity title (English). officerId / distributorId: an id or "none". locationId: the farmer's village or any location containing it. from / to: due date (IST). Superseded rows and deleted farmers / plantations are left out. Due date ascending by default. ${OWN_MONITORING}`,
    auth: 'bearer',
    permissions: ['schedule_monitoring:list'],
    query: monitoringQuery,
    response: 'ScheduleActivityItem[]',
  },
  {
    method: 'get',
    path: '/schedule-monitoring/export',
    tag: 'Schedule Monitoring',
    summary: 'Export the activities as CSV (same filters, ≤ 10 000 rows)',
    description:
      'Columns: Farmer ID, Farmer, Mobile, Village, Officer, Distributor, Crop, Variety, Farm, Plantation date, Activity, Day, Due date, Window end, Status, Missed before registration, Completed at, Completed late, Remarks. UTF-8 with BOM, file schedule-activities-YYYYMMDD.csv. OWN scope of schedule_monitoring:export applies. Audited as SCHEDULE_ACTIVITIES_EXPORTED.',
    auth: 'bearer',
    permissions: ['schedule_monitoring:export'],
    query: exportMonitoringQuery,
    response: 'csv',
  },
  {
    method: 'get',
    path: '/schedule-monitoring/activities/{id}',
    tag: 'Schedule Monitoring',
    summary: 'One activity: form answers (English labels), proof photos, note, remarks and alerts',
    description: OWN_MONITORING,
    auth: 'bearer',
    permissions: ['schedule_monitoring:view'],
    response: 'ActivityDetail',
  },
  {
    method: 'post',
    path: '/schedule-monitoring/activities/{id}/remarks',
    tag: 'Schedule Monitoring',
    status: 201,
    summary: 'Add a follow-up remark to an activity',
    description: `${ACTIVITY_REMARK} OWN scope of schedule_monitoring:create = farmers you created.`,
    auth: 'bearer',
    permissions: ['schedule_monitoring:create'],
    body: activityRemarkSchema,
    response: 'ActivityRemark',
    example: { body: 'Called the farmer; spraying done late due to rain.' },
  },

  // ── Missed & Late Registration queue ───────────────────────────────────────
  {
    method: 'get',
    path: '/schedule-alerts',
    tag: 'Schedule Monitoring',
    summary: 'Missed & Late Registration queue',
    description:
      'Types: MISSED_ACTIVITY (raised by the 00:00 IST Missed marking, one per activity), LATE_REGISTRATION (a plantation registered with activities already past their window; missedCount = how many), NO_SCHEDULE (a plantation of a crop without a published schedule). Status OPEN → FOLLOWED_UP (a remark) → CLOSED; default OPEN,FOLLOWED_UP. from / to: created date (IST). Newest first by default (sortBy createdAt, sortOrder desc); sortBy missedCount also allowed. OWN scope of schedule_alerts:list: farmers you created.',
    auth: 'bearer',
    permissions: ['schedule_alerts:list'],
    query: alertsQuery,
    response: 'ScheduleAlert[]',
  },
  {
    method: 'get',
    path: '/schedule-alerts/{id}',
    tag: 'Schedule Monitoring',
    summary: 'One alert with its remarks (and the activities missed before registration)',
    auth: 'bearer',
    permissions: ['schedule_alerts:view'],
    response: 'ScheduleAlertDetail',
  },
  {
    method: 'post',
    path: '/schedule-alerts/{id}/remarks',
    tag: 'Schedule Monitoring',
    status: 201,
    summary: 'Record a follow-up remark on an alert',
    description: `${REMARK} Linked to the plantation, the alert and (Missed Activity) its activity. OPEN → FOLLOWED_UP; a CLOSED alert: 409.`,
    auth: 'bearer',
    permissions: ['schedule_alerts:create'],
    body: remarkSchema,
    response: 'ActivityRemark',
    example: { body: 'Farmer registered late; explained the schedule.' },
  },
  {
    method: 'post',
    path: '/schedule-alerts/{id}/close',
    tag: 'Schedule Monitoring',
    summary: 'Close an alert, with an optional reason (≤ 500)',
    description: 'Already CLOSED: 409. Audited as SCHEDULE_ALERT_CLOSED.',
    auth: 'bearer',
    permissions: ['schedule_alerts:edit'],
    body: closeAlertSchema,
    response: 'ScheduleAlert',
    example: { reason: 'Farmer contacted' },
  },

  // ── Corrections ───────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/plantations/{id}/correction',
    tag: 'Schedule Monitoring',
    summary: 'Approve a plantation date / crop / variety correction and recalculate the schedule',
    description:
      'At least one change; reason 10–500; expectedUpdatedAt (the plantation updatedAt) → 409 when it changed since. ACTIVE plantations only (409). Plantation date ≤ today + 30 days and, when the date or crop changes, ≥ today − the (new) crop’s schedule duration (1,095 days without one; perennial crops at least 1,095 days) (422 body.plantationDate). Date only: COMPLETED rows stay; every other row gets new dates and its status again from today (window ended → MISSED, missed before registration when it ended before the registration date; otherwise PENDING); Missed Activity alerts of rows pending again, or now missed before registration, close ("Plantation corrected"); the late flag, count and Late Registration alert are recomputed (an open alert gets the new count or closes at 0; an alert the admin closed is raised again — and the Officer told — only when more activities are now missed before registration than it recorded). Crop change: the rows are superseded (kept as history, their open alerts close) and the new crop schedule is generated as at registration; the same crop + variety + season ACTIVE on the farm: 409. The farmer gets SCHEDULE_UPDATED. Audited as PLANTATION_CORRECTED. OWN scope of schedule_monitoring:approve: farmers you created.',
    auth: 'bearer',
    permissions: ['schedule_monitoring:approve'],
    body: correctionSchema,
    response: 'CorrectionResult',
    example: { plantationDate: '2026-11-01', reason: 'Farmer entered the sowing date by mistake' },
  },

  // ── Farmer record tabs ────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmers/{id}/farms',
    tag: 'Farmers',
    summary: 'Farms & Plantations tab: live farms with their plantations (harvested included)',
    description: 'OWN scope: only farmers you created (403 otherwise).',
    auth: 'bearer',
    permissions: ['farmers:view'],
    response: 'Farm[]!',
  },
  {
    method: 'get',
    path: '/farmers/{id}/schedule',
    tag: 'Farmers',
    summary: 'Schedules tab: the farmer’s activities by due date',
    description: `${STATUS} Superseded rows only with includeSuperseded=true. OWN scope: only farmers you created (403 otherwise).`,
    auth: 'bearer',
    permissions: ['farmers:view'],
    query: farmerScheduleQuery,
    response: 'ScheduleActivityItem[]!',
  },
  {
    method: 'get',
    path: '/farmers/{id}/schedule/activities/{activityId}',
    tag: 'Farmers',
    summary: 'One activity of the farmer (404 when it is another farmer’s)',
    auth: 'bearer',
    permissions: ['farmers:view'],
    response: 'ActivityDetail',
  },
  {
    method: 'post',
    path: '/farmers/{id}/activities/{activityId}/remarks',
    tag: 'Farmers',
    status: 201,
    summary: 'Add a follow-up remark to one of the farmer’s activities (same as the Schedule Monitoring remark)',
    description: ACTIVITY_REMARK,
    auth: 'bearer',
    permissions: ['schedule_monitoring:create'],
    body: activityRemarkSchema,
    response: 'ActivityRemark',
    example: { body: 'Called the farmer; spraying done late due to rain.' },
  },
];
