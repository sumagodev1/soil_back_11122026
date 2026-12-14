import type { RouteDoc } from './apiRoutes';
import { addFarmerSchema, checkFarmerMobileSchema } from '../modules/distributor-app/distributor-app.farmers.validator';

/**
 * Distributor App API docs: group "farmers + dashboard" — D3.1 dashboard and Farmer Management D4.2–D4.4 (D4.1 is in
 * distributorCommerceApiRoutes.ts). Spread into sctApiRoutes.ts; component schemas from distributorFarmersSchemas()
 * are spread into openapi.ts components (after the commerce ones, so AppFarmer here replaces the minimal D4.1 shape).
 */
const TAG = 'Distributor App';
const DIST_APP =
  'Distributor app: the user must hold the DISTRIBUTOR role and be linked to a live distributor profile (account not suspended / deactivated, login on), otherwise 403; the business profile must be approved (403 PROFILE_NOT_APPROVED).';
const OWN =
  'Own farmers only: a farmer is yours while you are its current Distributor. Hierarchy and area never widen access, and you never take over another Distributor’s (or an unassigned) farmer.';
const NEW =
  'New badge: linked to you within Settings → farmer.newBadgeDays (default 7) and not opened (D4.2) since; a farmer you added yourself is not New.';
const OTHER =
  '"This mobile number is already registered with SCT Vedic and linked to another Distributor. You cannot add this farmer." — never any detail of that farmer (also for an unassigned farmer or an SCT staff number).';

export const distributorFarmersApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/distributor/dashboard',
    tag: TAG,
    summary: 'Dashboard (D3.1)',
    description: `${DIST_APP} Own data only, counted on the server; month cards = the current IST calendar month. header: firm, owner name, role (tier), self photo (signed URL, 5 minutes) and unread notifications. cards: ordersPlaced (own orders submitted this month), ordersReceivedPending (orders placed with you, Submitted), farmerSalesThisMonth { count, amount }, myFarmers { total, new } (${NEW}), todayTasks { pending (Pending, due today), overdue (all Overdue) }, visitRequestsPending (received, Pending), pendingLearning { videos, articles } (assigned items not Completed / Read), upcomingMeetings (Scheduled, not ended) + nextMeeting. banners: pendingLearning (any pending), birthday (date of birth = today IST). quickActions (role settings): FARMER_SALE (can sell to farmers), PLACE_ORDER (may order from the Company or has a parent), ADD_FARMER and RECORD_FARM_VISIT (can add farmers), RAISE_VISIT_REQUEST (has a parent and the role may raise senior visit requests), MY_NETWORK, RAISE_QUERY. lastUpdatedAt = server time.`,
    auth: 'bearer',
    response: 'DistributorDashboard',
    operationId: 'distributorAppDashboard',
  },
  {
    method: 'get',
    path: '/distributor/farmers/{farmerId}',
    tag: TAG,
    summary: 'Farmer details (D4.2)',
    description: `${DIST_APP} ${OWN} Farmer information (no private data: no date of birth, photo, documents, notes, officer or login details), village / block (taluka) / district, farm name, land area + unit and crops (values entered in D4.4, else the Farmer App farms and active plantations; names in the Accept-Language language), farmLocation (null → hide Directions), purchaseHistory (your sales to the farmer, newest first, with the active FSI) and visitHistory (your farm visits and the farmer's visit requests to you, newest first; ≤ 100 each). Clears the New badge. A farmer that was yours and moved to another Distributor → 403 NOT_ASSIGNED "This record is no longer assigned to you."; any other farmer → 404.`,
    auth: 'bearer',
    response: 'DistributorAppFarmerDetail',
    operationId: 'distributorAppFarmerDetail',
  },
  {
    method: 'post',
    path: '/distributor/farmers/check-mobile',
    tag: TAG,
    summary: 'Check farmer mobile (D4.3)',
    description: `${DIST_APP} result NOT_FOUND (continue with Add Farmer), LINKED_TO_YOU (+ farmerId: open D4.2) or LINKED_TO_OTHER (+ message ${OTHER}). No side effects.`,
    auth: 'bearer',
    body: checkFarmerMobileSchema,
    response: 'DistributorAppFarmerMobileCheck',
    operationId: 'distributorAppFarmerCheckMobile',
  },
  {
    method: 'post',
    path: '/distributor/farmers',
    tag: TAG,
    summary: 'Add manual farmer (D4.4) 🔒',
    description: `${DIST_APP} Only when your role can add farmers (403 FORBIDDEN otherwise). Duplicate check by mobile: yours → 200 { farmerId, alreadyLinked: true }; anyone else's → 409 LINKED_TO_OTHER ${OTHER} Otherwise 201 { farmerId, farmerCode, source: MANUAL }: a manual farmer linked to you (not New for you). villageId must be a live, active village inside your assigned areas (422 body.villageId "This village is outside your assigned area."). landUnitId is required with landArea and must be an active land_unit master value (422 "Select a land area unit."); cropIds active crops. Your own registered mobile → 422. The SCT Officer mapped to you becomes the farmer's Officer when active and covering the village (that Officer gets NEW_FARMER_OFFICER); otherwise none (the farmer appears in the Admin Panel's Unassigned queue). Assignment history and audit are written. Header Idempotency-Key (optional, ≤ 64): same key + same body replays the first answer; another body → 409 DUPLICATE_SUBMISSION.`,
    auth: 'bearer',
    body: addFarmerSchema,
    status: 201,
    response: 'DistributorAppFarmerAdded',
    operationId: 'distributorAppFarmerAdd',
    example: {
      farmerName: 'Dnyaneshwar Gaikwad',
      mobile: '9881234567',
      villageId: '00000000-0000-4000-8000-000000000000',
      address: 'Near Zilla Parishad school',
      farmLocation: { latitude: 18.5834, longitude: 73.9752, address: 'Wagholi, Haveli, Pune' },
      farmName: 'Mala Shet',
      landArea: 3,
      landUnitId: '00000000-0000-4000-8000-000000000000',
      cropIds: ['00000000-0000-4000-8000-000000000000'],
    },
  },
];

export function distributorFarmersSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const nuuid = { type: ['string', 'null'], format: 'uuid' };
  const int = { type: 'integer' };
  const num = { type: 'number' };
  const nnum = { type: ['number', 'null'] };
  const bool = { type: 'boolean' };
  const dt = { type: 'string', format: 'date-time' };
  const date = { type: 'string', format: 'date' };
  const nurl = { type: ['string', 'null'], format: 'uri' };
  const en = (...values: string[]) => ({ type: 'string', enum: values });
  const arr = (items: Record<string, unknown>) => ({ type: 'array', items });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const source = en('APP', 'MANUAL');
  const pin = { oneOf: [obj({ latitude: num, longitude: num }), { type: 'null' }] };
  return {
    AppFarmer: obj({
      farmerId: uuid,
      farmerCode: str,
      name: str,
      mobile: str,
      village: str,
      landArea: nnum,
      landUnit: nstr,
      crops: arr(str),
      source,
      isNew: bool,
    }),
    DistributorDashboard: obj({
      header: obj({ firmName: str, name: str, role: str, photoUrl: nurl, unreadNotifications: int }),
      cards: obj({
        ordersPlaced: int,
        ordersReceivedPending: int,
        farmerSalesThisMonth: obj({ count: int, amount: num }),
        myFarmers: obj({ total: int, new: int }),
        todayTasks: obj({ pending: int, overdue: int }),
        visitRequestsPending: int,
        pendingLearning: obj({ videos: int, articles: int }),
        upcomingMeetings: int,
        nextMeeting: { oneOf: [obj({ meetingId: uuid, title: str, startAt: dt }), { type: 'null' }] },
      }),
      banners: obj({ pendingLearning: bool, birthday: bool }),
      quickActions: arr(
        en('FARMER_SALE', 'PLACE_ORDER', 'ADD_FARMER', 'RECORD_FARM_VISIT', 'RAISE_VISIT_REQUEST', 'MY_NETWORK', 'RAISE_QUERY'),
      ),
      lastUpdatedAt: dt,
    }),
    DistributorAppFarmerDetail: obj({
      farmerId: uuid,
      farmerCode: str,
      name: str,
      mobile: str,
      source,
      village: nstr,
      block: nstr,
      district: nstr,
      farmName: nstr,
      landArea: nnum,
      landUnit: nstr,
      crops: arr(str),
      farmLocation: pin,
      purchaseHistory: arr(obj({ saleId: uuid, invoiceId: nuuid, billNo: nstr, saleDateTime: dt, totalAmount: num })),
      visitHistory: arr({
        oneOf: [
          obj({ kind: { type: 'string', const: 'FARM_VISIT' }, visitId: uuid, visitedAt: dt, purpose: str }),
          obj({
            kind: { type: 'string', const: 'FARMER_REQUEST' },
            requestId: uuid,
            scheduledDate: date,
            status: en('SCHEDULED', 'VISIT_DONE', 'NOT_COMPLETED', 'CANCELLED'),
          }),
        ],
      }),
    }),
    DistributorAppFarmerMobileCheck: obj({ result: en('NOT_FOUND', 'LINKED_TO_YOU', 'LINKED_TO_OTHER'), farmerId: uuid, message: str }, [
      'result',
    ]),
    DistributorAppFarmerAdded: obj({ farmerId: uuid, farmerCode: str, source: en('MANUAL'), alreadyLinked: bool }, ['farmerId']),
  };
}
