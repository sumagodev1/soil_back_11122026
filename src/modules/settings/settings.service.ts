import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { SETTINGS, SETTINGS_BY_KEY, type SettingDef } from './settings.catalog';

type Value = number | boolean | string;

/** Checks a value against its definition; returns the clean value or throws a 400 with the reason. */
export function checkValue(def: SettingDef, raw: unknown): Value {
  switch (def.type) {
    case 'int': {
      if (typeof raw !== 'number' || !Number.isInteger(raw)) throw new BadRequestError(`${def.label}: a whole number is required`);
      if (raw < def.min! || raw > def.max!) throw new BadRequestError(`${def.label}: from ${def.min} to ${def.max}`);
      return raw;
    }
    case 'bool':
      if (typeof raw !== 'boolean') throw new BadRequestError(`${def.label}: true or false`);
      return raw;
    case 'time':
      if (typeof raw !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) throw new BadRequestError(`${def.label}: a time as HH:MM`);
      return raw;
    case 'enum':
      if (typeof raw !== 'string' || !def.options!.some((o) => o.value === raw))
        throw new BadRequestError(`${def.label}: not an allowed value`);
      return raw;
    case 'text': {
      if (typeof raw !== 'string') throw new BadRequestError(`${def.label}: text is required`);
      const v = raw.trim();
      if (v.length > (def.maxLength ?? 200)) throw new BadRequestError(`${def.label}: at most ${def.maxLength} characters`);
      return v;
    }
  }
}

async function current() {
  const rows = await prisma.appSetting.findMany();
  return new Map(rows.map((r) => [r.key, r]));
}

/** Read a setting's effective value (for use by other SCT modules). */
/** `db`: pass the transaction client when reading inside a transaction (one pooled connection is enough). */
export async function getSetting<T extends Value>(key: string, db: Pick<typeof prisma, 'appSetting'> = prisma): Promise<T> {
  const def = SETTINGS_BY_KEY.get(key);
  if (!def) throw new Error(`Unknown setting ${key}`);
  const row = await db.appSetting.findUnique({ where: { key } });
  return (row ? row.value : def.default) as T;
}

/** SCT settings. Changes apply to new records and are audited. Protected by settings:view / settings:edit. */
export const settingsService = {
  async list() {
    const stored = await current();
    return SETTINGS.map((def) => {
      const row = stored.get(def.key);
      return { ...def, value: (row?.value as Value | undefined) ?? def.default, changed: !!row, updatedAt: row?.updatedAt ?? null };
    });
  },

  async update(access: AccessContext, key: string, raw: unknown, reason: string | undefined, client: ClientInfo) {
    const def = SETTINGS_BY_KEY.get(key);
    if (!def) throw new NotFoundError('Setting');
    const value = checkValue(def, raw);
    const row = await prisma.appSetting.findUnique({ where: { key } });
    const before = (row?.value as Value | undefined) ?? def.default;
    if (before === value) return (await this.list()).find((s) => s.key === key)!;
    await prisma.$transaction(async (tx) => {
      // Back to the default = no stored row, so a later change of the default applies again.
      if (value === def.default) await tx.appSetting.deleteMany({ where: { key } });
      else
        await tx.appSetting.upsert({
          where: { key },
          create: { key, value, updatedById: access.userId },
          update: { value, updatedById: access.userId },
        });
      await auditService.log(
        {
          actorId: access.userId,
          action: 'SETTING_CHANGED',
          entityType: 'setting',
          entityId: key,
          oldValues: { value: before },
          newValues: { value, ...(reason ? { reason } : {}) },
          client,
        },
        tx,
      );
    });
    return (await this.list()).find((s) => s.key === key)!;
  },
};
