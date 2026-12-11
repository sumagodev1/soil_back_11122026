/**
 * Upload purposes (Development Plan §13.1.5). Each purpose says which file types it takes, how large a file
 * may be (a fixed size or a setting), and who may upload for it: users with one of the app roles, or with
 * one of the permissions. Super Admin may upload for any purpose.
 */
export type FileKind = 'jpg' | 'png' | 'pdf' | 'doc' | 'docx' | 'xls' | 'xlsx' | 'aac' | 'm4a' | 'mp4' | 'csv';

export const MIME: Record<FileKind, string[]> = {
  jpg: ['image/jpeg', 'image/jpg'],
  png: ['image/png'],
  pdf: ['application/pdf'],
  doc: ['application/msword'],
  docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xls: ['application/vnd.ms-excel'],
  xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  aac: ['audio/aac', 'audio/x-aac'],
  m4a: ['audio/mp4', 'audio/x-m4a', 'audio/m4a'],
  mp4: ['video/mp4'],
  /** Step 20: report downloads (server-generated only). */
  csv: ['text/csv'],
};

export interface Purpose {
  code: string;
  label: string;
  kinds: FileKind[];
  /** Fixed limit in MB, or the setting that holds it. */
  maxMb: number | { setting: string };
  roles?: string[];
  permissions?: string[];
  /** Folder under uploads/. */
  folder: string;
  /**
   * One message for a wrong file type or size (instead of the generic ones); `{mb}` becomes the size limit.
   * Step 18a: TASK_ATTACHMENT.
   */
  refusal?: string;
  /** Files the server creates itself (step 20 report exports): presign refuses the purpose. */
  serverOnly?: boolean;
}

const IMG: FileKind[] = ['jpg', 'png'];
const DOCS: FileKind[] = ['pdf', 'jpg', 'png', 'doc', 'docx', 'xls', 'xlsx'];
const PHOTO = { setting: 'uploads.photoMaxMb' };
const DOC = { setting: 'uploads.documentMaxMb' };
const FARMER = ['FARMER'];
const DIST = ['DISTRIBUTOR'];
const OFFICER = ['OFFICER'];

export const PURPOSES: Purpose[] = [
  // Admin Panel
  {
    code: 'NOTIFICATION_ATTACHMENT',
    label: 'Notification attachment',
    kinds: DOCS,
    maxMb: { setting: 'notifications.farmerAttachmentMaxMb' },
    permissions: ['notifications:create'],
    folder: 'na',
  },
  {
    code: 'NOTIFICATION_IMAGE',
    label: 'Notification image',
    kinds: IMG,
    maxMb: PHOTO,
    permissions: ['notifications:create'],
    folder: 'ni',
  },
  {
    code: 'CONTENT_VIDEO',
    label: 'Content video',
    kinds: ['mp4'],
    maxMb: { setting: 'uploads.videoMaxMb' },
    permissions: [
      'edu_farmer:create',
      'edu_farmer:edit',
      'edu_distributor:create',
      'edu_distributor:edit',
      'knowledge:create',
      'knowledge:edit',
      'technology:create',
      'technology:edit',
      'crop_guidance:create',
      'crop_guidance:edit',
    ],
    folder: 'cv',
  },
  {
    code: 'CONTENT_THUMBNAIL',
    label: 'Content thumbnail / cover',
    kinds: IMG,
    maxMb: 2,
    permissions: [
      'edu_farmer:create',
      'edu_farmer:edit',
      'edu_distributor:create',
      'edu_distributor:edit',
      'knowledge:create',
      'knowledge:edit',
      'technology:create',
      'technology:edit',
      'crop_guidance:create',
      'crop_guidance:edit',
    ],
    folder: 'ct',
  },
  {
    code: 'CONTENT_IMAGE',
    label: 'Content image',
    kinds: IMG,
    maxMb: 5,
    permissions: [
      'edu_farmer:create',
      'edu_farmer:edit',
      'edu_distributor:create',
      'edu_distributor:edit',
      'knowledge:create',
      'knowledge:edit',
      'technology:create',
      'technology:edit',
      'crop_guidance:create',
      'crop_guidance:edit',
    ],
    folder: 'cm',
  },
  { code: 'BANNER_IMAGE', label: 'Banner image', kinds: IMG, maxMb: 5, permissions: ['banners:create', 'banners:edit'], folder: 'bn' },
  { code: 'CROP_IMAGE', label: 'Crop image', kinds: IMG, maxMb: 5, permissions: ['crops:create', 'crops:edit'], folder: 'ci' },
  {
    code: 'SCHEDULE_ATTACHMENT',
    label: 'Schedule activity reference',
    kinds: ['pdf', 'jpg', 'png'],
    maxMb: 10,
    permissions: [],
    folder: 'sa',
  },
  { code: 'PRODUCT_IMAGE', label: 'Product image', kinds: IMG, maxMb: 5, permissions: ['products:create', 'products:edit'], folder: 'pi' },
  {
    code: 'PRODUCT_LEAFLET',
    label: 'Product leaflet',
    kinds: ['pdf'],
    maxMb: 10,
    permissions: ['products:create', 'products:edit'],
    folder: 'pl',
  },
  {
    code: 'OFFICER_PHOTO',
    label: 'Officer photo',
    kinds: IMG,
    maxMb: PHOTO,
    permissions: ['officers:create', 'officers:edit'],
    folder: 'op',
  },
  // Farmer App
  { code: 'FARMER_PHOTO', label: 'Farmer photo', kinds: IMG, maxMb: PHOTO, roles: FARMER, permissions: ['farmers:edit'], folder: 'fp' },
  { code: 'PLANTATION_PHOTO', label: 'Plantation photo', kinds: IMG, maxMb: 1, roles: FARMER, folder: 'pp' },
  { code: 'ACTIVITY_PROOF_PHOTO', label: 'Activity proof photo', kinds: IMG, maxMb: 1, roles: FARMER, folder: 'ap' },
  {
    code: 'SOIL_REPORT',
    label: 'Soil testing report',
    kinds: ['jpg', 'png', 'pdf'],
    maxMb: DOC,
    roles: FARMER,
    permissions: ['farmers:edit'],
    folder: 'sr',
  },
  // Admins upload these to the farmer record too (Farm Location & Documents tab, step 13).
  { code: 'PRODUCT_BILL', label: 'Product bill', kinds: IMG, maxMb: PHOTO, roles: FARMER, permissions: ['farmers:edit'], folder: 'pb' },
  { code: 'FARM_PHOTO', label: 'Farm photo', kinds: IMG, maxMb: PHOTO, roles: FARMER, permissions: ['farmers:edit'], folder: 'fm' },
  { code: 'TICKET_PHOTO', label: 'Ticket photo', kinds: IMG, maxMb: PHOTO, roles: FARMER, folder: 'tp' },
  { code: 'TICKET_VOICE', label: 'Ticket voice note', kinds: ['aac', 'm4a'], maxMb: 5, roles: FARMER, folder: 'tv' },
  { code: 'VISIT_DONE_PHOTO', label: 'Visit done photo', kinds: IMG, maxMb: PHOTO, roles: FARMER, folder: 'vd' },
  { code: 'CROP_RESULT_PHOTO', label: 'Crop result photo', kinds: IMG, maxMb: PHOTO, roles: FARMER, folder: 'cr' },
  // Distributor App
  {
    code: 'DIST_SELF_PHOTO',
    label: 'Distributor photo',
    kinds: IMG,
    maxMb: PHOTO,
    roles: DIST,
    permissions: ['distributors:edit'],
    folder: 'ds',
  },
  { code: 'DIST_SHOP_PHOTO', label: 'Shop photo', kinds: IMG, maxMb: PHOTO, roles: DIST, permissions: ['distributors:edit'], folder: 'dh' },
  {
    code: 'DIST_OFFICE_PHOTO',
    label: 'Office photo',
    kinds: IMG,
    maxMb: PHOTO,
    roles: DIST,
    permissions: ['distributors:edit'],
    folder: 'do',
  },
  {
    code: 'DIST_LICENSE_DOC',
    label: 'License document',
    kinds: ['pdf', 'jpg', 'png'],
    maxMb: { setting: 'uploads.licenseDocMaxMb' },
    roles: DIST,
    permissions: ['distributors:edit'],
    folder: 'dl',
  },
  // Admins attach one to a reply (Distributor Queries, step 15).
  {
    code: 'QUERY_ATTACHMENT',
    label: 'Query attachment',
    kinds: ['jpg', 'png', 'pdf'],
    maxMb: PHOTO,
    roles: DIST,
    permissions: ['distributor_queries:create'],
    folder: 'qa',
  },
  // Distributor & Officer Apps
  {
    code: 'FARM_VISIT_PHOTO',
    label: 'Farm visit photo (live camera)',
    kinds: IMG,
    maxMb: PHOTO,
    roles: [...DIST, ...OFFICER],
    folder: 'fv',
  },
  {
    code: 'TASK_REPORT_PHOTO',
    label: 'Task report photo (live camera)',
    kinds: IMG,
    maxMb: PHOTO,
    roles: [...DIST, ...OFFICER],
    folder: 'tr',
  },
  // Officer tasks (step 18a): attachments added by an admin (create / edit) or by the Officer in the app.
  {
    code: 'TASK_ATTACHMENT',
    label: 'Task attachment',
    kinds: DOCS,
    maxMb: DOC,
    roles: OFFICER,
    permissions: ['officer_tasks:create', 'officer_tasks:edit'],
    folder: 'ta',
    refusal: 'Only PDF, JPG, PNG, Word or Excel files up to {mb} MB are allowed.',
  },
  // Officer App
  { code: 'TASK_COMPLETION_DOC', label: 'Task completion document', kinds: DOCS, maxMb: DOC, roles: OFFICER, folder: 'tc' },
  {
    code: 'WEEKLY_REPORT_DOC',
    label: 'Weekly report',
    kinds: ['pdf', 'xls', 'xlsx', 'doc', 'docx'],
    maxMb: DOC,
    roles: OFFICER,
    folder: 'wr',
  },
  // Step 20: report downloads, written by the report engine (never uploaded).
  {
    code: 'REPORT_EXPORT',
    label: 'Report export',
    kinds: ['xlsx', 'csv'],
    maxMb: 200,
    permissions: [],
    folder: 'rp',
    serverOnly: true,
  },
];

export const PURPOSE_BY_CODE = new Map(PURPOSES.map((p) => [p.code, p]));
export const PURPOSE_CODES = PURPOSES.map((p) => p.code) as [string, ...string[]];

/** File kind from the extension, when the declared MIME type matches it. */
export function kindOf(fileName: string, mimeType: string): FileKind | null {
  const ext = fileName.toLowerCase().split('.').pop() === 'jpeg' ? 'jpg' : (fileName.toLowerCase().split('.').pop() as FileKind);
  return ext in MIME && MIME[ext].includes(mimeType.toLowerCase()) ? ext : null;
}

/** The bytes must look like the declared kind (magic numbers), so a renamed file is refused. */
export function bytesMatch(kind: FileKind, b: Buffer): boolean {
  const starts = (...sig: number[]) => sig.every((v, i) => b[i] === v);
  switch (kind) {
    case 'jpg':
      return starts(0xff, 0xd8, 0xff);
    case 'png':
      return starts(0x89, 0x50, 0x4e, 0x47);
    case 'pdf':
      return starts(0x25, 0x50, 0x44, 0x46);
    case 'docx':
    case 'xlsx':
      return starts(0x50, 0x4b, 0x03, 0x04);
    case 'doc':
    case 'xls':
      return starts(0xd0, 0xcf, 0x11, 0xe0);
    case 'aac':
      return starts(0xff) && (b[1]! & 0xf0) === 0xf0;
    case 'm4a':
    case 'mp4':
      return b.subarray(4, 8).toString('latin1') === 'ftyp';
    case 'csv':
      // Text has no magic number; only server-generated (REPORT_EXPORT), never uploaded.
      return true;
  }
}
