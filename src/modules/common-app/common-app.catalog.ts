/**
 * Static lists of the Common APIs (Farmer App API §4, C1–C21): countries, app languages, the master slugs of C12,
 * land-unit factors, the app-level notification type / category of each template, legal page types and the FAQ title.
 */

export const APP_KINDS = ['FARMER', 'DISTRIBUTOR', 'OFFICER'] as const;
export type AppKind = (typeof APP_KINDS)[number];

export const LANG_CODES = ['en', 'mr', 'hi'] as const;
export type AppLang = (typeof LANG_CODES)[number];

/** C1: always these three, in this order. */
export const APP_LANGUAGES = [
  { code: 'mr', name: 'मराठी' },
  { code: 'hi', name: 'हिन्दी' },
  { code: 'en', name: 'English' },
] as const;

/** C2: India only in v1 (no country master). */
export const COUNTRIES = [{ id: 'IN', dialCode: '+91', name: { en: 'India', mr: 'भारत', hi: 'भारत' } }] as const;

/** C12: app slug → MasterValue type. `visit-purposes` depends on the app; `knowledge-topics` is special (see the service). */
export const MASTER_SLUGS: Record<string, string> = {
  'product-categories': 'product_category',
  'irrigation-sources': 'irrigation_source',
  'soil-types': 'soil_type',
  seasons: 'season',
  'complaint-types': 'complaint_type',
  'query-types': 'query_type',
  'visit-request-purposes': 'visit_request_purpose',
  'task-priorities': 'task_priority',
  'task-categories': 'task_category',
  'query-categories': 'distributor_query_category',
  'distributor-task-types': 'distributor_task_type',
  'guidance-categories': 'guidance_category',
};
export const VISIT_PURPOSES_SLUG = 'visit-purposes';
export const KNOWLEDGE_TOPICS_SLUG = 'knowledge-topics';

/** C11: acres per unit, by code. Units admins add later get null. Bigha varies by state (27,000 sq ft assumed). */
export const LAND_UNIT_FACTORS: Record<string, number> = {
  ACRE: 1,
  HECTARE: 2.471054,
  GUNTHA: 0.025,
  BIGHA: 0.619835,
  ARE: 0.024711,
  CENT: 0.01,
};

/** "Acre" → ACRE, "Land Preparation & Sowing" → LAND_PREPARATION_SOWING. */
export function codeOf(name: string): string {
  return name
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// ── Notification types (C16) ────────────────────────────────────────────────
export interface NotificationKind {
  type: string;
  category: string;
}
const k = (type: string, category: string): NotificationKind => ({ type, category });
const many = (codes: string[], kind: (code: string) => NotificationKind) => Object.fromEntries(codes.map((c) => [c, kind(c)]));

/** Template code → app-level { type, category }. Codes not listed: the code without its _FARMER / _DISTRIBUTOR / _OFFICER suffix, OTHER. */
export const NOTIFICATION_TYPES: Record<string, NotificationKind> = {
  ADMIN_MESSAGE: k('ADMIN_MESSAGE', 'ANNOUNCEMENT'),
  // Farmer app
  ...many(['ACTIVITY_REMINDER_TOMORROW', 'ACTIVITY_DUE_TODAY'], () => k('ACTIVITY_REMINDER', 'ACTIVITY')),
  ...many(['SCHEDULE_CREATED', 'SCHEDULE_UPDATED'], () => k('SCHEDULE_CREATED', 'ACTIVITY')),
  ...many(
    ['SCHEDULED', 'TODAY', 'STARTS_SOON', 'RESCHEDULED', 'CANCELLED'].map((s) => `MEETING_${s}_FARMER`),
    () => k('MEETING', 'MEETING'),
  ),
  ...many(['TICKET_CREATED', 'TICKET_RESPONDED', 'TICKET_RESOLVED'], () => k('TICKET_UPDATE', 'TICKET')),
  FARM_VISIT_DONE: k('VISIT_DONE', 'VISIT'),
  FARM_VISIT_CANCELLED_DISTRIBUTOR_CHANGE: k('VISIT_CANCELLED', 'VISIT'),
  BIRTHDAY_FARMER: k('BIRTHDAY_WISH', 'OTHER'),
  VILLAGE_ADDED: k('ACCOUNT_UPDATE', 'OTHER'),
  // Distributor app
  ...many(
    ['ASSIGNED', 'UPDATED', 'CANCELLED', 'REMINDER', 'DUE_TODAY', 'OVERDUE', 'REVIEWED'].map((s) => `DISTRIBUTOR_TASK_${s}`),
    (c) => k(c.replace(/^DISTRIBUTOR_/, ''), 'TASK'),
  ),
  ...many(
    [
      'ORDER_PLACED_SUPPLIER',
      'ORDER_AWAITING_RESPONSE',
      'ORDER_ACCEPTED',
      'ORDER_REJECTED',
      'ORDER_CANCELLED',
      'INVOICE_REISSUED',
      'PAYMENT_REVERSED',
      'FARMER_SALE_INVOICE',
    ],
    (c) => k(c, 'ORDER'),
  ),
  ...many(
    ['FARMER_VISIT_REQUEST', 'FARMER_VISIT_CANCELLED', 'VISIT_REQUEST_CREATED', 'VISIT_REQUEST_STATUS', 'VISIT_REQUEST_CANCELLED'],
    (c) => k(c, 'VISIT'),
  ),
  ...many(['QUERY_REPLIED', 'QUERY_CLOSED'], (c) => k(c, 'QUERY')),
  ...many(
    ['SCHEDULED', 'TODAY', 'STARTS_SOON', 'RESCHEDULED', 'CANCELLED'].map((s) => `MEETING_${s}_DISTRIBUTOR`),
    () => k('MEETING', 'MEETING'),
  ),
  ...many(
    ['ACTIVATED', 'APPROVED', 'REJECTED', 'SUSPENDED', 'CHANGE_APPROVED', 'CHANGE_REJECTED'].map((s) => `DISTRIBUTOR_${s}`),
    () => k('PROFILE_STATUS', 'PROFILE'),
  ),
  NEW_FARMER_DISTRIBUTOR: k('NEW_FARMER', 'FARMER'),
  BIRTHDAY_DISTRIBUTOR: k('BIRTHDAY_WISH', 'OTHER'),
  REPORT_EXPORT_READY_DISTRIBUTOR: k('REPORT_READY', 'REPORT'),
  // Officer app
  ...many(
    ['ASSIGNED', 'UPDATED', 'CANCELLED', 'REMINDER', 'DUE_SOON', 'OVERDUE'].map((s) => `OFFICER_TASK_${s}`),
    (c) => k(c.replace(/^OFFICER_/, ''), 'TASK'),
  ),
  OFFICER_TASKS_REASSIGNED: k('TASKS_REASSIGNED', 'TASK'),
  ...many(
    [
      'NEW_FARMER_OFFICER',
      'FARMER_PRIORITY_MARKED',
      'FARMER_FOLLOW_UP_RETURNED',
      'ACTIVITY_COMPLETED_OFFICER',
      'ACTIVITY_MISSED_OFFICER',
      'LATE_REGISTRATION_OFFICER',
      'TICKET_ROUTED_OFFICER',
    ],
    (c) => k(c.replace(/_OFFICER$/, ''), 'FARMER'),
  ),
  ...many(['ASSIGNED_VISIT_CREATED', 'ASSIGNED_VISIT_CANCELLED'], (c) => k(c, 'VISIT')),
  ...many(['DISTRIBUTOR_ASSIGNED_OFFICER', 'DISTRIBUTOR_REMOVED_OFFICER'], (c) => k(c.replace(/_OFFICER$/, ''), 'DISTRIBUTOR')),
  ...many(['WEEKLY_REPORT_REVIEWED', 'WEEKLY_REPORT_CLARIFICATION'], (c) => k(c, 'REPORT')),
  REPORT_EXPORT_READY_OFFICER: k('REPORT_READY', 'REPORT'),
  RECOGNITION_ANNOUNCEMENT: k('ANNOUNCEMENT', 'ANNOUNCEMENT'),
};

/** The app-level type and category of a stored notification type (template code or ADMIN_MESSAGE). */
export function typeOf(code: string): NotificationKind {
  return NOTIFICATION_TYPES[code] ?? k(code.replace(/_(FARMER|DISTRIBUTOR|OFFICER)$/, ''), 'OTHER');
}

// ── Legal pages (C21) ───────────────────────────────────────────────────────
/** Pages stored in sct_legal_pages (admin-editable, C21b). */
export const STORED_LEGAL_TYPES = ['terms', 'privacy', 'about'] as const;
/** Every page C21 serves; faq is built from Knowledge → FAQs. */
export const LEGAL_TYPES = [...STORED_LEGAL_TYPES, 'faq'] as const;
export type LegalType = (typeof LEGAL_TYPES)[number];

export const FAQ_TITLE: Record<AppLang, string> = {
  en: 'Frequently Asked Questions',
  mr: 'वारंवार विचारले जाणारे प्रश्न',
  hi: 'अक्सर पूछे जाने वाले प्रश्न',
};
