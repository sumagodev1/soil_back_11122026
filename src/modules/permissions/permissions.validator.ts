import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

export const listPermissionsQuery = listQuerySchema(['key', 'createdAt'] as const, 'key', {
  moduleId: z.uuid().optional(),
  actionId: z.uuid().optional(),
  status: z.enum(['active', 'inactive']).optional(),
  /** Deleted permissions instead of live ones (requires permissions:delete). */
  deleted: booleanQuery.optional(),
});

export const matrixQuery = z.object({
  /** Include which cells this role holds (requires roles:view). */
  roleId: z.uuid().optional(),
});

export const createPermissionSchema = z.strictObject({
  moduleId: z.uuid(),
  actionId: z.uuid(),
  description: z.string().trim().max(500).nullable().optional(),
});

export const updatePermissionSchema = z.strictObject({
  description: z.string().trim().max(500).nullable(),
});

export const permissionStatusSchema = z.strictObject({ isActive: z.boolean() });

export type ListPermissionsQuery = z.infer<typeof listPermissionsQuery>;
export type CreatePermissionInput = z.infer<typeof createPermissionSchema>;
