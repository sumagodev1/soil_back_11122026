import { areaAlertsExportQuery, areaAlertsQuery, reviewSchema } from '../modules/area-alerts/area-alerts.validator';
import {
  cropResultsExportQuery,
  cropResultsQuery,
  myCropResultsQuery,
  submitCropResultSchema,
} from '../modules/crop-results/crop-results.validator';
import {
  dealerEnquiriesExportQuery,
  dealerEnquiriesQuery,
  statusSchema,
  submitEnquirySchema,
} from '../modules/dealer-enquiries/dealer-enquiries.validator';
import { contactLogSchema, searchDistributorsQuery } from '../modules/distributor-locator/locator.validator';
import { rankingExportQuery, rankingQuery, sessionsSchema } from '../modules/farmer-usage/farmer-usage.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Step 19: Monitoring. Admin Panel: Area Alerts (DA13), Crop Results (§6.7), Dealer Enquiries (§6.8), Farmer Ranking
 * (§6.9) and the farmer record's Crop results / Usage tabs. Farmer App: Distributor Locator (F9.1–F9.4), Crop Results
 * (F12.1–F12.3, F12.7), Dealer Enquiry (F12.4 / F12.5) and app usage sessions (F12.6). The Distributor Location Map
 * (DA12) stays in sctApiRoutes.ts (GET /distributors/map).
 */
const EXPORT =
  'format=csv (UTF-8 with BOM) or xlsx. Same filters as the list; more than 10,000 rows → 422 "Too many rows to export (N). Narrow the filters to 10,000 or fewer.". IST date-times; no photos.';
const RANGE = 'from / to are IST dates (from ≤ to, else 422 query.to "End date cannot be earlier than start date.").';
const STALE = (what: string) => `expectedUpdatedAt: 409 "This ${what} was changed by someone else. Reload it and try again." when stale.`;
const OWN_AA = 'OWN scope: alerts of Distributors you created (either Distributor of a Cross-Area alert).';
const OWN_F = 'OWN scope: farmers you created.';
const FARMER_APP =
  'Farmer app: the user must hold the FARMER role and be linked to a live farmer profile (403 otherwise). Own records only (404 otherwise).';
const IDEMPOTENT =
  'Header Idempotency-Key (optional, ≤ 64 characters): the same key with the same body returns the first 201 with no new side effects; the same key with a different body → 409 DUPLICATE_SUBMISSION.';
const LISTED = 'Listed Distributors are live, Active and Verified (Approved); the farmer’s own Distributor is always visible.';

const AA = 'Area Alerts';
const CR = 'Crop Results';
const DE = 'Dealer Enquiries';
const FR = 'Farmer Ranking';
const APP = 'Farmer App';

export const monitoringApiRoutes: RouteDoc[] = [
  // ── Area alerts (DA13) ────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/area-alerts/counts',
    tag: AA,
    summary: 'Count chips: New / Reviewed and per alert type (New, total)',
    description: `${OWN_AA} Counts use the caller's scope (all dates).`,
    auth: 'bearer',
    permissions: ['area_alerts:list'],
    response: 'AreaAlertCounts',
  },
  {
    method: 'get',
    path: '/area-alerts',
    tag: AA,
    summary: 'Outside Area, Area Not Verified and Cross-Area sale alerts',
    description: `${OWN_AA} search (sale no, bill no, distributor name / owner / code, farmer name / code), type (comma list), reviewStatus, distributorId (either Distributor), tierId (current tier of either Distributor), locationId (the farmer village stored with either sale is in it), ${RANGE} (sale date), sortBy saleAt (default) | createdAt; sortOrder default desc (newest first).`,
    auth: 'bearer',
    permissions: ['area_alerts:list'],
    query: areaAlertsQuery,
    response: 'AreaAlert[]',
  },
  {
    method: 'get',
    path: '/area-alerts/export',
    tag: AA,
    summary: 'Export area alerts (area-alerts-YYYYMMDD)',
    description: `${OWN_AA} ${EXPORT}`,
    auth: 'bearer',
    permissions: ['area_alerts:export'],
    query: areaAlertsExportQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/area-alerts/{id}',
    tag: AA,
    summary: 'Area alert with the sale(s), invoice, "Area assigned to" and linked alerts',
    description: `${OWN_AA} 404 "Area alert not found." out of scope.`,
    auth: 'bearer',
    permissions: ['area_alerts:view'],
    response: 'AreaAlertDetail',
  },
  {
    method: 'patch',
    path: '/area-alerts/{id}/review',
    tag: AA,
    summary: 'Review: set New / Reviewed with remarks (never changes the sale)',
    description: `${OWN_AA} Needs view scope on the alert (404) and approve scope (403). remarks ≤ 500 (trimmed; '' clears; omitted keeps). ${STALE('alert')} Audited (AREA_ALERT_REVIEWED); nothing changed → 200 without an audit entry.`,
    auth: 'bearer',
    permissions: ['area_alerts:approve'],
    body: reviewSchema,
    response: 'AreaAlertDetail',
    example: { reviewStatus: 'REVIEWED', remarks: 'Checked with both Distributors.' },
  },

  // ── Crop results (§6.7) ───────────────────────────────────────────────────
  {
    method: 'get',
    path: '/crop-results/options',
    tag: CR,
    summary: 'Filter options: crops (active, plus any crop already used)',
    description: 'Use cropId=OTHER for Other Crop submissions.',
    auth: 'bearer',
    permissions: ['crop_results:list'],
    response: 'CropResultOptions',
  },
  {
    method: 'get',
    path: '/crop-results',
    tag: CR,
    summary: 'Farmer crop result submissions (view-only)',
    description: `${OWN_F} search (farmer name / code / mobile, Other Crop name), cropId (uuid | OTHER), locationId, officerId / distributorId (uuid | none), productId, deleted (exclude | only; default all), ${RANGE} (submission date). Newest submission first by default (submittedAt desc). Submissions deleted by the farmer stay listed (deletedByFarmerAt).`,
    auth: 'bearer',
    permissions: ['crop_results:list'],
    query: cropResultsQuery,
    response: 'CropResult[]',
  },
  {
    method: 'get',
    path: '/crop-results/export',
    tag: CR,
    summary: 'Export crop results (crop-results-YYYYMMDD)',
    description: `${OWN_F} ${EXPORT}`,
    auth: 'bearer',
    permissions: ['crop_results:export'],
    query: cropResultsExportQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/crop-results/{id}',
    tag: CR,
    summary: 'Crop result with photos, products used and plantation info',
    description: `${OWN_F} 404 "Crop result not found." out of scope. Photos open through GET /files/url.`,
    auth: 'bearer',
    permissions: ['crop_results:view'],
    response: 'CropResultDetail',
  },
  {
    method: 'get',
    path: '/farmers/{id}/crop-results',
    tag: 'Farmers',
    summary: "The farmer record's Crop results tab (≤ 100, deleted ones flagged)",
    description: 'OWN scope on both permissions: farmers you created. Deleted farmer → 404.',
    auth: 'bearer',
    permissions: ['farmers:view', 'crop_results:list'],
    response: 'CropResult[]!',
  },

  // ── Dealer enquiries (§6.8) ───────────────────────────────────────────────
  {
    method: 'get',
    path: '/dealer-enquiries/counts',
    tag: DE,
    summary: 'Counts per status',
    description: `${OWN_F} (deleted farmers included).`,
    auth: 'bearer',
    permissions: ['dealer_enquiries:list'],
    response: 'DealerEnquiryCounts',
  },
  {
    method: 'get',
    path: '/dealer-enquiries',
    tag: DE,
    summary: '"Become an SCT Dealer" enquiries',
    description: `${OWN_F} search (enquiry no, applicant name, mobile), status (comma list), existingSctUser / farmerLicense / krushisevaLicense (YES | NO), nearestDistributor, locationId (the District / Taluka / Village snapshot is in it), ${RANGE} (submission date), sortBy submittedAt (default) | statusChangedAt; sortOrder default desc (newest first).`,
    auth: 'bearer',
    permissions: ['dealer_enquiries:list'],
    query: dealerEnquiriesQuery,
    response: 'DealerEnquiry[]',
  },
  {
    method: 'get',
    path: '/dealer-enquiries/export',
    tag: DE,
    summary: 'Export dealer enquiries (dealer-enquiries-YYYYMMDD)',
    description: `${OWN_F} ${EXPORT}`,
    auth: 'bearer',
    permissions: ['dealer_enquiries:export'],
    query: dealerEnquiriesExportQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/dealer-enquiries/{id}',
    tag: DE,
    summary: 'Dealer enquiry with status history, allowed statuses and earlier enquiries of the same mobile',
    description: `${OWN_F} 404 "Dealer enquiry not found." out of scope.`,
    auth: 'bearer',
    permissions: ['dealer_enquiries:view'],
    response: 'DealerEnquiryDetail',
  },
  {
    method: 'patch',
    path: '/dealer-enquiries/{id}/status',
    tag: DE,
    summary: 'Update Status and / or Admin Remarks',
    description: `${OWN_F} New → Under Review / Contacted / Approved / Rejected; Under Review ↔ Contacted; Approved and Rejected are final (409 "An enquiry that is <From> cannot be moved to <To>."). remarks ≤ 500 (trimmed; '' clears; omitted keeps), editable on final enquiries. ${STALE('enquiry')} Audited (DEALER_ENQUIRY_STATUS_CHANGED / DEALER_ENQUIRY_REMARKS_UPDATED). No farmer notification; Approved has no automatic action.`,
    auth: 'bearer',
    permissions: ['dealer_enquiries:edit'],
    body: statusSchema,
    response: 'DealerEnquiryDetail',
    example: { status: 'CONTACTED', remarks: 'Called the applicant.' },
  },

  // ── Farmer ranking (§6.9) ─────────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmer-ranking',
    tag: FR,
    summary: 'Most Frequent Visitors / Maximum Time Spent in the Farmer App',
    description: `${OWN_F} by (visits | time), period (today | last7 | last30 (default) | thisMonth | custom | all; custom needs from and to, else 422 query.from "Choose a date range."), locationId, officerId, distributorId (current values). ACTIVE, live farmers with at least one counted visit; equal values share a rank (1, 1, 3).`,
    auth: 'bearer',
    permissions: ['farmer_ranking:list'],
    query: rankingQuery,
    response: 'RankingRow[]',
  },
  {
    method: 'get',
    path: '/farmer-ranking/export',
    tag: FR,
    summary: 'Export the ranking (farmer-ranking-YYYYMMDD)',
    description: `${OWN_F} ${EXPORT}`,
    auth: 'bearer',
    permissions: ['farmer_ranking:export'],
    query: rankingExportQuery,
    response: 'export',
  },
  {
    method: 'get',
    path: '/farmers/{id}/usage',
    tag: 'Farmers',
    summary: "The farmer record's Usage tab: totals, recent sessions and Distributor Locator taps",
    description: 'OWN scope on both permissions: farmers you created. Any farmer status; deleted farmer → 404.',
    auth: 'bearer',
    permissions: ['farmers:view', 'farmer_ranking:list'],
    response: 'FarmerUsage',
  },

  // ── Farmer App: Distributor Locator (F9) ─────────────────────────────────
  {
    method: 'get',
    path: '/farmer/distributors/my',
    tag: APP,
    summary: 'My Distributor (null when none)',
    description: `${FARMER_APP} Any account status while the profile is live.`,
    auth: 'bearer',
    response: 'FarmerAppDistributor',
    operationId: 'farmerAppMyDistributor',
  },
  {
    method: 'get',
    path: '/farmer/distributors',
    tag: APP,
    summary: 'Find Distributors in a District / Taluka',
    description: `${FARMER_APP} ${LISTED} stateId and districtId required (422 "Choose a State and District."); talukaId must be under the district (422 "Choose a taluka of the selected district."); lat / lng together sort by distance (Distributors without a pin last), else by name.`,
    auth: 'bearer',
    query: searchDistributorsQuery,
    response: 'FarmerAppDistributorItem[]',
    operationId: 'farmerAppSearchDistributors',
  },
  {
    method: 'get',
    path: '/farmer/distributors/{id}',
    tag: APP,
    summary: 'Distributor details (address, talukas served, location)',
    description: `${FARMER_APP} ${LISTED} 404 "Distributor not found." otherwise. WhatsApp = the registered mobile; workingHours is null.`,
    auth: 'bearer',
    response: 'FarmerAppDistributorDetail',
    operationId: 'farmerAppGetDistributor',
  },
  {
    method: 'post',
    path: '/farmer/distributors/{id}/contact-log',
    tag: APP,
    summary: 'Log a Call / WhatsApp / Directions tap',
    description: `${FARMER_APP} Same visibility as the details (404). Shown to admins in the farmer Usage tab only.`,
    auth: 'bearer',
    body: contactLogSchema,
    response: 'FarmerAppContactLogged',
    example: { action: 'CALL' },
    operationId: 'farmerAppLogDistributorContact',
  },

  // ── Farmer App: Crop Results (F12.1–F12.3, F12.7) ─────────────────────────
  {
    method: 'get',
    path: '/farmer/crop-results/options',
    tag: APP,
    summary: 'Crop result pickers: my plantations and SCT products',
    description: `${FARMER_APP} Live plantations (Active / Harvested), newest first; active products by sort order, names in the farmer's language.`,
    auth: 'bearer',
    response: 'FarmerAppCropResultOptions',
    operationId: 'farmerAppCropResultOptions',
  },
  {
    method: 'get',
    path: '/farmer/crop-results',
    tag: APP,
    summary: 'My crop results (newest first)',
    description: FARMER_APP,
    auth: 'bearer',
    query: myCropResultsQuery,
    response: 'FarmerAppCropResult[]',
    operationId: 'farmerAppListCropResults',
  },
  {
    method: 'post',
    path: '/farmer/crop-results',
    tag: APP,
    summary: 'Submit a crop result',
    description: `${FARMER_APP} ${IDEMPOTENT} Exactly one of plantationId (own live plantation) / otherCropName (2–60); photoFileKeys: 1–5 CROP_RESULT_PHOTO uploads of the caller; productIds ≤ 20 active products; description ≤ 500. No notification.`,
    auth: 'bearer',
    body: submitCropResultSchema,
    status: 201,
    response: 'FarmerAppCropResultSubmitted',
    example: {
      plantationId: '00000000-0000-4000-8000-000000000000',
      photoFileKeys: ['cr/2026/12/result.jpg'],
      productIds: [],
      description: 'Good flowering after the second spray.',
    },
    operationId: 'farmerAppSubmitCropResult',
  },
  {
    method: 'get',
    path: '/farmer/crop-results/{id}',
    tag: APP,
    summary: 'Crop result details with photo URLs',
    description: `${FARMER_APP} A result deleted by the farmer → 404 "Crop result not found.".`,
    auth: 'bearer',
    response: 'FarmerAppCropResultDetail',
    operationId: 'farmerAppGetCropResult',
  },
  {
    method: 'delete',
    path: '/farmer/crop-results/{id}',
    tag: APP,
    summary: 'Delete a crop result (hidden from the farmer, kept for admins)',
    description: `${FARMER_APP} Message "Deleted.".`,
    auth: 'bearer',
    response: 'FarmerAppCropResultDeleted',
    operationId: 'farmerAppDeleteCropResult',
  },

  // ── Farmer App: Dealer Enquiry (F12.4 / F12.5) ───────────────────────────
  {
    method: 'get',
    path: '/farmer/dealer-enquiry',
    tag: APP,
    summary: '"Become an SCT Dealer" form: applicant, current enquiry with its status history, questions',
    description: `${FARMER_APP} canSubmitNew = no active (New / Under Review / Contacted) enquiry for the farmer's mobile. Admin remarks are never returned.`,
    auth: 'bearer',
    response: 'FarmerAppDealerForm',
    operationId: 'farmerAppDealerEnquiryForm',
  },
  {
    method: 'post',
    path: '/farmer/dealer-enquiry',
    tag: APP,
    summary: 'Submit a dealer enquiry',
    description: `${FARMER_APP} ${IDEMPOTENT} answers: the four questionIds once each (422 body.answers "Answer all four questions."), each a listed option (422 body.answers.<i>.answer "Choose one of the options."). One active enquiry per mobile (409 "You already have an enquiry in progress."). Admins are notified (DEALER_ENQUIRY_ADMIN).`,
    auth: 'bearer',
    body: submitEnquirySchema,
    status: 201,
    response: 'FarmerAppDealerEnquirySubmitted',
    example: {
      answers: [
        { questionId: 'EXISTING_SCT_USER', answer: 'YES' },
        { questionId: 'FARMER_LICENSE', answer: 'NO' },
        { questionId: 'KRUSHISEVA_LICENSE', answer: 'NO' },
        { questionId: 'NEAREST_DISTRIBUTOR', answer: 'MORE_THAN_50_KM' },
      ],
    },
    operationId: 'farmerAppSubmitDealerEnquiry',
  },

  // ── Farmer App: usage (F12.6) ─────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmer/usage/config',
    tag: APP,
    summary: 'Usage tracking rules (Settings → Ranking)',
    description: `${FARMER_APP} The app starts a new visit after newVisitGapMinutes in the background.`,
    auth: 'bearer',
    response: 'UsageRules',
    operationId: 'farmerAppUsageConfig',
  },
  {
    method: 'post',
    path: '/farmer/usage/sessions',
    tag: APP,
    summary: 'Upload app usage sessions (offline batches)',
    description: `${FARMER_APP} 1–100 sessions (422 body.sessions "Send 1 to 100 sessions."); endedAt ≥ startedAt. Skipped as rejected: ending more than 5 minutes in the future, starting more than 90 days ago, or with more screen time than the duration + 60 s. Duplicates (same start time) are ignored. Counted / capped with the settings at receipt.`,
    auth: 'bearer',
    body: sessionsSchema,
    response: 'UsageSessionsResult',
    example: { sessions: [{ startedAt: '2026-12-10T04:30:00.000Z', endedAt: '2026-12-10T04:42:00.000Z', foregroundSec: 690 }] },
    operationId: 'farmerAppUploadUsageSessions',
  },
];
