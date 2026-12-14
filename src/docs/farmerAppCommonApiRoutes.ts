import {
  appConfigQuery,
  cropsQuery,
  districtsQuery,
  divisionsQuery,
  fileUrlQuery,
  geocodeQuery,
  langQuery,
  mastersQuery,
  notificationsQuery,
  presignSchema,
  statesQuery,
  talukasQuery,
  updateLegalPageSchema,
  varietiesQuery,
  villagesQuery,
} from '../modules/common-app/common-app.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Farmer App API docs: group "common" (C1–C21 on /common, C21b on /legal-pages).
 * Spread into sctApiRoutes.ts; component schemas from commonAppSchemas() are spread into openapi.ts components (after every
 * other group, so a key defined here may also replace an existing component when the contract says so).
 */
const TAG = 'Common (Apps)';
const APP =
  'SCT mobile apps (Farmer, Distributor, Officer). Header X-App-Type: farmer | distributor | officer (case-insensitive; another value → 422 VALIDATION_ERROR field X-App-Type). The user must hold that role (403 "This app is not available for your account"); without the header the first of FARMER, DISTRIBUTOR, OFFICER the user holds is used, and a user with none of them (e.g. an administrator) gets 403 "This API is for the SCT mobile apps only". The app\'s profile rules apply: Farmer = a live ACTIVE farmer profile with login on (exception, F1.3 registration: a FARMER user who has no profile yet may call the masters C2–C12, C13 reverse geocode, C14 presign and C15 file URL); Distributor = a live profile, not suspended / deactivated, login on (approval NOT required); Officer = a live ACTIVE officer profile with login on (403 otherwise).';
const LANG =
  'Language: ?lang= (en | mr | hi), else the Accept-Language header (first tag, e.g. mr-IN → mr), else the farmer profile language (Farmer app), else en. Names fall back to English.';
const ERRORS =
  'Errors use the common envelope; the field list is error.details[] = [{ field, message }] (the API document calls it "fields").';
const LOC = 'Active, live locations only, sorted by name. Location names are as entered in the master (no translations).';
const NOTIF_SCOPE =
  "Scope: the caller's own notifications of the app in use (its automatic templates, plus admin messages sent to that app) created within Settings → notifications.retentionDays (default 90). Admin-inbox notifications are never shown. Another user's, another app's or an expired notification → 404 \"Notification not found\".";

const app = (r: Omit<RouteDoc, 'tag' | 'auth'> & { description: string }): RouteDoc => ({
  ...r,
  tag: TAG,
  auth: 'bearer',
  description: `${APP} ${r.description}`,
});

export const commonAppApiRoutes: RouteDoc[] = [
  // ── Public ─────────────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/common/app-config',
    tag: TAG,
    summary: 'C1: app configuration for Splash (versions, store links, languages, support, app settings)',
    description: `Public. Headers: X-App-Type (required: farmer | distributor | officer), X-Platform (android | ios, optional), X-App-Version (optional). Query fallbacks for tools: ?app=, ?platform=, ?version= (the header wins). Missing or invalid app → 422 field X-App-Type "X-App-Type must be farmer, distributor or officer". minVersion = Settings app.<app>.minVersion ("0.0.0" when empty); latestVersion = app.<app>.latestVersion (else minVersion). forceUpdate = app.<app>.forceUpdate OR a valid X-App-Version (major.minor.patch) lower than minVersion; an unparsable version never forces. storeUrl from app.<app>.androidStoreUrl / iosStoreUrl (null when empty). supportPhone = company.supportPhone, else support.helplineNumber; helplineHours = company.helplineHours, else support.helplineHours (null when empty). settings: otpLength, otpResendAfterSec, gpsAccuracyM, enabledCountryCodes (+91 plus app.extraCountryCodes) for every app; Farmer adds meetingJoinBeforeMin, videoCompletionPercent, visitRequestMaxDaysAhead, maxFarms (null = no limit: farms.maxPerFarmer 0), defaultStateId, minFarmerAgeYears, calculatorMaxQty (calculator.maxQty), ticketVoiceNoteEnabled, ticketVoiceMaxSec, accountDeletionEnabled, articleMinReadSec, disableForwardSeek; Distributor adds meetingJoinBeforeMin, videoCompletionPercent, readingWpm. C1 is never blocked by the version; every other mobile-app route (A1–A4, /common/*, /farmer/*) answers 426 FORCE_UPDATE when X-App-Version is below minVersion (the app.<app>.forceUpdate flag only affects this response).`,
    auth: 'public',
    query: appConfigQuery,
    response: 'CommonAppConfig',
    operationId: 'commonAppConfig',
  },
  {
    method: 'get',
    path: '/common/legal/{type}',
    tag: TAG,
    summary: 'C21: legal / static page (terms, privacy, faq, about)',
    description: `Public. type: terms | privacy | about (stored pages, editable in the Admin Panel) or faq (built from the live Knowledge → FAQs: <h3>question</h3><p>answer</p> per FAQ, HTML-escaped, image tokens removed, newlines → <br>; empty contentHtml when there are none). Anything else → 404 "Page not found". ${LANG.replace(', else the farmer profile language (Farmer app)', '')} version = IST date (YYYY-MM-DD) of the page (faq: of the latest published FAQ). Response header Cache-Control: public, max-age=300.`,
    auth: 'public',
    query: langQuery,
    response: 'LegalPageView',
    operationId: 'commonLegalPage',
  },
  // ── Masters ───────────────────────────────────────────────────────────────
  app({
    method: 'get',
    path: '/common/masters/countries',
    summary: 'C2: countries (India only in v1)',
    description: `[{ id: "IN", name, dialCode: "+91" }]; name in the language. ${LANG}`,
    query: langQuery,
    response: 'CommonCountry[]!',
    operationId: 'commonMastersCountries',
  }),
  app({
    method: 'get',
    path: '/common/masters/states',
    summary: 'C3: states of a country',
    description: `countryId (2 letters, required: 422 "Country is required"). ${LOC} A country other than IN → [].`,
    query: statesQuery,
    response: 'CommonState[]!',
    operationId: 'commonMastersStates',
  }),
  app({
    method: 'get',
    path: '/common/masters/divisions',
    summary: 'C4: divisions of a state',
    description: `stateId (uuid, required). ${LOC} An unknown or inactive state → [].`,
    query: divisionsQuery,
    response: 'CommonDivision[]!',
    operationId: 'commonMastersDivisions',
  }),
  app({
    method: 'get',
    path: '/common/masters/districts',
    summary: 'C5: districts of a state or division',
    description: `stateId and / or divisionId (uuid; at least one, else 422 "State or division is required"). With stateId: the districts directly under the state plus those under its divisions (divisionId null for direct ones). With divisionId: only that division's districts; with both, the division must be under the state, else []. ${LOC}`,
    query: districtsQuery,
    response: 'CommonDistrict[]!',
    operationId: 'commonMastersDistricts',
  }),
  app({
    method: 'get',
    path: '/common/masters/talukas',
    summary: 'C6: talukas of a district',
    description: `districtId (uuid, required). ${LOC}`,
    query: talukasQuery,
    response: 'CommonTaluka[]!',
    operationId: 'commonMastersTalukas',
  }),
  app({
    method: 'get',
    path: '/common/masters/villages',
    summary: 'C7: villages of a taluka (paged, searchable)',
    description: `talukaId (uuid, required); search (1–60, case-insensitive, part of the name); page (1); limit (1–100, default 20). Sorted by name. The "Other" option is added by the app, never by the server. ${LOC}`,
    query: villagesQuery,
    response: 'CommonVillage[]',
    operationId: 'commonMastersVillages',
  }),
  app({
    method: 'get',
    path: '/common/masters/location/{villageId}',
    summary: 'C8: a village with its taluka, district, division and state',
    description:
      'Ancestors by level (null when a level is missing in the tree). 404 "Village not found" when the id is not an active, live village.',
    response: 'CommonVillagePath',
    operationId: 'commonMastersVillagePath',
  }),
  app({
    method: 'get',
    path: '/common/masters/crops',
    summary: 'C9: active crops',
    description: `search (1–60) matches the English, Marathi or Hindi name. name in the language; localName = the name in the requested language (Marathi when English is asked), else null; imageUrl = short-lived (300 s) link or null; hasSchedule = the crop has a published crop schedule. Order: sort order, name. ${LANG}`,
    query: cropsQuery,
    response: 'CommonCrop[]!',
    operationId: 'commonMastersCrops',
  }),
  app({
    method: 'get',
    path: '/common/masters/crop-varieties',
    summary: 'C10: active varieties of a crop',
    description: `cropId (uuid, required). 404 "Crop not found" when the crop is missing or inactive. ${LANG}`,
    query: varietiesQuery,
    response: 'CommonCropVariety[]!',
    operationId: 'commonMastersCropVarieties',
  }),
  app({
    method: 'get',
    path: '/common/masters/land-units',
    summary: 'C11: land area units with their acre factor',
    description: `code = the English name upper-snake (ACRE, HECTARE, GUNTHA, BIGHA…); toAcreFactor: ACRE 1, HECTARE 2.471054, GUNTHA 0.025, BIGHA 0.619835, ARE 0.024711, CENT 0.01; units added later → null. ${LANG}`,
    query: langQuery,
    response: 'CommonLandUnit[]!',
    operationId: 'commonMastersLandUnits',
  }),
  app({
    method: 'get',
    path: '/common/masters/{type}',
    summary: 'C12: a simple master list by slug',
    description: `type: product-categories, irrigation-sources, soil-types, seasons, complaint-types, query-types, visit-purposes (?app=distributor | officer; default: the Distributor list for the Distributor app, the Officer list otherwise), visit-request-purposes, task-priorities, task-categories, query-categories, distributor-task-types, guidance-categories, knowledge-topics (the Knowledge Topic master; while it is empty, the distinct tags of live knowledge items with id = the tag). Unknown slug → 404 "Master list not found"; malformed → 422. Active values only, by sort order then name; code = the English name upper-snake. ${LANG}`,
    query: mastersQuery,
    response: 'CommonMasterItem[]!',
    operationId: 'commonMastersByType',
  }),
  // ── Geocode ────────────────────────────────────────────────────────────────
  app({
    method: 'get',
    path: '/common/geocode/reverse',
    summary: 'C13: reverse geocode a GPS point',
    description:
      'lat (−90..90) and lng (−180..180), required (422 otherwise). Simulated provider (default, GEOCODE_PROVIDER empty): the nearest active village with coordinates in the location master within 25 km, with its taluka / district / state names and ids; nothing within 25 km → 200 with every field null. pincode is always null there. Google provider (GEOCODE_PROVIDER=google with GEOCODE_API_KEY): names from the Geocoding API (ids null; ZERO_RESULTS → all null); a failure or timeout (GEOCODE_TIMEOUT_MS) → 503 THIRD_PARTY_ERROR "Location service is not available right now. Please try again.".',
    query: geocodeQuery,
    response: 'CommonGeocode',
    operationId: 'commonGeocodeReverse',
  }),
  // ── Files ─────────────────────────────────────────────────────────────────
  app({
    method: 'post',
    path: '/common/uploads/presign',
    summary: 'C14: presigned upload URL for an app file',
    description: `Same body and response as POST /uploads/presign; then PUT the bytes to uploadUrl (PUT /uploads/{token}). Checks, in order: the purpose must belong to the app in use (403 "You cannot upload files for {label} from this app"; admin-only and server-only purposes are always refused here); TICKET_VOICE while Settings → support.voiceNotes is off → 403 "Voice notes are turned off."; a file type the purpose does not take → 422 details [{ field: "mimeType", message: "Only JPG, PNG files are allowed for {label}." }]; larger than the purpose limit → 413 FILE_TOO_LARGE "The file must be {mb} MB or smaller." (details field sizeBytes). Purposes and limits: GET /uploads/purposes. ${ERRORS}`,
    body: presignSchema,
    response: 'CommonPresign',
    example: { purpose: 'PLANTATION_PHOTO', fileName: 'field.jpg', mimeType: 'image/jpeg', sizeBytes: 345678 },
    operationId: 'commonUploadsPresign',
  }),
  app({
    method: 'get',
    path: '/common/files/url',
    summary: 'C15: short-lived download URL of a file the caller may open',
    description:
      'fileKey (5–200). Own uploads and files attached to records the caller may see (notification attachments, own tickets, plantations…). A missing, unfinished or not visible file → 404 "File not found" (existence is never revealed). The URL is valid for 300 s.',
    query: fileUrlQuery,
    response: 'CommonFileUrl',
    operationId: 'commonFilesUrl',
  }),
  // ── Notifications ───────────────────────────────────────────────────────────
  app({
    method: 'get',
    path: '/common/notifications',
    summary: 'C16: my notifications in this app, newest first',
    description: `${NOTIF_SCOPE} unread=true → unread only; read=true → read only (both true → 422 "Use either unread or read"). type: comma list (≤10) of app types (e.g. MEETING, ACTIVITY_REMINDER, ADMIN_MESSAGE) or categories (ACTIVITY, MEETING, TICKET, VISIT, TASK, ORDER, QUERY, PROFILE, FARMER, DISTRIBUTOR, REPORT, ANNOUNCEMENT, OTHER); values matching nothing give an empty list. eventCode = the template code (or ADMIN_MESSAGE). deepLink { screen, params } or null; an admin message's details link is { screen: "NOTIFICATION_DETAILS", params: { notificationId } }. ${LANG}`,
    query: notificationsQuery,
    response: 'AppNotification[]',
    operationId: 'commonNotificationsList',
  }),
  app({
    method: 'get',
    path: '/common/notifications/unread-count',
    summary: 'C17: unread notifications in this app',
    description: NOTIF_SCOPE,
    response: 'AppUnreadCount',
    operationId: 'commonNotificationsUnreadCount',
  }),
  app({
    method: 'patch',
    path: '/common/notifications/read-all',
    summary: 'C20: mark all my notifications in this app as read',
    description: `${NOTIF_SCOPE} updatedCount = how many were unread.`,
    response: 'AppReadAllResult',
    operationId: 'commonNotificationsReadAll',
  }),
  app({
    method: 'get',
    path: '/common/notifications/{id}',
    summary: 'C18: one notification with its attachments',
    description: `${NOTIF_SCOPE} Does not mark it read. attachments: the admin message's files (open with GET /common/files/url); imageFileKey: its image or null. ${LANG}`,
    query: langQuery,
    response: 'AppNotificationDetail',
    operationId: 'commonNotificationsGet',
  }),
  app({
    method: 'patch',
    path: '/common/notifications/{id}/read',
    summary: 'C19: mark one notification as read (idempotent)',
    description: `${NOTIF_SCOPE} Returns the new unread count.`,
    response: 'AppReadResult',
    operationId: 'commonNotificationsRead',
  }),
  // ── C21b: Admin Panel legal pages ───────────────────────────────────────────
  {
    method: 'get',
    path: '/legal-pages',
    tag: 'Settings',
    summary: 'Legal pages of the apps (terms, privacy, about)',
    description: 'One set for all three apps. FAQ is managed in Knowledge → FAQs.',
    auth: 'bearer',
    permissions: ['settings:view'],
    response: 'LegalPageSummary[]!',
    operationId: 'legalPagesList',
  },
  {
    method: 'get',
    path: '/legal-pages/{type}',
    tag: 'Settings',
    summary: 'One legal page with its text in every language',
    description: 'type: terms | privacy | about; anything else → 404 "Page not found".',
    auth: 'bearer',
    permissions: ['settings:view'],
    response: 'LegalPageAdmin',
    operationId: 'legalPagesGet',
  },
  {
    method: 'put',
    path: '/legal-pages/{type}',
    tag: 'Settings',
    summary: 'Edit a legal page (audited)',
    description:
      'type: terms | privacy | about (faq → 404: edit FAQs in Knowledge → FAQs). English title (2–150) and contentHtml (1–15,000) are required; Marathi / Hindi are optional (English is shown instead). HTML with <script, <iframe, <object, <embed, javascript: or on…= attributes → 422 field body.contentHtml.<lang> "Scripts and embedded content are not allowed". version: YYYY-MM-DD, default today (IST). Audit LEGAL_PAGE_UPDATED (entity legal_page, id = type) with the old and new text.',
    auth: 'bearer',
    permissions: ['settings:edit'],
    body: updateLegalPageSchema,
    response: 'LegalPageAdmin',
    example: {
      title: { en: 'Terms & Conditions' },
      contentHtml: { en: '<h1>Terms & Conditions</h1><p>…</p>' },
      reason: 'Approved text from SCT legal',
    },
    operationId: 'legalPagesUpdate',
  },
];

// ── Component schemas ─────────────────────────────────────────────────────────
type Json = Record<string, unknown>;
const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const uuid = { type: 'string', format: 'uuid' };
const nuuid = { type: ['string', 'null'], format: 'uuid' };
const time = { type: 'string', format: 'date-time' };
const int = { type: 'integer' };
const nint = { type: ['integer', 'null'] };
const bool = { type: 'boolean' };
const obj = (properties: Json, required = Object.keys(properties)): Json => ({ type: 'object', properties, required });
const nobj = (properties: Json): Json => ({ type: ['object', 'null'], properties, required: Object.keys(properties) });
const arr = (items: Json): Json => ({ type: 'array', items });
const named = () => obj({ id: uuid, name: str });
const lang3 = obj({ en: str, mr: str, hi: str }, ['en']);

export function commonAppSchemas(): Record<string, Record<string, unknown>> {
  const notification = {
    id: uuid,
    type: { ...str, description: 'App-level type, e.g. ACTIVITY_REMINDER, MEETING, TICKET_UPDATE, ADMIN_MESSAGE' },
    category: {
      ...str,
      description: 'ACTIVITY, MEETING, TICKET, VISIT, TASK, ORDER, QUERY, PROFILE, FARMER, DISTRIBUTOR, REPORT, ANNOUNCEMENT or OTHER',
    },
    eventCode: { ...str, description: 'Template code, or ADMIN_MESSAGE' },
    title: str,
    message: str,
    createdAt: time,
    isRead: bool,
    hasAttachments: bool,
    deepLink: { type: ['object', 'null'], properties: { screen: str, params: { type: 'object' } }, required: ['screen', 'params'] },
  };
  return {
    CommonAppConfig: obj({
      appType: { type: 'string', enum: ['farmer', 'distributor', 'officer'] },
      minVersion: str,
      latestVersion: str,
      forceUpdate: bool,
      storeUrl: obj({ android: nstr, ios: nstr }),
      languages: arr(obj({ code: { type: 'string', enum: ['mr', 'hi', 'en'] }, name: str })),
      supportPhone: nstr,
      helplineHours: nstr,
      serverTime: time,
      settings: {
        type: 'object',
        description: 'Per app (see the route description); new keys may be added later.',
        properties: {
          otpLength: int,
          otpResendAfterSec: int,
          gpsAccuracyM: int,
          enabledCountryCodes: arr(str),
          meetingJoinBeforeMin: int,
          videoCompletionPercent: int,
          visitRequestMaxDaysAhead: int,
          maxFarms: { ...nint, description: 'null = no limit (Settings farms.maxPerFarmer 0)' },
          defaultStateId: nuuid,
          minFarmerAgeYears: int,
          calculatorMaxQty: int,
          ticketVoiceNoteEnabled: bool,
          ticketVoiceMaxSec: int,
          accountDeletionEnabled: bool,
          articleMinReadSec: int,
          disableForwardSeek: bool,
          readingWpm: int,
        },
        required: ['otpLength', 'otpResendAfterSec', 'gpsAccuracyM', 'enabledCountryCodes'],
      },
    }),
    CommonCountry: obj({ id: { ...str, description: 'ISO code, e.g. IN' }, name: str, dialCode: str }),
    CommonState: obj({ id: uuid, name: str, countryId: str }),
    CommonDivision: obj({ id: uuid, name: str, stateId: uuid }),
    CommonDistrict: obj({ id: uuid, name: str, stateId: uuid, divisionId: nuuid }),
    CommonTaluka: obj({ id: uuid, name: str, districtId: uuid }),
    CommonVillage: obj({ id: uuid, name: str, talukaId: uuid }),
    CommonVillagePath: obj({
      village: named(),
      taluka: nobj({ id: uuid, name: str }),
      district: nobj({ id: uuid, name: str }),
      division: nobj({ id: uuid, name: str }),
      state: nobj({ id: uuid, name: str }),
    }),
    CommonCrop: obj({ id: uuid, name: str, localName: nstr, imageUrl: nstr, hasSchedule: bool }),
    CommonCropVariety: obj({ id: uuid, name: str, cropId: uuid }),
    CommonLandUnit: obj({ id: uuid, code: str, name: str, toAcreFactor: { type: ['number', 'null'] } }),
    CommonMasterItem: obj({ id: { ...str, description: 'uuid (knowledge-topics from tags: the tag)' }, code: str, name: str }),
    CommonGeocode: obj({
      address: nstr,
      village: nstr,
      taluka: nstr,
      district: nstr,
      state: nstr,
      pincode: nstr,
      villageId: nuuid,
      talukaId: nuuid,
      districtId: nuuid,
      stateId: nuuid,
      source: { type: 'string', enum: ['SIMULATED', 'GOOGLE'] },
    }),
    CommonPresign: obj({ fileKey: str, uploadUrl: str, method: { const: 'PUT' }, expiresInSec: int }),
    CommonFileUrl: obj({ url: str, expiresInSec: int, mimeType: str, fileName: str, sizeBytes: int }),
    AppNotification: obj(notification),
    AppNotificationDetail: obj({
      ...notification,
      attachments: arr(obj({ fileKey: str, fileName: str, mimeType: str, sizeBytes: int })),
      imageFileKey: nstr,
    }),
    AppUnreadCount: obj({ unreadCount: int }),
    AppReadResult: obj({ id: uuid, isRead: { const: true }, unreadCount: int }),
    AppReadAllResult: obj({ updatedCount: int }),
    LegalPageView: obj({
      type: { type: 'string', enum: ['terms', 'privacy', 'faq', 'about'] },
      title: str,
      contentHtml: str,
      version: { ...str, description: 'YYYY-MM-DD (IST)' },
      updatedAt: time,
    }),
    LegalPageSummary: obj({
      type: str,
      title: lang3,
      version: str,
      updatedAt: time,
      updatedBy: nobj({ id: uuid, name: str }),
    }),
    LegalPageAdmin: obj({ type: str, title: lang3, contentHtml: lang3, version: str, updatedAt: time }),
  };
}
