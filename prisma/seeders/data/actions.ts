/**
 * Default actions (columns of the permission matrix).
 * More can be added at runtime through the Actions API without code changes.
 */
export interface ActionSeed {
  code: string;
  name: string;
  sortOrder: number;
}

export const ACTIONS: ActionSeed[] = [
  { code: 'view', name: 'View', sortOrder: 1 },
  { code: 'list', name: 'List', sortOrder: 2 },
  { code: 'create', name: 'Create', sortOrder: 3 },
  { code: 'edit', name: 'Edit', sortOrder: 4 },
  { code: 'delete', name: 'Delete', sortOrder: 5 },
  { code: 'export', name: 'Export', sortOrder: 6 },
  { code: 'import', name: 'Import', sortOrder: 7 },
  { code: 'approve', name: 'Approve', sortOrder: 8 },
  { code: 'reject', name: 'Reject', sortOrder: 9 },
  { code: 'print', name: 'Print', sortOrder: 10 },
];
