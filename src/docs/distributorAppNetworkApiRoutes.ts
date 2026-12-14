import type { RouteDoc } from './apiRoutes';
import { addSubordinateSchema, networkQuery } from '../modules/distributor-app/distributor-app.network.validator';

/**
 * Distributor App API docs: group "network" — My Network & Subordinates (D2.1–D2.4).
 * Spread into sctApiRoutes.ts; component schemas from distributorNetworkSchemas() are spread into openapi.ts components.
 */
const TAG = 'Distributor App';
const DIST_APP =
  'Distributor app: the user must hold the DISTRIBUTOR role and be linked to a live distributor profile (account not suspended / deactivated, login on), otherwise 403; the business profile must be approved (403 PROFILE_NOT_APPROVED).';
const BRANCH =
  'Only the connected branch is visible: the parent chain up to SCT Vedic, yourself and your direct / indirect subordinates. Siblings and other branches are never returned. Deactivated Distributors are hidden (their subordinates show under the nearest visible ancestor). statusBadge: null (Active) or INACTIVE (Pending Activation / Suspended). firmName is null for an account added from the app until its business profile names the firm. Seeing a Distributor never gives access to its farmers, sales or invoices.';

export const distributorNetworkApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/distributor/network',
    tag: TAG,
    summary: 'My network (D2.1)',
    description: `${DIST_APP} ${BRANCH} parents[]: SCT Vedic (type COMPANY) first, then down to the direct parent. self: own card with the number of visible direct subordinates. subordinates[]: the tree (children nested, by name). search (name / firm / mobile, contains) and roleId (a tier id) filter the subordinate tree only: a subordinate stays when it or one of its subordinates matches.`,
    auth: 'bearer',
    query: networkQuery,
    response: 'DistributorNetwork',
    operationId: 'distributorAppNetwork',
  },
  {
    method: 'get',
    path: '/distributor/network/child-roles',
    tag: TAG,
    summary: 'Allowed child roles (D2.3)',
    description: `${DIST_APP} Active roles (tiers) whose Parent Role is your role, when your role may add subordinates and your account is Active. Empty → hide Add Subordinate.`,
    auth: 'bearer',
    response: 'DistributorChildRole[]!',
    operationId: 'distributorAppNetworkChildRoles',
  },
  {
    method: 'get',
    path: '/distributor/network/{distributorId}',
    tag: TAG,
    summary: 'Network card (D2.2)',
    description: `${DIST_APP} ${BRANCH} One card of the connected branch (a parent, yourself or a subordinate); 404 for anyone else (another branch, a sibling, a deactivated or unknown account). parent: the nearest visible parent (distributorId null = SCT Vedic). subordinateCount only (never the list for a parent's card).`,
    auth: 'bearer',
    response: 'DistributorNetworkCard',
    operationId: 'distributorAppNetworkCard',
  },
  {
    method: 'post',
    path: '/distributor/network/subordinates',
    tag: TAG,
    summary: 'Add subordinate (D2.4)',
    description: `${DIST_APP} name 2–100 ("Enter a valid name (2–100 characters)."), mobile 10 digits starting 6–9, email optional ("Enter a valid email address."), roleId one of D2.3 (403 FORBIDDEN otherwise, also when you cannot add subordinates). 409 CONFLICT "This mobile number is already registered." when the mobile belongs to a live Distributor (or an Officer). Creates the account PENDING_ACTIVATION with you as parent, no areas (the Super Admin assigns areas and activates it), firm name = the person's name until the business profile is filled in. Message "Sent to SCT Admin for activation.". Admins who can list, open and activate Distributors (and every Super Admin) get DISTRIBUTOR_SUBORDINATE_ADDED_ADMIN; when the Super Admin activates it you get DISTRIBUTOR_SUBORDINATE_ACTIVATED (deep link MY_NETWORK). Audited as DISTRIBUTOR_CREATED (source DISTRIBUTOR_APP).`,
    auth: 'bearer',
    body: addSubordinateSchema,
    status: 201,
    response: 'DistributorSubordinateAdded',
    example: { name: 'Sachin Bhosale', mobile: '9890055522', email: null, roleId: '3f0c1a52-6a43-4f7e-9d43-0b8d2e7c1a07' },
    operationId: 'distributorAppAddSubordinate',
  },
];

// ── Component schemas (plain JSON schema; no import from openapi.ts) ────────
type Json = Record<string, unknown>;
const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const uuid = { type: 'string', format: 'uuid' };
const nuuid = { type: ['string', 'null'], format: 'uuid' };
const int = { type: 'integer' };
const obj = (properties: Json, required = Object.keys(properties)): Json => ({ type: 'object', properties, required });
const arr = (items: Json) => ({ type: 'array', items });
const badge = { type: ['string', 'null'], enum: ['INACTIVE', null] };
const card = { distributorId: uuid, name: str, firmName: nstr, role: str, mobile: str, villageCity: nstr };

export function distributorNetworkSchemas(): Record<string, Record<string, unknown>> {
  return {
    DistributorNetworkNode: obj({
      ...card,
      subordinateCount: int,
      statusBadge: badge,
      children: arr({ $ref: '#/components/schemas/DistributorNetworkNode' }),
    }),
    DistributorNetwork: obj({
      parents: arr({
        oneOf: [obj({ type: { type: 'string', const: 'COMPANY' }, name: str }), obj({ ...card, statusBadge: badge })],
      }),
      self: obj({ distributorId: uuid, name: str, firmName: nstr, role: str, subordinateCount: int }),
      subordinates: arr({ $ref: '#/components/schemas/DistributorNetworkNode' }),
    }),
    DistributorNetworkCard: obj({
      ...card,
      parent: obj({ distributorId: nuuid, name: str }),
      subordinateCount: int,
      statusBadge: badge,
    }),
    DistributorChildRole: obj({ roleId: uuid, name: str }),
    DistributorSubordinateAdded: obj({
      distributorId: uuid,
      accountStatus: { type: 'string', const: 'PENDING_ACTIVATION' },
      statusBadge: { type: 'string', const: 'INACTIVE' },
    }),
  };
}
