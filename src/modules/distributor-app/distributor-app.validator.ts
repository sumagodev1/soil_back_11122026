import { z } from 'zod';
import { profileFields, SENSITIVE_FIELDS, sensitiveChangesSchema, type SensitiveField } from '../distributor-verification/profile.shared';
import { mobileSchema, optionalText } from '../profiles/profiles.shared';

/** Distributor app: own business profile (Development Plan D1.1–D1.7; step 12). */
const useChangeRequest = z.never({ error: 'Use a change request to change this field' }).optional();
const nonSensitive = Object.fromEntries(
  Object.entries(profileFields).filter(([k]) => !(SENSITIVE_FIELDS as readonly string[]).includes(k)),
) as Omit<typeof profileFields, SensitiveField>;
const blocked = Object.fromEntries(SENSITIVE_FIELDS.map((k) => [k, useChangeRequest])) as Record<SensitiveField, typeof useChangeRequest>;

/** Approved profile, direct edit: non-sensitive fields only (a sensitive key is refused with 422 "Use a change request"). */
export const directEditSchema = z.strictObject({ ...nonSensitive, ...blocked });

export const submitSchema = z.strictObject({});

export const checkMobileSchema = z.strictObject({ mobile: mobileSchema });

export const createChangeRequestSchema = z.strictObject({
  changes: sensitiveChangesSchema,
  note: optionalText(500),
});

export const ownChangeRequestsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export type DirectEditInput = z.infer<typeof directEditSchema>;
export type CreateChangeRequestInput = z.infer<typeof createChangeRequestSchema>;
export type OwnChangeRequestsQuery = z.infer<typeof ownChangeRequestsQuery>;
