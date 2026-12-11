/**
 * Built-in modules of the RBAC system itself and the actions each one supports.
 * A permission "<module>:<action>" is generated for every listed action.
 * Business modules (invoices, products, ...) are added later through the Modules API.
 */
export interface ModuleSeed {
  code: string;
  name: string;
  description: string;
  sortOrder: number;
  parentCode?: string;
  actions: string[];
}

export const MODULES: ModuleSeed[] = [
  {
    code: 'dashboard',
    name: 'Dashboard',
    description: 'Overview statistics and activity',
    sortOrder: 1,
    actions: ['view'],
  },
  {
    code: 'access_control',
    name: 'Access Control',
    description: 'Group for identity and access management modules',
    sortOrder: 2,
    actions: [],
  },
  {
    code: 'users',
    name: 'User Management',
    description: 'Create and manage user accounts',
    sortOrder: 1,
    parentCode: 'access_control',
    actions: ['view', 'list', 'create', 'edit', 'delete', 'export', 'import', 'print'],
  },
  {
    code: 'roles',
    name: 'Role Management',
    description: 'Create roles and assign permissions',
    sortOrder: 2,
    parentCode: 'access_control',
    actions: ['view', 'list', 'create', 'edit', 'delete', 'export'],
  },
  {
    code: 'permissions',
    name: 'Permission Management',
    description: 'Manage actions and permissions',
    sortOrder: 3,
    parentCode: 'access_control',
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'modules',
    name: 'Module Management',
    description: 'Register application modules',
    sortOrder: 4,
    parentCode: 'access_control',
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'menus',
    name: 'Menu Management',
    description: 'Build the dynamic navigation menu',
    sortOrder: 5,
    parentCode: 'access_control',
    actions: ['view', 'list', 'create', 'edit', 'delete'],
  },
  {
    code: 'audit_logs',
    name: 'Audit Logs',
    description: 'Review the audit trail',
    sortOrder: 3,
    actions: ['view', 'list', 'export', 'print'],
  },
];
