import { z } from 'zod';
import { FIELD_KEYS } from '../officer-app/officer-farmers.fields';

/** PUT /officer-field-permissions. Unknown keys → 422 body.enabledKeys "Unknown field: <key>"; duplicates removed. */
export const updateOfficerFieldPermissionsSchema = z.strictObject({
  enabledKeys: z
    .array(z.string('Field keys must be text').trim(), 'enabledKeys must be a list of field keys')
    .max(100)
    .superRefine((keys, ctx) => {
      for (const k of new Set(keys))
        if (!FIELD_KEYS.includes(k)) ctx.addIssue({ code: 'custom', message: `Unknown field: ${k}`, path: [] });
    })
    .transform((keys) => FIELD_KEYS.filter((k) => keys.includes(k))),
  reason: z
    .string()
    .trim()
    .max(500, 'Reason can be up to 500 characters.')
    .optional()
    .transform((v) => v || undefined),
});

export type UpdateOfficerFieldPermissionsInput = z.infer<typeof updateOfficerFieldPermissionsSchema>;
