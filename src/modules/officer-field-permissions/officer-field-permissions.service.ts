import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import type { ClientInfo } from '../../utils/requestContext';
import { EDITABLE_FIELDS_SETTING, enabledFields, FIELD_CATALOG, FIELD_KEYS } from '../officer-app/officer-farmers.fields';
import { SETTINGS_BY_KEY } from '../settings/settings.catalog';
import { saveSetting, SETTING_CHANGED, SETTING_ENTITY } from '../settings/settings.service';

/**
 * Admin Panel A19 "Farmer Field-level Permissions": which farmer fields Officers may edit in the Officer App (O4.5 /
 * O4.6). The single storage is the setting `officer.farmerEditableFields` (comma-separated keys, catalog order),
 * written through the settings path (same SETTING_CHANGED audit) plus a readable OFFICER_FIELD_PERMISSIONS_UPDATED entry.
 */
export const OFFICER_FIELD_PERMISSIONS_UPDATED = 'OFFICER_FIELD_PERMISSIONS_UPDATED';
export const OFFICER_FIELD_PERMISSIONS_ENTITY = 'officer_field_permissions';

export type FieldGroup = 'PERSONAL' | 'ADDRESS' | 'FARM';
export const FIELD_GROUPS: { code: FieldGroup; label: string; keys: string[] }[] = [
  {
    code: 'PERSONAL',
    label: 'Personal details',
    keys: ['firstName', 'lastName', 'mobile', 'dateOfBirth', 'language', 'whatsappConfirmed'],
  },
  { code: 'ADDRESS', label: 'Address & location', keys: ['address', 'farmAddress', 'farmLocation'] },
  { code: 'FARM', label: 'Farm details', keys: ['farmName', 'landArea', 'landUnitId', 'cropIds'] },
];
const GROUP_LABEL = new Map(FIELD_GROUPS.map((g) => [g.code, g.label]));
/** Catalog keys not listed in a group fall into FARM, so a new catalog field shows up without a code change here. */
const groupOf = (key: string): FieldGroup => FIELD_GROUPS.find((g) => g.keys.includes(key))?.code ?? 'FARM';

async function lastChange() {
  const log = await prisma.auditLog.findFirst({
    where: { action: SETTING_CHANGED, entityType: SETTING_ENTITY, entityId: EDITABLE_FIELDS_SETTING },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true, actor: { select: { id: true, firstName: true, lastName: true } } },
  });
  if (log) return { at: log.createdAt, by: log.actor };
  // Without an audit record, fall back to the stored row (e.g. written by a seed).
  const row = await prisma.appSetting.findUnique({ where: { key: EDITABLE_FIELDS_SETTING } });
  if (!row) return null;
  const by = row.updatedById
    ? await prisma.user.findUnique({ where: { id: row.updatedById }, select: { id: true, firstName: true, lastName: true } })
    : null;
  return { at: row.updatedAt, by };
}

export const officerFieldPermissionsService = {
  async get() {
    const [enabledKeys, change] = await Promise.all([enabledFields(), lastChange()]);
    const on = new Set(enabledKeys);
    return {
      fields: FIELD_KEYS.map((key) => {
        const group = groupOf(key);
        const d = FIELD_CATALOG[key]!;
        return { key, label: d.label, type: d.type, group, groupLabel: GROUP_LABEL.get(group)!, enabled: on.has(key) };
      }),
      enabledKeys,
      updatedAt: change ? change.at.toISOString() : null,
      updatedBy: change?.by ? { id: change.by.id, name: [change.by.firstName, change.by.lastName].filter(Boolean).join(' ') } : null,
    };
  },

  /** `enabledKeys`: validated, de-duplicated, in catalog order. Returns `changed: false` (nothing written) when unchanged. */
  async update(access: AccessContext, enabledKeys: string[], reason: string | undefined, client: ClientInfo) {
    const before = await enabledFields();
    if (before.join(',') === enabledKeys.join(',')) return { changed: false, data: await this.get() };
    const def = SETTINGS_BY_KEY.get(EDITABLE_FIELDS_SETTING)!;
    await saveSetting(access, def, enabledKeys.join(','), reason, client, (tx) =>
      auditService.log(
        {
          actorId: access.userId,
          action: OFFICER_FIELD_PERMISSIONS_UPDATED,
          entityType: OFFICER_FIELD_PERMISSIONS_ENTITY,
          entityId: EDITABLE_FIELDS_SETTING,
          oldValues: { enabledKeys: before },
          newValues: {
            enabledKeys,
            added: enabledKeys.filter((k) => !before.includes(k)),
            removed: before.filter((k) => !enabledKeys.includes(k)),
            ...(reason ? { reason } : {}),
          },
          client,
        },
        tx,
      ),
    );
    return { changed: true, data: await this.get() };
  },
};
