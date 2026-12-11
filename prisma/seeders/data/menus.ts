/**
 * Default navigation tree. Seeded menus use fixed ids so the seeder can upsert them
 * even after an administrator renames or reorders them in the UI.
 * A menu is shown when the user holds ANY permission in `permissions`.
 * Group headers (no route, no permissions) are shown when at least one child is visible.
 */
export interface MenuSeed {
  id: string;
  title: string;
  icon: string;
  route: string | null;
  sortOrder: number;
  moduleCode?: string;
  permissions: string[];
  children?: MenuSeed[];
}

export const MENUS: MenuSeed[] = [
  {
    id: '00000000-0000-4000-8000-000000000001',
    title: 'Dashboard',
    icon: 'layout-dashboard',
    route: '/dashboard',
    sortOrder: 1,
    moduleCode: 'dashboard',
    permissions: ['dashboard:view'],
  },
  {
    id: '00000000-0000-4000-8000-000000000002',
    title: 'Access Control',
    icon: 'shield',
    route: null,
    sortOrder: 2,
    moduleCode: 'access_control',
    permissions: [],
    children: [
      {
        id: '00000000-0000-4000-8000-000000000003',
        title: 'Users',
        icon: 'users',
        route: '/users',
        sortOrder: 1,
        moduleCode: 'users',
        permissions: ['users:list'],
      },
      {
        id: '00000000-0000-4000-8000-000000000004',
        title: 'Roles',
        icon: 'shield-check',
        route: '/roles',
        sortOrder: 2,
        moduleCode: 'roles',
        permissions: ['roles:list'],
      },
      {
        id: '00000000-0000-4000-8000-000000000005',
        title: 'Permissions',
        icon: 'key-round',
        route: '/permissions',
        sortOrder: 3,
        moduleCode: 'permissions',
        permissions: ['permissions:list'],
      },
      // 000…0006 was "Modules": now a tab of the Permissions page (see migration move_modules_menu).
      // 000…0007 was "Menus": now a tab of the Permissions page (see migration move_menus_menu).
    ],
  },
  {
    id: '00000000-0000-4000-8000-000000000008',
    title: 'Audit Logs',
    icon: 'scroll-text',
    route: '/audit-logs',
    sortOrder: 3,
    moduleCode: 'audit_logs',
    permissions: ['audit_logs:list'],
  },
];
