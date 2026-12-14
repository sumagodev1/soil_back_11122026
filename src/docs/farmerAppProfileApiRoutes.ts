import type { RouteDoc } from './apiRoutes';
import {
  changeDistributorSchema,
  changeOfficerSchema,
  docsListQuery,
  farmerProfileUpdateSchema,
  farmLocationSchema,
  farmPhotosSchema,
  languageSchema,
  myVideosQuery,
  notificationPrefsSchema,
  photoSchema,
  productBillSchema,
  soilReportSchema,
} from '../modules/farmer-app/profile.validator';

/**
 * Farmer App API docs: group "profile" (F2.1–F2.7, F2.10–F2.18).
 * Spread into sctApiRoutes.ts; component schemas from farmerProfileSchemas() are spread into openapi.ts components (after every
 * other group, so a key defined here may also replace an existing component when the contract says so).
 */
const TAG = 'Farmer App';
const FARMER_APP =
  'Farmer app: the user must hold the FARMER role and be linked to a live, ACTIVE farmer profile with login on (403 otherwise).';
const FILES =
  'fileKeys come from C14 POST /common/uploads/presign of the caller; each bad key gives 422 `body.fileKeys.<i>` ("This file was not found among your uploads." / "This file has not finished uploading." / "This file is already used." / "This file was uploaded for another purpose.").';
const LINKS =
  'farmId / plantationId (optional) must be your own live farm / plantation (422 "Choose one of your farms." / "Choose one of your plantations." / "This plantation is not on the selected farm."); a plantation alone also stores its farm.';
const HIDE =
  'Hides it from your lists only (files are kept; the Super Admin still sees it). 404 when it is not yours, already deleted or unknown.';

export const farmerProfileApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/farmer/profile',
    tag: TAG,
    summary: 'My profile (F2.1)',
    description: `${FARMER_APP} Masked mobile, location chain (village null + otherVillageName for an "Other" village), farm pin, Officer (officialContact only when Settings farmer.showOfficerContact is on), Distributor, education counts, assignmentStatus. Never private notes, ranking or complaint data.`,
    auth: 'bearer',
    response: 'FarmerAppProfile',
    operationId: 'farmerAppGetProfile',
  },
  {
    method: 'put',
    path: '/farmer/profile',
    tag: TAG,
    summary: 'Edit my profile (F2.2)',
    description: `${FARMER_APP} Full form (no photo / farm pin: use F2.3 / F2.4). farmerName: first word = first name, the rest = last name (same split as F1.3). Location chain checked (422 "Choose a State / District / Taluka / Village from the list."); exactly one of villageId / otherVillageName. A District change requires officerId (422 body.officerId "Please select an Officer for your District."), a Taluka change requires distributorId (422 body.distributorId "Please select a Distributor for your Taluka."); null only when none is eligible. A Village-only change keeps both. Officer / Distributor changes: history (source FARMER_APP), the Scheduled visit is cancelled on a Distributor change (cancelledVisitId), new assignees and admins are notified. Age ≥ Settings farmer.minAge. 409 when the profile changed meanwhile.`,
    auth: 'bearer',
    body: farmerProfileUpdateSchema,
    response: 'FarmerAppProfileUpdated',
    example: {
      farmerName: 'Ramesh Shinde',
      dateOfBirth: '1985-06-14',
      isWhatsappNumber: true,
      countryId: 'IN',
      stateId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a01',
      districtId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a02',
      talukaId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a03',
      villageId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a04',
      otherVillageName: null,
      addressLandmark: 'Behind gram panchayat office',
      officerId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a05',
      distributorId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a06',
    },
    operationId: 'farmerAppUpdateProfile',
  },
  {
    method: 'put',
    path: '/farmer/profile/photo',
    tag: TAG,
    summary: 'Replace my photo (F2.3)',
    description: `${FARMER_APP} photoFileKey from C14 purpose FARMER_PHOTO (JPG / PNG ≤ uploads.photoMaxMb); bad key → 422 body.photoFileKey. Every replacement is recorded in the activity history.`,
    auth: 'bearer',
    body: photoSchema,
    response: 'FarmerAppPhoto',
    example: { photoFileKey: 'uploads/fp/2026/12/c91e.jpg' },
    operationId: 'farmerAppUpdatePhoto',
  },
  {
    method: 'put',
    path: '/farmer/profile/farm-location',
    tag: TAG,
    summary: 'Set my farm location (F2.4)',
    description: `${FARMER_APP} The pin must be inside India (lat 6.5–37.5, lng 68–97.5), else 422 body.latitude "Please select the farm location on the map."; rounded to 6 decimals. address null (the app could not fetch it): the server reverse-geocodes the pin best-effort (C13); on failure / timeout it stays null and the save still succeeds.`,
    auth: 'bearer',
    body: farmLocationSchema,
    response: 'FarmerAppFarmLocation',
    example: { latitude: 18.5312, longitude: 73.86011, address: 'Wagholi, Haveli, Pune, Maharashtra 412207' },
    operationId: 'farmerAppUpdateFarmLocation',
  },
  {
    method: 'put',
    path: '/farmer/profile/officer',
    tag: TAG,
    summary: 'Change my Officer (F2.5)',
    description: `${FARMER_APP} The Officer must be ACTIVE, have Associated Districts and cover my village (422 body.officerId "Please select an Officer for your District."); the same Officer → 409. Access moves at once; history row (source FARMER_APP); the new Officer and the admins are notified.`,
    auth: 'bearer',
    body: changeOfficerSchema,
    response: 'FarmerAppOfficerChanged',
    example: { officerId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a05' },
    operationId: 'farmerAppChangeOfficer',
  },
  {
    method: 'put',
    path: '/farmer/profile/distributor',
    tag: TAG,
    summary: 'Change my Distributor (F2.6)',
    description: `${FARMER_APP} The Distributor must be ACTIVE, Verified (APPROVED), at a tier that may add farmers and cover my village (422 body.distributorId "Please select a Distributor for your Taluka."); the same Distributor → 409. A Scheduled visit is cancelled (cancelledVisitId); past visits are kept.`,
    auth: 'bearer',
    body: changeDistributorSchema,
    response: 'FarmerAppDistributorChanged',
    example: { distributorId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a06' },
    operationId: 'farmerAppChangeDistributor',
  },
  {
    method: 'put',
    path: '/farmer/profile/language',
    tag: TAG,
    summary: 'Change my app language (F2.7)',
    description: `${FARMER_APP} mr, hi or en (422 "Choose Marathi, Hindi or English."). No logout.`,
    auth: 'bearer',
    body: languageSchema,
    response: 'FarmerAppLanguage',
    example: { language: 'hi' },
    operationId: 'farmerAppChangeLanguage',
  },
  {
    method: 'get',
    path: '/farmer/profile/notification-preferences',
    tag: TAG,
    summary: 'My notification preferences (F2.10)',
    description: `${FARMER_APP} ANNOUNCEMENTS (optional, default on), ACTIVITY_REMINDERS and EDUCATION_REMINDERS (locked, always on).`,
    auth: 'bearer',
    response: 'FarmerAppNotificationPrefs',
    operationId: 'farmerAppGetNotificationPrefs',
  },
  {
    method: 'put',
    path: '/farmer/profile/notification-preferences',
    tag: TAG,
    summary: 'Save my notification preferences (F2.10)',
    description: `${FARMER_APP} Unknown key → 422 "Unknown notification preference."; locked key → 422 "This notification cannot be turned off."; duplicate → 422. ANNOUNCEMENTS off: admin messages are still stored in the notification centre but not pushed. Returns the full list.`,
    auth: 'bearer',
    body: notificationPrefsSchema,
    response: 'FarmerAppNotificationPrefs',
    example: { preferences: [{ key: 'ANNOUNCEMENTS', enabled: false }] },
    operationId: 'farmerAppUpdateNotificationPrefs',
  },
  {
    method: 'get',
    path: '/farmer/my-videos',
    tag: TAG,
    summary: 'Videos added for me (F2.11)',
    description: `${FARMER_APP} Newest first; empty list when none.`,
    auth: 'bearer',
    query: myVideosQuery,
    response: 'FarmerAppMyVideo[]',
    operationId: 'farmerAppMyVideos',
  },
  {
    method: 'get',
    path: '/farmer/soil-reports',
    tag: TAG,
    summary: 'My soil testing reports (F2.12)',
    description: `${FARMER_APP} One item per upload (id = upload id), newest first; includes reports the admins uploaded for me. File urls are short-lived.`,
    auth: 'bearer',
    query: docsListQuery,
    response: 'FarmerAppSoilReport[]',
    operationId: 'farmerAppListSoilReports',
  },
  {
    method: 'post',
    path: '/farmer/soil-reports',
    tag: TAG,
    summary: 'Upload a soil testing report (F2.12)',
    description: `${FARMER_APP} 1–5 files of purpose SOIL_REPORT (JPG / PNG / PDF). ${FILES} reportDate not in the future. ${LINKS} The upload date is the server's IST date.`,
    auth: 'bearer',
    body: soilReportSchema,
    status: 201,
    response: 'FarmerAppDocumentCreated',
    example: {
      fileKeys: ['uploads/sr/2026/12/a1.pdf'],
      reportDate: '2026-12-01',
      labName: 'Krishi Lab Pune',
      farmId: null,
      plantationId: null,
    },
    operationId: 'farmerAppAddSoilReport',
  },
  {
    method: 'delete',
    path: '/farmer/soil-reports/{id}',
    tag: TAG,
    summary: 'Delete a soil report from my list (F2.13)',
    description: `${FARMER_APP} id = the upload id; all its files. ${HIDE}`,
    auth: 'bearer',
    response: 'FarmerAppDeleted',
    operationId: 'farmerAppDeleteSoilReport',
  },
  {
    method: 'get',
    path: '/farmer/product-bills',
    tag: TAG,
    summary: 'My purchased product bills (F2.14)',
    description: `${FARMER_APP} One item per upload, newest first; includes bills the admins uploaded for me.`,
    auth: 'bearer',
    query: docsListQuery,
    response: 'FarmerAppProductBill[]',
    operationId: 'farmerAppListProductBills',
  },
  {
    method: 'post',
    path: '/farmer/product-bills',
    tag: TAG,
    summary: 'Upload a product bill (F2.14)',
    description: `${FARMER_APP} 1–10 photos of purpose PRODUCT_BILL. ${FILES} productIds: up to 20 active products (422 "Choose products from the list."). purchaseDate not in the future.`,
    auth: 'bearer',
    body: productBillSchema,
    status: 201,
    response: 'FarmerAppDocumentCreated',
    example: { fileKeys: ['uploads/pb/2026/12/b1.jpg'], productIds: [], purchaseDate: '2026-12-05' },
    operationId: 'farmerAppAddProductBill',
  },
  {
    method: 'delete',
    path: '/farmer/product-bills/{id}',
    tag: TAG,
    summary: 'Delete a product bill from my list (F2.15)',
    description: `${FARMER_APP} id = the upload id; all its photos. ${HIDE}`,
    auth: 'bearer',
    response: 'FarmerAppDeleted',
    operationId: 'farmerAppDeleteProductBill',
  },
  {
    method: 'get',
    path: '/farmer/farm-photos',
    tag: TAG,
    summary: 'My farm & crop photos by upload date (F2.16)',
    description: `${FARMER_APP} Groups by upload date (newest first), photos newest first within a day. Not paged (newest 2000 photos).`,
    auth: 'bearer',
    response: 'FarmerAppFarmPhotoGroup[]!',
    operationId: 'farmerAppListFarmPhotos',
  },
  {
    method: 'post',
    path: '/farmer/farm-photos',
    tag: TAG,
    summary: 'Upload farm & crop photos (F2.17)',
    description: `${FARMER_APP} 1–10 photos of purpose FARM_PHOTO. ${FILES} ${LINKS}`,
    auth: 'bearer',
    body: farmPhotosSchema,
    status: 201,
    response: 'FarmerAppPhotosCreated',
    example: { fileKeys: ['uploads/fm/2026/12/c1.jpg', 'uploads/fm/2026/12/c2.jpg'], farmId: null, plantationId: null },
    operationId: 'farmerAppAddFarmPhotos',
  },
  {
    method: 'delete',
    path: '/farmer/farm-photos/{id}',
    tag: TAG,
    summary: 'Delete one farm photo from my list (F2.18)',
    description: `${FARMER_APP} id = the photo id. ${HIDE}`,
    auth: 'bearer',
    response: 'FarmerAppDeleted',
    operationId: 'farmerAppDeleteFarmPhoto',
  },
];

// ── Component schemas (plain JSON schema; no import from openapi.ts) ────────
type Json = Record<string, unknown>;
const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const uuid = { type: 'string', format: 'uuid' };
const nuuid = { type: ['string', 'null'], format: 'uuid' };
const date = { type: 'string', format: 'date' };
const ndate = { type: ['string', 'null'], format: 'date' };
const time = { type: 'string', format: 'date-time' };
const int = { type: 'integer' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const obj = (properties: Json, required = Object.keys(properties)): Json => ({ type: 'object', properties, required });
const nobj = (properties: Json): Json => ({ type: ['object', 'null'], properties, required: Object.keys(properties) });
const arr = (items: Json) => ({ type: 'array', items });
const named = obj({ id: uuid, name: str });
const nnamed = nobj({ id: uuid, name: str });
const officer = { id: uuid, name: str, officialContact: nstr };
const farmLocation = { latitude: num, longitude: num, address: nstr };

export function farmerProfileSchemas(): Record<string, Record<string, unknown>> {
  return {
    FarmerAppProfile: obj({
      farmerId: uuid,
      farmerCode: str,
      farmerName: str,
      dateOfBirth: ndate,
      mobileMasked: str,
      isWhatsappNumber: { type: ['boolean', 'null'] },
      photoUrl: nstr,
      language: { type: ['string', 'null'], enum: ['mr', 'hi', 'en', null] },
      country: obj({ id: { type: 'string', const: 'IN' }, name: str }),
      state: nnamed,
      district: nnamed,
      taluka: nnamed,
      village: nnamed,
      otherVillageName: nstr,
      addressLandmark: nstr,
      farmLocation: nobj(farmLocation),
      officer: nobj(officer),
      distributor: nobj({ id: uuid, name: str, firmName: str, phone: str, address: nstr }),
      education: obj({ videosCompleted: int, videosPending: int, articlesRead: int, articlesPending: int }),
      assignmentStatus: { type: 'string', enum: ['ASSIGNED', 'UNASSIGNED'] },
      registeredAt: time,
    }),
    FarmerAppProfileUpdated: obj({ farmerId: uuid, officerChanged: bool, distributorChanged: bool, cancelledVisitId: nuuid }),
    FarmerAppPhoto: obj({ photoUrl: str }),
    FarmerAppFarmLocation: obj({ farmLocation: obj(farmLocation) }),
    FarmerAppOfficerChanged: obj({ officer: obj(officer) }),
    FarmerAppDistributorChanged: obj({ distributor: obj({ id: uuid, name: str, firmName: str }), cancelledVisitId: nuuid }),
    FarmerAppLanguage: obj({ language: { type: 'string', enum: ['mr', 'hi', 'en'] } }),
    FarmerAppNotificationPrefs: obj({
      preferences: arr(
        obj({ key: { type: 'string', enum: ['ANNOUNCEMENTS', 'ACTIVITY_REMINDERS', 'EDUCATION_REMINDERS'] }, enabled: bool, locked: bool }),
      ),
    }),
    FarmerAppMyVideo: obj({ id: uuid, title: str, youtubeUrl: str, thumbnailUrl: str, addedAt: time }),
    FarmerAppSoilReport: obj({
      id: uuid,
      files: arr(obj({ fileKey: str, url: str, mimeType: str })),
      reportDate: ndate,
      labName: nstr,
      farm: nnamed,
      plantation: nnamed,
      uploadDate: date,
    }),
    FarmerAppProductBill: obj({
      id: uuid,
      photos: arr(obj({ fileKey: str, url: str })),
      products: arr(named),
      purchaseDate: ndate,
      uploadDate: date,
    }),
    FarmerAppFarmPhotoGroup: obj({
      uploadDate: date,
      photos: arr(obj({ id: uuid, fileKey: str, url: str, farmId: nuuid, plantationId: nuuid })),
    }),
    FarmerAppDocumentCreated: obj({ id: uuid, uploadDate: date }),
    FarmerAppPhotosCreated: obj({ uploadDate: date, count: int }),
    FarmerAppDeleted: obj({ id: uuid }),
  };
}
