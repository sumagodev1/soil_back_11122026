import type { RouteDoc } from './apiRoutes';
import { FIELD_KEYS } from '../modules/officer-app/officer-farmers.fields';
import { updateOfficerFieldPermissionsSchema } from '../modules/officer-field-permissions/officer-field-permissions.validator';

/**
 * Admin Panel A19 "Farmer Field-level Permissions" (Masters → Officer Field Permissions). Spread into sctApiRoutes.ts;
 * component schemas from officerFieldPermissionsSchemas() are spread into openapi.ts components.
 */
const TAG = 'Officer Field Permissions';
const STORAGE =
  'Stored as Settings → officer.farmerEditableFields (comma-separated keys, catalog order), which the Officer App O4.5 / O4.6 read; that setting is hidden from GET /settings and PUT /settings/{key} refuses it (422).';

export const officerFieldPermissionsApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/officer-field-permissions',
    tag: TAG,
    summary: 'Farmer fields Officers may edit (A19)',
    description: `Every farmer field the Super Admin can enable for Officers, in catalog order, with its group (PERSONAL "Personal details", ADDRESS "Address & location", FARM "Farm details") and whether it is enabled. Every other field stays read-only for Officers; admin private notes are never shown to them. updatedAt / updatedBy: the last change (null = never changed). ${STORAGE} Keys: ${FIELD_KEYS.join(', ')}.`,
    auth: 'bearer',
    permissions: ['masters:list'],
    response: 'OfficerFieldPermissions',
  },
  {
    method: 'put',
    path: '/officer-field-permissions',
    tag: TAG,
    summary: 'Choose the farmer fields Officers may edit (A19)',
    description: `enabledKeys: the full list of enabled field keys (any order, duplicates removed; [] = none, all read-only). A key outside the catalog → 422 body.enabledKeys "Unknown field: <key>". reason ≤ 500 (optional). Unchanged list → 200 "No changes." and nothing is written. Otherwise the change applies immediately to the Officer App (O4.5 lists the new fields, O4.6 refuses disabled ones with 403) and is audited twice in one transaction: SETTING_CHANGED (entity setting / officer.farmerEditableFields, comma-separated values) and OFFICER_FIELD_PERMISSIONS_UPDATED (entity officer_field_permissions, before / after lists with added, removed and the reason). ${STORAGE}`,
    auth: 'bearer',
    permissions: ['masters:edit'],
    body: updateOfficerFieldPermissionsSchema,
    response: 'OfficerFieldPermissions',
    example: { enabledKeys: ['mobile', 'farmName', 'landArea', 'landUnitId'], reason: 'Officers verify farm details on visits.' },
  },
];

export function officerFieldPermissionsSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const key = { type: 'string', enum: FIELD_KEYS };
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  return {
    OfficerFieldPermissions: obj({
      fields: {
        type: 'array',
        items: obj({
          key,
          label: str,
          type: { type: 'string', enum: ['TEXT', 'MOBILE', 'DATE', 'BOOLEAN', 'ENUM', 'NUMBER', 'MASTER', 'MULTI_MASTER', 'LOCATION'] },
          group: { type: 'string', enum: ['PERSONAL', 'ADDRESS', 'FARM'] },
          groupLabel: str,
          enabled: { type: 'boolean' },
        }),
      },
      enabledKeys: { type: 'array', items: key, description: 'Enabled keys, catalog order' },
      updatedAt: { type: ['string', 'null'], format: 'date-time' },
      updatedBy: { type: ['object', 'null'], properties: { id: { type: 'string', format: 'uuid' }, name: str }, required: ['id', 'name'] },
    }),
  };
}
