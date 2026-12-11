import { z } from 'zod';
import { booleanQuery } from '../../utils/pagination';

const title = z.string().trim().min(1).max(100);
const icon = z.string().trim().regex(/^[a-z0-9-]{1,50}$/, 'Icon must be a lucide icon name, e.g. "users"').nullable();
const route = z
  .string()
  .trim()
  .max(255)
  .regex(/^\/[A-Za-z0-9\-_/:]*$/, 'Route must start with "/" and contain only URL path characters')
  .nullable();
const permissionIds = z.array(z.uuid()).max(20).transform((ids) => [...new Set(ids)]);
/** Roles whose sidebar shows the item. Omitted on create = every role holding one of its permissions. */
const roleIds = z.array(z.uuid()).max(200).transform((ids) => [...new Set(ids)]);

export const createMenuSchema = z.strictObject({
  title,
  icon: icon.optional(),
  route: route.optional(),
  parentId: z.uuid().nullable().optional(),
  moduleId: z.uuid().nullable().optional(),
  sortOrder: z.number().int().min(0).max(10_000).default(0),
  isActive: z.boolean().default(true),
  /** The menu is visible to users holding ANY of these permissions. Empty = every signed-in user. */
  permissionIds: permissionIds.default([]),
  roleIds: roleIds.optional(),
});

export const updateMenuSchema = z
  .strictObject({
    title: title.optional(),
    icon: icon.optional(),
    route: route.optional(),
    parentId: z.uuid().nullable().optional(),
    moduleId: z.uuid().nullable().optional(),
    sortOrder: z.number().int().min(0).max(10_000).optional(),
    permissionIds: permissionIds.optional(),
    roleIds: roleIds.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide at least one field' });

export const menuStatusSchema = z.strictObject({ isActive: z.boolean() });

export const reorderMenusSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        id: z.uuid(),
        parentId: z.uuid().nullable(),
        sortOrder: z.number().int().min(0).max(10_000),
      }),
    )
    .min(1)
    .max(500)
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, 'Duplicate menu id'),
});

export const deleteMenuQuery = z.object({ cascade: booleanQuery.optional() });

export type CreateMenuInput = z.infer<typeof createMenuSchema>;
export type UpdateMenuInput = z.infer<typeof updateMenuSchema>;
export type ReorderItem = z.infer<typeof reorderMenusSchema>['items'][number];
