import { z } from 'zod';

/**
 * Self-service profile fields only. strictObject rejects anything else (email, username,
 * isActive, roles, ...) so a user cannot change privileged fields on their own account.
 */
export const updateProfileSchema = z.strictObject({
  firstName: z.string().trim().min(1, 'First name is required').max(100),
  lastName: z.string().trim().max(100).nullable().optional(),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9\s-]{7,20}$/, 'Invalid phone number')
    .nullable()
    .optional(),
  avatarUrl: z.url({ protocol: /^https?$/ }).max(500).nullable().optional(),
});

export const sessionIdParam = z.object({ id: z.uuid('Invalid session id') });

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
