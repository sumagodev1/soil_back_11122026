import { z, type ZodType } from 'zod';
import { env } from '../config/env';
import { apiRoutes, type RouteDoc } from './apiRoutes';
import { appAuthSchemas } from './farmerAppAuthApiRoutes';
import { commonAppSchemas } from './farmerAppCommonApiRoutes';
import { farmerProfileSchemas } from './farmerAppProfileApiRoutes';
import { farmerHomeSchemas } from './farmerAppEducationApiRoutes';
import { farmExtraSchemas } from './farmerAppFarmApiRoutes';
import { farmerContentSchemas } from './farmerAppContentApiRoutes';
import { farmerInvoicesSchemas } from './farmerAppInvoicesApiRoutes';
import { distributorNetworkSchemas } from './distributorAppNetworkApiRoutes';
import { distributorAuthSchemas } from './distributorAppAuthApiRoutes';
import { distributorLearningSchemas } from './distributorAppLearningApiRoutes';
import { distributorFarmersSchemas } from './distributorAppFarmersApiRoutes';
import { officerAuthSchemas } from './officerAppAuthApiRoutes';
import { officerFarmersSchemas } from './officerAppFarmersApiRoutes';
import { officerFieldPermissionsSchemas } from './officerFieldPermissionsApiRoutes';

type Json = Record<string, unknown>;

// ── Request schemas from the Zod validators ─────────────────────────────────

/** Zod → JSON Schema (draft 2020-12, which OpenAPI 3.1 uses), describing what a client sends. */
function jsonSchema(schema: ZodType): Json {
  const out = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Json;
  delete out.$schema;
  return tidy(out) as Json;
}

/** Drops Zod's very long UUID regex where `format: uuid` already says it. */
function tidy(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(tidy);
  if (!node || typeof node !== 'object') return node;
  const o = { ...(node as Json) };
  if (o.format === 'uuid' || o.format === 'email') delete o.pattern;
  for (const k of Object.keys(o)) o[k] = tidy(o[k]);
  return o;
}

function queryParameters(schema: ZodType): Json[] {
  const s = jsonSchema(schema) as { properties?: Record<string, Json>; required?: string[] };
  return Object.entries(s.properties ?? {}).map(([name, prop]) => {
    const { description, ...rest } = prop;
    return { name, in: 'query', required: s.required?.includes(name) ?? false, ...(description ? { description } : {}), schema: rest };
  });
}

// ── Response schemas ────────────────────────────────────────────────────────

const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const uuid = { type: 'string', format: 'uuid' };
const nuuid = { type: ['string', 'null'], format: 'uuid' };
const time = { type: 'string', format: 'date-time' };
const ntime = { type: ['string', 'null'], format: 'date-time' };
const int = { type: 'integer' };
const bool = { type: 'boolean' };
const scope = { type: 'string', enum: ['ALL', 'OWN'] };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Json, required = Object.keys(properties)): Json => ({ type: 'object', properties, required });
const arr = (items: Json) => ({ type: 'array', items });
const profileStatus = { type: 'string', enum: ['PENDING', 'ACTIVE', 'REJECTED', 'SUSPENDED', 'DEACTIVATED'] };
const accountStatus = { type: 'string', enum: ['PENDING_ACTIVATION', 'ACTIVE', 'SUSPENDED', 'DEACTIVATED'] };
const verificationStatus = { type: 'string', enum: ['NOT_STARTED', 'DRAFT', 'PENDING_VERIFICATION', 'APPROVED', 'REJECTED'] };
const nnum = { type: ['number', 'null'] };

const roleRef = obj({ id: uuid, code: str, name: str });
const accessSummary = {
  isSuperAdmin: bool,
  roles: arr(roleRef),
  permissions: arr(ref('PermissionGrant')),
  modules: {
    type: 'object',
    description: 'module code → action code → scope, e.g. { "users": { "list": "ALL", "edit": "OWN" } }',
    additionalProperties: { type: 'object', additionalProperties: scope },
  },
};
const permissionCore = { id: uuid, key: str, description: nstr, isActive: bool };

const schemas: Record<string, Json> = {
  Error: obj({
    success: { const: false },
    error: obj(
      {
        code: { ...str, description: 'Stable machine-readable code, e.g. VALIDATION_ERROR, FORBIDDEN, TOKEN_STALE' },
        message: str,
        details: { description: 'Field errors for VALIDATION_ERROR: [{ field: "body.email", message }]' },
        requestId: { ...str, description: 'Also sent as the X-Request-Id header; quote it when reporting a problem' },
      },
      ['code', 'message'],
    ),
  }),
  PaginationMeta: obj({ page: int, limit: int, total: int, totalPages: { ...int, minimum: 1 } }),
  Health: obj({ status: str }, ['status']),
  ApiInfo: obj({ name: str, version: str }),
  Tokens: obj({
    accessToken: { ...str, description: 'JWT. Send as `Authorization: Bearer <token>`.' },
    tokenType: { const: 'Bearer' },
    expiresIn: { ...int, description: 'Seconds until the access token expires' },
  }),
  LoginResult: { allOf: [ref('Tokens'), obj({ user: ref('User') })] },
  User: obj({
    id: uuid,
    email: str,
    username: str,
    firstName: str,
    lastName: nstr,
    phone: nstr,
    avatarUrl: nstr,
    isActive: bool,
    isLocked: bool,
    lockedUntil: ntime,
    failedLoginCount: int,
    lastLoginAt: ntime,
    createdById: nuuid,
    createdBy: { oneOf: [obj({ id: uuid, firstName: str, lastName: nstr, email: str }), { type: 'null' }] },
    roles: arr(obj({ id: uuid, code: str, name: str, isActive: bool })),
    createdAt: time,
    updatedAt: time,
    deletedAt: ntime,
  }),
  Session: obj({
    id: { ...uuid, description: 'The session (refresh-token family) id' },
    ipAddress: nstr,
    userAgent: nstr,
    signedInAt: time,
    lastActiveAt: time,
    expiresAt: time,
    current: { ...bool, description: 'The session making this request' },
  }),
  PermissionGrant: obj({ key: { ...str, example: 'users:list' }, scope }),
  AccessSummary: obj(accessSummary),
  Access: obj({ ...accessSummary, menus: arr(ref('MenuNode')) }),
  UserAccess: obj({ userId: uuid, ...accessSummary }),
  MenuNode: obj({ id: uuid, title: str, icon: nstr, route: nstr, children: arr(ref('MenuNode')) }, ['id', 'title', 'children']),
  Role: obj({
    id: uuid,
    name: str,
    code: str,
    description: nstr,
    isActive: bool,
    isSystem: bool,
    userCount: int,
    permissionCount: int,
    createdAt: time,
    updatedAt: time,
    deletedAt: ntime,
  }),
  RoleGrant: obj({ ...permissionCore, scope, grantedAt: time }, ['id', 'key', 'scope']),
  RoleDetail: { allOf: [ref('Role'), obj({ permissions: arr(ref('RoleGrant')) })] },
  RolePermissionsUpdate: obj({ added: int, removed: int, rescoped: int, permissions: arr(ref('RoleGrant')) }),
  RoleSidebarItem: obj(
    {
      id: uuid,
      parentId: nuuid,
      title: str,
      icon: nstr,
      route: nstr,
      sortOrder: int,
      isActive: bool,
      module: { oneOf: [obj({ id: uuid, code: str, name: str }), { type: 'null' }] },
      isGroup: { ...bool, description: 'No route: needs no tick, shows when one of its children is visible' },
      assigned: { ...bool, description: 'Ticked for this role' },
      permissions: { ...arr(obj({ key: str, isActive: bool })), description: 'Any one unlocks the item; empty = every signed-in user' },
      roleHasPermission: bool,
      visible: { ...bool, description: 'A user holding only this role sees it (active AND permitted AND ticked, parent visible)' },
      children: arr(ref('RoleSidebarItem')),
    },
    ['id', 'title', 'isGroup', 'assigned', 'visible', 'children'],
  ),
  RoleSidebar: obj({ roleId: uuid, roleName: str, isSuperAdmin: bool, items: arr(ref('RoleSidebarItem')) }, [
    'roleId',
    'isSuperAdmin',
    'items',
  ]),
  RoleSidebarUpdate: { allOf: [obj({ added: int, removed: int }), ref('RoleSidebar')] },
  Action: obj({
    id: uuid,
    code: str,
    name: str,
    sortOrder: int,
    isSystem: bool,
    permissionCount: int,
    createdAt: time,
    updatedAt: time,
    deletedAt: ntime,
  }),
  Permission: obj({
    ...permissionCore,
    isSystem: bool,
    roleCount: int,
    module: obj({ id: uuid, code: str, name: str, isActive: bool }),
    action: obj({ id: uuid, code: str, name: str }),
    createdAt: time,
    updatedAt: time,
    deletedAt: ntime,
  }),
  PermissionMatrix: obj(
    {
      actions: arr(obj({ id: uuid, code: str, name: str })),
      modules: arr(
        obj({
          id: uuid,
          code: str,
          name: str,
          isActive: bool,
          depth: int,
          parentId: nuuid,
          cells: {
            type: 'object',
            description:
              "action code → permission (null when the module has no such permission). `granted` is the role's scope when roleId was given.",
            additionalProperties: {
              oneOf: [
                obj({ permissionId: uuid, key: str, isActive: bool, granted: { oneOf: [scope, { type: 'null' }] } }, [
                  'permissionId',
                  'key',
                  'isActive',
                ]),
                { type: 'null' },
              ],
            },
          },
        }),
      ),
      roleId: uuid,
    },
    ['actions', 'modules'],
  ),
  Module: obj(
    {
      id: uuid,
      parentId: nuuid,
      code: str,
      name: str,
      description: nstr,
      sortOrder: int,
      isActive: bool,
      isSystem: bool,
      childCount: int,
      parent: { oneOf: [obj({ id: uuid, code: str, name: str }), { type: 'null' }] },
      permissions: arr(obj({ id: uuid, key: str, isActive: bool, action: obj({ id: uuid, code: str, name: str, sortOrder: int }) })),
      children: { ...arr(ref('Module')), description: 'Only in /modules/tree' },
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'code', 'name', 'isActive', 'isSystem'],
  ),
  Menu: obj(
    {
      id: uuid,
      parentId: nuuid,
      title: str,
      icon: nstr,
      route: nstr,
      sortOrder: int,
      isActive: bool,
      module: { oneOf: [obj({ id: uuid, code: str, name: str }), { type: 'null' }] },
      permissions: {
        ...arr(obj({ id: uuid, key: str, isActive: bool })),
        description: 'Visible to holders of ANY of these; empty = everyone',
      },
      roles: {
        ...arr(obj({ id: uuid, code: str, name: str, isActive: bool })),
        description: 'Roles that show this item in their sidebar (Super Admin sees every item and is never listed)',
      },
      children: { ...arr(ref('Menu')), description: 'Only in tree responses' },
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'title', 'isActive', 'permissions'],
  ),
  AuditLog: obj(
    {
      id: uuid,
      action: { ...str, example: 'USER_CREATED' },
      entityType: nstr,
      entityId: nstr,
      oldValues: { description: 'Changed fields before the change (secrets are never recorded)' },
      newValues: { description: 'Changed fields after the change' },
      ipAddress: nstr,
      userAgent: nstr,
      requestId: nstr,
      createdAt: time,
      actorId: nuuid,
      actor: { oneOf: [obj({ id: uuid, email: str, username: str, firstName: str, lastName: nstr, name: str }), { type: 'null' }] },
    },
    ['id', 'action', 'createdAt'],
  ),
  LoginAttempt: obj({
    id: uuid,
    email: str,
    success: bool,
    failureReason: nstr,
    ipAddress: nstr,
    userAgent: nstr,
    createdAt: time,
    user: { oneOf: [obj({ id: uuid, email: str, firstName: str, lastName: nstr }), { type: 'null' }] },
  }),
  DashboardStats: obj({
    users: obj({ total: int, active: int, inactive: int, locked: int, deleted: int, newToday: int }),
    roles: obj({ total: int, active: int, inactive: int }),
    permissions: obj({ total: int, active: int, inactive: int }),
    modules: obj({ total: int }),
    menus: obj({ total: int }),
    sessions: obj({ active: int }),
    logins: obj({ today: obj({ successful: int, failed: int }) }),
    timeZone: str,
    generatedAt: time,
  }),
  Location: obj(
    {
      id: uuid,
      parentId: nuuid,
      level: { type: 'string', enum: ['STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'] },
      name: str,
      code: { ...nstr, description: 'Government LGD code' },
      latitude: { type: ['number', 'null'], description: 'Villages only' },
      longitude: { type: ['number', 'null'] },
      isActive: bool,
      childCount: int,
      parent: { oneOf: [obj({ id: uuid, name: str, level: str }), { type: 'null' }] },
      path: {
        ...arr(obj({ id: uuid, name: str, level: str, isActive: bool, deletedAt: ntime }, ['id', 'name', 'level'])),
        description:
          'Ancestors, State first, excluding the location itself. GET /locations rows: { id, name, level }; GET /locations/{id} adds isActive and deletedAt',
      },
      childLevels: { ...arr(str), description: 'Only in GET /locations/{id}: levels a new child may have' },
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'level', 'name', 'isActive'],
  ),
  Tier: obj(
    {
      id: uuid,
      parentId: { ...nuuid, description: 'null = directly under the SCT Main Company' },
      code: str,
      name: str,
      description: nstr,
      areaLevel: { type: 'string', enum: ['DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'] },
      sortOrder: int,
      canAddSubordinates: bool,
      canAddFarmers: bool,
      canSellToFarmers: bool,
      canOrderFromMainCompany: bool,
      canOrderFromAnyAncestor: { ...bool, description: 'false = may order from the direct parent tier only' },
      seniorVisit: { type: 'string', enum: ['NONE', 'RAISE', 'RECEIVE', 'BOTH'] },
      marginPercent: { type: ['number', 'null'], description: 'Label only' },
      isActive: bool,
      childCount: int,
      depth: { ...int, description: 'Position in the tree (0 = top), in list responses' },
      parent: { oneOf: [obj({ id: uuid, code: str, name: str }), { type: 'null' }] },
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'code', 'name', 'areaLevel', 'isActive'],
  ),
  Designation: obj(
    {
      id: uuid,
      code: str,
      name: str,
      description: nstr,
      sortOrder: int,
      isActive: bool,
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'code', 'name', 'isActive'],
  ),
  UploadPurpose: obj({ code: str, label: str, types: arr(str), maxMb: { description: 'MB, or { setting } holding it' } }),
  UploadTicket: obj({
    fileKey: { ...str, example: 'uploads/na/2026/12/9f1c.pdf' },
    uploadUrl: { ...str, description: 'PUT the raw bytes here with the same Content-Type' },
    method: { type: 'string', enum: ['PUT'] },
    expiresInSec: int,
  }),
  UploadedFile: obj({ fileKey: str, sizeBytes: int }),
  FileLink: obj({ url: str, name: str, mimeType: str, expiresInSec: int }),
  AudienceCount: obj({
    matched: { ...int, description: 'Active profiles matching the audience' },
    reachable: { ...int, description: 'Of those, with an app login: they receive the message' },
    withoutLogin: int,
  }),
  NotificationCampaign: obj(
    {
      id: uuid,
      app: { type: 'string', enum: ['FARMER', 'DISTRIBUTOR', 'OFFICER'], description: 'Campaigns never target ADMIN (Admin Panel inbox)' },
      audience: { type: 'object' },
      title: str,
      message: str,
      deepLink: { type: ['object', 'null'] },
      imageKey: nstr,
      status: { type: 'string', enum: ['SCHEDULED', 'SENT', 'CANCELLED', 'FAILED'] },
      scheduleAt: ntime,
      sentAt: ntime,
      recipientCount: int,
      readCount: int,
      cancelReason: nstr,
      createdAt: time,
      attachments: {
        ...arr(obj({ fileKey: str, name: str, mimeType: str, sizeBytes: int })),
        description: 'Only in GET /notifications/{id}',
      },
      recipients: {
        ...arr(obj({ userId: uuid, name: str, phone: nstr, readAt: ntime })),
        description: 'Only in GET /notifications/{id}: first 500',
      },
    },
    ['id', 'app', 'title', 'message', 'status', 'recipientCount'],
  ),
  NotificationTemplate: obj({
    code: str,
    app: str,
    name: str,
    description: str,
    placeholders: arr(str),
    title: { type: 'object', description: '{ en, mr?, hi? }' },
    message: { type: 'object', description: '{ en, mr?, hi? }' },
    isActive: bool,
    defaults: obj({ title: str, message: str }),
    updatedAt: ntime,
  }),
  NotificationItem: obj(
    {
      id: uuid,
      type: str,
      title: str,
      message: str,
      createdAt: time,
      isRead: bool,
      hasAttachments: bool,
      deepLink: { type: ['object', 'null'] },
    },
    ['id', 'type', 'title', 'message', 'createdAt', 'isRead'],
  ),
  UnreadCount: obj({ count: int }),
  LocationImport: obj({
    rows: arr(
      obj({
        row: int,
        path: str,
        status: { type: 'string', enum: ['new', 'update', 'unchanged', 'error'] },
        creates: arr(str),
        errors: arr(str),
      }),
    ),
    summary: obj({ total: int, valid: int, errors: int, create: { type: 'object' }, updateVillages: int }),
  }),
  LocationPathCreated: obj({
    village: ref('Location'),
    created: {
      ...obj({ state: bool, division: bool, district: bool, taluka: bool }),
      description: 'Which parent levels this request created (false = an existing one was reused, or no Division)',
    },
  }),
  OtherVillage: obj(
    {
      id: uuid,
      talukaId: uuid,
      taluka: { type: 'object' },
      talukaPath: str,
      name: str,
      farmerId: nuuid,
      farmer: { type: ['object', 'null'] },
      status: { type: 'string', enum: ['PENDING', 'MAPPED', 'ADDED', 'REJECTED'] },
      villageId: nuuid,
      village: { type: ['object', 'null'] },
      note: nstr,
      resolvedAt: ntime,
      createdAt: time,
    },
    ['id', 'talukaId', 'name', 'status'],
  ),
  MasterType: obj({ code: str, name: str, usedBy: str, active: int, inactive: int }),
  MasterValue: obj(
    {
      id: uuid,
      type: str,
      name: str,
      translations: obj({ mr: str, hi: str }, []),
      sortOrder: int,
      isActive: bool,
      createdAt: time,
      updatedAt: time,
    },
    ['id', 'type', 'name', 'isActive'],
  ),
  Setting: obj(
    {
      key: str,
      group: str,
      label: str,
      type: { type: 'string', enum: ['int', 'bool', 'time', 'text', 'enum'] },
      value: { type: ['integer', 'boolean', 'string'] },
      default: { type: ['integer', 'boolean', 'string'] },
      min: int,
      max: int,
      unit: str,
      hint: str,
      assumed: bool,
      changed: bool,
      updatedAt: ntime,
    },
    ['key', 'group', 'label', 'type', 'value', 'default', 'changed'],
  ),
  ProfileOption: obj({ id: uuid, code: str, name: str }, ['id', 'code']),
  LinkableUser: obj({ id: uuid, username: str, email: str, name: str }),
  ProfileUserLink: obj({
    userId: uuid,
    kind: { type: 'string', enum: ['officer', 'distributor', 'farmer'] },
    id: uuid,
    code: str,
    name: str,
  }),
  Officer: obj(
    {
      id: uuid,
      code: str,
      name: str,
      firstName: str,
      lastName: nstr,
      mobile: str,
      email: nstr,
      designationId: nuuid,
      employeeId: nstr,
      photoKey: nstr,
      dateOfBirth: nstr,
      address: nstr,
      designation: { type: ['object', 'null'] },
      districts: arr({ type: 'object' }),
      status: profileStatus,
      statusReason: nstr,
      loginEnabled: bool,
      userId: nuuid,
      user: { type: ['object', 'null'] },
      farmerCount: int,
      distributorCount: int,
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'code', 'name', 'mobile', 'status'],
  ),
  Distributor: {
    description:
      'A distributor account. GET /distributors (distributors:list) returns only these account fields; GET /distributors/{id} (distributors:view) also returns the business-profile columns (dateOfBirth, familyMobile, license, address, photos, land, crops, submittedAt) — see DistributorFullProfile for the full profile.',
    ...obj(
      {
        id: uuid,
        code: str,
        businessName: str,
        ownerName: str,
        mobile: str,
        email: nstr,
        gstin: nstr,
        tierId: uuid,
        tier: { type: 'object' },
        parentId: nuuid,
        parent: { type: ['object', 'null'] },
        officerId: nuuid,
        officer: { type: ['object', 'null'] },
        areas: arr({ type: 'object' }),
        accountStatus: accountStatus,
        statusReason: nstr,
        verificationStatus: verificationStatus,
        verificationRemarks: nstr,
        loginEnabled: bool,
        latitude: nnum,
        longitude: nnum,
        userId: nuuid,
        user: { type: ['object', 'null'] },
        subordinateCount: int,
        farmerCount: int,
        createdAt: time,
        updatedAt: time,
        deletedAt: ntime,
      },
      ['id', 'code', 'businessName', 'mobile', 'tierId', 'accountStatus', 'verificationStatus'],
    ),
  },
  HierarchyTree: obj({ root: str, nodes: arr({ type: 'object' }) }, ['root', 'nodes']),
  HierarchyChange: obj(
    {
      id: uuid,
      batchId: uuid,
      distributor: { type: 'object' },
      from: { type: ['object', 'null'] },
      to: { type: ['object', 'null'] },
      isReplacement: bool,
      effectiveFrom: str,
      reason: str,
      changedBy: nstr,
      createdAt: time,
    },
    ['id', 'batchId', 'distributor', 'isReplacement'],
  ),
  EligibleParent: obj({ id: uuid, code: str, businessName: str, tier: { type: 'object' }, path: str }, ['id', 'code', 'path']),
  DistributorMap: obj(
    {
      markers: arr(
        obj({
          id: uuid,
          code: str,
          businessName: str,
          ownerName: str,
          mobile: str,
          accountStatus,
          verificationStatus,
          latitude: { type: 'number' },
          longitude: { type: 'number' },
          tier: obj({ id: uuid, code: str, name: str }),
          farmerCount: int,
          areas: arr(obj({ id: uuid, name: str, level: str })),
        }),
      ),
      withoutPin: int,
    },
    ['markers', 'withoutPin'],
  ),
  ChangeParentPreview: obj(
    {
      distributor: { type: 'object' },
      currentPath: str,
      newPath: str,
      notice: str,
      subordinates: arr({ type: 'object' }),
    },
    ['distributor', 'subordinates'],
  ),
  DistributorAreas: obj({ areas: arr({ type: 'object' }), history: arr({ type: 'object' }) }, ['areas', 'history']),
  OfficerActivity: obj(
    {
      profile: { type: 'object' },
      distributors: arr({ type: 'object' }),
      farmers: { type: 'object' },
      reassignments: arr({ type: 'object' }),
      history: arr({ type: 'object' }),
      unreadNotifications: int,
    },
    ['profile'],
  ),
  OfficerDeactivatePreview: obj(
    {
      officer: { type: 'object' },
      replacement: { type: 'object' },
      counts: { type: 'object' },
      conflicts: arr({ type: 'object' }),
    },
    ['officer', 'replacement', 'counts', 'conflicts'],
  ),
  Farmer: obj(
    {
      id: uuid,
      code: str,
      name: str,
      firstName: str,
      lastName: nstr,
      mobile: str,
      dateOfBirth: nstr,
      villageId: uuid,
      villagePath: str,
      officerId: nuuid,
      officer: { type: ['object', 'null'] },
      distributorId: nuuid,
      distributor: { type: ['object', 'null'] },
      farmLatitude: { type: ['number', 'null'] },
      farmLongitude: { type: ['number', 'null'] },
      source: { type: 'string', enum: ['MANUAL', 'APP'] },
      status: profileStatus,
      statusReason: nstr,
      loginEnabled: bool,
      userId: nuuid,
      user: { type: ['object', 'null'] },
      photoKey: nstr,
      whatsappConfirmed: { type: ['boolean', 'null'] },
      whatsappConfirmedAt: ntime,
      address: nstr,
      farmAddress: nstr,
      consentAt: ntime,
      language: { type: ['string', 'null'], enum: ['en', 'hi', 'mr', null] },
      isNew: { ...bool, description: 'Registered within the farmer.newBadgeDays setting (default 7 days)' },
      createdAt: time,
      updatedAt: time,
      deletedAt: ntime,
    },
    ['id', 'code', 'name', 'mobile', 'villageId', 'status', 'isNew'],
  ),
  // Step 13: Farmer Management.
  FarmerDetail: {
    allOf: [ref('Farmer'), obj({ lastLoginAt: { ...ntime, description: 'Last sign-in of the linked user' } })],
  },
  UnassignedFarmer: obj({
    id: uuid,
    code: str,
    name: str,
    mobile: str,
    villageId: uuid,
    villagePath: str,
    source: { type: 'string', enum: ['MANUAL', 'APP'] },
    status: profileStatus,
    isNew: bool,
    createdAt: time,
    officer: { type: ['object', 'null'], properties: { id: uuid, code: str, name: str, status: profileStatus } },
    distributor: { type: ['object', 'null'], properties: { id: uuid, code: str, businessName: str, accountStatus } },
    reasons: arr({
      type: 'string',
      enum: ['NO_OFFICER', 'OFFICER_INACTIVE', 'OFFICER_OUT_OF_AREA', 'NO_DISTRIBUTOR', 'DISTRIBUTOR_INACTIVE', 'DISTRIBUTOR_OUT_OF_AREA'],
    }),
  }),
  AssignmentOptions: obj({
    village: obj({ id: uuid, name: str, path: str }),
    officers: arr(obj({ id: uuid, code: str, name: str, districts: arr(str), anyDistrict: bool })),
    distributors: arr(obj({ id: uuid, code: str, businessName: str, tier: obj({ code: str, name: str }) })),
  }),
  BulkAssignResult: obj({
    batchId: uuid,
    updated: int,
    skipped: { ...int, description: 'Farmers that already had the chosen Officer / Distributor' },
  }),
  AssignmentChange: obj({
    id: uuid,
    kind: { type: 'string', enum: ['OFFICER', 'DISTRIBUTOR'] },
    from: { type: ['object', 'null'], properties: { id: uuid, code: str, name: str } },
    to: { type: ['object', 'null'], properties: { id: uuid, code: str, name: str } },
    reason: nstr,
    source: { type: 'string', enum: ['CREATE', 'EDIT', 'REASSIGN', 'BULK_ASSIGN', 'OFFICER_DEACTIVATION', 'RESTORE', 'OTHER'] },
    batchId: nuuid,
    changedBy: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    createdAt: time,
  }),
  FarmerActivity: obj({
    summary: obj({
      registeredAt: time,
      source: { type: 'string', enum: ['MANUAL', 'APP'] },
      firstLoginAt: ntime,
      lastLoginAt: ntime,
      plantationDate: { ...nstr, format: 'date', description: 'Earliest ACTIVE plantation date (IST); null without an active plantation' },
      schedule: {
        type: ['object', 'null'],
        description:
          'Over the non-superseded activities of live plantations; null when the farmer has no plantation. upcoming = UPCOMING + DUE_TODAY; completed includes completed late. compliancePercent = round(100 × completed on time ÷ (completed on time + completed late + missed not before registration)), null when that is 0.',
        properties: { completed: int, missed: int, upcoming: int, compliancePercent: { type: ['integer', 'null'] } },
      },
      education: {
        type: ['object', 'null'],
        description: 'null without an app login; counts over live farmer videos and articles',
        properties: { videos: ref('EducationCounts'), articles: ref('EducationCounts') },
      },
    }),
    events: arr(
      obj({
        id: str,
        type: {
          type: 'string',
          enum: [
            'REGISTERED',
            'PROFILE_UPDATED',
            'STATUS_CHANGED',
            'USER_LINKED',
            'DELETED',
            'RESTORED',
            'OFFICER_CHANGED',
            'DISTRIBUTOR_CHANGED',
            'DOCUMENT_ADDED',
            'VIDEO_ADDED',
            'VIDEO_UPDATED',
            'VIDEO_REMOVED',
            'FIRST_LOGIN',
            'CONTENT_OPENED',
            'CONTENT_COMPLETED',
            'PLANTATION_REGISTERED',
            'PLANTATION_HARVESTED',
            'PLANTATION_CORRECTED',
            'ACTIVITY_COMPLETED',
            'ACTIVITY_MISSED',
            'LATE_REGISTRATION',
            'FOLLOW_UP_REMARK',
          ],
        },
        at: time,
        title: str,
        actor: { type: ['object', 'null'], properties: { id: uuid, name: str } },
        data: { type: 'object' },
      }),
    ),
    nextBefore: {
      ...nstr,
      description: 'Opaque cursor ("<ISO time>|<event id>"): pass it unchanged as `before` for older events; null when there are none',
    },
  }),
  EducationCounts: obj({ total: int, completed: int, inProgress: int, notStarted: int }),
  PrivateNote: obj({
    id: uuid,
    body: str,
    createdBy: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    createdAt: time,
    updatedBy: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    updatedAt: time,
    edited: bool,
    canEdit: bool,
  }),
  PrivateNoteVersion: obj({
    id: uuid,
    body: { ...str, description: 'The text before this edit' },
    editedBy: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    editedAt: time,
  }),
  FarmerVideo: obj({
    id: uuid,
    url: str,
    videoId: str,
    title: str,
    thumbnailUrl: str,
    addedBy: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    createdAt: time,
    updatedAt: time,
  }),
  VideoPreview: obj({ videoId: str, url: str, title: nstr, thumbnailUrl: str }),
  FarmerDocument: obj({
    id: uuid,
    type: { type: 'string', enum: ['SOIL_REPORT', 'PRODUCT_BILL', 'FARM_PHOTO'] },
    fileKey: str,
    fileName: str,
    mimeType: str,
    sizeBytes: int,
    uploadDate: { ...str, format: 'date', description: 'IST date of the upload (photos are grouped by it)' },
    reportDate: { ...nstr, format: 'date' },
    labName: nstr,
    purchaseDate: { ...nstr, format: 'date' },
    note: nstr,
    uploadedBy: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    uploadedByFarmer: bool,
    hiddenByFarmerAt: ntime,
    createdAt: time,
  }),
  Product: obj(
    {
      id: uuid,
      code: str,
      name: str,
      categoryId: uuid,
      category: { type: 'object' },
      description: nstr,
      benefits: nstr,
      usage: nstr,
      precautions: nstr,
      usageVerified: bool,
      translations: { type: 'object' },
      imageKey: nstr,
      leafletKey: nstr,
      forOrdering: bool,
      forFarmerSale: bool,
      isActive: bool,
      sortOrder: int,
      packs: arr({ type: 'object' }),
      pricingComplete: bool,
      tiers: arr({ type: 'object' }),
      createdAt: time,
      updatedAt: time,
    },
    ['id', 'code', 'name', 'packs', 'pricingComplete'],
  ),
  PriceColumn: obj({ id: uuid, code: str, name: str, parentId: nuuid, marginPercent: nnum, depth: int, label: str }, ['id', 'label']),
  PriceHistory: obj(
    {
      id: uuid,
      packId: uuid,
      pack: str,
      effectiveFrom: str,
      upcoming: bool,
      basePrice: { type: 'number' },
      farmerPrice: { type: 'number' },
      rolePrices: arr({ type: 'object' }),
      reason: nstr,
      source: str,
      by: nstr,
      createdAt: time,
    },
    ['id', 'pack', 'effectiveFrom'],
  ),
  PriceUpload: obj({ columns: arr(str), rows: arr({ type: 'object' }), summary: { type: 'object' }, imported: int }, ['rows', 'summary']),
  PriceSave: obj({ product: { type: 'object' }, warnings: arr(str) }, ['product', 'warnings']),
  Crop: obj(
    {
      id: uuid,
      name: str,
      translations: { type: 'object' },
      imageKey: nstr,
      isPerennial: bool,
      sortOrder: int,
      isActive: bool,
      varieties: arr({ type: 'object' }),
      stages: arr({ type: 'object' }),
      schedules: arr({ type: 'object' }),
      createdAt: time,
      updatedAt: time,
    },
    ['id', 'name', 'isActive', 'varieties', 'stages'],
  ),
  CropScheduleOverview: obj(
    { id: uuid, name: str, isActive: bool, published: { type: ['object', 'null'] }, draft: { type: ['object', 'null'] } },
    ['id', 'name'],
  ),
  CropScheduleVersion: obj(
    { id: uuid, version: int, status: str, applyToExisting: { type: ['boolean', 'null'] }, publishedAt: ntime, activityCount: int },
    ['id', 'version', 'status'],
  ),
  CropSchedule: obj(
    {
      id: uuid,
      cropId: uuid,
      crop: { type: 'object' },
      version: int,
      status: { type: 'string', enum: ['DRAFT', 'PUBLISHED', 'SUPERSEDED'] },
      applyToExisting: { type: ['boolean', 'null'] },
      notes: nstr,
      basedOnId: nuuid,
      publishedAt: ntime,
      publishedBy: nstr,
      createdBy: nstr,
      durationDays: int,
      activities: arr({ type: 'object' }),
      createdAt: time,
      updatedAt: time,
    },
    ['id', 'cropId', 'version', 'status', 'activities'],
  ),
  ContentItem: obj(
    {
      id: uuid,
      kind: str,
      kindSlug: str,
      status: { type: 'string', enum: ['DRAFT', 'IN_REVIEW', 'PUBLISHED', 'ARCHIVED'] },
      title: { type: 'object' },
      body: { type: 'object' },
      isLive: bool,
      liveVersion: { type: ['integer', 'null'] },
      requiredVersion: { type: ['integer', 'null'] },
      hasChanges: bool,
      reviewNote: nstr,
      bannerState: nstr,
      isOverdue: bool,
      wordCount: int,
      effectiveMinReadSeconds: { type: ['integer', 'null'] },
      versions: arr({ type: 'object' }),
      audienceCount: { type: ['object', 'null'] },
      createdAt: time,
      updatedAt: time,
    },
    ['id', 'kind', 'status', 'title', 'isLive'],
  ),
  ContentOrder: obj({ ids: arr(uuid) }, ['ids']),
  ContentVersion: obj({ id: uuid, contentId: uuid, version: int, snapshot: { type: 'object' }, requireRedo: bool, publishedAt: time }, [
    'version',
    'snapshot',
  ]),
  ContentProgressList: obj(
    { published: bool, requiredVersion: { type: ['integer', 'null'] }, summary: { type: 'object' }, items: arr({ type: 'object' }) },
    ['summary', 'items'],
  ),
  ContentProfileProgress: obj({ hasLogin: bool, items: arr({ type: 'object' }) }, ['hasLogin', 'items']),
  LoginActivityDay: obj({ date: { ...str, format: 'date' }, successful: int, failed: int, uniqueUsers: int }),
  // Distributor business profile & verification (step 12)
  VerificationQueueItem: obj(
    {
      id: uuid,
      code: str,
      businessName: str,
      ownerName: str,
      mobile: str,
      tier: obj({ id: uuid, code: str, name: str }),
      parent: { ...obj({ id: uuid, code: str, businessName: str }), type: ['object', 'null'] },
      verificationStatus: verificationStatus,
      verificationRemarks: nstr,
      submittedAt: ntime,
      approvedAt: ntime,
      accountStatus: accountStatus,
      village: { ...obj({ id: uuid, name: str }), type: ['object', 'null'] },
      hasPendingChangeRequest: bool,
    },
    ['id', 'code', 'businessName', 'ownerName', 'mobile', 'tier', 'verificationStatus', 'accountStatus', 'hasPendingChangeRequest'],
  ),
  DistributorFullProfile: obj(
    {
      id: uuid,
      code: str,
      businessName: str,
      ownerName: str,
      mobile: str,
      email: nstr,
      gstin: nstr,
      accountStatus: accountStatus,
      loginEnabled: bool,
      verificationStatus: verificationStatus,
      verificationRemarks: nstr,
      submittedAt: ntime,
      approvedAt: ntime,
      approvedBy: { ...nstr, description: 'Name of the approving administrator' },
      updatedAt: time,
      tier: obj({ id: uuid, code: str, name: str, areaLevel: str }),
      parent: { ...obj({ id: uuid, code: str, businessName: str }), type: ['object', 'null'] },
      dateOfBirth: { ...nstr, format: 'date' },
      familyMobile: nstr,
      selfPhotoKey: nstr,
      shopPhotoKey: nstr,
      additionalPhotoKeys: arr(str),
      licenseNumber: nstr,
      licenseDocKey: nstr,
      addressLine: nstr,
      pinCode: nstr,
      mapAddress: nstr,
      village: {
        ...obj({ id: uuid, name: str, path: { ...str, description: 'Village, Taluka, District, State' } }),
        type: ['object', 'null'],
      },
      latitude: nnum,
      longitude: nnum,
      landArea: nnum,
      landUnit: { ...obj({ id: uuid, name: str }), type: ['object', 'null'] },
      crops: arr(obj({ id: uuid, name: str })),
      isSctVedicUser: { type: ['boolean', 'null'] },
      fieldOfficerAppointed: bool,
      offices: arr(obj({ id: uuid, name: str, address: str })),
      fieldOfficers: arr(obj({ id: uuid, name: str, mobile: str })),
      missing: { ...arr(str), description: 'Required-to-submit fields still empty, by API name' },
      history: {
        ...arr(
          obj({
            id: uuid,
            action: { type: 'string', enum: ['SUBMITTED', 'APPROVED', 'REJECTED'] },
            remarks: nstr,
            actorName: nstr,
            createdAt: time,
          }),
        ),
        description: 'Newest first',
      },
      pendingChangeRequestId: nuuid,
    },
    ['id', 'code', 'businessName', 'ownerName', 'mobile', 'verificationStatus', 'tier', 'missing', 'history'],
  ),
  ChangeRequest: obj(
    {
      id: uuid,
      status: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] },
      note: nstr,
      remarks: nstr,
      distributor: obj({ id: uuid, code: str, businessName: str, ownerName: str, mobile: str }),
      fields: { ...arr(str), description: 'API names of the changed fields' },
      changes: { type: 'object', description: 'Requested values of sensitive fields, by API name' },
      previous: { type: 'object', description: 'Values of the same fields when the request was made' },
      current: {
        type: 'object',
        description:
          "The profile's live values of the same fields now (numbers as numbers). They differ from `previous` when the profile was corrected since the request was made.",
      },
      profileUpdatedAt: {
        ...time,
        description:
          "The distributor profile's updatedAt: send it as expectedProfileUpdatedAt when deciding (409 if the profile changed since)",
      },
      villages: {
        ...arr(obj({ id: uuid, name: str, path: str })),
        description: 'Labels for villageId values in changes / previous / current',
      },
      decidedBy: nstr,
      decidedAt: ntime,
      createdAt: time,
      updatedAt: time,
    },
    ['id', 'status', 'distributor', 'fields', 'changes', 'previous', 'current', 'profileUpdatedAt'],
  ),
  FieldOfficerMobileCheck: obj({ available: bool, message: str }),
  // Step 14: schedule engine, monitoring and the Missed & Late Registration queue.
  ...scheduleSchemas(),
  // Step 15: support tickets, repeated complaints and distributor queries.
  ...supportSchemas(),
  ...meetingSchemas(),
  ...commerceSchemas(),
  ...tasksSchemas(),
  ...fieldOpsSchemas(),
  // Step 19: monitoring.
  ...monitoringSchemas(),
  // Step 20: dashboard views, reports & downloads.
  ...reportsSchemas(),
  // Farmer App API: each group's component schemas live in its src/docs/farmerApp*ApiRoutes.ts (last, so they may
  // also extend an existing component).
  ...appAuthSchemas(),
  ...commonAppSchemas(),
  ...farmerProfileSchemas(),
  ...farmerHomeSchemas(),
  ...farmExtraSchemas(),
  ...farmerContentSchemas(),
  ...farmerInvoicesSchemas(),
  ...distributorNetworkSchemas(),
  ...distributorAuthSchemas(),
  ...distributorLearningSchemas(),
  ...distributorFarmersSchemas(),
  ...officerAuthSchemas(),
  ...officerFarmersSchemas(),
  ...officerFieldPermissionsSchemas(),
};

/** Step 14 response schemas. Dates without time are IST calendar dates (YYYY-MM-DD). */
function scheduleSchemas(): Record<string, Json> {
  const date = { type: 'string', format: 'date' };
  const ndate = { type: ['string', 'null'], format: 'date' };
  const num = { type: 'number' };
  const named = obj({ id: uuid, name: str });
  const person = { type: ['object', 'null'], properties: { id: uuid, name: str } };
  const activityStatus = {
    type: 'string',
    enum: ['UPCOMING', 'DUE_TODAY', 'COMPLETED', 'MISSED'],
    description: 'UPCOMING / DUE_TODAY are worked out from today (IST); COMPLETED and MISSED are stored',
  };
  const plantationStatus = { type: 'string', enum: ['ACTIVE', 'HARVESTED'] };
  const alertType = { type: 'string', enum: ['MISSED_ACTIVITY', 'LATE_REGISTRATION', 'NO_SCHEDULE'] };
  const alertStatus = { type: 'string', enum: ['OPEN', 'FOLLOWED_UP', 'CLOSED'] };
  const officer = { type: ['object', 'null'], properties: { id: uuid, code: str, name: str } };
  const distributor = { type: ['object', 'null'], properties: { id: uuid, code: str, businessName: str } };
  const lang3 = obj({ en: str, mr: str, hi: str }, ['en']);
  // Required keys of Plantation / Farm (admin responses too); the Farmer App doc names added below are farmer-only.
  const PLANTATION_KEYS = [
    'id',
    'farm',
    'crop',
    'variety',
    'season',
    'plantationDate',
    'area',
    'areaUnit',
    'remarks',
    'status',
    'harvestedAt',
    'photoKeys',
    'schedule',
    'isLateRegistration',
    'missedBeforeRegistration',
    'registeredAt',
    'updatedAt',
    'counts',
    'compliancePercent',
  ];
  const FARM_KEYS = [
    'id',
    'name',
    'village',
    'latitude',
    'longitude',
    'totalArea',
    'areaUnit',
    'irrigationSource',
    'soilType',
    'createdAt',
    'plantations',
  ];
  const compliance = {
    type: ['integer', 'null'],
    description:
      'round(100 × completed on time ÷ (completed on time + completed late + missed not before registration)); null when that is 0. Superseded rows never count.',
  };
  const item = {
    id: uuid,
    title: { ...str, description: 'English title of the template activity' },
    dayOffset: { ...int, description: 'Days after the plantation date' },
    dueDate: date,
    windowEndDate: date,
    status: activityStatus,
    missedBeforeRegistration: bool,
    missedOn: ndate,
    completedAt: ntime,
    completedLate: bool,
    photoRequired: bool,
    remarkCount: int,
    superseded: {
      ...bool,
      description:
        'Replaced (crop correction, a newer schedule version applied to existing plantations, or not yet due at harvest): kept as history with its remarks, never counted',
    },
    farmer: ref('ScheduleFarmerRef'),
    officer,
    distributor,
    plantation: {
      ...ref('PlantationRef'),
      description: 'The plantation; for a row replaced by a crop correction, crop is the crop the row belonged to (variety null)',
    },
  };
  const alert = {
    id: uuid,
    type: alertType,
    status: alertStatus,
    farmer: ref('ScheduleFarmerRef'),
    officer,
    distributor,
    plantation: ref('PlantationRef'),
    activity: { type: ['object', 'null'], description: 'MISSED_ACTIVITY only', properties: { id: uuid, title: str, dueDate: date } },
    missedCount: { ...int, description: 'LATE_REGISTRATION: activities missed before registration; MISSED_ACTIVITY: 1; NO_SCHEDULE: 0' },
    remarkCount: int,
    lastRemark: { type: ['object', 'null'], properties: { body: str, at: time, by: person } },
    createdAt: time,
    followedUpAt: ntime,
    closedAt: ntime,
    closedBy: person,
    closeReason: nstr,
  };
  return {
    ScheduleFarmerRef: obj({ id: uuid, code: str, name: str, mobile: str, villagePath: str }),
    PlantationRef: obj({
      id: uuid,
      crop: named,
      variety: nstr,
      farm: named,
      plantationDate: date,
      status: plantationStatus,
    }),
    ScheduleActivityItem: obj(item),
    ActivityRemark: obj({
      id: uuid,
      body: str,
      author: person,
      authorKind: { type: 'string', enum: ['ADMIN', 'OFFICER'] },
      alertId: nuuid,
      createdAt: time,
    }),
    ActivityDetail: obj({
      ...item,
      instructions: str,
      form: arr(
        obj({
          key: str,
          label: str,
          type: { type: 'string', enum: ['TEXT', 'NUMBER', 'DROPDOWN'] },
          required: bool,
          value: { type: ['string', 'number', 'null'], description: "The farmer's answer; null when not answered" },
        }),
      ),
      photoKeys: { ...arr(str), description: 'ACTIVITY_PROOF_PHOTO file keys (open with GET /files/url)' },
      note: nstr,
      remarks: arr(ref('ActivityRemark')),
      alerts: arr(obj({ id: uuid, type: alertType, status: alertStatus, createdAt: time })),
      titleI18n: lang3,
    }),
    ScheduleAlert: obj(alert),
    ScheduleAlertDetail: obj({
      ...alert,
      remarks: arr(ref('ActivityRemark')),
      missedActivities: {
        ...arr(obj({ id: uuid, title: str, dueDate: date })),
        description: 'LATE_REGISTRATION: the activities missed before registration',
      },
    }),
    ActivityCounts: obj({ upcoming: int, dueToday: int, completed: int, missed: int }),
    Plantation: obj(
      {
        id: uuid,
        farm: named,
        crop: named,
        variety: nstr,
        season: { type: ['object', 'null'], properties: { id: uuid, name: str } },
        plantationDate: date,
        area: num,
        areaUnit: nstr,
        remarks: nstr,
        status: plantationStatus,
        harvestedAt: ntime,
        photoKeys: { ...arr(str), description: 'PLANTATION_PHOTO file keys' },
        schedule: {
          type: ['object', 'null'],
          description: 'The version in use; null when the crop had no published schedule',
          properties: { id: uuid, version: int },
        },
        isLateRegistration: bool,
        missedBeforeRegistration: int,
        registeredAt: time,
        updatedAt: { ...time, description: 'Send as expectedUpdatedAt with a correction' },
        counts: ref('ActivityCounts'),
        compliancePercent: compliance,
        // Farmer App API doc names (group "farm"), additive.
        plantationId: { ...uuid, description: '= id' },
        varietyId: nuuid,
        varietyText: nstr,
        otherDetails: { ...nstr, description: '= remarks' },
        photos: {
          ...arr(obj({ fileKey: str, url: nstr })),
          description: 'PLANTATION_PHOTO files in photoKeys order; url signed on the farmer details / harvest responses, else null',
        },
        scheduleAssigned: bool,
        scheduleVersion: { type: ['integer', 'null'] },
        scheduleProgress: obj({ completed: int, missed: int, dueToday: int, upcoming: int, total: int }),
        canDelete: { ...bool, description: 'No activity of the plantation is completed' },
        canHarvest: { ...bool, description: 'status is ACTIVE' },
      },
      PLANTATION_KEYS,
    ),
    Farm: obj(
      {
        id: uuid,
        name: str,
        village: { type: ['object', 'null'], properties: { id: uuid, name: str, path: str } },
        latitude: nnum,
        longitude: nnum,
        totalArea: num,
        areaUnit: nstr,
        irrigationSource: nstr,
        soilType: nstr,
        createdAt: time,
        plantations: arr(ref('Plantation')),
        // Farmer App API doc names (group "farm"), additive.
        farmId: { ...uuid, description: '= id' },
        farmName: { ...str, description: '= name' },
        villageText: { type: 'null', description: 'Not stored (always null)' },
        location: { type: ['object', 'null'], properties: { latitude: num, longitude: num }, required: ['latitude', 'longitude'] },
        activePlantations: { ...int, description: 'Number of ACTIVE plantations' },
        remainingArea: { ...num, description: 'Total area − area of ACTIVE plantations, never below 0' },
        areaUnitId: nuuid,
        irrigationSourceId: nuuid,
        soilTypeId: nuuid,
      },
      FARM_KEYS,
    ),
    CorrectionResult: obj({
      plantation: ref('Plantation'),
      moved: { ...int, description: 'Activities whose dates moved (date correction)' },
      generated: { ...int, description: 'Activities generated (crop correction)' },
      superseded: { ...int, description: 'Activities superseded (crop correction)' },
      alertsClosed: int,
    }),
    PlantationOptions: obj({
      crops: arr(obj({ id: uuid, name: str, hasSchedule: bool, varieties: arr(named) })),
      seasons: arr(named),
      landUnits: arr(named),
      irrigationSources: arr(named),
      soilTypes: arr(named),
    }),
    PlantationRegistered: obj({
      plantationId: uuid,
      message: {
        ...str,
        description:
          '"Plantation registered successfully. Your crop schedule has been created." or "Schedule for this crop will be available soon."',
      },
      scheduleAssigned: bool,
      scheduleVersion: { type: ['integer', 'null'] },
      isLateRegistration: bool,
      missedBeforeRegistration: int,
      dueToday: int,
      upcomingActivities: int,
    }),
    FarmerScheduleItem: obj({
      id: uuid,
      title: { ...str, description: "In the farmer's language (English fallback)" },
      dayOffset: int,
      dueDate: date,
      windowEndDate: date,
      status: activityStatus,
      missedBeforeRegistration: bool,
      completedAt: ntime,
      completedLate: bool,
      photoRequired: bool,
      dayNumber: { ...int, description: '= dayOffset' },
      cropName: str,
      plantationName: { ...str, description: '"<crop> – <farm>"' },
      plantation: obj({ id: uuid, name: str, cropName: str, status: plantationStatus, crop: named, farm: named }),
    }),
    FarmerActivityDetail: {
      allOf: [
        ref('FarmerScheduleItem'),
        obj({
          instructions: str,
          formFields: arr(
            obj(
              {
                key: str,
                label: str,
                type: { type: 'string', enum: ['TEXT', 'NUMBER', 'DROPDOWN'] },
                required: bool,
                options: arr(obj({ value: str, label: str })),
              },
              ['key', 'label', 'type', 'required'],
            ),
          ),
          minPhotos: int,
          maxPhotos: int,
          attachmentKey: nstr,
          canComplete: bool,
          formData: { type: ['object', 'null'] },
          note: nstr,
          photoKeys: arr(str),
          products: {
            ...arr(obj({ id: uuid, name: str })),
            description: "SCT products linked to the activity (name in the farmer's language)",
          },
          officer: {
            type: ['object', 'null'],
            description: "The farmer's Officer (Call Officer); null without one. mobile / phone null when schedule.showOfficerPhone is off",
            properties: { name: str, mobile: nstr, phone: nstr },
            required: ['name', 'mobile', 'phone'],
          },
          titleI18n: lang3,
          instructionsI18n: lang3,
          attachments: arr(obj({ fileKey: str, fileName: str, mimeType: str, url: nstr })),
          linkedProducts: arr(obj({ productId: uuid, name: str, imageUrl: nstr })),
          completion: {
            type: ['object', 'null'],
            description: 'Once COMPLETED, else null',
            properties: {
              formData: { type: ['object', 'null'] },
              photos: arr(obj({ fileKey: str, url: nstr })),
              note: nstr,
              completedAt: ntime,
              completedLate: bool,
            },
          },
          missedOn: { ...ndate, description: 'When MISSED, else null' },
        }),
      ],
    },
    CompletionResult: obj({ status: { const: 'COMPLETED' }, completedAt: time, completedLate: bool }),
  };
}

/** Step 15 response schemas (admin shapes: frontend/src/api/support.api.ts). */
function supportSchemas(): Record<string, Json> {
  const date = { type: 'string', format: 'date' };
  const named = obj({ id: uuid, name: str });
  const person = { type: ['object', 'null'], properties: { id: uuid, name: str }, required: ['id', 'name'] };
  const ticketStatus = { type: 'string', enum: ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] };
  const requestType = { type: 'string', enum: ['COMPLAINT', 'QUERY'] };
  const route = {
    type: 'string',
    enum: ['OFFICER', 'CROP_EXPERT', 'CENTRAL'],
    description: "Where the ticket went: the farmer's Officer, the crop expert or central support",
  };
  const queryStatus = { type: 'string', enum: ['OPEN', 'REPLIED', 'CLOSED'] };
  const sender = { type: 'string', enum: ['DISTRIBUTOR', 'ADMIN'] };
  const fileRef = { type: ['object', 'null'], properties: { key: str, fileName: str }, required: ['key', 'fileName'] };
  const appFile = { type: ['object', 'null'], properties: { fileKey: str, fileName: str }, required: ['fileKey', 'fileName'] };
  const ticket = {
    id: uuid,
    ticketNo: { ...str, description: 'SCT-TKT-YYYYMMDD-XXXX (IST date of creation, per-day sequence)' },
    requestType,
    type: { ...named, description: 'Complaint Type or Query Type (master value)' },
    subject: str,
    status: ticketStatus,
    route,
    farmer: obj({ id: uuid, code: str, name: str, mobile: str, villagePath: str }),
    officer: {
      type: ['object', 'null'],
      description: 'The farmer’s Officer when the ticket was routed to the Officer',
      properties: { id: uuid, code: str, name: str },
    },
    assignee: person,
    crop: { type: ['object', 'null'], properties: { id: uuid, name: str } },
    plantationId: nuuid,
    isRepeated: { ...bool, description: '3rd or later complaint of one Complaint Type by the farmer (Admin Panel only)' },
    repeatCount: { type: ['integer', 'null'], description: 'Complaints of this type by the farmer, this one included' },
    messageCount: int,
    lastMessageAt: { ...time, description: 'Last message the farmer can see (internal notes excluded)' },
    createdAt: time,
    resolvedAt: ntime,
    closedAt: ntime,
  };
  const query = {
    id: uuid,
    queryNo: { ...str, description: 'QRY-YYYYMMDD-XXXX (IST date, per-day sequence)' },
    distributor: obj({ id: uuid, code: str, businessName: str, tier: nstr, mobile: str }),
    category: named,
    subject: str,
    status: queryStatus,
    messageCount: int,
    lastMessageAt: time,
    lastMessageBy: sender,
    createdAt: time,
    closedAt: ntime,
  };
  return {
    SupportTicket: obj(ticket),
    TicketMessage: obj({
      id: uuid,
      authorKind: { type: 'string', enum: ['FARMER', 'ADMIN', 'OFFICER', 'SYSTEM'] },
      author: person,
      body: str,
      internal: { ...bool, description: 'Internal note: visible to the team only' },
      photoKeys: { ...arr(str), description: 'TICKET_PHOTO file keys (open with GET /files/url)' },
      createdAt: time,
    }),
    SupportTicketDetail: obj({
      ...ticket,
      description: str,
      photoKeys: { ...arr(str), description: 'TICKET_PHOTO keys attached when the ticket was raised' },
      voiceKey: { ...nstr, description: 'TICKET_VOICE key' },
      plantation: { type: ['object', 'null'], properties: { id: uuid, farmName: str, plantationDate: date } },
      earlierTickets: {
        ...arr(obj({ id: uuid, ticketNo: str, status: ticketStatus, createdAt: time })),
        description: 'Repeated complaints: the earlier complaints of the same type within the look-back; empty otherwise',
      },
      messages: arr(ref('TicketMessage')),
      history: arr(
        obj({
          id: uuid,
          event: { ...str, description: 'CREATED, ASSIGNED, UNASSIGNED, STATUS_CHANGED, REOPENED, AUTO_CLOSED' },
          from: nstr,
          to: nstr,
          by: person,
          note: nstr,
          at: time,
        }),
      ),
      updatedAt: { ...time, description: 'Send as expectedUpdatedAt with assign / status changes' },
    }),
    TicketCounts: obj({ open: int, inProgress: int, resolved: int, repeatedOpen: int, unassigned: int }),
    TicketAssignee: obj({ id: uuid, name: str, email: str, openTickets: int }),
    TicketTypeRule: obj({ typeId: uuid, requestType, name: str, isActive: bool, route, photoRequired: bool }),
    DistributorQuery: obj(query),
    QueryMessage: obj({ id: uuid, senderKind: sender, author: person, body: str, attachment: fileRef, createdAt: time }),
    DistributorQueryDetail: obj({
      ...query,
      description: str,
      attachment: fileRef,
      messages: arr(ref('QueryMessage')),
      closedBy: person,
      closeReason: nstr,
      updatedAt: time,
    }),
    QueryCounts: obj({ open: int, replied: int, closed: int }),
    // Farmer app
    FarmerSupportOptions: obj({
      complaintTypes: arr(obj({ id: uuid, name: str, photoRequired: bool })),
      queryTypes: arr(obj({ id: uuid, name: str, photoRequired: bool, showsCrop: bool })),
      plantations: arr(obj({ id: uuid, label: { ...str, description: 'Crop · Farm (dd/mm/yyyy)' } })),
      voiceNotes: obj({
        enabled: bool,
        maxSeconds: { ...int, description: 'Settings → support.voiceMaxSeconds (default 120); enforced by the app while recording' },
      }),
      openTicketLimit: int,
    }),
    FarmerSupportFaqs: obj({
      faqs: arr(obj({ id: uuid, question: str, answer: str })),
      helpline: obj({ number: str, hours: str }),
    }),
    FarmerTicketItem: obj({
      ticketId: uuid,
      ticketNo: str,
      requestType,
      type: named,
      subject: str,
      status: ticketStatus,
      updatedAt: {
        ...time,
        description: 'Latest farmer-visible change: last non-internal message or status change (assignment and internal notes excluded)',
      },
    }),
    FarmerTicketCreated: obj({ ticketId: uuid, ticketNo: str, status: ticketStatus }),
    FarmerTicketMessage: obj({
      id: uuid,
      senderType: { type: 'string', enum: ['FARMER', 'TEAM'] },
      message: str,
      photoKeys: arr(str),
      at: time,
    }),
    FarmerTicketDetail: obj({
      ticketId: uuid,
      ticketNo: str,
      requestType,
      type: named,
      crop: { type: ['object', 'null'], properties: { id: uuid, name: str } },
      subject: str,
      description: str,
      status: ticketStatus,
      createdAt: time,
      photoKeys: arr(str),
      voiceKey: nstr,
      messages: arr(ref('FarmerTicketMessage')),
      canReply: bool,
      canReopen: bool,
    }),
    // Distributor app
    DistributorQueryOptions: obj({ categories: arr(named) }),
    OwnQueryItem: obj({
      queryId: uuid,
      queryNo: str,
      subject: str,
      category: str,
      status: queryStatus,
      lastUpdatedAt: { ...time, description: 'Latest change: raise, follow-up, admin reply or close' },
    }),
    QueryRaised: obj({ queryId: uuid, queryNo: str, status: queryStatus, createdAt: time }),
    OwnQueryMessage: obj({ senderType: sender, message: str, attachment: appFile, at: time }),
    OwnQueryDetail: obj({
      queryId: uuid,
      queryNo: str,
      category: str,
      subject: str,
      description: str,
      status: queryStatus,
      createdAt: time,
      attachment: appFile,
      messages: arr(ref('OwnQueryMessage')),
      canFollowUp: bool,
    }),
    QueryFollowUpResult: obj({ queryId: uuid, status: queryStatus, message: ref('OwnQueryMessage') }),
  };
}

function meetingSchemas(): Record<string, Json> {
  const app = { type: 'string', enum: ['FARMER', 'DISTRIBUTOR'] };
  const date = { type: 'string', format: 'date' };
  const type = { type: 'string', enum: ['GROUP', 'ONE_TO_ONE'] };
  const status = {
    type: 'string',
    enum: ['SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED'],
    description: 'SCHEDULED / CANCELLED are stored; LIVE (start ≤ now < end) and COMPLETED (now ≥ end) come from the time',
  };
  const zoomMode = { type: 'string', enum: ['ZOOM', 'SIMULATED', 'TEST'] };
  const person = { type: ['object', 'null'], properties: { id: uuid, name: str }, required: ['id', 'name'] };
  const named = obj({ id: uuid, name: str });
  const candidate = obj({
    id: { ...uuid, description: 'Farmer or distributor profile id' },
    code: { ...str, description: 'FRM-… / DST-…' },
    name: { ...str, description: 'Farmer: full name. Distributor: "<owner name> – <business name>"' },
    mobile: str,
    place: { ...str, description: 'Farmer: village path. Distributor: first area "+N"' },
    tier: { ...nstr, description: 'Distributor role; null for farmers' },
  });
  const audience = {
    description: 'ALL | FILTERED { locationIds, tierIds, cropIds } | SELECTED { profileIds }',
    oneOf: [
      obj({ mode: { const: 'ALL' } }),
      obj({ mode: { const: 'FILTERED' }, locationIds: arr(uuid), tierIds: arr(uuid), cropIds: arr(uuid) }),
      obj({ mode: { const: 'SELECTED' }, profileIds: arr(uuid) }),
    ],
  };
  const meeting = {
    id: uuid,
    app,
    type,
    title: str,
    agenda: nstr,
    startAt: time,
    endAt: { ...time, description: 'startAt + durationMinutes' },
    date: { ...date, description: 'IST date of startAt' },
    startTime: { ...str, description: 'IST HH:mm of startAt' },
    durationMinutes: int,
    hostName: nstr,
    status,
    isToday: { ...bool, description: 'SCHEDULED and the IST date of startAt is today' },
    audienceLabel: str,
    targetCount: { ...int, description: 'Profiles in the audience snapshot' },
    participant: { ...candidate, type: ['object', 'null'], description: 'ONE_TO_ONE: the selected farmer / distributor' },
    joinCount: { ...int, description: 'Join taps recorded (all attempts)' },
    joinedCount: { ...int, description: 'Targeted profiles with at least one join attempt' },
    zoomMeetingId: { ...str, description: 'Zoom meeting number (digits)' },
    zoomMode,
    createdBy: person,
    createdAt: time,
    cancelledAt: ntime,
  };
  const appItem = {
    meetingId: uuid,
    title: str,
    type,
    startAt: time,
    endAt: time,
    durationMin: int,
    canJoin: { ...bool, description: 'Not cancelled and inside the join window (start − window … end)' },
    joinOpensAt: time,
  };
  const farmerItem = {
    ...appItem,
    hostName: nstr,
    status: { type: 'string', enum: ['UPCOMING', 'TODAY', 'LIVE', 'COMPLETED', 'CANCELLED'] },
    maxDurationMin: { ...int, description: 'Settings → zoom.maxDurationMinutes' },
  };
  const distributorItem = { ...appItem, host: nstr, status };
  const perApp = (extra: Json) =>
    obj({ joinWindowMinutes: int, dayOfReminderTime: { ...str, description: 'HH:mm IST' }, beforeStartReminderMinutes: int, ...extra });
  return {
    MeetingCandidate: candidate,
    Meeting: obj(meeting),
    MeetingDetail: obj({
      ...meeting,
      passcode: str,
      joinUrl: { ...str, description: 'Participant join link (never the host start link)' },
      audience,
      audienceRefs: obj({
        locations: arr(obj({ id: uuid, name: str, code: nstr, level: str })),
        tiers: arr(named),
        crops: arr(named),
        profiles: arr(ref('MeetingCandidate')),
      }),
      reminders: arr(
        obj({
          kind: { type: 'string', enum: ['DAY_OF', 'BEFORE_START'] },
          sendAt: time,
          status: { type: 'string', enum: ['PENDING', 'SENT', 'SKIPPED'] },
          sentAt: ntime,
        }),
      ),
      cancelReason: nstr,
      cancelledBy: person,
      updatedBy: person,
      updatedAt: { ...time, description: 'Send as expectedUpdatedAt with edit / cancel' },
      canChange: { ...bool, description: 'SCHEDULED and not started yet' },
    }),
    FarmerMeeting: obj({
      ...meeting,
      farmerJoins: obj({ attempts: int, firstJoinedAt: ntime, lastJoinedAt: ntime }),
    }),
    MeetingsConfig: obj({
      zoom: obj({ mode: zoomMode, configured: bool, missing: arr(str) }),
      maxDurationMinutes: int,
      maxParticipants: { ...int, description: 'Including the host' },
      allowOverlap: bool,
      farmer: perApp({ durations: arr(int), agendaMax: int, hostMax: int }),
      distributor: perApp({ minDurationMinutes: int, agendaMax: int, hostMin: int, hostMax: int }),
    }),
    MeetingAudienceOptions: obj({ crops: arr(named), tiers: arr(named) }),
    MeetingAudiencePreview: obj({ matched: int, reachable: int, withoutLogin: int, maxParticipants: int, overCapacity: bool }),
    ParticipationRow: obj({
      profile: ref('MeetingCandidate'),
      status: { type: 'string', enum: ['JOINED', 'NOT_JOINED'] },
      firstJoinedAt: ntime,
      lastJoinedAt: ntime,
      attempts: int,
    }),
    MeetingLink: obj({
      joinUrl: str,
      zoomMeetingId: { ...str, description: 'Digits' },
      passcode: str,
      shareText: { ...str, description: 'Ready to paste: title, IST date and time, link, meeting ID, passcode' },
    }),
    FarmerAppMeeting: obj(farmerItem),
    FarmerAppMeetingDetail: obj({
      ...farmerItem,
      agenda: nstr,
      zoomMeetingId: { ...str, description: 'Grouped for display, e.g. "845 1234 5678"' },
      passcode: str,
      cancellationReason: nstr,
    }),
    DistributorAppMeeting: obj(distributorItem),
    DistributorAppMeetingDetail: obj({ ...distributorItem, agenda: nstr, cancellationReason: nstr }),
    MeetingJoin: obj({
      joinMethod: {
        type: 'string',
        enum: ['SDK', 'LINK'],
        description:
          'SDK = join in the app with the Meeting SDK (sdkKey + signature); LINK = the Meeting SDK is not configured on the server: open joinUrl (Zoom app / browser)',
      },
      sdkKey: { ...nstr, description: 'null when joinMethod is LINK' },
      signature: { ...nstr, description: 'Meeting SDK JWT (participant role 0, valid 2 hours); null when joinMethod is LINK' },
      meetingNumber: { ...str, description: 'Digits' },
      passcode: str,
      displayName: str,
      joinUrl: { ...str, description: 'Participant join link (fallback when the SDK cannot be used)' },
    }),
  };
}

/** Step 17 response schemas (admin: frontend/src/api/commerce.api.ts; app: the D5–D8 contract). Money: rupees, 2 decimals. */
function commerceSchemas(): Record<string, Json> {
  const num = { type: 'number' };
  const nnumber = { type: ['number', 'null'] };
  const date = { type: 'string', format: 'date' };
  const nobj = (o: Json) => ({ ...o, type: ['object', 'null'] });
  const orderStatus = { type: 'string', enum: ['SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED'] };
  const appOrderStatus = { type: 'string', enum: ['DRAFT', 'SUBMITTED', 'ACCEPTED', 'INVOICED', 'REJECTED', 'CANCELLED'] };
  const supplierType = { type: 'string', enum: ['COMPANY', 'DISTRIBUTOR'] };
  const mode = { type: 'string', enum: ['CASH', 'ONLINE'] };
  const onlineType = { type: ['string', 'null'], enum: ['UPI', 'CARD', null] };
  const payStatus = { type: 'string', enum: ['PAID', 'REVERSED'] };
  const invType = { type: 'string', enum: ['POI', 'FSI'] };
  const invState = { type: 'string', enum: ['ACTIVE', 'CANCELLED'] };
  const areaResult = { type: 'string', enum: ['WITHIN_AREA', 'OUTSIDE_AREA', 'AREA_NOT_VERIFIED'] };
  const kind = { type: 'string', enum: ['PRODUCT_ORDER', 'FARMER_SALE'] };
  const person = { type: ['object', 'null'], properties: { id: uuid, name: str }, required: ['id', 'name'] };
  const distRef = obj({ id: uuid, code: str, businessName: str, ownerName: str, mobile: str, tierName: nstr });
  const invRef = obj({ id: uuid, type: invType, billNo: str, state: invState });
  const payBrief = { id: uuid, mode, onlineType, amount: num, status: payStatus };
  const reversal = nobj(obj({ reason: str, amount: num, at: time, by: person }));
  const geo = nobj(obj({ latitude: num, longitude: num }));
  const line = obj({ productId: uuid, packId: nuuid, name: str, unitPackSize: str, quantity: int, rate: num, amount: num });
  const party = obj(
    { type: supplierType, firmName: str, name: str, role: str, mobile: str, licenseNumber: nstr, gstNumber: str, address: str },
    ['type', 'firmName', 'name', 'role', 'mobile', 'licenseNumber'],
  );
  const document = obj({
    type: invType,
    title: str,
    billNo: str,
    billDateTime: time,
    orderNo: nstr,
    farmerSaleNo: nstr,
    company: obj({ name: str, address: str, gstin: nstr, supportPhone: str, helplineHours: str, logoUrl: nstr }),
    seller: party,
    buyer: nobj(party),
    soldTo: nobj(obj({ farmerName: str, farmerCode: str, mobile: str, village: str, farmName: nstr })),
    lines: arr(obj({ productName: str, quantity: int, unitPackSize: str, rate: num, amount: num })),
    totalAmount: num,
    deliveryLocations: {
      type: ['array', 'null'],
      items: obj({ seq: int, locationName: str, village: str, address: str, contactPerson: str, contactNumber: str, deliveryNote: nstr }),
    },
    payment: obj({ mode, onlineType, amountPaid: num, transactionReference: nstr, status: { const: 'PAID' } }),
    footer: obj({ signatory: str, terms: str, contact: str }),
    reissueOf: nstr,
  });
  const adminOrder = {
    id: uuid,
    orderNo: str,
    orderDate: time,
    status: orderStatus,
    buyer: distRef,
    buyerTierName: str,
    supplier: obj({ type: supplierType, distributor: nobj(distRef), name: str }),
    totalAmount: num,
    itemCount: int,
    payment: obj(payBrief),
    invoice: nobj(invRef),
    division: nobj(obj({ id: uuid, name: str })),
    updatedAt: time,
  };
  const adminInvoice = {
    id: uuid,
    type: invType,
    billNo: str,
    billDate: time,
    state: invState,
    seller: obj({ type: supplierType, distributor: nobj(distRef), name: str }),
    buyer: nobj(distRef),
    farmer: nobj(obj({ id: uuid, code: str, name: str, mobile: str, village: str })),
    orderId: nuuid,
    orderNo: nstr,
    saleId: nuuid,
    saleNo: nstr,
    totalAmount: num,
    payment: obj(payBrief),
    areaResult: { ...areaResult, type: ['string', 'null'], enum: [...areaResult.enum, null] },
    reissuedFrom: nobj(obj({ id: uuid, billNo: str })),
    reissuedTo: nobj(obj({ id: uuid, billNo: str })),
  };
  const adminInvoiceDetail = obj({
    ...adminInvoice,
    document,
    cancelledAt: ntime,
    cancelledBy: person,
    cancelReason: nstr,
    createdAt: time,
    canCancelReissue: bool,
  });
  const adminPayment = {
    id: uuid,
    kind,
    invoiceType: { type: ['string', 'null'], enum: ['POI', 'FSI', null] },
    invoiceId: nuuid,
    billNo: nstr,
    orderId: nuuid,
    orderNo: nstr,
    saleId: nuuid,
    saleNo: nstr,
    distributor: distRef,
    payer: obj({ type: { type: 'string', enum: ['DISTRIBUTOR', 'FARMER'] }, id: uuid, code: str, name: str }),
    payee: obj({ type: supplierType, id: nuuid, name: str }),
    mode,
    onlineType,
    transactionReference: nstr,
    amount: num,
    status: payStatus,
    recordedAt: time,
    recordedBy: person,
    reversal,
  };
  const countAmount = obj({ count: int, amount: num });
  const appPayment = obj({ paymentId: uuid, mode, onlineType, transactionReference: nstr, amountPaid: num, status: payStatus });
  const appRef = obj({ kind, orderNo: nstr, saleNo: nstr, billNo: nstr, invoiceId: nuuid }, ['kind', 'billNo', 'invoiceId']);
  const invoiceLink = nobj(obj({ invoiceId: uuid, billNo: str }));
  const appParty = obj({ distributorId: nuuid, name: str, firmName: str, role: nstr, mobile: nstr });
  return {
    AdminOrder: obj(adminOrder),
    OrderCounts: obj({ companyToProcess: int, submitted: int, invoiced: int, rejected: int, cancelled: int }),
    AdminOrderDetail: obj({
      ...adminOrder,
      remarks: nstr,
      lines: arr(
        obj({ id: uuid, productId: uuid, packId: nuuid, productName: str, unitPackSize: str, quantity: int, rate: num, amount: num }),
      ),
      deliveryLocations: arr(
        obj({
          seq: int,
          locationName: str,
          village: obj({ id: uuid, name: str }),
          villagePath: str,
          address: str,
          contactPerson: str,
          contactNumber: str,
          location: geo,
          deliveryNote: nstr,
        }),
      ),
      payment: obj({ ...payBrief, transactionReference: nstr, recordedAt: time, recordedBy: person, reversal }),
      timeline: arr(obj({ status: orderStatus, at: time, actorKind: str, actor: person, note: nstr })),
      rejectionReason: nstr,
      cancelReason: nstr,
      invoices: arr(invRef),
      allowedActions: arr({ type: 'string', enum: ['ACCEPT', 'REJECT'] }),
      viewOnlyReason: nstr,
    }),
    AdminInvoice: obj(adminInvoice),
    AdminInvoiceDetail: adminInvoiceDetail,
    CancelReissueResult: obj({ cancelled: ref('AdminInvoiceDetail'), reissued: ref('AdminInvoiceDetail') }),
    AdminPayment: obj(adminPayment),
    AdminPaymentDetail: obj({
      ...adminPayment,
      orderStatus: { type: ['string', 'null'], enum: [...orderStatus.enum, null] },
      invoiceState: { type: ['string', 'null'], enum: ['ACTIVE', 'CANCELLED', null] },
      canReverse: bool,
    }),
    PaymentSummary: obj({
      count: int,
      amount: num,
      byMode: obj({ CASH: countAmount, UPI: countAmount, CARD: countAmount }),
      reversed: countAmount,
    }),
    PaymentModeSetting: obj({
      mode: { type: 'string', enum: ['CASH', 'UPI', 'CARD'] },
      label: str,
      enabled: bool,
      updatedAt: ntime,
      updatedBy: person,
    }),
    FarmerPurchase: obj({
      invoiceId: uuid,
      billNo: str,
      billDate: time,
      state: invState,
      saleId: uuid,
      saleNo: str,
      seller: obj({ id: uuid, code: str, businessName: str }),
      totalAmount: num,
      lineCount: int,
      areaResult,
      paymentStatus: payStatus,
    }),

    AppFarmer: obj({ farmerId: uuid, farmerCode: str, name: str, mobile: str, village: str, source: str }),
    AppProduct: obj({
      productId: uuid,
      packId: uuid,
      name: str,
      unitPackSize: str,
      category: str,
      imageUrl: nstr,
      myPrice: nnumber,
      farmerSellingPrice: nnumber,
      priceConfigured: bool,
      availableForOrdering: bool,
      availableForFarmerSale: bool,
    }),
    AppProductDetail: obj({
      productId: uuid,
      name: str,
      category: str,
      description: nstr,
      benefits: nstr,
      usage: nstr,
      precautions: nstr,
      images: arr(str),
      unitPackSize: nstr,
      myPrice: nnumber,
      farmerSellingPrice: nnumber,
      priceConfigured: bool,
      availableForOrdering: bool,
      availableForFarmerSale: bool,
      packs: arr(obj({ packId: uuid, unitPackSize: str, myPrice: nnumber, farmerSellingPrice: nnumber, priceConfigured: bool })),
    }),
    AppSupplier: obj({ type: supplierType, distributorId: nuuid, name: str, firmName: str, role: str, mobile: str }, [
      'type',
      'distributorId',
      'name',
    ]),
    DeliveryLocation: obj({
      deliveryLocationId: uuid,
      locationName: str,
      villageId: uuid,
      village: str,
      divisionId: nuuid,
      division: nstr,
      address: str,
      contactPerson: str,
      contactNumber: str,
      location: geo,
    }),
    DeliveryLocationDeleted: obj({ deliveryLocationId: uuid, deleted: { const: true } }),
    OrderPreview: obj({ lines: arr(line), totalAmount: num, priceAsOf: time }),
    DraftOrderResult: obj({ orderId: uuid, status: { const: 'DRAFT' }, totalAmount: num, updatedAt: time }),
    OrderSubmitResult: obj({
      orderId: uuid,
      orderNo: str,
      status: appOrderStatus,
      totalAmount: num,
      paymentStatus: payStatus,
      warnings: arr(str),
    }),
    AppOrder: obj({
      orderId: uuid,
      orderNo: nstr,
      orderDate: time,
      supplier: obj({ type: supplierType, name: str, firmName: str }),
      totalAmount: num,
      status: appOrderStatus,
    }),
    AppOrderDetail: obj({
      orderId: uuid,
      orderNo: nstr,
      status: appOrderStatus,
      orderDate: time,
      supplier: obj({ type: supplierType, distributorId: nuuid, name: str, firmName: str, role: nstr, mobile: nstr }),
      buyer: appParty,
      lines: arr(line),
      totalAmount: num,
      deliveryLocations: arr(
        obj({
          seq: int,
          locationName: str,
          village: str,
          address: str,
          contactPerson: str,
          contactNumber: str,
          location: geo,
          deliveryNote: nstr,
        }),
      ),
      payment: nobj(appPayment),
      timeline: { type: ['array', 'null'], items: obj({ status: appOrderStatus, at: time, note: nstr }) },
      rejectionReason: nstr,
      cancelReason: nstr,
      invoice: invoiceLink,
      allowedActions: arr({ type: 'string', enum: ['CANCEL', 'EDIT_DRAFT', 'ACCEPT', 'REJECT'] }),
      remarks: nstr,
      updatedAt: time,
    }),
    OrderCancelResult: obj({ orderId: uuid, status: { const: 'CANCELLED' }, cancelledAt: time }),
    AppReceivedOrder: obj({
      orderId: uuid,
      orderNo: str,
      orderDate: time,
      buyer: obj({ distributorId: uuid, name: str, firmName: str, role: str }),
      totalAmount: num,
      status: orderStatus,
    }),
    OrderAcceptResult: obj({ orderId: uuid, status: { const: 'INVOICED' }, invoice: obj({ invoiceId: uuid, billNo: str }) }),
    OrderRejectResult: obj({ orderId: uuid, status: { const: 'REJECTED' }, rejectionReason: str }),
    AreaCheck: obj({ farmerId: uuid, areaResult }),
    SalePreview: obj({
      soldBy: obj({ firmName: str, name: str, role: str }),
      soldTo: obj({ farmerId: uuid, farmerName: str, village: str }),
      lines: arr(line),
      totalAmount: num,
    }),
    SaleResult: obj({
      saleId: uuid,
      saleNo: str,
      areaResult,
      invoice: obj({ invoiceId: uuid, billNo: str }),
      paymentStatus: payStatus,
      warnings: arr(str),
    }),
    AppSale: obj({
      saleId: uuid,
      saleNo: str,
      saleDateTime: time,
      farmerName: str,
      totalAmount: num,
      areaResult,
      invoiceId: nuuid,
      billNo: nstr,
    }),
    AppSaleDetail: obj({
      saleId: uuid,
      saleNo: str,
      saleDateTime: time,
      farmerId: uuid,
      farmerName: str,
      lines: arr(line),
      totalAmount: num,
      areaResult,
      payment: appPayment,
      invoice: invoiceLink,
    }),
    AppInvoice: obj(
      {
        invoiceId: uuid,
        type: invType,
        billNo: str,
        billDate: time,
        orderNo: nstr,
        saleNo: nstr,
        myRole: { type: 'string', enum: ['BUYER', 'SUPPLIER', 'SELLER'] },
        counterparty: str,
        totalAmount: num,
        paymentStatus: payStatus,
        invoiceState: invState,
      },
      ['invoiceId', 'type', 'billNo', 'billDate', 'myRole', 'counterparty', 'totalAmount', 'paymentStatus', 'invoiceState'],
    ),
    AppInvoiceDetail: { allOf: [obj({ invoiceId: uuid, invoiceState: invState }), document] },
    InvoiceDocumentLink: obj({ pdfUrl: str, format: { const: 'HTML' }, expiresInSec: int }),
    AppPaymentSummary: obj({
      totalPaidToSuppliers: num,
      totalReceivedFromFarmers: num,
      from: { type: ['string', 'null'], format: 'date' },
      to: { ...date, type: ['string', 'null'] },
    }),
    AppPayment: obj({
      paymentId: uuid,
      direction: { type: 'string', enum: ['PAID', 'RECEIVED'] },
      reference: appRef,
      counterparty: str,
      mode,
      onlineType,
      amountPaid: num,
      status: payStatus,
      recordedAt: time,
    }),
    AppPaymentDetail: obj({
      paymentId: uuid,
      reference: appRef,
      direction: { type: 'string', enum: ['PAID', 'RECEIVED'] },
      counterparty: str,
      mode,
      onlineType,
      amountPaid: num,
      transactionReference: nstr,
      status: payStatus,
      recordedAt: time,
      recordedBy: str,
      reversals: arr(obj({ reason: str, at: time, by: str })),
    }),
    AppPaymentMode: obj({ mode, enabled: bool, onlineTypes: arr({ type: 'string', enum: ['UPI', 'CARD'] }) }, ['mode', 'enabled']),
    ReferenceCheck: obj({ usedBefore: bool }),
  };
}

/** `{ deleted: number }` style descriptions → a small inline object schema. */
/** Step 18a: Distributor / Officer tasks, task reports, Daily Work Reports, Officer–Distributor mapping, Officer app. */
function tasksSchemas(): Record<string, Json> {
  const num = { type: 'number' };
  const date = { type: 'string', format: 'date' };
  const nobj = (o: Json) => ({ ...o, type: ['object', 'null'] });
  const named = obj({ id: uuid, name: str });
  const nnamed = nobj(named);
  const person = nobj(obj({ id: uuid, name: str }));
  const review = { type: ['string', 'null'], enum: ['NOT_REVIEWED', 'REVIEWED', null] };
  const reviewStatus = { type: 'string', enum: ['NOT_REVIEWED', 'REVIEWED'] };
  const dStatus = { type: 'string', enum: ['PENDING', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE', 'CANCELLED'] };
  const oStatus = { type: 'string', enum: ['PENDING', 'IN_PROGRESS', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE', 'CANCELLED'] };
  const dailyStatus = { type: 'string', enum: ['PENDING', 'IN_PROGRESS', 'OVERDUE', 'COMPLETED', 'COMPLETED_LATE'] };
  const source = { type: 'string', enum: ['ADMIN_ASSIGNED', 'OFFICER_CREATED'] };
  const actorKind = { type: 'string', enum: ['ADMIN', 'OFFICER', 'SYSTEM'] };
  const livePhoto = obj({ fileKey: str, latitude: num, longitude: num, accuracyM: num, capturedAt: time });
  const taskFile = obj({ fileKey: str, fileName: str, mimeType: str, sizeBytes: int });
  const villageRef = nobj(obj({ id: uuid, name: str, path: str }));
  const distRef = obj({ id: uuid, code: str, businessName: str, ownerName: str, tier: nnamed, mobile: str, accountStatus });
  const officerRef = obj({ id: uuid, code: str, name: str, designation: nnamed, status: profileStatus });
  const mapOfficer = obj({ id: uuid, code: str, name: str, status: profileStatus });
  const nmapOfficer = nobj(mapOfficer);
  const location = nobj(obj({ latitude: num, longitude: num, address: nstr }));
  const counts = obj({ total: int, pending: int, overdue: int, completed: int, completedLate: int, cancelled: int, toReview: int });
  const audience = {
    oneOf: [
      obj({ mode: { const: 'SELECTED' }, distributorIds: arr(uuid) }),
      obj({ mode: { const: 'FILTERED' }, tierIds: arr(uuid), locationIds: arr(uuid) }),
    ],
  };
  const adminDistTask = {
    id: uuid,
    title: str,
    taskType: named,
    village: villageRef,
    dueAt: time,
    photoRequired: bool,
    state: { type: 'string', enum: ['OPEN', 'CLOSED', 'CANCELLED'] },
    counts,
    createdBy: person,
    createdAt: time,
    updatedAt: time,
    lastRemindedAt: ntime,
  };
  const assignee = {
    taskId: uuid,
    distributor: distRef,
    status: dStatus,
    dueAt: time,
    completedAt: ntime,
    reviewStatus: review,
    reviewedAt: ntime,
    hasPhoto: bool,
    remarksPreview: nstr,
    cancelledAt: ntime,
    cancelReason: nstr,
  };
  const adminOfficerTask = {
    id: uuid,
    batchId: nuuid,
    officer: officerRef,
    source,
    title: str,
    priority: named,
    category: named,
    startAt: time,
    endAt: time,
    status: oStatus,
    isLate: bool,
    startedAt: ntime,
    completedAt: ntime,
    cancelledAt: ntime,
    reviewStatus: review,
    attachmentCount: int,
    createdBy: nobj(obj({ id: uuid, name: str, kind: { type: 'string', enum: ['ADMIN', 'OFFICER'] } })),
    createdAt: time,
    updatedAt: time,
  };
  const dailyCounts = obj({ completed: int, completedLate: int, inProgress: int, pending: int, overdue: int });
  const dailyLine = {
    taskId: uuid,
    title: str,
    source,
    startAt: time,
    endAt: time,
    status: dailyStatus,
    completedAt: ntime,
    completionRemarks: nstr,
    reviewStatus: review,
  };
  return {
    // ── Distributor tasks (admin) ──
    DistributorTaskOptions: obj({ taskTypes: arr(named), tiers: arr(named) }),
    AdminDistributorTask: obj(adminDistTask),
    AdminDistributorTaskDetail: obj({ ...adminDistTask, instructions: str, audience, audienceLabel: str, updatedBy: person }),
    DistributorTaskCounts: obj({ openTasks: int, overdueCopies: int, reportsToReview: int }),
    DistributorTaskAudiencePreview: obj({ matched: int, reachable: int, withoutLogin: int, max: int }),
    DistributorTaskCreateResult: obj({ taskId: uuid, created: int, notified: int }),
    TaskActionResult: obj({ affected: int }),
    DistributorTaskAssignee: obj(assignee),
    DistributorTaskAssigneeDetail: obj({
      ...assignee,
      title: str,
      taskType: named,
      instructions: str,
      village: villageRef,
      photoRequired: bool,
      report: nobj(obj({ completionRemarks: str, photo: nobj(livePhoto), farmVisitId: nuuid, submittedAt: time, isLate: bool })),
      review: nobj(obj({ status: reviewStatus, remarks: nstr, by: person, at: ntime })),
      parentTaskId: uuid,
    }),
    // ── Officer tasks, reports, daily work (admin) ──
    OfficerTaskOptions: obj({
      priorities: arr(named),
      categories: arr(named),
      designations: arr(named),
      districts: arr(obj({ id: uuid, name: str, path: str })),
    }),
    OfficerCandidate: obj({ id: uuid, code: str, name: str, mobile: str, designation: nnamed, districts: arr(named), openTasks: int }),
    AdminOfficerTask: obj(adminOfficerTask),
    AdminOfficerTaskDetail: obj({
      ...adminOfficerTask,
      description: str,
      attachments: arr(taskFile),
      history: arr(obj({ id: uuid, event: str, status: oStatus, by: nobj(obj({ name: str, kind: actorKind })), note: nstr, at: time })),
      completion: nobj(
        obj({
          completionRemarks: str,
          photos: arr(livePhoto),
          documents: arr(taskFile),
          location,
          completedAt: time,
          isLate: bool,
          review: obj({ status: reviewStatus, remarks: nstr, by: person, at: ntime }),
        }),
      ),
      cancelReason: nstr,
      lastRemindedAt: ntime,
      batchSize: int,
    }),
    OfficerTaskCounts: obj({ pending: int, inProgress: int, overdue: int, completedToday: int, completedLateToday: int, notReviewed: int }),
    OfficerTaskAudiencePreview: obj({ matched: int, reachable: int, withoutLogin: int, max: int }),
    OfficerTaskCreateResult: obj({ batchId: uuid, created: int, notified: int, taskIds: arr(uuid) }),
    OfficerTaskReport: obj({
      taskId: uuid,
      title: str,
      officer: officerRef,
      source,
      priority: named,
      category: named,
      endAt: time,
      completedAt: time,
      status: { type: 'string', enum: ['COMPLETED', 'COMPLETED_LATE'] },
      isLate: bool,
      reviewStatus,
      reviewedAt: ntime,
      photoCount: int,
      documentCount: int,
    }),
    TaskEvidence: obj({
      files: arr(
        obj({
          fileKey: str,
          fileName: str,
          kind: { type: 'string', enum: ['PHOTO', 'DOCUMENT'] },
          mimeType: str,
          sizeBytes: int,
          url: str,
          latitude: nnum,
          longitude: nnum,
          capturedAt: ntime,
        }),
      ),
    }),
    DailyWorkCounts: dailyCounts,
    DailyWorkReport: obj({
      date,
      officer: officerRef,
      counts: dailyCounts,
      tasks: arr(obj({ ...dailyLine, priority: named, category: named })),
    }),
    DailyWorkOfficer: obj({ id: uuid, code: str, name: str, status: profileStatus, designation: nnamed }),
    // ── Officer–Distributor mapping ──
    MappingOfficer: obj({ id: uuid, code: str, name: str, mobile: str, designation: nnamed, districts: arr(named), distributorCount: int }),
    MappingRow: obj({
      distributor: obj({
        id: uuid,
        code: str,
        businessName: str,
        ownerName: str,
        tier: nnamed,
        mobile: str,
        accountStatus,
        areaLabel: str,
      }),
      officer: nmapOfficer,
      mappedAt: ntime,
      mappedBy: person,
    }),
    MappingHistoryRow: obj({
      id: uuid,
      distributor: obj({ id: uuid, code: str, businessName: str }),
      action: { type: 'string', enum: ['ASSIGNED', 'MOVED', 'REMOVED'] },
      fromOfficer: nmapOfficer,
      toOfficer: nmapOfficer,
      source: { type: 'string', enum: ['MAPPING_SCREEN', 'DISTRIBUTOR_FORM', 'OFFICER_DEACTIVATION'] },
      by: person,
      reason: nstr,
      at: time,
    }),
    MappingSaveResult: obj({ assigned: int, moved: int, removed: int, unchanged: int }),
    MappingRemoveResult: obj({ distributorId: uuid, removed: { const: true } }),
    // ── Distributor app (D10) ──
    DistributorAppTask: obj({ taskId: uuid, title: str, taskType: named, dueAt: time, status: dStatus, photoRequired: bool }),
    DistributorAppTaskDetail: obj({
      taskId: uuid,
      title: str,
      taskType: named,
      instructions: str,
      village: nobj(obj({ id: uuid, name: str, path: str, latitude: nnum, longitude: nnum })),
      dueAt: time,
      photoRequired: bool,
      status: dStatus,
      report: nobj(obj({ completionRemarks: str, photo: nobj(livePhoto), farmVisitId: nuuid, submittedAt: time })),
      reviewStatus: review,
      reviewRemarks: nstr,
      cancelledAt: ntime,
      canSubmitReport: bool,
    }),
    DistributorTaskSubmitResult: obj({
      taskId: uuid,
      status: { type: 'string', enum: ['COMPLETED', 'COMPLETED_LATE'] },
      completedAt: time,
    }),
    // ── Officer app (O2, O3.1) ──
    OfficerAppTaskOptions: obj({ priorities: arr(named), categories: arr(named) }),
    OfficerAppTask: obj({
      taskId: uuid,
      title: str,
      description: str,
      source,
      priority: named,
      category: named,
      startAt: time,
      endAt: time,
      status: oStatus,
      isLate: bool,
    }),
    OfficerAppTaskDetail: obj({
      taskId: uuid,
      title: str,
      description: str,
      source,
      priority: named,
      category: named,
      startAt: time,
      endAt: time,
      status: oStatus,
      isLate: bool,
      assignedTo: named,
      createdBy: obj({ id: nuuid, name: str, role: { type: 'string', enum: ['ADMIN', 'OFFICER'] } }),
      attachments: arr(taskFile),
      statusHistory: arr(obj({ event: str, status: oStatus, by: obj({ name: str, role: actorKind }), note: nstr, at: time })),
      completionReport: nobj(
        obj({
          completionRemarks: str,
          photos: arr(livePhoto),
          documents: arr(obj({ fileKey: str, fileName: str })),
          location,
          completedAt: time,
          reviewStatus,
          reviewRemarks: nstr,
        }),
      ),
      cancelledAt: ntime,
      canEdit: bool,
      canStart: bool,
      canComplete: bool,
    }),
    OfficerAppTaskCreated: obj({ taskId: uuid, status: oStatus, source }),
    OfficerAppTaskUpdated: obj({ taskId: uuid, status: oStatus }),
    OfficerAppTaskStarted: obj({ taskId: uuid, status: { const: 'IN_PROGRESS' }, isLate: bool, startedAt: time }),
    OfficerAppTaskCompleted: obj({ status: oStatus, completedAt: ntime }),
    OfficerAppDailyWork: obj({ date, counts: dailyCounts, tasks: arr(obj({ ...dailyLine, priority: str, category: str })) }),
  };
}

/** Step 18b response schemas: visits & visit requests, enquiries, critical farmers, weekly reports, recognition. */
function fieldOpsSchemas(): Record<string, Json> {
  const num = { type: 'number' };
  const nint = { type: ['integer', 'null'] };
  const date = { type: 'string', format: 'date' };
  const ndate = { type: ['string', 'null'], format: 'date' };
  const nobj = (o: Json) => ({ ...o, type: ['object', 'null'] });
  const loose = (properties: Json) => obj(properties, []);
  const named = obj({ id: uuid, name: str });
  const nnamed = nobj(named);
  const person = nobj(obj({ id: uuid, name: str }));
  const flag = { type: 'string', enum: ['OK', 'LOCATION_MISMATCH', 'NOT_APPLICABLE'] };
  const priority = { type: 'string', enum: ['NORMAL', 'HIGH', 'CRITICAL'] };
  const fvStatus = { type: 'string', enum: ['SCHEDULED', 'VISIT_DONE', 'NOT_COMPLETED', 'CANCELLED'] };
  const srStatus = { type: 'string', enum: ['PENDING', 'ACCEPTED', 'REJECTED', 'COMPLETED', 'CANCELLED'] };
  const visitType = { type: 'string', enum: ['EXISTING_FARMER', 'NEW_FARMER_ENQUIRY', 'ADMIN_ASSIGNED'] };
  const avStatus = { type: 'string', enum: ['ASSIGNED', 'COMPLETED', 'NOT_COMPLETED', 'CANCELLED'] };
  const enqStatus = { type: 'string', enum: ['OPEN', 'VISITED', 'CLOSED'] };
  const fuStatus = { type: 'string', enum: ['PENDING', 'FOLLOW_UP_DONE', 'RESOLVED'] };
  const wrStatus = { type: 'string', enum: ['SUBMITTED', 'REVIEWED', 'CLARIFICATION_REQUIRED'] };
  const category = { type: 'string', enum: ['EMPLOYEE_OF_THE_MONTH', 'EMPLOYEE_OF_THE_QUARTER', 'EMPLOYEE_OF_THE_YEAR'] };
  const farmerProps = { id: uuid, code: str, name: str, mobile: str, villagePath: str };
  const farmerRef = obj(farmerProps);
  const distRef = obj({ id: uuid, code: str, businessName: str, ownerName: str, tier: nnamed, mobile: str, accountStatus });
  const officerRef = obj({ id: uuid, code: str, name: str, designation: nnamed, status: profileStatus });
  const villageRef = obj({ id: uuid, name: str, path: str });
  const geo = obj({ latitude: num, longitude: num });
  const location = obj({ latitude: num, longitude: num, accuracyM: num, address: nstr });
  const visitPhoto = obj({ fileKey: str, latitude: num, longitude: num, accuracyM: num, capturedAt: time, distanceFromFarmM: nint });
  const appPhoto = loose({ fileKey: str, url: str, latitude: num, longitude: num, accuracyM: num, capturedAt: time });
  const fileProps = { fileKey: str, fileName: str, mimeType: str, sizeBytes: int };
  const taskFile = obj(fileProps);
  const purposeOption = obj({ id: uuid, name: str, isActive: bool });
  const enquiryRef = obj({ id: uuid, personName: str, mobile: str, village: nstr, areaPath: str, status: enqStatus });

  const farmVisit = {
    id: uuid,
    visitedAt: time,
    distributor: distRef,
    farmer: farmerRef,
    purpose: named,
    photoCount: int,
    thumbnailKey: nstr,
    distanceFromFarmM: nint,
    locationFlag: flag,
    farmerRequestId: nuuid,
    taskId: nuuid,
    linkedTaskId: nuuid,
  };
  const farmerRequest = {
    id: uuid,
    farmer: farmerRef,
    distributor: distRef,
    visitDate: date,
    visitDay: str,
    note: nstr,
    status: fvStatus,
    scheduledOn: time,
    farmerDoneAt: ntime,
    distributorDoneAt: ntime,
    notCompletedAt: ntime,
    cancelledAt: ntime,
    cancelledBy: { type: ['string', 'null'], enum: ['FARMER', 'SYSTEM', null] },
    cancelReason: nstr,
  };
  const seniorRequest = {
    id: uuid,
    requester: distRef,
    recipient: distRef,
    purpose: named,
    preferredDate: date,
    village: villageRef,
    status: srStatus,
    plannedVisitDate: ndate,
    createdAt: time,
    updatedAt: time,
  };
  const officerVisit = {
    id: uuid,
    visitedAt: time,
    officer: officerRef,
    visitType,
    farmer: nobj(farmerRef),
    enquiry: nobj(enquiryRef),
    assignedVisitId: nuuid,
    purpose: named,
    criticalFollowUp: bool,
    locationFlag: flag,
    distanceFromFarmM: nint,
    photoCount: int,
    thumbnailKey: nstr,
    hasAdminRemarks: bool,
  };
  const assignedVisit = obj({
    id: uuid,
    officer: officerRef,
    targetType: { type: 'string', enum: ['FARMER', 'ENQUIRY'] },
    farmer: nobj(farmerRef),
    enquiry: nobj(enquiryRef),
    dueDate: date,
    instructions: str,
    status: avStatus,
    assignedBy: person,
    assignedAt: time,
    completedAt: ntime,
    completedVisitId: nuuid,
    notCompletedAt: ntime,
    cancelledAt: ntime,
    cancelledBy: person,
    cancelReason: nstr,
    updatedAt: time,
  });
  const enquiry = {
    id: uuid,
    officer: officerRef,
    personName: str,
    mobile: str,
    district: named,
    taluka: named,
    village: nstr,
    status: enqStatus,
    createdAt: time,
    visitCount: int,
    lastVisitAt: ntime,
    openAssignedVisits: int,
  };
  const ticketRef = obj({
    id: uuid,
    ticketNo: str,
    requestType: { type: 'string', enum: ['COMPLAINT', 'QUERY'] },
    type: named,
    subject: str,
    status: str,
  });
  const criticalFarmer = {
    farmerId: uuid,
    farmer: farmerRef,
    officer: nobj(officerRef),
    priority,
    reason: nstr,
    ticket: nobj(ticketRef),
    followUpStatus: fuStatus,
    lastActivityAt: time,
    markedAt: time,
    markedBy: person,
    adminRemarks: nstr,
    followUpCount: int,
    updatedAt: time,
  };
  const weeklyReport = {
    id: uuid,
    officer: officerRef,
    submittedAt: time,
    fileCount: int,
    coveredDistributorCount: int,
    status: wrStatus,
    reviewedAt: ntime,
    clarificationAt: ntime,
  };
  const reviewNote = nobj(obj({ remarks: nstr, by: person, at: time }));
  const announcement = obj({
    category,
    title: str,
    message: str,
    recognisedEmployee: obj({ id: uuid, name: str, photoKey: nstr, position: nstr }),
    period: str,
    rewardDetails: nstr,
    sentAt: ntime,
    sentBy: str,
  });
  const recognition = {
    id: uuid,
    category,
    officer: officerRef,
    period: str,
    title: str,
    recipientsMode: { type: 'string', enum: ['ALL', 'SELECTED'] },
    recipientCount: int,
    readCount: int,
    sentAt: time,
    sentBy: person,
  };

  return {
    // ── Admin: farm visits & visit requests ──
    FarmVisitOptions: obj({ purposes: arr(purposeOption), requestPurposes: arr(purposeOption), tiers: arr(named) }),
    FarmVisitCounts: obj({
      visitsToday: int,
      mismatchesToday: int,
      mismatchesLast7Days: int,
      scheduledRequests: int,
      notCompletedRequests: int,
      pendingDistributorRequests: int,
    }),
    FarmVisit: obj(farmVisit),
    FarmVisitDetail: obj({
      ...farmVisit,
      remarks: nstr,
      photos: arr(visitPhoto),
      location,
      farmLocation: nobj(geo),
      mismatchThresholdM: int,
      task: nobj(obj({ id: uuid, batchId: uuid, title: str })),
      farmerRequest: nobj(obj({ id: uuid, visitDate: date, status: fvStatus })),
    }),
    FarmerVisitRequest: obj(farmerRequest),
    FarmerVisitRequestDetail: obj({
      ...farmerRequest,
      farmerDone: nobj(obj({ at: time, remark: nstr, photoKeys: arr(str) })),
      distributorDone: nobj(
        obj({
          at: time,
          visitId: uuid,
          purpose: named,
          remarks: nstr,
          photos: arr(visitPhoto),
          locationFlag: flag,
          distanceFromFarmM: nint,
        }),
      ),
    }),
    DistributorVisitRequest: obj(seniorRequest),
    DistributorVisitRequestDetail: obj({
      ...seniorRequest,
      description: str,
      rejectReason: nstr,
      completionRemarks: nstr,
      history: arr(obj({ status: srStatus, at: time })),
    }),
    // ── Admin: officer visits, assigned visits, enquiries ──
    OfficerVisitOptions: obj({ purposes: arr(purposeOption), designations: arr(named), districts: arr(villageRef) }),
    FieldOfficer: obj({
      id: uuid,
      code: str,
      name: str,
      status: profileStatus,
      designation: nnamed,
      districts: arr(named),
      hasLogin: bool,
    }),
    OfficerVisitCounts: obj({
      visitsToday: int,
      visitsThisWeek: int,
      mismatchesThisWeek: int,
      assignedOpen: int,
      assignedNotCompleted: int,
      openEnquiries: int,
    }),
    OfficerVisit: obj(officerVisit),
    OfficerVisitDetail: obj({
      ...officerVisit,
      activitiesPerformed: str,
      visitOutcome: str,
      nextFollowUpDate: ndate,
      remarks: nstr,
      photos: arr(visitPhoto),
      location,
      farmLocation: nobj(geo),
      mismatchThresholdM: int,
      adminRemarks: nstr,
      adminRemarksBy: person,
      adminRemarksAt: ntime,
      updatedAt: time,
    }),
    AssignedVisit: assignedVisit,
    AssignTargets: obj({ farmers: arr(obj({ ...farmerProps, priority })), enquiries: arr(enquiryRef) }),
    EnquiryCounts: obj({ open: int, visited: int, closed: int }),
    FarmerEnquiry: obj(enquiry),
    FarmerEnquiryDetail: obj({
      ...enquiry,
      addressLandmark: nstr,
      cropsOfInterest: nstr,
      enquiryDetails: str,
      closingRemarks: nstr,
      closedAt: ntime,
      closedBy: nobj(obj({ name: str, kind: { type: 'string', enum: ['ADMIN', 'OFFICER'] } })),
      visits: arr(ref('OfficerVisit')),
      assignedVisits: arr(ref('AssignedVisit')),
      updatedAt: time,
    }),
    FarmerVisits: obj({
      requests: { type: ['array', 'null'], items: ref('FarmerVisitRequest') },
      distributorVisits: { type: ['array', 'null'], items: ref('FarmVisit') },
      officerVisits: { type: ['array', 'null'], items: ref('OfficerVisit') },
    }),
    // ── Admin: critical farmers ──
    CriticalFarmerCounts: obj({ critical: int, high: int, pending: int, followUpDone: int, resolved: int, noOfficer: int }),
    CriticalFarmer: obj(criticalFarmer),
    CriticalFarmerDetail: obj({
      ...criticalFarmer,
      followUps: arr(
        obj({
          id: uuid,
          type: { type: 'string', enum: ['VISIT', 'CALL', 'OTHER'] },
          details: nstr,
          officer: officerRef,
          visitId: nuuid,
          adminRemarks: nstr,
          at: time,
        }),
      ),
      history: arr(
        obj({
          id: uuid,
          event: {
            type: 'string',
            enum: ['MARKED', 'PRIORITY_CHANGED', 'DETAILS_UPDATED', 'FOLLOW_UP', 'RESOLVED', 'RETURNED_TO_PENDING'],
          },
          fromPriority: { type: ['string', 'null'] },
          toPriority: { type: ['string', 'null'] },
          fromStatus: { type: ['string', 'null'] },
          toStatus: { type: ['string', 'null'] },
          note: nstr,
          by: nobj(obj({ name: str, kind: { type: 'string', enum: ['ADMIN', 'OFFICER', 'SYSTEM'] } })),
          at: time,
        }),
      ),
    }),
    PriorityFarmerOption: obj({
      ...farmerProps,
      officer: nobj(obj({ id: uuid, code: str, name: str })),
      priority,
    }),
    PriorityTicketRef: ticketRef,
    // ── Admin: weekly reports ──
    WeeklyReportOfficer: obj({ id: uuid, code: str, name: str, status: profileStatus }),
    WeeklyReportCounts: obj({ submitted: int, reviewed: int, clarificationRequired: int }),
    WeeklyReport: obj(weeklyReport),
    WeeklyReportDetail: obj({
      ...weeklyReport,
      files: arr(taskFile),
      additionalInformation: nstr,
      coveredDistributors: arr(obj({ id: uuid, code: str, businessName: str, tier: nnamed })),
      review: reviewNote,
      clarification: reviewNote,
      updatedAt: time,
    }),
    WeeklyReportFiles: obj({ files: arr(obj({ ...fileProps, url: str })) }),
    // ── Admin: recognition ──
    RecognitionOfficer: obj({
      id: uuid,
      code: str,
      name: str,
      photoKey: nstr,
      designation: nnamed,
      districts: arr(named),
      hasLogin: bool,
    }),
    Recognition: obj(recognition),
    RecognitionPreview: obj({ announcement, recipientCount: int, reachable: int, withoutLogin: int }),
    RecognitionDetail: obj({
      ...recognition,
      message: str,
      rewardDetails: nstr,
      announcement,
      recipients: arr(obj({ officer: officerRef, hasLogin: bool, readAt: ntime })),
    }),

    // ── Farmer app (F11) ──
    FarmerAppVisit: loose({
      visitId: uuid,
      visitDate: date,
      visitDay: str,
      status: fvStatus,
      distributor: loose({ id: uuid, name: str, firmName: str }),
    }),
    FarmerAppVisitScheduled: loose({
      visitId: uuid,
      visitDate: date,
      visitDay: str,
      status: fvStatus,
      distributor: loose({ id: uuid, name: str }),
    }),
    FarmerAppVisitDetail: loose({
      visitId: uuid,
      status: fvStatus,
      visitDate: date,
      visitDay: str,
      scheduledOn: time,
      note: nstr,
      distributor: loose({ id: uuid, name: str, firmName: str, phone: str }),
      farmerDone: nobj(loose({ at: time, remark: nstr, photos: arr(loose({ fileKey: str, url: str })) })),
      distributorDone: nobj(loose({ at: time, remark: nstr, photos: arr(loose({ fileKey: str, url: str })) })),
      canCancel: bool,
      canMarkDone: bool,
      cancelledAt: ntime,
      cancelReason: nstr,
    }),
    FarmerAppVisitCancelled: loose({ visitId: uuid, status: fvStatus }),
    FarmerAppVisitDone: loose({ status: fvStatus, farmerDone: loose({ at: time }), distributorDone: nobj(loose({ at: time })) }),
    // ── Distributor app (D11 / D12) ──
    DistributorVisitOptions: loose({ visitPurposes: arr(named), requestPurposes: arr(named) }),
    DistributorLinkableVisit: loose({ visitId: uuid, visitedAt: time, farmerName: str, village: str, purpose: str }),
    DistributorAppFarmVisit: loose({
      visitId: uuid,
      visitedAt: time,
      farmerId: uuid,
      farmerName: str,
      village: str,
      purpose: str,
      thumbnailKey: nstr,
    }),
    DistributorAppFarmVisitDetail: loose({
      visitId: uuid,
      visitedAt: time,
      farmer: loose({ farmerId: uuid, name: str, village: str }),
      purpose: str,
      remarks: nstr,
      photos: arr(appPhoto),
      taskId: nuuid,
      farmerRequestId: nuuid,
    }),
    DistributorFarmVisitRecorded: loose({
      visitId: uuid,
      visitedAt: time,
      distanceFromFarmM: nint,
      locationFlag: flag,
      farmerRequestStatus: { type: ['string', 'null'] },
    }),
    DistributorFarmerRequest: loose({
      requestId: uuid,
      farmerId: uuid,
      farmerName: str,
      village: str,
      mobile: str,
      scheduledDate: date,
      visitDay: str,
      note: nstr,
      status: fvStatus,
    }),
    DistributorFarmerRequestDetail: loose({
      requestId: uuid,
      farmer: loose({ id: uuid, name: str }),
      scheduledDate: date,
      status: fvStatus,
    }),
    VisitRequestRecipient: loose({ distributorId: uuid, name: str, firmName: str, role: str, isDirectParent: bool }),
    VisitRequestCreated: loose({ visitRequestId: uuid, status: srStatus }),
    DistributorAppVisitRequest: loose({ requestId: uuid, purpose: str, preferredDate: date, status: srStatus, plannedVisitDate: ndate }),
    DistributorAppVisitRequestDetail: loose({
      requestId: uuid,
      purpose: str,
      description: str,
      preferredDate: date,
      status: srStatus,
      plannedVisitDate: ndate,
      allowedActions: arr(str),
    }),
    VisitRequestActionResult: loose({ requestId: uuid, status: srStatus, plannedVisitDate: ndate }),
    // ── Officer app (O4–O9) ──
    OfficerAppFarmer: loose({
      farmerId: uuid,
      farmerCode: str,
      name: str,
      mobile: str,
      village: str,
      taluka: str,
      selectedDistributor: nobj(loose({ id: uuid, firmName: str })),
      isNew: bool,
      priority,
      lastVisitDate: ndate,
    }),
    OfficerAppVisitOptions: loose({ purposes: arr(named), criticalFollowUpPurposeId: nuuid }),
    OfficerAppEnquiry: loose({
      enquiryId: uuid,
      personName: str,
      mobile: str,
      village: nstr,
      taluka: str,
      status: enqStatus,
      createdAt: time,
    }),
    OfficerAppEnquiryCreated: loose({ enquiryId: uuid, status: enqStatus }),
    OfficerAppEnquiryDetail: loose({
      enquiryId: uuid,
      personName: str,
      mobile: str,
      district: named,
      taluka: named,
      village: nstr,
      addressLandmark: nstr,
      cropsOfInterest: nstr,
      enquiryDetails: str,
      status: enqStatus,
      createdAt: time,
      closingRemarks: nstr,
      closedAt: ntime,
      closedBy: nstr,
      visits: arr(loose({ visitId: uuid, visitedAt: time, purpose: str, locationFlag: flag })),
    }),
    OfficerAppEnquiryClosed: loose({ enquiryId: uuid, status: enqStatus, closedAt: ntime }),
    OfficerAppVisit: loose({
      visitId: uuid,
      visitedAt: time,
      visitType,
      farmer: nobj(loose({ id: uuid, name: str })),
      enquiry: nobj(loose({ id: uuid, name: str })),
      village: nstr,
      purpose: named,
      thumbnailKey: nstr,
      thumbnailUrl: nstr,
      locationFlag: flag,
      criticalFollowUp: bool,
    }),
    OfficerAppVisitRecorded: obj({ visitId: uuid, visitedAt: time, distanceFromFarmM: nint, locationFlag: flag }),
    OfficerAppVisitDetail: loose({
      visitId: uuid,
      visitType,
      farmer: nobj(loose({ id: uuid, name: str, mobile: str, village: str })),
      enquiry: nobj(loose({ id: uuid, name: str, mobile: str, village: nstr })),
      assignedVisitId: nuuid,
      criticalFollowUp: bool,
      purpose: named,
      activitiesPerformed: str,
      visitOutcome: str,
      nextFollowUpDate: ndate,
      remarks: nstr,
      visitedAt: time,
      photos: arr(appPhoto),
      location,
      distanceFromFarmM: nint,
      locationFlag: flag,
      adminRemarks: nstr,
    }),
    OfficerAppAssignedVisit: loose({
      assignedVisitId: uuid,
      targetType: str,
      farmer: nobj(loose({ id: uuid, name: str, village: str })),
      enquiry: nobj(loose({ id: uuid, name: str, village: nstr })),
      dueDate: date,
      instructions: str,
      status: avStatus,
      assignedBy: str,
    }),
    OfficerAppAssignedVisitDetail: loose({
      assignedVisitId: uuid,
      targetType: str,
      dueDate: date,
      instructions: str,
      status: avStatus,
      assignedBy: str,
      assignedAt: time,
      completedVisitId: nuuid,
      cancelledAt: ntime,
      cancelReason: nstr,
    }),
    OfficerAppCriticalFarmer: loose({
      farmerId: uuid,
      name: str,
      village: str,
      priority,
      reason: nstr,
      complaintReference: nstr,
      followUpStatus: fuStatus,
      lastActivityAt: time,
    }),
    OfficerAppCriticalFarmerDetail: loose({
      farmer: loose({ id: uuid, name: str, mobile: str, village: str }),
      priority,
      reason: nstr,
      complaintReference: nobj(loose({ ticketNo: str, requestType: str, type: str, subject: str })),
      dateMarked: time,
      markedBy: str,
      adminRemarks: nstr,
      followUpStatus: fuStatus,
      lastActivityAt: time,
      followUps: arr(loose({ id: uuid, type: str, details: nstr, at: time, by: str, visitId: nuuid, adminRemarks: nstr })),
    }),
    OfficerAppFollowUpSaved: obj({ followUpId: uuid, followUpStatus: fuStatus, at: time }),
    OfficerAppDistributor: loose({
      distributorId: uuid,
      firmName: str,
      ownerName: str,
      role: str,
      area: loose({ division: nstr, block: nstr, village: nstr }),
      mobile: str,
      summary: obj({ totalVisits: int, completedTasks: int, salesCount: int }),
    }),
    OfficerAppDistributorActivity: loose({
      distributor: loose({ id: uuid, firmName: str, ownerName: str, role: str, area: nstr, mobile: str }),
      summary: obj({ totalVisits: int, completedTasks: int, pendingTasks: int, overdueTasks: int, salesCount: int, farmerCount: int }),
      activities: arr(
        loose({ date, type: { type: 'string', enum: ['TASK', 'FARM_VISIT', 'SALE'] }, title: str, village: nstr, status: str }),
      ),
    }),
    OfficerAppWeeklyReport: loose({
      reportId: uuid,
      submittedAt: time,
      filesCount: int,
      coveredDistributorsCount: int,
      status: wrStatus,
      adminRemarks: nstr,
    }),
    OfficerAppWeeklyReportDetail: loose({
      reportId: uuid,
      submittedAt: time,
      status: wrStatus,
      files: arr(obj({ ...fileProps, url: str })),
      additionalInformation: nstr,
      coveredDistributors: arr(obj({ id: uuid, firmName: str })),
      adminRemarks: nstr,
      reviewedAt: ntime,
      clarificationAt: ntime,
    }),
    OfficerAppWeeklyReportSubmitted: obj({ reportId: uuid, status: wrStatus, submittedAt: time, coveredDistributorsCount: int }),
    OfficerAppAnnouncement: loose({
      announcementId: uuid,
      category,
      title: str,
      message: str,
      recognisedEmployee: loose({ id: uuid, name: str, photoKey: nstr, photoUrl: nstr, position: nstr }),
      period: str,
      rewardDetails: nstr,
      sentAt: ntime,
      sentBy: str,
    }),
  };
}

/** Step 19 response schemas: area alerts, crop results, dealer enquiries, ranking / usage and the Farmer App parts. */
function monitoringSchemas(): Record<string, Json> {
  const num = { type: 'number' };
  const date = { type: 'string', format: 'date' };
  const nobj = (o: Json) => ({ ...o, type: ['object', 'null'] });
  const named = obj({ id: uuid, name: str });
  const nnamed = nobj(named);
  const person = nobj(obj({ id: uuid, name: str }));
  const alertType = { type: 'string', enum: ['OUTSIDE_AREA', 'AREA_NOT_VERIFIED', 'CROSS_AREA'] };
  const reviewStatus = { type: 'string', enum: ['NEW', 'REVIEWED'] };
  const dealerStatus = { type: 'string', enum: ['NEW', 'UNDER_REVIEW', 'CONTACTED', 'APPROVED', 'REJECTED'] };
  const nearest = { type: 'string', enum: ['WITHIN_50_KM', 'MORE_THAN_50_KM'] };
  const contactAction = { type: 'string', enum: ['CALL', 'WHATSAPP', 'DIRECTIONS'] };
  const farmerRef = obj({ id: uuid, code: str, name: str, mobile: str, villagePath: str });
  const distRef = obj({ id: uuid, code: str, businessName: str, ownerName: str, tier: nnamed });
  const officerRef = obj({ id: uuid, code: str, name: str });
  const pin = nobj(obj({ latitude: num, longitude: num }));
  const sale = obj({
    saleId: uuid,
    saleNo: str,
    saleAt: time,
    amount: num,
    areaResult: { type: 'string', enum: ['WITHIN_AREA', 'OUTSIDE_AREA', 'AREA_NOT_VERIFIED'] },
    distributor: distRef,
    farmer: obj({ id: uuid, code: str, name: str }),
    village: nobj(obj({ id: uuid, name: str, path: str })),
    invoice: nobj(obj({ id: uuid, billNo: str, state: { type: 'string', enum: ['ACTIVE', 'CANCELLED'] } })),
  });
  const areaAlert = {
    id: uuid,
    type: alertType,
    reviewStatus,
    remarks: nstr,
    reviewedAt: ntime,
    reviewedBy: person,
    createdAt: time,
    updatedAt: time,
    sale,
    areaAssignedTo: arr(obj({ id: uuid, code: str, businessName: str })),
    relatedSale: nobj(sale),
  };
  const cropResult = {
    id: uuid,
    submittedAt: time,
    farmer: farmerRef,
    officer: nobj(officerRef),
    distributor: nobj(distRef),
    crop: nnamed,
    otherCropName: nstr,
    plantation: nobj(obj({ id: uuid, label: str })),
    photoCount: int,
    thumbnailKey: str,
    productCount: int,
    deletedByFarmerAt: ntime,
  };
  const dealerEnquiry = {
    id: uuid,
    enquiryNo: str,
    submittedAt: time,
    status: dealerStatus,
    applicant: obj({ name: str, mobile: str }),
    district: nnamed,
    taluka: nnamed,
    village: nnamed,
    farmer: obj({ id: uuid, code: str, name: str, deleted: bool }),
    answers: obj({ existingSctUser: bool, farmerLicense: bool, krushisevaLicense: bool, nearestDistributor: nearest }),
    adminRemarks: nstr,
    statusChangedAt: time,
    updatedAt: time,
  };
  const totals = { visits: int, totalTimeSec: int, avgTimeSec: int };
  const rules = obj({ newVisitGapMinutes: int, minSessionSeconds: int, sessionCapMinutes: int });
  const appDistributor = {
    id: uuid,
    name: str,
    firmName: str,
    phone: str,
    whatsapp: str,
    town: nstr,
    isVerified: bool,
  };
  return {
    AreaAlertCounts: obj({
      new: int,
      reviewed: int,
      byType: obj(Object.fromEntries(alertType.enum.map((t) => [t, obj({ new: int, total: int })]))),
    }),
    AreaAlert: obj(areaAlert),
    AreaAlertDetail: obj({
      ...areaAlert,
      linkedAlerts: arr(obj({ id: uuid, type: alertType, reviewStatus, saleNo: str, saleAt: time })),
    }),
    CropResultOptions: obj({ crops: arr(named) }),
    CropResult: obj(cropResult),
    CropResultDetail: obj({
      ...cropResult,
      photoKeys: arr(str),
      products: arr(named),
      description: nstr,
      plantationInfo: nobj(obj({ id: uuid, cropName: str, variety: nstr, farmName: str, plantationDate: date })),
    }),
    DealerEnquiryCounts: obj({ ...Object.fromEntries(dealerStatus.enum.map((s) => [s, int])), total: int }),
    DealerEnquiry: obj(dealerEnquiry),
    DealerEnquiryDetail: obj({
      ...dealerEnquiry,
      history: arr(
        obj({
          id: uuid,
          fromStatus: { type: ['string', 'null'], enum: [...dealerStatus.enum, null] },
          toStatus: dealerStatus,
          remarks: nstr,
          actorKind: { type: 'string', enum: ['FARMER', 'ADMIN'] },
          actor: person,
          at: time,
        }),
      ),
      allowedStatuses: arr(dealerStatus),
      previous: arr(obj({ id: uuid, enquiryNo: str, status: dealerStatus, submittedAt: time })),
    }),
    RankingRow: obj({
      rank: int,
      farmer: obj({ id: uuid, code: str, name: str, mobile: str, villagePath: str, photoKey: nstr }),
      officer: nobj(officerRef),
      distributor: nobj(distRef),
      ...totals,
      lastActiveAt: ntime,
    }),
    FarmerUsage: obj({
      allTime: obj({ ...totals, firstSessionAt: ntime, lastActiveAt: ntime }),
      last30Days: obj(totals),
      rules,
      sessions: arr(obj({ id: uuid, startedAt: time, endedAt: time, foregroundSec: int, counted: bool, countedSec: int })),
      contacts: arr(obj({ id: uuid, at: time, action: contactAction, distributor: obj({ id: uuid, code: str, businessName: str }) })),
    }),
    UsageRules: rules,
    UsageSessionsResult: obj({ accepted: int, duplicates: int, rejected: int }),
    FarmerAppDistributor: nobj(obj(appDistributor)),
    FarmerAppDistributorItem: obj({ ...appDistributor, distanceKm: { type: ['number', 'null'] }, location: pin }),
    FarmerAppDistributorDetail: obj({
      id: uuid,
      name: str,
      firmName: str,
      phone: str,
      whatsapp: str,
      address: nstr,
      talukasServed: arr(str),
      workingHours: { type: 'null' },
      location: pin,
      isVerified: bool,
    }),
    FarmerAppContactLogged: obj({ logged: { type: 'boolean', const: true } }),
    FarmerAppCropResultOptions: obj({
      plantations: arr(obj({ id: uuid, label: str, cropName: str })),
      products: arr(named),
    }),
    FarmerAppCropResult: obj({
      cropResultId: uuid,
      cropName: nstr,
      plantationName: nstr,
      otherCropName: nstr,
      firstPhotoUrl: nstr,
      photoCount: int,
      submittedOn: time,
    }),
    FarmerAppCropResultDetail: obj({
      cropResultId: uuid,
      plantation: nobj(named),
      otherCropName: nstr,
      photos: arr(obj({ fileKey: str, url: str })),
      products: arr(named),
      description: nstr,
      submittedOn: time,
    }),
    FarmerAppCropResultSubmitted: obj({ cropResultId: uuid, submittedOn: time }),
    FarmerAppCropResultDeleted: obj({ cropResultId: uuid }),
    FarmerAppDealerForm: obj({
      applicant: obj({ name: str, mobileMasked: str, district: nstr, taluka: nstr }),
      currentEnquiry: nobj(
        obj({
          enquiryId: uuid,
          enquiryNo: str,
          status: dealerStatus,
          submittedOn: time,
          statusHistory: arr(obj({ status: dealerStatus, at: time })),
        }),
      ),
      canSubmitNew: bool,
      questions: arr(obj({ questionId: str, text: str, options: arr(str) })),
    }),
    FarmerAppDealerEnquirySubmitted: obj({ enquiryId: uuid, enquiryNo: str, status: { type: 'string', const: 'NEW' }, submittedOn: time }),
  };
}

/** Step 20 response schemas: the dashboard views (widgets null without their section permission) and reports. */
function reportsSchemas(): Record<string, Json> {
  const date = { type: 'string', format: 'date' };
  const ndate = { type: ['string', 'null'], format: 'date' };
  const num = { type: 'number' };
  const widget = (description: string) => ({ type: ['object', 'null'], description, additionalProperties: true });
  const list = (description: string) => ({ type: ['array', 'null'], description, items: { type: 'object', additionalProperties: true } });
  const period = obj({ from: date, to: date });
  const app = { type: 'string', enum: ['farmer', 'distributor', 'officer'] };
  const exportStatus = { type: 'string', enum: ['QUEUED', 'PROCESSING', 'READY', 'FAILED', 'EXPIRED'] };
  const columnKind = { type: 'string', enum: ['text', 'number', 'money', 'percent', 'duration', 'date', 'datetime', 'boolean', 'status'] };
  const column = obj({ key: str, label: str, kind: columnKind, labels: { type: 'object', additionalProperties: str } }, [
    'key',
    'label',
    'kind',
  ]);
  const option = obj({ value: str, label: str });
  const filter = obj(
    {
      key: str,
      label: str,
      kind: {
        type: 'string',
        enum: ['location', 'officer', 'distributor', 'tier', 'designation', 'crop', 'product', 'master', 'select', 'multi'],
      },
      options: arr(option),
      master: str,
      required: bool,
      defaultValue: str,
    },
    ['key', 'label', 'kind'],
  );
  const summaryItem = obj({ key: str, label: str, value: num, kind: { type: 'string', enum: ['number', 'money', 'percent'] } });
  const withActive = (extra: Json = {}) => arr(obj({ id: uuid, name: str, isActive: bool, ...extra }));
  const appRecords = { type: 'array', items: { type: 'object', additionalProperties: true } };
  const counts = { type: 'object', additionalProperties: num };
  return {
    FarmerDashboard: obj({
      period,
      generatedAt: time,
      filters: obj({ locationId: nuuid }),
      farmers: widget('total, active, newInPeriod, newBadge (farmers:list)'),
      registrations: widget('registrations per day (≤ 62 days) or month in the period, by source (farmers:list)'),
      unassigned: widget('farmers without an Officer / Distributor now, with reasons (farmers:list)'),
      byDistrict: widget('farmers per district (farmers:list)'),
      network: {
        type: 'object',
        description: 'active Officers / Distributors (null figures without officers:list / distributors:list)',
        additionalProperties: true,
      },
      pendingContent: widget('farmer education items pending (edu_farmer:list)'),
      schedule: widget('activities due / completed / missed in the period, compliance %, due and missed today (schedule_monitoring:list)'),
      lateRegistrations: widget('late registration alerts open / in the period (schedule_alerts:list)'),
      tickets: widget('tickets open / in progress / unassigned / created in the period, repeated complaints (support_tickets:list)'),
      visitRequests: widget('farmer visit requests scheduled / done / not completed (farmer_visit_requests:list)'),
      cropResults: widget('crop results in the period (crop_results:list)'),
      dealerEnquiries: widget('dealer enquiries new / open / in the period (dealer_enquiries:list)'),
      topFarmers: list('top 5 farmers by app visits in the period (farmer_ranking:list)'),
    }),
    DistributorDashboard: obj({
      period,
      generatedAt: time,
      filters: obj({ tierId: nuuid, locationId: nuuid }),
      network: widget('Distributors by role and account status (distributors:list)'),
      verification: widget('pending verification / activation / change requests'),
      farmersLinked: widget('farmers per Distributor, without a Distributor'),
      products: widget('active products, pricing incomplete (products:list)'),
      orders: widget('orders in the period by status, value, to process (orders:list)'),
      farmerSales: widget('farmer sales in the period by area result (invoices:list)'),
      invoices: widget('POI / FSI invoices in the period, cancelled (invoices:list)'),
      payments: widget('payments in the period by mode, reversed (payments:list)'),
      tasks: widget('Distributor tasks by status (distributor_tasks:list)'),
      farmVisits: widget('farm visits in the period (farm_visits:list)'),
      visitRequests: widget('Distributor visit requests (distributor_visit_requests:list)'),
      learning: widget('Distributor education completion (edu_distributor:list)'),
      meetings: widget('Distributor meetings: upcoming, last (meetings:list)'),
      queries: widget('Distributor queries open / in progress (distributor_queries:list)'),
      areaAlerts: widget('area alerts new / in the period (area_alerts:list)'),
    }),
    OfficerDashboard: obj({
      period,
      generatedAt: time,
      officers: widget('Officers by status and position (officers:list)'),
      tasksToday: widget('Officer tasks ending today by status (officer_tasks:list)'),
      taskReports: widget('task reports in the period (officer_task_reports:list)'),
      visits: widget('Officer visits in the period by type, location mismatch (officer_visits:list)'),
      criticalFarmers: widget('high / critical farmers and follow-ups (critical_farmers:list)'),
      distributors: widget('Distributors with / without an Officer (officer_distributor_map:list)'),
      weeklyReports: widget('weekly reports by status (weekly_reports:list)'),
      recognitions: list('recent recognitions (recognitions:list)'),
    }),
    ReportTypeInfo: obj({
      type: str,
      app,
      title: str,
      description: str,
      sectionKeys: arr(str),
      date: { oneOf: [obj({ label: str, required: bool }), { type: 'null' }] },
      maxRangeMonths: { type: ['integer', 'null'] },
      filters: arr(filter),
      columns: arr(column),
      formats: arr({ type: 'string', enum: ['csv', 'xlsx'] }),
      canExport: bool,
    }),
    ReportOptions: obj({
      tiers: withActive(),
      designations: withActive(),
      crops: withActive(),
      products: withActive({ code: str }),
      masters: { type: 'object', additionalProperties: withActive() },
    }),
    ReportPartyRef: obj({ id: uuid, code: str, name: str, detail: nstr }),
    ReportResult: obj({
      type: str,
      app,
      title: str,
      period: obj({ from: ndate, to: ndate }),
      columns: arr(column),
      summary: arr(summaryItem),
      rows: arr({ type: 'object', description: 'column key → cell (string | number | boolean | null)', additionalProperties: true }),
      generatedAt: time,
    }),
    ReportExport: obj({
      id: uuid,
      app,
      type: str,
      title: str,
      format: { type: 'string', enum: ['csv', 'xlsx'] },
      status: exportStatus,
      filters: { type: 'object', additionalProperties: str },
      rowCount: { type: ['integer', 'null'] },
      fileName: nstr,
      sizeBytes: { type: ['integer', 'null'] },
      error: nstr,
      requestedAt: time,
      completedAt: ntime,
      expiresAt: ntime,
    }),
    AppReportType: obj({ type: str, name: str }),
    AppReportJob: obj({ jobId: uuid, status: exportStatus, format: { const: 'EXCEL' }, fileUrl: str, expiresInSec: int }, ['jobId']),
    DistributorAppReport: obj({ summary: counts, records: appRecords }),
    OfficerAppReport: obj({ totals: counts, records: appRecords }),
  };
}

function inlineSchema(text: string): Json {
  const props: Json = {};
  for (const m of text.matchAll(/(\w+):\s*(number|string\[\]|string)/g)) {
    props[m[1]!] = m[2] === 'number' ? int : m[2] === 'string' ? str : arr(str);
  }
  return obj(props);
}

function dataSchema(response: string): { data: Json; paginated: boolean } {
  if (response === 'null') return { data: { type: 'null' }, paginated: false };
  if (response.startsWith('{')) return { data: inlineSchema(response), paginated: false };
  if (response.endsWith('[]!')) return { data: arr(ref(response.slice(0, -3))), paginated: false };
  if (response.endsWith('[]')) return { data: arr(ref(response.slice(0, -2))), paginated: true };
  return { data: ref(response), paginated: false };
}

function successResponse(r: RouteDoc): Json {
  if (r.response === 'csv') {
    return { description: 'CSV file (UTF-8 with BOM), streamed', content: { 'text/csv': { schema: str } } };
  }
  if (r.response === 'export') {
    return {
      description: 'CSV (UTF-8 with BOM) or Excel file, by format',
      content: {
        'text/csv': { schema: str },
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { schema: { type: 'string', format: 'binary' } },
      },
    };
  }
  if (r.response === 'html') {
    return { description: 'Self-contained HTML document', content: { 'text/html': { schema: str } } };
  }
  if (r.response === 'raw') {
    return { description: 'OpenAPI 3.1 document', content: { 'application/json': { schema: { type: 'object' } } } };
  }
  const { data, paginated } = dataSchema(r.response);
  const envelope = obj({ success: { const: true }, data, message: str, ...(paginated ? { meta: ref('PaginationMeta') } : {}) }, [
    'success',
    'data',
    ...(paginated ? ['meta'] : []),
  ]);
  return { description: r.status === 201 ? 'Created' : 'OK', content: { 'application/json': { schema: envelope } } };
}

const errorResponses: Record<number, string> = {
  400: 'Business rule refused the request (e.g. a system record, an invalid reset token)',
  401: 'Missing/invalid/expired token (UNAUTHORIZED, INVALID_TOKEN, TOKEN_EXPIRED, TOKEN_STALE, SESSION_REVOKED, ACCOUNT_INACTIVE)',
  403: 'Missing permission, OWN scope does not cover the record, or the escalation guard refused (FORBIDDEN); Distributor app: no usable distributor profile (FORBIDDEN) or the profile is not approved yet (PROFILE_NOT_APPROVED, details[0] = { field: "profileStatus", message: <verification status> }); Farmer app: no linked live farmer profile, not ACTIVE, or login off (FORBIDDEN); Officer app: not an officer, no linked live officer profile, not ACTIVE, or login off (FORBIDDEN)',
  404: 'Not found (also for soft-deleted records)',
  409: 'Conflict: duplicate value or the record is still in use (CONFLICT)',
  422: 'Validation failed (VALIDATION_ERROR) with field details',
  423: 'Account locked after too many failed sign-ins (ACCOUNT_LOCKED)',
  413: 'File too large (FILE_TOO_LARGE)',
  426: 'App too old (FORCE_UPDATE, Farmer App API §5.5): X-App-Version is below Settings app.<app>.minVersion (app from X-App-Type; /farmer/* = farmer). details: minVersion, and storeUrl for X-Platform (else storeUrl.android / storeUrl.ios) when configured. Missing or unparsable X-App-Version is never blocked',
  429: 'Rate limit exceeded; OTP_BLOCKED (details retryAfterSec, Retry-After header) on the OTP routes',
  503: 'An external service failed (THIRD_PARTY_ERROR), e.g. the SMS provider or the geocoder',
};

const OTP_SEND_ROUTES = [
  '/auth/otp/request',
  '/auth/otp/resend',
  '/farmer/profile/mobile/request-otp',
  '/farmer/account/delete/request-otp',
];
const OTP_ROUTES = [...OTP_SEND_ROUTES, '/auth/otp/verify', '/farmer/profile/mobile/verify', '/farmer/account'];

/** Paths behind forceUpdateGuard (routes.ts), i.e. the mobile-app routes that can answer 426 FORCE_UPDATE. */
const FORCE_UPDATE_PATHS = ['/auth/otp/', '/auth/token/refresh', '/common/', '/farmer/'];

function errorCodes(r: RouteDoc): number[] {
  const codes = new Set<number>();
  if (r.auth !== 'public') codes.add(401);
  if (
    r.permissions?.length ||
    ['/distributor/', '/farmer/', '/officer/'].some((p) => r.path.startsWith(p)) ||
    (r.path.startsWith('/common/') && r.auth === 'bearer')
  )
    codes.add(403);
  if (['{id}', '{token}', '{taskId}', '{distributorId}', '{villageId}', '{type}'].some((p) => r.path.includes(p))) codes.add(404);
  if (r.body || r.query || r.path.includes('{id}')) codes.add(422);
  if (['post', 'put', 'patch', 'delete'].includes(r.method) && r.auth === 'bearer') {
    codes.add(400);
    codes.add(409);
  }
  if (r.path === '/auth/login') [403, 423, 429].forEach((c) => codes.add(c));
  if (['/auth/forgot-password', '/auth/reset-password'].includes(r.path)) codes.add(429);
  if (r.path === '/auth/reset-password') codes.add(400);
  if (OTP_ROUTES.includes(r.path)) codes.add(429);
  if (OTP_SEND_ROUTES.includes(r.path) || r.path === '/common/geocode/reverse') codes.add(503);
  if (['/auth/otp/request', '/auth/otp/resend', '/auth/otp/verify'].includes(r.path)) [403, 409].forEach((c) => codes.add(c));
  if (r.path === '/common/uploads/presign') codes.add(413);
  if (FORCE_UPDATE_PATHS.some((p) => r.path.startsWith(p)) && r.path !== '/common/app-config') codes.add(426);
  return [...codes].sort();
}

function operation(r: RouteDoc): Json {
  const notes = [
    r.description,
    r.permissions?.length
      ? `**Requires:** ${r.permissions.map((p) => `\`${p}\``).join(' and ')}.`
      : r.auth === 'bearer'
        ? 'Any signed-in user.'
        : undefined,
  ].filter(Boolean);
  const params = [
    ...(r.path.match(/\{(\w+)\}/g) ?? []).map((p) => ({
      name: p.slice(1, -1),
      in: 'path',
      required: true,
      schema: p === '{id}' ? uuid : str,
    })),
    ...(r.query ? queryParameters(r.query) : []),
  ];
  const responses: Json = { [r.status ?? 200]: successResponse(r) };
  for (const code of errorCodes(r)) {
    responses[code] = { description: errorResponses[code], content: { 'application/json': { schema: ref('Error') } } };
  }
  return {
    tags: [r.tag],
    summary: r.summary,
    ...(notes.length ? { description: notes.join('\n\n') } : {}),
    operationId: operationId(r),
    ...(params.length ? { parameters: params } : {}),
    ...(r.body
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: jsonSchema(r.body), ...(r.example ? { example: r.example } : {}) } },
          },
        }
      : {}),
    security: r.auth === 'bearer' ? [{ bearerAuth: [] }] : r.auth === 'cookie' ? [{ refreshCookie: [] }] : [],
    'x-permissions': r.permissions ?? [],
    responses,
  };
}

export function operationId(r: RouteDoc): string {
  if (r.operationId) return r.operationId;
  const words = r.path
    .split('/')
    .filter(Boolean)
    .map((seg) => (seg.startsWith('{') ? 'ById' : seg.replace(/[-.](\w)/g, (_, c: string) => c.toUpperCase())));
  const name = [r.method, ...words].map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('');
  return name === 'get' ? 'getApiInfo' : name;
}

export const isServerRoot = (path: string) => path === '/health' || path.startsWith('/health/');

/** The OpenAPI 3.1 document for the whole API. */
export function buildOpenApiDocument(): Json {
  const paths: Record<string, Json> = {};
  for (const r of apiRoutes) {
    const item = (paths[r.path] ??= isServerRoot(r.path)
      ? { servers: [{ url: '/', description: 'Server root (not under the API prefix)' }] }
      : {});
    item[r.method] = operation(r);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'RBAC Management API',
      version: '1.0.0',
      description: [
        'Dynamic role-based access control: users, roles, modules, actions, permissions (ALL / OWN scope), menus and an audit trail.',
        '',
        '**Authentication.** `POST /auth/login` returns a short-lived access token (send it as `Authorization: Bearer …`) and sets an HTTP-only refresh cookie. ' +
          'When a request fails with 401 `TOKEN_EXPIRED` or `TOKEN_STALE` (your permissions changed), call `POST /auth/refresh` and retry once.',
        '',
        '**Envelope.** Success: `{ success: true, data, message?, meta? }`. Error: `{ success: false, error: { code, message, details?, requestId } }`.',
        '',
        '**Permissions.** Each operation lists the permission keys it needs under `x-permissions`. A Super Admin holds every permission.',
      ].join('\n'),
    },
    servers: [{ url: env.API_PREFIX, description: 'This server' }],
    tags: [...new Set(apiRoutes.map((r) => r.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        refreshCookie: { type: 'apiKey', in: 'cookie', name: env.REFRESH_COOKIE_NAME },
      },
      schemas,
    },
  };
}
