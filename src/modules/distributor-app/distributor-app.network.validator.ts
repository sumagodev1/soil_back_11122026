import { z } from 'zod';
import { mobileSchema } from '../profiles/profiles.shared';

/** My Network & Subordinates (Distributor App D2.1–D2.4). */

const NAME_MSG = 'Enter a valid name (2–100 characters).';

/** D2.1 query: both optional, applied within the visible network (subordinates only; parents and self always shown). */
export const networkQuery = z.object({
  search: z
    .string()
    .trim()
    .max(100, 'Search: up to 100 characters')
    .optional()
    .transform((v) => v || undefined),
  roleId: z.uuid('Choose a role.').optional(),
});

export const networkCardParams = z.object({ distributorId: z.uuid('Invalid id') });

/** D2.4 body. The role is re-checked by the server against D2.3 (403 otherwise). */
export const addSubordinateSchema = z.strictObject({
  name: z.string().trim().min(2, NAME_MSG).max(100, NAME_MSG),
  mobile: mobileSchema,
  email: z
    .union([z.literal(''), z.email('Enter a valid email address.').max(255, 'Enter a valid email address.')])
    .transform((v) => (v ? v.toLowerCase() : null))
    .nullable()
    .optional(),
  roleId: z.uuid('Choose a role.'),
});

export type NetworkQuery = z.infer<typeof networkQuery>;
export type AddSubordinateInput = z.infer<typeof addSubordinateSchema>;
