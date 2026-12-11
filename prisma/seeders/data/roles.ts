/**
 * Default roles. Permission lists use keys ("module:action") or "*" for every permission.
 *
 * Re-running the seeder never overwrites permissions an administrator has changed:
 * role permissions are only seeded when the role is first created.
 * Exception: SUPER_ADMIN is always synced to hold every permission.
 */
export interface RoleSeed {
  code: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: '*' | string[] | ((allKeys: string[]) => string[]);
}

const MANAGE_ACTIONS = /:(create|edit|delete)$/;

export const SUPER_ADMIN_CODE = 'SUPER_ADMIN';

export const ROLES: RoleSeed[] = [
  {
    code: SUPER_ADMIN_CODE,
    name: 'Super Admin',
    description: 'Unrestricted access. System role - cannot be deleted or modified.',
    isSystem: true,
    permissions: '*',
  },
  {
    code: 'ADMIN',
    name: 'Administrator',
    description: 'Manages users and roles; cannot change modules, permissions or menus structure.',
    isSystem: true,
    permissions: (all) =>
      all.filter((k) => !(/^(permissions|modules|menus):/.test(k) && MANAGE_ACTIONS.test(k))),
  },
  {
    code: 'VIEWER',
    name: 'Viewer',
    description: 'Read-only access to every module.',
    isSystem: false,
    permissions: (all) => all.filter((k) => /:(view|list)$/.test(k)),
  },
];
