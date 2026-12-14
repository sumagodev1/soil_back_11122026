import type { RouteDoc } from './apiRoutes';
import { distributorLanguageSchema } from '../modules/distributor-app/distributor-app.account.routes';

/**
 * Distributor App API docs: group "auth" — D1.8 language and D1.9 territory. A1–A4 with `X-App-Type: distributor`
 * share the /auth routes documented in farmerAppAuthApiRoutes.ts (Distributor rules in their descriptions).
 * Spread into sctApiRoutes.ts; component schemas from distributorAuthSchemas() are spread into openapi.ts components.
 */
const TAG = 'Distributor App';
const DIST_APP =
  'Distributor app: the user must hold the DISTRIBUTOR role and be linked to a live distributor profile (account not suspended / deactivated, login on), otherwise 403.';

export const distributorAuthApiRoutes: RouteDoc[] = [
  {
    method: 'put',
    path: '/distributor/profile/language',
    tag: TAG,
    summary: 'Update the app language (D1.8)',
    description: `${DIST_APP} Works before approval. language: mr | hi | en (422 body.language "Choose Marathi, Hindi or English."). Saved as the Distributor app language of the account (returned as user.language by A3 / A4 and used for push / notification text). An unchanged value writes nothing. The app also switches Accept-Language from the next call.`,
    auth: 'bearer',
    body: distributorLanguageSchema,
    response: 'DistributorLanguage',
    example: { language: 'mr' },
    operationId: 'distributorAppUpdateLanguage',
  },
  {
    method: 'get',
    path: '/distributor/territory',
    tag: TAG,
    summary: 'My territory: assigned areas (D1.9)',
    description: `${DIST_APP} Approved profiles only (403 PROFILE_NOT_APPROVED, details[0] = { field: "profileStatus", message: <status> }). Read-only: only the caller's own assigned areas. areaLevel = the role's area level. Each area: its level and the names of its State / Division / District / Block (an area of that level names itself; null when the location tree has no such level), assignedFrom (IST date) and boundaryAvailable (always false: no boundaries are stored). Sorted by Division, District, Block, name. No areas → areas [] and message "No area has been assigned yet. Please contact SCT Admin."`,
    auth: 'bearer',
    response: 'DistributorTerritory',
    operationId: 'distributorAppTerritory',
  },
];

export function distributorAuthSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const level = { type: 'string', enum: ['STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'] };
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  return {
    DistributorLanguage: obj({ language: { type: 'string', enum: ['mr', 'hi', 'en'] } }),
    DistributorTerritory: obj({
      areaLevel: level,
      areas: {
        type: 'array',
        items: obj({
          areaId: uuid,
          name: str,
          level,
          state: nstr,
          division: nstr,
          district: nstr,
          block: { ...nstr, description: 'Taluka / Block' },
          assignedFrom: { type: 'string', format: 'date' },
          boundaryAvailable: { type: 'boolean', const: false },
        }),
      },
    }),
  };
}
