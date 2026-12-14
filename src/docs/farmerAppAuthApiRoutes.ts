import {
  appLogoutSchema,
  deleteAccountSchema,
  deviceTokenSchema,
  distributorsQuery,
  mobileChangeRequestSchema,
  mobileChangeVerifySchema,
  officersQuery,
  otpRequestSchema,
  otpResendSchema,
  otpVerifySchema,
  refreshSchema,
  registerSchema,
} from '../modules/app-auth/app-auth.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Farmer App API docs: group "auth" (A1–A6, F1.1–F1.3, F2.8–F2.9, F2.19–F2.20).
 * Spread into sctApiRoutes.ts; component schemas from appAuthSchemas() are spread into openapi.ts components (after every
 * other group, so a key defined here may also replace an existing component when the contract says so).
 */
const TAG = 'Farmer App: Auth & Account';

const HEADERS =
  'Headers: `X-App-Type: farmer | distributor | officer` (required, case-insensitive; missing or unknown → 422 field `headers.x-app-type`). All three apps are enabled. ' +
  'Distributor (A1–A3): only the registered mobile of a live distributor profile: none → 403 ACCOUNT_NOT_REGISTERED "This mobile number is not registered with SCT Vedic. Please contact SCT Admin."; account status not ACTIVE (Pending Activation / Suspended / Deactivated) or its linked user inactive → 403 ACCOUNT_INACTIVE "Your account is not active. Please contact SCT Admin."; login permission OFF → 403 LOGIN_DISABLED "Your login access is not enabled. Please contact SCT Admin." (all three: no OTP is sent; details `[{ field: "supportPhone", message: <C1 supportPhone> }]` when configured). The first login of a profile without a user links the user of its Distributor app account, else of a live Farmer with the same mobile, else a new user with the DISTRIBUTOR role; a reused user holding any other role → 409 MOBILE_IN_USE. The Profile Verification Status never blocks login (see A3 nextScreen / profileStatus). ' +
  'Officer (A1–A3): only the registered mobile of a live officer profile created by SCT (no self-registration): none → 403 ACCOUNT_NOT_REGISTERED "This mobile number is not registered as an SCT Vedic Officer. Please contact SCT Admin."; account status not ACTIVE (Suspended / Deactivated through Deactivate & Reassign) or its linked user inactive → 403 ACCOUNT_INACTIVE "Your account is not active. Please contact SCT Admin."; Login Permission OFF → 403 LOGIN_DISABLED "Your login access is not enabled. Please contact SCT Admin." (no OTP is sent; details supportPhone as above). The first login of a profile without a user links the live user of its Officer app account (unless another live officer uses it), else a new user with the OFFICER role; a reused user holding any other role or linked to a Farmer / Distributor → 409 MOBILE_IN_USE. A user linked by SCT is kept (even with other roles). nextScreen is always DASHBOARD.';
const OTP_RULES =
  'OTP settings: otp.length (6), otp.validityMinutes (5), otp.maxWrongAttempts (5), otp.blockMinutes (15), otp.resendWaitSeconds (30), otp.maxResends (3), otp.resendWindowMinutes (30). ' +
  'At most 1 + otp.maxResends sends per mobile per window; the next send blocks the number for otp.blockMinutes: 429 OTP_BLOCKED "Too many attempts. Please try again after {n} minutes." with details `[{ field: "retryAfterSec", message: "<seconds>" }]` and the `Retry-After` header. ' +
  'Only the latest OTP of a mobile can be verified. Per-IP limit: OTP_IP_RATE_LIMIT_MAX per RATE_LIMIT_WINDOW_MINUTES. SMS failure: 503 THIRD_PARTY_ERROR "Unable to send OTP right now. Please try again." ' +
  '`devOtp` is only present when OTP_DEV_ECHO=true outside production.';
const ACCOUNT_CHECK =
  'Account check: a number used by an Officer → 409 CONFLICT "This number is already registered with another account."; a farmer whose profile is not ACTIVE, has login off, or whose user is inactive → 403 ACCOUNT_INACTIVE "Your account is inactive. Please contact SCT support."; a number whose login would use an existing user holding any role besides FARMER (e.g. the user of a Distributor, an admin user) → 409 MOBILE_IN_USE "This mobile number is registered with another SCT account. Please use a different number or contact support." (FARMER is never added to such a user).';
const VERIFY_ERRORS =
  'Wrong OTP: 422 VALIDATION_ERROR "Incorrect OTP. {n} attempts left." with details `[{ field: "body.otp" }, { field: "attemptsLeft", message: "<n>" }]`; the last allowed wrong attempt blocks (429 OTP_BLOCKED). Unknown / superseded / used / expired request: 422 "OTP expired. Please resend."';
const TOKENS =
  'Tokens: `accessToken` (Bearer, JWT_ACCESS_EXPIRES_IN) and `refreshToken` (opaque, APP_REFRESH_TOKEN_TTL_DAYS = 90 days, sliding: every refresh returns a new one and the old one stops working). ' +
  'On 401 TOKEN_EXPIRED / INVALID_TOKEN / TOKEN_STALE / UNAUTHORIZED from any API, refresh once with POST /auth/token/refresh and retry; on SESSION_REVOKED or ACCOUNT_INACTIVE clear the session and show login.';
const FARMER_USER =
  'Farmer app, registration: the caller must hold the FARMER role (403 "This API is for farmers only"). A farmer profile is not required; when one exists it must be ACTIVE with login on (403).';
const OWN_FARMER = 'Farmer app: the caller must be linked to a live farmer profile that is ACTIVE with login on (403 otherwise).';
const SELF_MOBILE_CHANGE =
  'Setting farmer.selfMobileChange off (default): 403 MOBILE_CHANGE_ADMIN_ONLY "Contact SCT support to change your mobile number." (checked after the body; the number is then changed only by an Admin with PUT /farmers/:id). The app shows this message (app-config has no flag for it yet).';
const DELETION =
  'Setting farmer.accountDeletionEnabled off (default): 403 FORBIDDEN "Account deletion is not available. Please contact SCT support."';

export const appAuthApiRoutes: RouteDoc[] = [
  // ── A1–A6 ────────────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/auth/otp/request',
    tag: TAG,
    summary: 'A1 Request a login OTP',
    description: `${HEADERS} countryCode: '+91' or one of setting app.extraCountryCodes (422 body.countryCode "This country code is not supported."); the mobile stays 10 digits. A repeat within otp.resendWaitSeconds returns the same otpRequestId (no new SMS). ${ACCOUNT_CHECK} ${OTP_RULES}`,
    auth: 'public',
    body: otpRequestSchema,
    response: 'AppOtpSent',
    example: { countryCode: '+91', mobile: '9876543210' },
  },
  {
    method: 'post',
    path: '/auth/otp/resend',
    tag: TAG,
    summary: 'A2 Resend the login OTP (new otpRequestId)',
    description: `${HEADERS} The previous request must be a login OTP of the same app and mobile (422 body.otpRequestId "OTP expired. Please resend." → start again with A1). Within otp.resendWaitSeconds of the last send: 409 CONFLICT "Please wait {n} seconds before requesting a new OTP." (details retryAfterSec). The earlier OTP stops working. ${ACCOUNT_CHECK} ${OTP_RULES}`,
    auth: 'public',
    body: otpResendSchema,
    response: 'AppOtpSent',
  },
  {
    method: 'post',
    path: '/auth/otp/verify',
    tag: TAG,
    summary: 'A3 Verify the OTP and sign in',
    description: `${HEADERS} \`X-Device-Id\` (1–100, required unless the body sends deviceId; 422 headers.x-device-id), \`X-Platform\` (android | ios) and \`X-App-Version\` optional. A new mobile gets an account with the FARMER role and nextScreen REGISTRATION_FORM (complete it with POST /farmer/register); a registered farmer (also one added by staff, whose profile is linked now) gets DASHBOARD. One session per device: an earlier session of the same user on the device ends. fcmToken (optional) is saved as in PUT /common/device-token. ${VERIFY_ERRORS} ${ACCOUNT_CHECK} ${TOKENS}`,
    auth: 'public',
    body: otpVerifySchema,
    response: 'AppSession',
    example: { otpRequestId: '6f1c2d3e-0000-4000-8000-000000000001', mobile: '9876543210', otp: '123456', fcmToken: null, language: 'mr' },
  },
  {
    method: 'post',
    path: '/auth/token/refresh',
    tag: TAG,
    summary: 'A4 Refresh the app session (rotates the refresh token)',
    description: `The refresh token in the body is the credential (mobile-app sessions only; web sessions use POST /auth/refresh). Unknown token, a web session's token, an expired token, or a token used twice (the whole session then ends): 401 UNAUTHORIZED "Please log in again.". Ended session: 401 SESSION_REVOKED with "Your mobile number was changed. Please log in again." / "Your account has been deleted." / "Your account is inactive. Please contact SCT support." (Distributor / Officer app: "Your account is not active. Please contact SCT Admin." when the distributor / officer is no longer ACTIVE with login on) / "Your session has ended. Please log in again.". Distributor: nextScreen / profileStatus / rejectionRemarks are re-read on every refresh (Splash routing). X-Platform / X-App-Version (optional) update the session. ${TOKENS}`,
    auth: 'public',
    body: refreshSchema,
    response: 'AppSession',
  },
  {
    method: 'post',
    path: '/auth/app/logout',
    tag: TAG,
    summary: 'A5 Log out of the app',
    description:
      'Mobile-app logout (also accepted at POST /auth/logout with this body). Ends the session of refreshToken (or, when it is unknown, of a valid `Authorization: Bearer` access token) and deletes the device token of deviceId (body, else X-Device-Id, else the session device). Unknown or already-ended sessions change nothing; always 200 "Logged out successfully.".',
    auth: 'public',
    body: appLogoutSchema,
    response: 'null',
  },
  {
    method: 'put',
    path: '/common/device-token',
    tag: TAG,
    summary: 'A6 Save the FCM device token of this app install',
    description:
      'Any app user, from a mobile-app session only (a web session: 403 FORBIDDEN "Device tokens can be saved only from the mobile apps."). deviceId from the body or X-Device-Id (422 body.deviceId when neither). One token per (app, deviceId); the same fcmToken on another install moves here.',
    auth: 'bearer',
    body: deviceTokenSchema,
    response: 'DeviceTokenSaved',
  },
  // ── F1.1–F1.3 ────────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmer/registration/officers',
    tag: TAG,
    summary: 'F1.1 Officers for the District (registration form)',
    description: `${FARMER_USER} ACTIVE Officers whose associated Districts cover the District (officers without areas are not listed), by name; search on first / last name. officialContact only when setting farmer.showOfficerContact is on. districtId not a live, active District: 422 query.districtId "Choose a District from the list".`,
    auth: 'bearer',
    query: officersQuery,
    response: 'RegistrationOfficer[]',
  },
  {
    method: 'get',
    path: '/farmer/registration/distributors',
    tag: TAG,
    summary: 'F1.2 Distributors for the Taluka / Village (registration form)',
    description: `${FARMER_USER} ACTIVE, approved Distributors at a tier that may have farmers whose areas cover the Taluka (or the chosen Village); search on owner / business name. Unknown talukaId: 422 query.talukaId; a villageId not in the Taluka: 422 query.villageId.`,
    auth: 'bearer',
    query: distributorsQuery,
    response: 'RegistrationDistributor[]',
  },
  {
    method: 'post',
    path: '/farmer/register',
    tag: TAG,
    summary: 'F1.3 Complete the farmer registration',
    description: `${FARMER_USER} Optional \`Idempotency-Key\` (1–64; registration is naturally idempotent). Creates the farmer (code FRM-000123, source APP, ACTIVE, consent recorded; farmerName: first word = first name, the rest = last name, as F2.2) on the mobile the user logged in with. Already registered: the existing farmer is returned (201). 422 "Please correct the highlighted fields." with field details: name 3–60 letters; age ≥ setting farmer.minAge; State → District → Taluka → Village chain; the village is compulsory: neither villageId nor otherVillageName → body.villageId "Select your village or enter its name"; "Other" village (otherVillageName, not both with villageId; a listed name: "This village is in the list. Please select it."), stored on a hidden per-Taluka placeholder village until an admin resolves it; farm pin inside India; officerId / distributorId must be one of F1.1 / F1.2 (null only when that list is empty); consentAccepted true. The number taken by another account meanwhile: 409. No login mobile on record: 403 "Please log in again with your mobile number.". The current tokens stay valid. After the commit, NEW_FARMER_ADMIN goes to the Admin Panel inbox (Super Admins and admins who can list and open farmers; masked mobile, village, District; deep link FARMER { farmerId }); a failure there never fails the registration.`,
    auth: 'bearer',
    body: registerSchema,
    status: 201,
    response: 'FarmerRegistered',
    example: {
      farmerName: 'Ramesh Patil',
      dateOfBirth: '1985-06-15',
      isWhatsappNumber: true,
      photoFileKey: null,
      countryId: 'IN',
      stateId: '6f1c2d3e-0000-4000-8000-000000000011',
      districtId: '6f1c2d3e-0000-4000-8000-000000000012',
      talukaId: '6f1c2d3e-0000-4000-8000-000000000013',
      villageId: '6f1c2d3e-0000-4000-8000-000000000014',
      otherVillageName: null,
      addressLandmark: 'Near the temple',
      farmLocation: { latitude: 18.52043, longitude: 73.856743, address: 'Gat No. 12, Shirur' },
      officerId: '6f1c2d3e-0000-4000-8000-000000000015',
      distributorId: '6f1c2d3e-0000-4000-8000-000000000016',
      consentAccepted: true,
    },
  },
  // ── F2.8 / F2.9 ──────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/farmer/profile/mobile/request-otp',
    tag: TAG,
    summary: 'F2.8 Change mobile: send an OTP to the new number',
    description: `${OWN_FARMER} ${SELF_MOBILE_CHANGE} The same number: 422 body.newMobile "This is your current mobile number.". A number of another account: 409 "This number is already registered with another account."; a farmer who is also a Distributor: 409 "Your number is also used for your Distributor account. Please contact SCT Admin to change it."; a new number whose login would use a user holding another role, or a farmer-app user that holds a role besides FARMER: 409 MOBILE_IN_USE "This mobile number is registered with another SCT account. Please use a different number or contact support.". A repeat within otp.resendWaitSeconds returns the same request (this is also the resend). ${OTP_RULES}`,
    auth: 'bearer',
    body: mobileChangeRequestSchema,
    response: 'AppOtpSent',
  },
  {
    method: 'post',
    path: '/farmer/profile/mobile/verify',
    tag: TAG,
    summary: 'F2.9 Change mobile: verify the OTP',
    description: `${OWN_FARMER} ${SELF_MOBILE_CHANGE} Moves the account to the new number and records WhatsApp. Every other session of the user ends (their refresh answers 401 SESSION_REVOKED "Your mobile number was changed. Please log in again.") and their device tokens are removed; this session continues. The F2.8 number checks run again: 409 CONFLICT "This number is already registered with another account." / 409 MOBILE_IN_USE. ${VERIFY_ERRORS}`,
    auth: 'bearer',
    body: mobileChangeVerifySchema,
    response: 'MobileChanged',
  },
  // ── F2.19 / F2.20 ────────────────────────────────────────────────────────
  {
    method: 'post',
    path: '/farmer/account/delete/request-otp',
    tag: TAG,
    summary: 'F2.19 Delete account: send an OTP to the registered number',
    description: `${OWN_FARMER} ${DELETION} A repeat within otp.resendWaitSeconds returns the same request. ${OTP_RULES}`,
    auth: 'bearer',
    response: 'AppOtpSent',
  },
  {
    method: 'delete',
    path: '/farmer/account',
    tag: TAG,
    summary: 'F2.20 Delete account (OTP confirmed)',
    description: `${OWN_FARMER} ${DELETION} JSON body on DELETE. The farmer profile is deleted at once (sessions and device tokens of the farmer app end, Scheduled visits are cancelled) and its personal data is anonymised after setting farmer.deletionGraceDays (30). A later login with the number starts a new registration. ${VERIFY_ERRORS}`,
    auth: 'bearer',
    body: deleteAccountSchema,
    response: 'AccountDeletionSubmitted',
  },
];

export function appAuthSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const int = { type: 'integer' };
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  return {
    AppOtpSent: obj(
      {
        otpRequestId: uuid,
        otpLength: { ...int, description: 'otp.length' },
        expiresInSec: { ...int, description: 'Seconds until this OTP expires' },
        resendAfterSec: { ...int, description: 'Seconds before a resend is allowed' },
        devOtp: { ...str, description: 'Only with OTP_DEV_ECHO=true outside production' },
      },
      ['otpRequestId', 'otpLength', 'expiresInSec', 'resendAfterSec'],
    ),
    AppSession: obj({
      accessToken: str,
      accessTokenExpiresInSec: int,
      refreshToken: { ...str, description: 'Opaque; store securely. Sliding 90-day lifetime.' },
      tokenType: { const: 'Bearer' },
      user: obj({
        id: uuid,
        appType: { type: 'string', enum: ['farmer', 'distributor', 'officer'] },
        name: {
          ...nstr,
          description: 'Farmer: null until the farmer registers. Distributor: the owner / contact person name. Officer: the officer name',
        },
        language: { type: ['string', 'null'], enum: ['mr', 'hi', 'en', null] },
      }),
      nextScreen: {
        type: 'string',
        enum: ['REGISTRATION_FORM', 'DASHBOARD', 'BUSINESS_PROFILE_FORM', 'PROFILE_UNDER_VERIFICATION', 'PROFILE_REJECTED'],
        description:
          'Officer: always DASHBOARD. Farmer: REGISTRATION_FORM / DASHBOARD. Distributor by profileStatus: NOT_STARTED / DRAFT → BUSINESS_PROFILE_FORM, PENDING_VERIFICATION → PROFILE_UNDER_VERIFICATION, REJECTED → PROFILE_REJECTED, APPROVED → DASHBOARD',
      },
      profileStatus: {
        type: ['string', 'null'],
        enum: ['NOT_STARTED', 'DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'REJECTED', null],
        description: 'Distributor app only (Profile Verification Status); null for the other apps',
      },
      rejectionRemarks: { ...nstr, description: 'Distributor app only: the rejection remarks when profileStatus is REJECTED' },
    }),
    DeviceTokenSaved: obj({ registered: { const: true } }),
    RegistrationOfficer: obj({
      id: uuid,
      name: str,
      officialContact: { ...nstr, description: '+91XXXXXXXXXX when setting farmer.showOfficerContact is on, else null' },
    }),
    RegistrationDistributor: obj({
      id: uuid,
      name: { ...str, description: 'Owner name' },
      firmName: { ...str, description: 'Business name' },
      town: { ...nstr, description: "The distributor's business village" },
    }),
    FarmerRegistered: obj({
      farmerId: uuid,
      farmerCode: { ...str, description: 'FRM-000123' },
      assignmentStatus: { type: 'string', enum: ['ASSIGNED', 'UNASSIGNED'] },
      nextScreen: { const: 'DASHBOARD' },
    }),
    MobileChanged: obj({ mobileMasked: { ...str, description: '98XXXXXX10' }, isWhatsappNumber: { type: 'boolean' } }),
    AccountDeletionSubmitted: obj({ status: { const: 'SUBMITTED' } }),
  };
}
