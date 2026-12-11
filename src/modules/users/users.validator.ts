import { z } from 'zod';
import { passwordSchema } from '../../utils/password';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

const email = z.email('Invalid email').max(255).transform((v) => v.toLowerCase());
const username = z
  .string()
  .trim()
  .min(3)
  .max(50)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Username may contain letters, numbers, dot, underscore and hyphen');
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const phone = z.string().trim().regex(/^\+?[0-9\s-]{7,20}$/, 'Invalid phone number').nullable().optional();
const avatarUrl = z.url({ protocol: /^https?$/ }).max(500).nullable().optional();
const roleIds = z.array(z.uuid('Invalid role id')).max(20).transform((ids) => [...new Set(ids)]);

export const listUsersQuery = listQuerySchema(
  ['createdAt', 'email', 'username', 'firstName', 'lastLoginAt'] as const,
  'createdAt',
  {
    status: z.enum(['active', 'inactive', 'locked']).optional(),
    roleId: z.uuid().optional(),
    /** List soft-deleted users (for restore). Requires users:delete. */
    deleted: booleanQuery.optional(),
  },
);

export const createUserSchema = z.strictObject({
  email,
  username,
  firstName: z.string().trim().min(1).max(100),
  lastName: optionalText(100),
  phone,
  avatarUrl,
  password: passwordSchema,
  isActive: z.boolean().default(true),
  roleIds: roleIds.default([]),
});

export const updateUserSchema = z
  .strictObject({
    email: email.optional(),
    username: username.optional(),
    firstName: z.string().trim().min(1).max(100).optional(),
    lastName: optionalText(100),
    phone,
    avatarUrl,
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field to update' });

export const userStatusSchema = z.strictObject({ isActive: z.boolean() });

export const userRolesSchema = z.strictObject({ roleIds });

export const adminResetPasswordSchema = z
  .strictObject({ newPassword: passwordSchema, confirmPassword: z.string() })
  .refine((d) => d.newPassword === d.confirmPassword, { path: ['confirmPassword'], message: 'Passwords do not match' });

export type ListUsersQuery = z.infer<typeof listUsersQuery>;
export type CreateUserInput = z.infer<typeof createUserSchema>;
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
