import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

const grant = z.strictObject({
  permissionId: z.uuid('Invalid permission id'),
  scope: z.enum(['ALL', 'OWN']).default('ALL'),
});
const grants = z
  .array(grant)
  .max(1000)
  .refine((g) => new Set(g.map((x) => x.permissionId)).size === g.length, 'Duplicate permissionId in list');

export const listRolesQuery = listQuerySchema(['createdAt', 'name', 'code'] as const, 'name', {
  status: z.enum(['active', 'inactive']).optional(),
  deleted: booleanQuery.optional(),
});

export const createRoleSchema = z.strictObject({
  name: z.string().trim().min(2).max(100),
  code: z
    .string()
    .trim()
    .min(2)
    .max(50)
    .transform((v) => v.toUpperCase())
    .pipe(z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'Code may contain A-Z, 0-9 and _ and must start with a letter')),
  description: z.string().trim().max(500).nullable().optional(),
  isActive: z.boolean().default(true),
  permissions: grants.default([]),
  /**
   * Menu items the new role shows in its sidebar. Left out: every item it may open (items open to
   * everyone, and items whose permissions it is granted).
   */
  menuIds: z
    .array(z.uuid('Invalid menu id'))
    .max(500)
    .transform((ids) => [...new Set(ids)])
    .optional(),
});

export const updateRoleSchema = z
  .strictObject({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.description !== undefined, { message: 'Provide name or description' });

export const roleStatusSchema = z.strictObject({ isActive: z.boolean() });

export const rolePermissionsSchema = z.strictObject({ permissions: grants });

/** The menu items this role shows in the sidebar (replaces the whole list). */
export const roleMenusSchema = z.strictObject({
  menuIds: z.array(z.uuid('Invalid menu id')).max(500).transform((ids) => [...new Set(ids)]),
});

export const roleUsersQuery = listQuerySchema(['createdAt', 'email', 'firstName'] as const, 'firstName', {});

export type ListRolesQuery = z.infer<typeof listRolesQuery>;
export type CreateRoleInput = z.infer<typeof createRoleSchema>;
export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;
export type GrantInput = z.infer<typeof grant>;
export type RoleUsersQuery = z.infer<typeof roleUsersQuery>;
