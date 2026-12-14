import type { RouteDoc } from './apiRoutes';
import { officerLanguageSchema, TODAY_WORK_LIMIT } from '../modules/officer-app/officer-app.profile.routes';

/**
 * Officer App API docs: group "auth" — O1.1 profile, O1.2 language, O1.3 dashboard. A1–A4 with `X-App-Type: officer`
 * share the /auth routes documented in farmerAppAuthApiRoutes.ts (Officer rules in their descriptions).
 * Spread into sctApiRoutes.ts; component schemas from officerAuthSchemas() are spread into openapi.ts components.
 */
const TAG = 'Officer App';
const OFFICER_APP =
  'Officer app: the user must hold the OFFICER role and be linked to a live officer profile that is ACTIVE with login on, otherwise 403. Own data only.';

export const officerAuthApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/officer/profile',
    tag: TAG,
    summary: 'My profile (O1.1)',
    description: `${OFFICER_APP} Read-only (corrections are made by SCT in the Admin Panel). position = the Position (designation; null when none), isActive false when that Position was deactivated (shown as-is). photoUrl is a short-lived signed URL (null without a photo). dateOfBirth YYYY-MM-DD. associatedDistricts = the officer's areas, by name (their ids feed C6 talukas on O14). counts: live farmers and distributors mapped to the officer. language = the Officer app language (A3 / O1.2), null when never set.`,
    auth: 'bearer',
    response: 'OfficerAppProfile',
    operationId: 'officerAppProfile',
  },
  {
    method: 'put',
    path: '/officer/profile/language',
    tag: TAG,
    summary: 'Save the app language (O1.2)',
    description: `${OFFICER_APP} language: mr | hi | en (422 body.language "Choose Marathi, Hindi or English."). Saved as the Officer app language of the account (returned as user.language by A3 / A4 and used for push / notification text). An unchanged value writes nothing. Message "Language updated.". No re-login: the app also switches Accept-Language from the next call.`,
    auth: 'bearer',
    body: officerLanguageSchema,
    response: 'OfficerAppLanguage',
    example: { language: 'mr' },
    operationId: 'officerAppUpdateLanguage',
  },
  {
    method: 'get',
    path: '/officer/dashboard',
    tag: TAG,
    summary: 'Dashboard cards (O1.3)',
    description: `${OFFICER_APP} Every count is the caller's own and server-calculated with the rules of the list it opens (IST days). tasks.today = not cancelled, start–end period includes today (O2.1 TODAY); pending / inProgress / overdue = status PENDING / IN_PROGRESS / OVERDUE (O2.1 tabs); completedToday = COMPLETED + COMPLETED_LATE completed today. todayWork = up to ${TODAY_WORK_LIMIT} not-cancelled tasks whose end time is today, by end time (show status and endAt). farmers: total live farmers, new = registered within setting farmer.newBadgeDays (O4.1 isNew), openEnquiries = enquiries with status OPEN. visits.thisWeek = own visits recorded since Monday of the current IST week; visits.assignedPending = admin-assigned visits ASSIGNED or NOT_COMPLETED. criticalFarmersPending = High Priority + Critical farmers with follow-up PENDING. assignedDistributors = live distributors mapped to the officer. weeklyReport = the latest submitted report (null if none; CLARIFICATION_REQUIRED → show the alert). header.unreadNotifications = C17 unread count of the Officer app. lastUpdatedAt = server time of this response (offline "Last updated"). No score, ranking or KPI fields.`,
    auth: 'bearer',
    response: 'OfficerAppDashboard',
    operationId: 'officerAppDashboard',
  },
];

export function officerAuthSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const int = { type: 'integer', minimum: 0 };
  const uuid = { type: 'string', format: 'uuid' };
  const dateTime = { type: 'string', format: 'date-time' };
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const lang = { type: 'string', enum: ['mr', 'hi', 'en'] };
  return {
    OfficerAppProfile: obj({
      id: uuid,
      name: str,
      employeeId: nstr,
      photoUrl: { ...nstr, description: 'Signed URL, valid for a few minutes' },
      position: { anyOf: [obj({ id: uuid, name: str, isActive: { type: 'boolean' } }), { type: 'null' }] },
      countryCode: { const: '+91' },
      mobile: str,
      email: nstr,
      dateOfBirth: { type: ['string', 'null'], format: 'date' },
      address: nstr,
      associatedDistricts: { type: 'array', items: obj({ id: uuid, name: str }) },
      counts: obj({ assignedFarmers: int, assignedDistributors: int }),
      language: { type: ['string', 'null'], enum: ['mr', 'hi', 'en', null] },
    }),
    OfficerAppLanguage: obj({ language: lang }),
    OfficerAppDashboard: obj({
      header: obj({ name: str, position: nstr, photoUrl: nstr, unreadNotifications: int }),
      tasks: obj({ today: int, pending: int, inProgress: int, completedToday: int, overdue: int }),
      todayWork: {
        type: 'array',
        items: obj({
          taskId: uuid,
          title: str,
          status: { type: 'string', enum: ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'COMPLETED_LATE', 'OVERDUE'] },
          endAt: dateTime,
        }),
      },
      farmers: obj({ total: int, new: int, openEnquiries: int }),
      visits: obj({ thisWeek: int, assignedPending: int }),
      criticalFarmersPending: int,
      assignedDistributors: int,
      weeklyReport: {
        anyOf: [
          obj({ lastSubmittedAt: dateTime, status: { type: 'string', enum: ['SUBMITTED', 'REVIEWED', 'CLARIFICATION_REQUIRED'] } }),
          { type: 'null' },
        ],
      },
      lastUpdatedAt: dateTime,
    }),
  };
}
