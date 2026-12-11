import { z } from 'zod';
import { mobileSchema, optionalEmail, optionalText, personName, profileListQuery } from '../profiles/profiles.shared';

const districtIds = z
  .array(z.uuid('Invalid location id'))
  .max(200)
  .transform((ids) => [...new Set(ids)]);

export const listOfficersQuery = profileListQuery(['createdAt', 'code', 'firstName', 'mobile'], {
  designationId: z.uuid().optional(),
  /** Officers covering this District. */
  districtId: z.uuid().optional(),
});

const employeeId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9-]{3,20}$/, 'Employee ID: 3–20 letters, digits or hyphens');
/** 18 or older today. */
const dateOfBirth = z.iso.date('Use YYYY-MM-DD').refine((d) => {
  const t = new Date();
  const adult = new Date(Date.UTC(t.getUTCFullYear() - 18, t.getUTCMonth(), t.getUTCDate())).toISOString().slice(0, 10);
  return d <= adult && d >= '1900-01-01';
}, 'The officer must be 18 or older');
const address = z.string().trim().min(10, 'Address: 10–250 characters').max(250);
/** fileKey of an OFFICER_PHOTO upload (JPG / PNG). */
const photoKey = z.string().trim().min(5).max(200);

/** Officer fields per Officer PRD A03 (C7): photo, employee ID, date of birth and address are mandatory. */
export const createOfficerSchema = z.strictObject({
  employeeId,
  photoKey,
  dateOfBirth,
  address,
  firstName: personName,
  lastName: optionalText(100),
  mobile: mobileSchema,
  email: optionalEmail,
  designationId: z.uuid().nullable().optional(),
  districtIds: districtIds.default([]),
  userId: z.uuid().nullable().optional(),
});

export const updateOfficerSchema = z.strictObject({
  employeeId: employeeId.optional(),
  photoKey: photoKey.optional(),
  dateOfBirth: dateOfBirth.optional(),
  address: address.optional(),
  firstName: personName.optional(),
  lastName: optionalText(100),
  mobile: mobileSchema.optional(),
  email: optionalEmail,
  designationId: z.uuid().nullable().optional(),
  districtIds: districtIds.optional(),
});

export const deactivatePreviewSchema = z.strictObject({ replacementOfficerId: z.uuid() });
export const deactivateSchema = z.strictObject({
  replacementOfficerId: z.uuid(),
  reason: z.string().trim().min(5, 'Reason: 5–500 characters').max(500),
});

export type ListOfficersQuery = z.infer<typeof listOfficersQuery>;
export type CreateOfficerInput = z.infer<typeof createOfficerSchema>;
export type UpdateOfficerInput = z.infer<typeof updateOfficerSchema>;
