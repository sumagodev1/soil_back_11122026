import type { RouteDoc } from './apiRoutes';
import {
  officerActivityRemarkSchema,
  officerFarmerScheduleQuery,
  officerFarmerUpdateSchema,
} from '../modules/officer-app/officer-farmers.validator';
import { FIELD_KEYS } from '../modules/officer-app/officer-farmers.fields';

/**
 * Officer App API docs: group "farmers" — farmer record O4.2–O4.6 (O4.1 is in fieldAppApiRoutes.ts). Spread into
 * sctApiRoutes.ts; component schemas from officerFarmersSchemas() are spread into openapi.ts components.
 */
const TAG = 'Officer App';
const OFFICER_APP =
  'Officer app (role OFFICER, no permission key): live ACTIVE officer profile with login on (403 otherwise). Names in the Accept-Language (or ?lang) language, English fallback.';
const OWN =
  'Own farmers only: a farmer is yours while you are its selected Officer. A farmer that was yours (Officer assignment history or your visits) and moved → 403 NOT_ASSIGNED "This record is no longer assigned to you."; any other farmer (or a deleted one) → 404.';

export const officerFarmersApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/officer/farmers/{farmerId}',
    tag: TAG,
    summary: 'Farmer details (O4.2)',
    description: `${OFFICER_APP} ${OWN} Profile (code, name, mobile, village / taluka / district, selected Distributor with owner name, registeredAt), isNew (registered within Settings → farmer.newBadgeDays and not opened by you since it was linked to you), farmLocation (null → hide Directions), farm name / land area + unit / cropsCultivated (Distributor-entered values, else the Farmer App farms and active plantations), crops = live plantations (newest first), scheduleSummary over current activities of live plantations (upcoming includes due today), educationProgress (null without a Farmer App login), priority (null when Normal) and visitHistory (your visits, newest first, ≤ 100). Admin private notes, documents, photo and login details are never returned. Side effect: clears the New badge for you.`,
    auth: 'bearer',
    response: 'OfficerAppFarmerDetail',
    operationId: 'officerAppFarmerDetail',
  },
  {
    method: 'get',
    path: '/officer/farmers/{farmerId}/schedule',
    tag: TAG,
    summary: 'Farmer schedule & submissions (O4.3)',
    description: `${OFFICER_APP} ${OWN} Current activities of the farmer's live plantations (superseded rows left out), due date order. status (comma for many): UPCOMING (before the due date), DUE_TODAY (due date through window end), COMPLETED, MISSED (a pending activity whose window ended is MISSED). submission (COMPLETED only): completedAt, completedLate, photoCount. officerRemarks: remarks written by Officers (O4.4), oldest first; Admin follow-up remarks are not shown. Paged (page, limit ≤ 100).`,
    auth: 'bearer',
    query: officerFarmerScheduleQuery,
    response: 'OfficerAppFarmerActivity[]',
    operationId: 'officerAppFarmerSchedule',
  },
  {
    method: 'post',
    path: '/officer/farmers/{farmerId}/schedule/activities/{activityId}/remarks',
    tag: TAG,
    summary: 'Follow-up remark on a farmer activity (O4.4)',
    description: `${OFFICER_APP} ${OWN} remarks 10–500 (proposed). An activity of another farmer, a superseded activity or one of a deleted plantation → 404. The remark (immutable, authorKind OFFICER, your user, timestamp) follows the step 14 rules: it is linked to the activity's open alert (or, for an activity missed before registration, the plantation's open Late Registration alert), and that alert and the activity's OPEN alerts move to FOLLOWED_UP. It shows in the Admin Panel Schedule Monitoring and the farmer's activity history. No notification.`,
    auth: 'bearer',
    body: officerActivityRemarkSchema,
    status: 201,
    response: 'OfficerAppActivityRemarkSaved',
    operationId: 'officerAppFarmerActivityRemark',
    example: { remarks: 'Called farmer; will apply fertilizer on 12 Dec.' },
  },
  {
    method: 'get',
    path: '/officer/farmers/{farmerId}/editable-fields',
    tag: TAG,
    summary: 'Editable farmer fields (O4.5)',
    description: `${OFFICER_APP} ${OWN} The fields the Super Admin enabled for Officers (Masters → Officer Field Permissions, GET / PUT /officer-field-permissions; default none) with the farmer's current values; render whatever comes back, every other field is read-only. Possible keys: ${FIELD_KEYS.join(', ')}. type: TEXT | MOBILE | DATE (YYYY-MM-DD) | BOOLEAN | ENUM (options) | NUMBER | MASTER / MULTI_MASTER (masterType: land-units → C11, crops → C9; values are ids) | LOCATION ({ latitude, longitude }).`,
    auth: 'bearer',
    response: 'OfficerAppEditableFields',
    operationId: 'officerAppFarmerEditableFields',
  },
  {
    method: 'patch',
    path: '/officer/farmers/{farmerId}',
    tag: TAG,
    summary: 'Update farmer details (O4.6)',
    description: `${OFFICER_APP} ${OWN} fields: keys from O4.5 only — any other key → 403 FORBIDDEN "You cannot edit these farmer fields: …" (reload O4.5). Each value is checked like the Admin farmer edit (422 body.fields.<key>): names 2–100 letters, mobile 10 digits 6–9 and not used by another farmer / staff ("This mobile number is already registered with SCT Vedic."), date of birth in the past and at least Settings → farmer.minAge, land area > 0 with an active land unit ("Select a land area unit."), active crops (≤ 20), null clears an optional field. At least one value must differ → else 422 body.fields "At least one field must change.". updateRemarks 10–300. Side effects: one new farmer activity history entry (Profile updated, with old / new values, your user, time and the Update Remarks; never overwrites history); a new mobile ends every session of the farmer's user (all refresh tokens revoked, so every app signs out, not only the Farmer App; A4 then answers 401 SESSION_REVOKED "Your mobile number was changed. Please log in again."), removes the farmer's push device tokens, and deletes the Farmer App login account of the old number, so the old number can no longer log in; the farmer signs in again with the new number. No notification. 409 when the farmer changed while saving.`,
    auth: 'bearer',
    body: officerFarmerUpdateSchema,
    response: 'OfficerAppFarmerUpdated',
    operationId: 'officerAppFarmerUpdate',
    example: { fields: { landArea: 5, farmName: 'Mala Shet' }, updateRemarks: 'Farmer shared new number and leased 0.5 acre.' },
  },
];

export function officerFarmersSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const int = { type: 'integer' };
  const num = { type: 'number' };
  const nnum = { type: ['number', 'null'] };
  const nint = { type: ['integer', 'null'] };
  const bool = { type: 'boolean' };
  const dt = { type: 'string', format: 'date-time' };
  const date = { type: 'string', format: 'date' };
  const en = (...values: string[]) => ({ type: 'string', enum: values });
  const arr = (items: Record<string, unknown>) => ({ type: 'array', items });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const nullable = (s: Record<string, unknown>) => ({ oneOf: [s, { type: 'null' }] });
  const pin = obj({ latitude: num, longitude: num });
  const activityStatus = en('UPCOMING', 'DUE_TODAY', 'COMPLETED', 'MISSED');
  return {
    OfficerAppFarmerDetail: obj({
      farmerId: uuid,
      farmerCode: str,
      name: str,
      mobile: str,
      village: nstr,
      taluka: nstr,
      district: nstr,
      selectedDistributor: nullable(obj({ id: uuid, firmName: str, ownerName: str })),
      registeredAt: dt,
      isNew: bool,
      farmLocation: nullable(pin),
      farmName: nstr,
      landArea: nnum,
      landUnit: nstr,
      crops: arr(
        obj({
          plantationId: uuid,
          crop: str,
          variety: nstr,
          area: num,
          areaUnit: nstr,
          plantingDate: date,
          status: en('ACTIVE', 'HARVESTED'),
          farmName: str,
        }),
      ),
      cropsCultivated: arr(str),
      scheduleSummary: obj({ completed: int, missed: int, upcoming: int, total: int, compliancePercent: nint }),
      educationProgress: nullable(obj({ videos: obj({ completed: int, total: int }), articles: obj({ read: int, total: int }) })),
      priority: nullable(obj({ level: en('HIGH', 'CRITICAL'), reason: nstr, followUpStatus: en('PENDING', 'FOLLOW_UP_DONE', 'RESOLVED') })),
      visitHistory: arr(
        obj({
          visitId: uuid,
          visitedAt: dt,
          purpose: str,
          village: nstr,
          locationFlag: en('OK', 'LOCATION_MISMATCH', 'NOT_APPLICABLE'),
        }),
      ),
    }),
    OfficerAppFarmerActivity: obj({
      activityId: uuid,
      plantationId: uuid,
      crop: str,
      title: str,
      dayNumber: int,
      dueDate: date,
      windowEndDate: date,
      status: activityStatus,
      missedBeforeRegistration: bool,
      submission: nullable(obj({ completedAt: dt, completedLate: bool, photoCount: int })),
      officerRemarks: arr(obj({ remarkId: uuid, remarks: str, by: nstr, at: dt })),
    }),
    OfficerAppActivityRemarkSaved: obj({ remarkId: uuid, at: dt }),
    OfficerAppEditableFields: obj({
      fields: arr(
        obj(
          {
            fieldKey: en(...FIELD_KEYS),
            label: str,
            type: en('TEXT', 'MOBILE', 'DATE', 'BOOLEAN', 'ENUM', 'NUMBER', 'MASTER', 'MULTI_MASTER', 'LOCATION'),
            masterType: en('land-units', 'crops'),
            options: arr(obj({ value: str, label: str })),
            currentValue: {
              description: 'string | number | boolean | string[] (ids) | { latitude, longitude } | null, per type',
            },
            required: bool,
            validation: { type: 'object', additionalProperties: true },
          },
          ['fieldKey', 'label', 'type', 'currentValue', 'required'],
        ),
      ),
    }),
    OfficerAppFarmerUpdated: obj({ farmerId: uuid, historyId: uuid, updatedFields: arr(en(...FIELD_KEYS)) }),
  };
}
