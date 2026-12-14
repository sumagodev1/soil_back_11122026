import {
  checkMobileSchema,
  createChangeRequestSchema,
  directEditSchema,
  ownChangeRequestsQuery,
  submitSchema,
} from '../modules/distributor-app/distributor-app.validator';
import {
  approveSchema,
  changeApproveSchema,
  changeRejectSchema,
  changeRequestsQuery,
  rejectSchema,
  verificationQueueQuery,
} from '../modules/distributor-verification/distributor-verification.validator';
import { adminCorrectionSchema, businessProfileSchema } from '../modules/distributor-verification/profile.shared';
import type { RouteDoc } from './apiRoutes';

/** Step 12: Distributor business profile, Profile Verification and change requests (Admin Panel §8.3, §11.5; D1.1–D1.7). */
const SENSITIVE =
  'Sensitive fields (after approval only through a change request): businessName, licenseNumber, licenseDocKey, gstin, addressLine, villageId, pinCode, latitude, longitude, mapAddress.';
const FILES =
  'Files: selfPhotoKey DIST_SELF_PHOTO, shopPhotoKey DIST_SHOP_PHOTO, additionalPhotoKeys (≤ 4) DIST_OFFICE_PHOTO, licenseDocKey DIST_LICENSE_DOC; your own uploads are attached to the profile.';
const APP_AUTH =
  'Distributor app: the user must hold the DISTRIBUTOR role and be linked to a live distributor profile (account not suspended / deactivated, login on), otherwise 403.';
const NOT_APPROVED =
  'Approved profiles only: otherwise 403 PROFILE_NOT_APPROVED ("Your profile is not approved yet.", details[0] = { field: "profileStatus", message: <current verification status> }) so the app can route to the Business Profile, Under Verification or Rejected screen.';
const CHANGE_FRESH =
  "Send expectedUpdatedAt (the request's updatedAt) and expectedProfileUpdatedAt (its profileUpdatedAt, the distributor profile's updatedAt): 409 when either changed since you opened the request, e.g. an administrator corrected the profile so `current` no longer matches what you saw.";
const PROFILE_EXAMPLE = {
  ownerName: 'Sunil More',
  dateOfBirth: '1985-04-12',
  familyMobile: '9876500002',
  licenseNumber: 'MH-FERT-2021-1234',
  addressLine: 'Shop 4, Market Yard',
  villageId: '00000000-0000-4000-8000-000000000000',
  pinCode: '413001',
  latitude: 18.5204,
  longitude: 73.8567,
  isSctVedicUser: true,
  fieldOfficerAppointed: true,
  fieldOfficers: [{ name: 'Ramesh Patil', mobile: '9876500003' }],
};

export const distributorProfileApiRoutes: RouteDoc[] = [
  // ── Admin: Profile Verification queue ─────────────────────────────────────
  {
    method: 'get',
    path: '/profile-verifications',
    tag: 'Profile Verification',
    summary: 'Distributor profiles by verification status (Pending Verification by default, newest submission first)',
    description:
      'Search covers code, firm name, owner name and mobile. `hasPendingChangeRequest` flags approved profiles with a pending change request.',
    auth: 'bearer',
    permissions: ['distributors:list'],
    query: verificationQueueQuery,
    response: 'VerificationQueueItem[]',
  },
  {
    method: 'get',
    path: '/profile-verifications/{distributorId}',
    tag: 'Profile Verification',
    summary: 'The full business profile with missing fields and verification history',
    auth: 'bearer',
    permissions: ['distributors:view'],
    response: 'DistributorFullProfile',
  },
  {
    method: 'post',
    path: '/profile-verifications/{distributorId}/approve',
    tag: 'Profile Verification',
    summary: 'Approve a profile pending verification',
    description:
      'Only from Pending Verification (400 otherwise). Notifies the distributor (DISTRIBUTOR_APPROVED). Send expectedUpdatedAt (the updatedAt you saw) to get 409 if the profile changed since.',
    auth: 'bearer',
    permissions: ['distributors:approve'],
    body: approveSchema,
    response: 'DistributorFullProfile',
  },
  {
    method: 'post',
    path: '/profile-verifications/{distributorId}/reject',
    tag: 'Profile Verification',
    summary: 'Reject a profile pending verification, with remarks',
    description:
      'Remarks 5–500 characters are shown to the distributor (DISTRIBUTOR_REJECTED), who may edit and resubmit. expectedUpdatedAt → 409.',
    auth: 'bearer',
    permissions: ['distributors:reject'],
    body: rejectSchema,
    response: 'DistributorFullProfile',
  },

  // ── Admin: change requests ────────────────────────────────────────────────
  {
    method: 'get',
    path: '/profile-change-requests',
    tag: 'Profile Verification',
    summary: 'Change requests of approved profiles (Pending by default, newest first)',
    auth: 'bearer',
    permissions: ['distributors:list'],
    query: changeRequestsQuery,
    response: 'ChangeRequest[]',
  },
  {
    method: 'get',
    path: '/profile-change-requests/{id}',
    tag: 'Profile Verification',
    summary: 'One change request with the requested, previous (at request time) and current (live) values',
    auth: 'bearer',
    permissions: ['distributors:view'],
    response: 'ChangeRequest',
  },
  {
    method: 'post',
    path: '/profile-change-requests/{id}/approve',
    tag: 'Profile Verification',
    summary: 'Approve a change request: the requested values replace the profile values',
    description: `Notifies the distributor (DISTRIBUTOR_CHANGE_APPROVED). ${CHANGE_FRESH}`,
    auth: 'bearer',
    permissions: ['distributors:approve'],
    body: changeApproveSchema,
    response: 'ChangeRequest',
  },
  {
    method: 'post',
    path: '/profile-change-requests/{id}/reject',
    tag: 'Profile Verification',
    summary: 'Reject a change request, with remarks',
    description: `The old values stay. Notifies the distributor (DISTRIBUTOR_CHANGE_REJECTED). ${CHANGE_FRESH}`,
    auth: 'bearer',
    permissions: ['distributors:reject'],
    body: changeRejectSchema,
    response: 'ChangeRequest',
  },
  {
    method: 'put',
    path: '/distributors/{id}/business-profile',
    tag: 'Profile Verification',
    summary: 'Correct any business-profile field directly (sensitive ones included)',
    description: `Does not change the verification status; audited with old / new values. \`offices\` (at most one) / \`fieldOfficers\` replace the whole list when sent. Files you uploaded are attached. ${FILES} expectedUpdatedAt → 409.`,
    auth: 'bearer',
    permissions: ['distributors:edit'],
    body: adminCorrectionSchema,
    response: 'DistributorFullProfile',
    example: { licenseNumber: 'MH-FERT-2021-1234', pinCode: '413001' },
  },

  // ── Distributor app: own business profile ─────────────────────────────────
  {
    method: 'get',
    path: '/distributor/profile',
    tag: 'Distributor App',
    summary: 'My business profile, status, remarks and missing fields (D1.1)',
    description: APP_AUTH,
    auth: 'bearer',
    response: 'DistributorFullProfile',
  },
  {
    method: 'put',
    path: '/distributor/profile/draft',
    tag: 'Distributor App',
    summary: 'Save the profile as a draft; partial data allowed (D1.2)',
    description: `${APP_AUTH} Refused (409) while Pending Verification or once Approved. \`offices\` (at most one) / \`fieldOfficers\` replace the whole list when sent; a field officer mobile used by another distributor is 409. ${FILES}`,
    auth: 'bearer',
    body: businessProfileSchema,
    response: 'DistributorFullProfile',
    example: PROFILE_EXAMPLE,
  },
  {
    method: 'post',
    path: '/distributor/profile/submit',
    tag: 'Distributor App',
    summary: 'Submit the saved profile for verification (D1.3)',
    description: `${APP_AUTH} The stored profile must be complete: 422 lists every missing field (\`details[].field\` = API field name). Required: ownerName, businessName, dateOfBirth, familyMobile, selfPhotoKey, shopPhotoKey, licenseNumber, licenseDocKey, addressLine, villageId, pinCode, latitude, longitude, isSctVedicUser (+ a field officer when fieldOfficerAppointed). No administrator is notified (there is no admin notification channel yet): the profile appears in the Profile Verification queue (newest submission first).`,
    auth: 'bearer',
    body: submitSchema,
    response: 'DistributorFullProfile',
  },
  {
    method: 'post',
    path: '/distributor/profile/field-officers/check-mobile',
    tag: 'Distributor App',
    summary: 'Is this mobile free for a new field officer? (D1.4)',
    description: `${APP_AUTH} A field officer mobile is unique across all distributors and differs from your registered mobile.`,
    auth: 'bearer',
    body: checkMobileSchema,
    response: 'FieldOfficerMobileCheck',
  },
  {
    method: 'put',
    path: '/distributor/profile',
    tag: 'Distributor App',
    summary: 'Edit the approved profile: non-sensitive fields only (D1.5)',
    description: `${APP_AUTH} ${NOT_APPROVED} ${SENSITIVE} Sending one is refused with 422 "Use a change request".`,
    auth: 'bearer',
    body: directEditSchema,
    response: 'DistributorFullProfile',
    example: { email: 'sunil@example.com', isSctVedicUser: true },
  },
  {
    method: 'get',
    path: '/distributor/profile/change-requests',
    tag: 'Distributor App',
    summary: 'My change requests, newest first (D1.7)',
    description: `${APP_AUTH} ${NOT_APPROVED}`,
    auth: 'bearer',
    query: ownChangeRequestsQuery,
    response: 'ChangeRequest[]',
  },
  {
    method: 'post',
    path: '/distributor/profile/change-requests',
    tag: 'Distributor App',
    summary: 'Request a change of sensitive fields of the approved profile (D1.6)',
    description: `${APP_AUTH} ${NOT_APPROVED} ${SENSITIVE} One pending request at a time (409); values equal to the profile are dropped. The current values stay in use until an administrator approves it. A new licenseDocKey (DIST_LICENSE_DOC) is attached to the request.`,
    auth: 'bearer',
    body: createChangeRequestSchema,
    status: 201,
    response: 'ChangeRequest',
    example: { changes: { businessName: 'Green Agro Traders' }, note: 'Firm renamed' },
  },
  {
    method: 'post',
    path: '/distributor/profile/change-requests/{id}/cancel',
    tag: 'Distributor App',
    summary: 'Cancel my pending change request',
    description: `${APP_AUTH} ${NOT_APPROVED}`,
    auth: 'bearer',
    response: 'ChangeRequest',
  },
];
