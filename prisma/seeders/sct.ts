/**
 * SCT seeder - sets up the SCT modules inside the RBAC system **as data**, exactly as an
 * administrator could in the Admin Panel. It changes no RBAC code or table, and is idempotent.
 *
 *   npm run db:seed:sct      (after `npm run db:seed`)
 *
 * Creates, when missing:
 * - modules (e.g. "locations") and their permissions (locations:view, list, create, edit, delete)
 * - "Masters" and "Profiles" sidebar groups with one item per screen
 * - the app roles OFFICER, DISTRIBUTOR and FARMER (no permissions) that profile users must hold
 * - the default Distributor Tiers and Officer Designations from the PRD review, only while
 *   their tables are empty (so an administrator's later changes are never undone)
 * Super Admin sees everything without grants. Give other roles access in
 * Permissions → Role access and Permissions → Sidebar by role.
 */
import { PrismaClient, type LocationLevel, type SeniorVisitRule } from '@prisma/client';
import { MASTER_TYPES } from '../../src/modules/masters/masters.catalog';
import { seedLegalPages } from './legal';

interface SctModule {
  code: string;
  name: string;
  description: string;
  sortOrder: number;
  actions: string[];
}

interface SctMenu {
  id: string;
  title: string;
  icon: string;
  route: string | null;
  sortOrder: number;
  moduleCode?: string;
  permissions: string[];
  children?: SctMenu[];
}

export const SCT_MODULES: SctModule[] = [
  {
    code: 'locations',
    name: 'Locations',
    description: 'SCT location master: State → Division → District → Taluka → Village',
    sortOrder: 100,
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'tiers',
    name: 'Distributor Tiers',
    description: 'SCT Distributor Tiers (DSC → BSC → Sr. FSC → Jr. FSC) and what each tier can do',
    sortOrder: 101,
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'designations',
    name: 'Designations',
    description: 'SCT Officer Designations (FCO, BCO, DCO, SCO): labels only',
    sortOrder: 102,
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'officers',
    name: 'Officers',
    description: 'SCT Officer profiles: designation and Districts covered',
    sortOrder: 110,
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'distributors',
    name: 'Distributors',
    description: 'SCT Distributor profiles: tier, parent Distributor, areas, approval',
    sortOrder: 111,
    actions: ['view', 'list', 'create', 'edit', 'delete', 'approve', 'reject'],
  },
  {
    code: 'farmers',
    name: 'Farmers',
    description: 'SCT Farmer profiles: village, Officer and Distributor; record, reassignment, videos, documents; export = CSV',
    sortOrder: 112,
    actions: ['view', 'list', 'create', 'edit', 'delete', 'export'],
  },
  {
    code: 'farmer_notes',
    name: 'Farmer Private Notes',
    description: 'SCT admin-only private notes on a farmer record (never shown in any app); OWN scope = own notes',
    sortOrder: 113,
    actions: ['view', 'create', 'edit'],
  },
  {
    code: 'schedule_monitoring',
    name: 'Schedule Monitoring',
    description:
      'SCT plantation activities generated from crop schedules: list, detail (forms, photos), create = follow-up remark, export = CSV, approve = plantation date / crop correction; OWN scope = farmers you created',
    sortOrder: 114,
    actions: ['list', 'view', 'create', 'export', 'approve'],
  },
  {
    code: 'schedule_alerts',
    name: 'Missed & Late Registration Queue',
    description:
      'SCT Missed Activity, Late Registration and No Schedule alerts: create = follow-up remark, edit = close; OWN scope = farmers you created',
    sortOrder: 115,
    actions: ['list', 'view', 'create', 'edit'],
  },
  {
    code: 'support_tickets',
    name: 'Support Tickets',
    description:
      'SCT farmer support tickets and the Repeated Complaints queue: create = reply / internal note, edit = assign, status, ticket type rules, export = CSV; OWN scope = farmers you created',
    sortOrder: 116,
    actions: ['list', 'view', 'create', 'edit', 'export'],
  },
  {
    code: 'distributor_queries',
    name: 'Distributor Queries',
    description: 'SCT queries raised in the Distributor app: create = reply, edit = close; OWN scope = distributors you created',
    sortOrder: 117,
    actions: ['list', 'view', 'create', 'edit'],
  },
  {
    // Step 16 (sortOrder 119 is reserved).
    code: 'meetings',
    name: 'Meetings',
    description:
      'SCT Zoom meetings for farmers and distributors: edit = edit / reschedule / cancel, export = participation CSV; OWN scope = meetings you created',
    sortOrder: 118,
    actions: ['list', 'view', 'create', 'edit', 'export'],
  },
  {
    // Step 17 (sortOrders 120 / 121 are Notifications / Notification Templates).
    code: 'orders',
    name: 'Orders',
    description:
      'SCT Distributor product orders: edit = accept / reject orders placed with SCT Vedic Main Company, approve = override for orders placed with an upstream Distributor, export = CSV / Excel; OWN scope = the buyer or supplier Distributor was created by you',
    sortOrder: 122,
    actions: ['list', 'view', 'edit', 'approve', 'export'],
  },
  {
    code: 'invoices',
    name: 'Invoices',
    description:
      'SCT Product Order Invoices and Farmer Sales Invoices: view includes the printable document, approve = Cancel & Reissue, export = CSV / Excel; OWN scope = POI buyer or supplier / FSI seller created by you',
    sortOrder: 123,
    actions: ['list', 'view', 'approve', 'export'],
  },
  {
    code: 'payments',
    name: 'Payments',
    description:
      'SCT payment records of orders and farmer sales: edit = payment modes, approve = Reverse Payment, export = CSV / Excel; OWN scope follows the order / sale',
    sortOrder: 124,
    actions: ['list', 'view', 'edit', 'approve', 'export'],
  },
  {
    // Step 18a: field work (Distributor tasks, Officer tasks, task reports, daily work reports, Officer–Distributor mapping).
    code: 'distributor_tasks',
    name: 'Distributor Tasks',
    description:
      'SCT tasks for Distributors and their completion reports: create = create / assign, edit = edit / cancel / send reminder, approve = review reports, export = CSV / Excel; OWN scope = tasks you created',
    sortOrder: 125,
    actions: ['list', 'view', 'create', 'edit', 'approve', 'export'],
  },
  {
    code: 'officer_tasks',
    name: 'Officer Tasks',
    description:
      'SCT tasks for Officers (admin-assigned and officer-created): create = create / assign, edit = edit / cancel / send reminder, export = CSV / Excel; OWN scope = officers you created',
    sortOrder: 126,
    actions: ['list', 'view', 'create', 'edit', 'export'],
  },
  {
    code: 'officer_task_reports',
    name: 'Officer Task Reports',
    description:
      'SCT Officer task completion reports: view includes Download Evidence, approve = review (Mark Reviewed), export = CSV / Excel; OWN scope = officers you created',
    sortOrder: 127,
    actions: ['list', 'view', 'approve', 'export'],
  },
  {
    code: 'officer_daily_reports',
    name: 'Officer Daily Work Reports',
    description: 'SCT automatic Officer Daily Work Reports (read-only): export = CSV / Excel; OWN scope = officers you created',
    sortOrder: 128,
    actions: ['list', 'export'],
  },
  {
    code: 'officer_distributor_map',
    name: 'Officer–Distributor Mapping',
    description:
      'SCT mapping of Distributors to Officers (one Officer per Distributor) with its history: edit = assign / move / remove; OWN scope = distributors you created',
    sortOrder: 129,
    actions: ['list', 'edit'],
  },
  {
    // Step 18b: visits, visit requests, enquiries, critical farmers, weekly distributor reports, recognition.
    code: 'farm_visits',
    name: 'Farm Visits & Visit Requests',
    description:
      'SCT Distributor farm visits, farmer visit requests and Distributor visit requests to seniors (view-only): export = CSV / Excel; OWN scope = the Distributor (of the visit / request, requester or recipient) was created by you',
    sortOrder: 130,
    actions: ['list', 'view', 'export'],
  },
  {
    code: 'officer_visits',
    name: 'Officer Visits & Enquiries',
    description:
      'SCT Officer visits, admin-assigned visits and Farmer Enquiries: create = Assign Visit, edit = Admin Remarks / Cancel Assigned Visit / Close Enquiry, export = CSV / Excel; OWN scope = officers you created',
    sortOrder: 131,
    actions: ['list', 'view', 'create', 'edit', 'export'],
  },
  {
    code: 'critical_farmers',
    name: 'Critical Farmers',
    description:
      'SCT High Priority and Critical farmers: create = Mark Priority, edit = Change Priority (reason, linked ticket, Admin Remarks), approve = Resolve / Return to Pending, export = CSV / Excel; OWN scope = farmers you created',
    sortOrder: 132,
    actions: ['list', 'view', 'create', 'edit', 'approve', 'export'],
  },
  {
    code: 'weekly_reports',
    name: 'Weekly Distributor Reports',
    description:
      'SCT Weekly Distributor Reports submitted by Officers: view includes Download, approve = Mark Reviewed / Request Clarification, export = CSV / Excel; OWN scope = officers you created',
    sortOrder: 133,
    actions: ['list', 'view', 'approve', 'export'],
  },
  {
    code: 'recognitions',
    name: 'Recognition',
    description: 'SCT Employee Recognition announcements to Officers: create = Preview & Send (no edit or delete); OWN scope = sent by you',
    sortOrder: 134,
    actions: ['list', 'view', 'create'],
  },
  {
    // Step 19: monitoring (sortOrder 139 stays reserved).
    code: 'area_alerts',
    name: 'Area Alerts',
    description:
      'SCT Area Alerts of farmer sales (Outside Area, Area Not Verified, Cross-Area Sales): approve = Review (set New / Reviewed with remarks; never changes the sale), export = CSV / Excel; OWN scope = Distributors you created',
    sortOrder: 135,
    actions: ['list', 'view', 'approve', 'export'],
  },
  {
    code: 'crop_results',
    name: 'Crop Results',
    description:
      'SCT Crop Results submitted by farmers (view-only; submissions deleted by the farmer stay listed): export = CSV / Excel; OWN scope = farmers you created',
    sortOrder: 136,
    actions: ['list', 'view', 'export'],
  },
  {
    code: 'dealer_enquiries',
    name: 'Dealer Enquiries (Dealership)',
    description:
      'SCT "Become an SCT Dealer" enquiries from farmers: edit = Update Status / Admin Remarks, export = CSV / Excel; OWN scope = farmers you created',
    sortOrder: 137,
    actions: ['list', 'view', 'edit', 'export'],
  },
  {
    code: 'farmer_ranking',
    name: 'Farmer Ranking & Usage',
    description:
      'SCT Farmer Ranking by app visits and time spent: list = ranking and the farmer Usage tab; never shown to farmers; export = CSV / Excel; OWN scope = farmers you created',
    sortOrder: 138,
    actions: ['list', 'export'],
  },
  // Step 20: Reports & Downloads (sortOrder 143–145 reserved).
  {
    code: 'reports_farmer',
    name: 'Farmer Reports',
    description:
      "SCT Farmer Reports: list = view reports on screen (only reports of sections you can list), export = download CSV / Excel (large files prepared in the background); OWN scope follows the report's sections",
    sortOrder: 140,
    actions: ['list', 'export'],
  },
  {
    code: 'reports_distributor',
    name: 'Distributor Reports',
    description:
      "SCT Distributor Reports: list = view reports on screen (only reports of sections you can list), export = download CSV / Excel (large files prepared in the background); OWN scope follows the report's sections",
    sortOrder: 141,
    actions: ['list', 'export'],
  },
  {
    code: 'reports_officer',
    name: 'Officer Reports',
    description:
      "SCT Officer Reports: list = view reports on screen (only reports of sections you can list), export = download CSV / Excel (large files prepared in the background); OWN scope follows the report's sections",
    sortOrder: 142,
    actions: ['list', 'export'],
  },
  {
    code: 'masters',
    name: 'Master Lists',
    description: 'SCT master lists: Season, Soil Type, Land Area Unit, Complaint Type… (deactivated, never deleted)',
    sortOrder: 90,
    actions: ['list', 'create', 'edit'],
  },
  {
    code: 'settings',
    name: 'Settings',
    description: 'SCT configurable settings: OTP, uploads, education, schedules, meetings, visits, support, billing…',
    sortOrder: 91,
    actions: ['view', 'edit'],
  },
  {
    code: 'notifications',
    name: 'Notifications',
    description: 'SCT admin messages to Farmer, Distributor and Officer apps: send, schedule, history, cancel',
    sortOrder: 120,
    actions: ['list', 'view', 'create', 'edit'],
  },
  {
    code: 'notification_templates',
    name: 'Notification Templates',
    description: 'SCT text of automatic notifications (birthday, approval…) in English, Marathi and Hindi',
    sortOrder: 121,
    actions: ['list', 'edit'],
  },
  {
    code: 'products',
    name: 'Products',
    description: 'SCT products, pack sizes and prices (base, one per Distributor tier, Farmer Selling Price), bulk price upload',
    sortOrder: 130,
    actions: ['list', 'view', 'create', 'edit'],
  },
  {
    code: 'crops',
    name: 'Crops',
    description: 'SCT Crop master with Crop Varieties and Crop Stages (day ranges)',
    sortOrder: 104,
    actions: ['list', 'view', 'create', 'edit'],
  },
  {
    code: 'crop_schedules',
    name: 'Crop Schedule Master',
    description: 'SCT crop-wise activity schedules with versions; only Super Admin creates, edits and publishes',
    sortOrder: 131,
    actions: ['list', 'view'],
  },
  {
    code: 'edu_farmer',
    name: 'Farmer Educational Content',
    description: 'SCT mandatory farmer videos and articles; approve = publish / archive / order; export = progress CSV',
    sortOrder: 132,
    actions: ['list', 'view', 'create', 'edit', 'approve', 'export'],
  },
  {
    code: 'edu_distributor',
    name: 'Distributor Learning Content',
    description: 'SCT distributor learning videos and articles with audience; approve = publish / unpublish / order; export = progress CSV',
    sortOrder: 133,
    actions: ['list', 'view', 'create', 'edit', 'approve', 'export'],
  },
  {
    code: 'knowledge',
    name: 'Knowledge Centre',
    description: 'SCT knowledge videos, articles and FAQs; approve = publish / archive',
    sortOrder: 134,
    actions: ['list', 'view', 'create', 'edit', 'approve'],
  },
  {
    code: 'technology',
    name: 'SCT Technology',
    description: 'SCT technology overview, 4 pillars and 3 principles; approve = publish / archive',
    sortOrder: 135,
    actions: ['list', 'view', 'create', 'edit', 'approve'],
  },
  {
    code: 'crop_guidance',
    name: 'Crop Guidance',
    description: 'SCT crop-wise guidance by category and stage; approve = publish / archive',
    sortOrder: 136,
    actions: ['list', 'view', 'create', 'edit', 'approve'],
  },
  {
    code: 'banners',
    name: 'Banners',
    description: 'SCT farmer app banners; approve = publish / archive',
    sortOrder: 137,
    actions: ['list', 'view', 'create', 'edit', 'approve'],
  },
];

/**
 * App roles a profile's user must hold. Created without permissions: what each role may do in the
 * app is granted later in Permissions → Role access, like any other role.
 */
export const SCT_ROLES = [
  { code: 'OFFICER', name: 'Officer', description: 'SCT field officer (staff). Linked to an Officer profile.' },
  { code: 'DISTRIBUTOR', name: 'Distributor', description: 'SCT Distributor at any tier. Linked to a Distributor profile.' },
  { code: 'FARMER', name: 'Farmer', description: 'Farmer using the app. Linked to a Farmer profile.' },
];

/** Fixed ids, so a re-run finds them even after an administrator renames them. */
/**
 * Menu items the SCT seed used to create and that were taken out of the sidebar: the seed moves them to
 * Deleted (restorable under Access Control → Menus) when it finds them.
 *  - Masters → Other Villages (/masters/other-villages), removed 2026-12-14 at SCT's request.
 */
export const SCT_REMOVED_MENU_IDS = ['5c700000-0000-4000-8000-00000000000b'];

export const SCT_MENUS: SctMenu[] = [
  {
    id: '5c700000-0000-4000-8000-000000000001',
    title: 'Masters',
    icon: 'database',
    route: null,
    sortOrder: 10,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000002',
        title: 'Locations',
        icon: 'map-pin',
        route: '/masters/locations',
        sortOrder: 1,
        moduleCode: 'locations',
        permissions: ['locations:list'],
      },
      // Level-wise masters over the same location tree (same module and permissions as Locations).
      {
        id: '5c700000-0000-4000-8000-000000000050',
        title: 'Divisions',
        icon: 'map',
        route: '/masters/divisions',
        sortOrder: 2,
        moduleCode: 'locations',
        permissions: ['locations:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000051',
        title: 'Districts',
        icon: 'map-pinned',
        route: '/masters/districts',
        sortOrder: 3,
        moduleCode: 'locations',
        permissions: ['locations:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000052',
        title: 'Talukas',
        icon: 'signpost',
        route: '/masters/talukas',
        sortOrder: 4,
        moduleCode: 'locations',
        permissions: ['locations:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000053',
        title: 'Villages',
        icon: 'house',
        route: '/masters/villages',
        sortOrder: 5,
        moduleCode: 'locations',
        permissions: ['locations:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000003',
        title: 'Distributor Tiers',
        icon: 'network',
        route: '/masters/tiers',
        sortOrder: 2,
        moduleCode: 'tiers',
        permissions: ['tiers:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000004',
        title: 'Designations',
        icon: 'badge',
        route: '/masters/designations',
        sortOrder: 3,
        moduleCode: 'designations',
        permissions: ['designations:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000009',
        title: 'Master Lists',
        icon: 'list',
        route: '/masters/lists',
        sortOrder: 4,
        moduleCode: 'masters',
        permissions: ['masters:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000000a',
        title: 'Settings',
        icon: 'sliders-horizontal',
        route: '/masters/settings',
        sortOrder: 5,
        moduleCode: 'settings',
        permissions: ['settings:view'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000013',
        title: 'Crops',
        icon: 'wheat',
        route: '/masters/crops',
        sortOrder: 6,
        moduleCode: 'crops',
        permissions: ['crops:list'],
      },
      // Admin Panel A19: farmer fields Officers may edit (Officer App O4.5 / O4.6).
      {
        id: '5c700000-0000-4000-8000-000000000054',
        title: 'Officer Field Permissions',
        icon: 'user-cog',
        route: '/masters/officer-field-permissions',
        sortOrder: 7,
        moduleCode: 'masters',
        permissions: ['masters:list'],
      },
    ],
  },
  {
    id: '5c700000-0000-4000-8000-000000000005',
    title: 'Profiles',
    icon: 'id-card',
    route: null,
    sortOrder: 11,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000006',
        title: 'Officers',
        icon: 'user-check',
        route: '/profiles/officers',
        sortOrder: 1,
        moduleCode: 'officers',
        permissions: ['officers:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000007',
        title: 'Distributors',
        icon: 'store',
        route: '/profiles/distributors',
        sortOrder: 2,
        moduleCode: 'distributors',
        permissions: ['distributors:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000008',
        title: 'Farmers',
        icon: 'sprout',
        route: '/profiles/farmers',
        sortOrder: 3,
        moduleCode: 'farmers',
        permissions: ['farmers:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000000f',
        title: 'Distributor Hierarchy',
        icon: 'network',
        route: '/profiles/distributor-hierarchy',
        sortOrder: 4,
        moduleCode: 'distributors',
        permissions: ['distributors:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000010',
        title: 'Distributor Map',
        icon: 'map-pinned',
        route: '/profiles/distributor-map',
        sortOrder: 5,
        moduleCode: 'distributors',
        permissions: ['distributors:list'],
      },
      {
        // Step 12: Profile Verification queue and change requests (approve / reject need distributors:approve / :reject).
        id: '5c700000-0000-4000-8000-00000000001c',
        title: 'Profile Verification',
        icon: 'badge-check',
        route: '/profiles/distributor-verification',
        sortOrder: 6,
        moduleCode: 'distributors',
        permissions: ['distributors:list'],
      },
      {
        // Step 13: farmers without a usable Officer or Distributor (assign / bulk assign need farmers:edit).
        id: '5c700000-0000-4000-8000-00000000001d',
        title: 'Unassigned Farmers',
        icon: 'user-x',
        route: '/profiles/unassigned-farmers',
        sortOrder: 7,
        moduleCode: 'farmers',
        permissions: ['farmers:list'],
      },
      {
        // Step 14: every generated plantation activity (remarks need schedule_monitoring:create).
        id: '5c700000-0000-4000-8000-00000000001e',
        title: 'Schedule Monitoring',
        icon: 'calendar-check',
        route: '/profiles/schedule-monitoring',
        sortOrder: 8,
        moduleCode: 'schedule_monitoring',
        permissions: ['schedule_monitoring:list'],
      },
      {
        // Step 14: Missed Activity / Late Registration alerts (remark = schedule_alerts:create, close = :edit).
        id: '5c700000-0000-4000-8000-00000000001f',
        title: 'Missed & Late Queue',
        icon: 'alarm-clock',
        route: '/profiles/schedule-alerts',
        sortOrder: 9,
        moduleCode: 'schedule_alerts',
        permissions: ['schedule_alerts:list'],
      },
      {
        // Step 18b: farmer visit requests (Farmer App Module 17), view-only (the same list as the Farm Visits screen tab).
        id: '5c700000-0000-4000-8000-00000000003e',
        title: 'Farmer Visit Requests',
        icon: 'calendar-clock',
        route: '/profiles/farmer-visit-requests',
        sortOrder: 10,
        moduleCode: 'farm_visits',
        permissions: ['farm_visits:list'],
      },
    ],
  },
  {
    // Step 15: farmer support tickets, the Repeated Complaints queue and Distributor queries.
    id: '5c700000-0000-4000-8000-000000000020',
    title: 'Support',
    icon: 'life-buoy',
    route: null,
    sortOrder: 12,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000021',
        title: 'Support Tickets',
        icon: 'ticket',
        route: '/support/tickets',
        sortOrder: 1,
        moduleCode: 'support_tickets',
        permissions: ['support_tickets:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000022',
        title: 'Repeated Complaints',
        icon: 'repeat',
        route: '/support/repeated-complaints',
        sortOrder: 2,
        moduleCode: 'support_tickets',
        permissions: ['support_tickets:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000023',
        title: 'Distributor Queries',
        icon: 'messages-square',
        route: '/support/distributor-queries',
        sortOrder: 3,
        moduleCode: 'distributor_queries',
        permissions: ['distributor_queries:list'],
      },
    ],
  },
  {
    // Step 17: Distributor commerce (ids …02c–…02f are reserved).
    id: '5c700000-0000-4000-8000-000000000028',
    title: 'Commerce',
    icon: 'shopping-cart',
    route: null,
    sortOrder: 13,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000029',
        title: 'Orders',
        icon: 'clipboard-list',
        route: '/commerce/orders',
        sortOrder: 1,
        moduleCode: 'orders',
        permissions: ['orders:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000002a',
        title: 'Invoices',
        icon: 'receipt',
        route: '/commerce/invoices',
        sortOrder: 2,
        moduleCode: 'invoices',
        permissions: ['invoices:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000002b',
        title: 'Payments',
        icon: 'wallet',
        route: '/commerce/payments',
        sortOrder: 3,
        moduleCode: 'payments',
        permissions: ['payments:list'],
      },
    ],
  },
  {
    // Step 18a: field work (ids …036–…037 stay unused); step 18b adds …038–…03d (…03e is under Profiles, …03f is reserved).
    id: '5c700000-0000-4000-8000-000000000030',
    title: 'Field Work',
    icon: 'clipboard-check',
    route: null,
    sortOrder: 14,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000031',
        title: 'Distributor Tasks',
        icon: 'list-checks',
        route: '/field/distributor-tasks',
        sortOrder: 1,
        moduleCode: 'distributor_tasks',
        permissions: ['distributor_tasks:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000032',
        title: 'Officer Tasks',
        icon: 'list-todo',
        route: '/field/officer-tasks',
        sortOrder: 2,
        moduleCode: 'officer_tasks',
        permissions: ['officer_tasks:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000033',
        title: 'Officer Task Reports',
        icon: 'file-check',
        route: '/field/officer-task-reports',
        sortOrder: 3,
        moduleCode: 'officer_task_reports',
        permissions: ['officer_task_reports:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000034',
        title: 'Daily Work Reports',
        icon: 'calendar-check',
        route: '/field/daily-work-reports',
        sortOrder: 4,
        moduleCode: 'officer_daily_reports',
        permissions: ['officer_daily_reports:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000035',
        title: 'Officer–Distributor Mapping',
        icon: 'link',
        route: '/field/officer-distributor-mapping',
        sortOrder: 5,
        moduleCode: 'officer_distributor_map',
        permissions: ['officer_distributor_map:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000038',
        title: 'Farm Visits & Visit Requests',
        icon: 'map-pin-check',
        route: '/field/farm-visits',
        sortOrder: 6,
        moduleCode: 'farm_visits',
        permissions: ['farm_visits:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000039',
        title: 'Officer Visits',
        icon: 'footprints',
        route: '/field/officer-visits',
        sortOrder: 7,
        moduleCode: 'officer_visits',
        permissions: ['officer_visits:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000003a',
        title: 'Farmer Enquiries',
        icon: 'user-search',
        route: '/field/farmer-enquiries',
        sortOrder: 8,
        moduleCode: 'officer_visits',
        permissions: ['officer_visits:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000003b',
        title: 'Critical Farmers',
        icon: 'siren',
        route: '/field/critical-farmers',
        sortOrder: 9,
        moduleCode: 'critical_farmers',
        permissions: ['critical_farmers:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000003c',
        title: 'Weekly Distributor Reports',
        icon: 'file-spreadsheet',
        route: '/field/weekly-reports',
        sortOrder: 10,
        moduleCode: 'weekly_reports',
        permissions: ['weekly_reports:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000003d',
        title: 'Recognition',
        icon: 'award',
        route: '/field/recognition',
        sortOrder: 11,
        moduleCode: 'recognitions',
        permissions: ['recognitions:list'],
      },
    ],
  },
  {
    // Step 19: monitoring (ids …045–…047 are reserved). The Distributor Map stays under Profiles (…010).
    id: '5c700000-0000-4000-8000-000000000040',
    title: 'Monitoring',
    icon: 'activity',
    route: null,
    sortOrder: 15,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000041',
        title: 'Area Alerts',
        icon: 'map-pin-x',
        route: '/monitoring/area-alerts',
        sortOrder: 1,
        moduleCode: 'area_alerts',
        permissions: ['area_alerts:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000042',
        title: 'Crop Results',
        icon: 'leafy-green',
        route: '/monitoring/crop-results',
        sortOrder: 2,
        moduleCode: 'crop_results',
        permissions: ['crop_results:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000043',
        title: 'Dealer Enquiries',
        icon: 'handshake',
        route: '/monitoring/dealer-enquiries',
        sortOrder: 3,
        moduleCode: 'dealer_enquiries',
        permissions: ['dealer_enquiries:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000044',
        title: 'Farmer Ranking',
        icon: 'trophy',
        route: '/monitoring/farmer-ranking',
        sortOrder: 4,
        moduleCode: 'farmer_ranking',
        permissions: ['farmer_ranking:list'],
      },
    ],
  },
  {
    // Step 20: Reports & Downloads (ids …04c–…04f are reserved).
    id: '5c700000-0000-4000-8000-000000000048',
    title: 'Reports',
    icon: 'chart-column',
    route: null,
    sortOrder: 35,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000049',
        title: 'Farmer Reports',
        icon: 'file-chart-column',
        route: '/reports/farmer',
        sortOrder: 1,
        moduleCode: 'reports_farmer',
        permissions: ['reports_farmer:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000004a',
        title: 'Distributor Reports',
        icon: 'file-chart-line',
        route: '/reports/distributor',
        sortOrder: 2,
        moduleCode: 'reports_distributor',
        permissions: ['reports_distributor:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000004b',
        title: 'Officer Reports',
        icon: 'file-chart-pie',
        route: '/reports/officer',
        sortOrder: 3,
        moduleCode: 'reports_officer',
        permissions: ['reports_officer:list'],
      },
    ],
  },
  {
    id: '5c700000-0000-4000-8000-00000000000c',
    title: 'Engagement',
    icon: 'megaphone',
    route: null,
    sortOrder: 30,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-00000000000d',
        title: 'Notifications',
        icon: 'send',
        route: '/engagement/notifications',
        sortOrder: 1,
        moduleCode: 'notifications',
        permissions: ['notifications:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000000e',
        title: 'Notification Templates',
        icon: 'file-text',
        route: '/engagement/notification-templates',
        sortOrder: 2,
        moduleCode: 'notification_templates',
        permissions: ['notification_templates:list'],
      },
      {
        // Step 16 (ids …025–…027 are reserved).
        id: '5c700000-0000-4000-8000-000000000024',
        title: 'Meetings',
        icon: 'video',
        route: '/engagement/meetings',
        sortOrder: 3,
        moduleCode: 'meetings',
        permissions: ['meetings:list'],
      },
    ],
  },
  {
    id: '5c700000-0000-4000-8000-000000000011',
    title: 'Catalogue',
    icon: 'package',
    route: null,
    sortOrder: 20,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000012',
        title: 'Products & Prices',
        icon: 'tags',
        route: '/catalogue/products',
        sortOrder: 1,
        moduleCode: 'products',
        permissions: ['products:list'],
      },
    ],
  },
  {
    id: '5c700000-0000-4000-8000-000000000014',
    title: 'Content',
    icon: 'book-open',
    route: null,
    sortOrder: 25,
    permissions: [],
    children: [
      {
        id: '5c700000-0000-4000-8000-000000000015',
        title: 'Crop Schedule Master',
        icon: 'calendar-days',
        route: '/content/crop-schedules',
        sortOrder: 1,
        moduleCode: 'crop_schedules',
        permissions: ['crop_schedules:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000016',
        title: 'Farmer Education',
        icon: 'graduation-cap',
        route: '/content/farmer-education',
        sortOrder: 2,
        moduleCode: 'edu_farmer',
        permissions: ['edu_farmer:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000017',
        title: 'Distributor Learning',
        icon: 'book-open-check',
        route: '/content/distributor-learning',
        sortOrder: 3,
        moduleCode: 'edu_distributor',
        permissions: ['edu_distributor:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000018',
        title: 'Knowledge Centre',
        icon: 'library',
        route: '/content/knowledge',
        sortOrder: 4,
        moduleCode: 'knowledge',
        permissions: ['knowledge:list'],
      },
      {
        id: '5c700000-0000-4000-8000-000000000019',
        title: 'SCT Technology',
        icon: 'sprout',
        route: '/content/technology',
        sortOrder: 5,
        moduleCode: 'technology',
        permissions: ['technology:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000001a',
        title: 'Crop Guidance',
        icon: 'leaf',
        route: '/content/crop-guidance',
        sortOrder: 6,
        moduleCode: 'crop_guidance',
        permissions: ['crop_guidance:list'],
      },
      {
        id: '5c700000-0000-4000-8000-00000000001b',
        title: 'Banners',
        icon: 'image',
        route: '/content/banners',
        sortOrder: 7,
        moduleCode: 'banners',
        permissions: ['banners:list'],
      },
    ],
  },
];

interface TierSeed {
  code: string;
  name: string;
  parent: string | null;
  areaLevel: LocationLevel;
  sortOrder: number;
  canAddSubordinates: boolean;
  canAddFarmers: boolean;
  canSellToFarmers: boolean;
  seniorVisit: SeniorVisitRule;
}

/**
 * The review's default tier capability matrix. "Farmer sales" for DSC/BSC is unclear there, so it starts off. Senior visit
 * requests (SCT Q216): Jr. FSC raises, Sr. FSC receives, BSC / DSC take no part. Only applied when no tier exists yet.
 */
export const DEFAULT_TIERS: TierSeed[] = [
  {
    code: 'DSC',
    name: 'DSC',
    parent: null,
    areaLevel: 'DIVISION',
    sortOrder: 1,
    canAddSubordinates: true,
    canAddFarmers: false,
    canSellToFarmers: false,
    seniorVisit: 'NONE',
  },
  {
    code: 'BSC',
    name: 'BSC',
    parent: 'DSC',
    areaLevel: 'TALUKA',
    sortOrder: 2,
    canAddSubordinates: true,
    canAddFarmers: false,
    canSellToFarmers: false,
    seniorVisit: 'NONE',
  },
  {
    code: 'SR_FSC',
    name: 'Sr. FSC',
    parent: 'BSC',
    areaLevel: 'VILLAGE',
    sortOrder: 3,
    canAddSubordinates: true,
    canAddFarmers: true,
    canSellToFarmers: true,
    seniorVisit: 'RECEIVE',
  },
  {
    code: 'JR_FSC',
    name: 'Jr. FSC',
    parent: 'SR_FSC',
    areaLevel: 'VILLAGE',
    sortOrder: 4,
    canAddSubordinates: false,
    canAddFarmers: true,
    canSellToFarmers: true,
    seniorVisit: 'RAISE',
  },
];

export const DEFAULT_DESIGNATIONS = ['FCO', 'BCO', 'DCO', 'SCO'];

/** Ticket type rules added by name when the type has none (Farmer App M15: Schedule Query → Officer, crop problem → expert + photo). */
export const DEFAULT_TYPE_RULES: { list: string; name: string; route: 'OFFICER' | 'CROP_EXPERT' | 'CENTRAL'; photoRequired: boolean }[] = [
  { list: 'query_type', name: 'Schedule Query', route: 'OFFICER', photoRequired: false },
  { list: 'query_type', name: 'Crop Disease / Crop Problem', route: 'CROP_EXPERT', photoRequired: true },
];

export async function seedSct(prisma: PrismaClient) {
  const summary = {
    modules: 0,
    permissions: 0,
    menus: 0,
    roles: 0,
    tiers: 0,
    designations: 0,
    masterValues: 0,
    typeRules: 0,
    legalPages: 0,
  };
  await prisma.$transaction(
    async (tx) => {
      const actions = new Map((await tx.action.findMany({ where: { deletedAt: null } })).map((a) => [a.code, a.id]));
      const moduleIds = new Map<string, string>();
      const permissionIds = new Map<string, string>();

      for (const m of SCT_MODULES) {
        let mod = await tx.module.findUnique({ where: { code: m.code } });
        if (!mod) {
          mod = await tx.module.create({ data: { code: m.code, name: m.name, description: m.description, sortOrder: m.sortOrder } });
          summary.modules++;
        }
        moduleIds.set(m.code, mod.id);
        for (const a of m.actions) {
          const actionId = actions.get(a);
          if (!actionId) throw new Error(`Action "${a}" does not exist. Run the RBAC seeder first (npm run db:seed).`);
          const key = `${m.code}:${a}`;
          let perm = await tx.permission.findUnique({ where: { key } });
          if (!perm) {
            perm = await tx.permission.create({ data: { key, moduleId: mod.id, actionId } });
            summary.permissions++;
          }
          permissionIds.set(key, perm.id);
        }
      }

      const seedMenus = async (menus: SctMenu[], parentId: string | null) => {
        for (const m of menus) {
          if (!(await tx.menu.findUnique({ where: { id: m.id } }))) {
            await tx.menu.create({
              data: {
                id: m.id,
                parentId,
                title: m.title,
                icon: m.icon,
                route: m.route,
                sortOrder: m.sortOrder,
                moduleId: m.moduleCode ? (moduleIds.get(m.moduleCode) ?? null) : null,
              },
            });
            if (m.permissions.length) {
              await tx.menuPermission.createMany({
                data: m.permissions.map((k) => ({ menuId: m.id, permissionId: permissionIds.get(k)! })),
                skipDuplicates: true,
              });
            }
            summary.menus++;
          }
          if (m.children) await seedMenus(m.children, m.id);
        }
      };
      await seedMenus(SCT_MENUS, null);
      await tx.menu.updateMany({ where: { id: { in: SCT_REMOVED_MENU_IDS }, deletedAt: null }, data: { deletedAt: new Date() } });

      for (const r of SCT_ROLES) {
        const exists = await tx.role.findFirst({ where: { OR: [{ code: r.code }, { name: r.name }] }, select: { id: true } });
        if (!exists) {
          await tx.role.create({ data: r });
          summary.roles++;
        }
      }

      // Default master data, only into empty tables.
      if ((await tx.tier.count()) === 0) {
        const ids = new Map<string, string>();
        for (const t of DEFAULT_TIERS) {
          const { parent, ...data } = t;
          const row = await tx.tier.create({ data: { ...data, parentId: parent ? ids.get(parent)! : null } });
          ids.set(t.code, row.id);
          summary.tiers++;
        }
      }
      for (const t of MASTER_TYPES) {
        if (t.defaults.length && (await tx.masterValue.count({ where: { type: t.code } })) === 0) {
          await tx.masterValue.createMany({ data: t.defaults.map((name, i) => ({ type: t.code, name, sortOrder: i + 1 })) });
          summary.masterValues += t.defaults.length;
        }
      }
      for (const r of DEFAULT_TYPE_RULES) {
        const v = await tx.masterValue.findFirst({
          where: { type: r.list, name: r.name },
          orderBy: { createdAt: 'asc' },
          select: { id: true },
        });
        if (v && !(await tx.supportTypeRule.findUnique({ where: { typeId: v.id } }))) {
          await tx.supportTypeRule.create({ data: { typeId: v.id, route: r.route, photoRequired: r.photoRequired } });
          summary.typeRules++;
        }
      }
      if ((await tx.designation.count()) === 0) {
        await tx.designation.createMany({ data: DEFAULT_DESIGNATIONS.map((code, i) => ({ code, name: code, sortOrder: i + 1 })) });
        summary.designations = DEFAULT_DESIGNATIONS.length;
      }
      // Farmer App API C21: placeholder Terms / Privacy / About pages, only into an empty table.
      summary.legalPages = await seedLegalPages(tx);
    },
    { timeout: 60_000 },
  );
  return summary;
}

// Run directly: npx tsx prisma/seeders/sct.ts
if (process.argv[1]?.split('\\').join('/').endsWith('prisma/seeders/sct.ts')) {
  const prisma = new PrismaClient();
  seedSct(prisma)
    .then((s) =>
      console.log(
        `SCT seed: ${s.modules} module(s), ${s.permissions} permission(s), ${s.menus} menu item(s), ${s.roles} role(s), ${s.tiers} tier(s), ${s.designations} designation(s), ${s.masterValues} master value(s), ${s.typeRules} ticket type rule(s), ${s.legalPages} legal page(s) created`,
      ),
    )
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
