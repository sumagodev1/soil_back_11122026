import type { PermissionScope } from '@prisma/client';

export const SUPER_ADMIN_ROLE = 'SUPER_ADMIN';

/** Permission key format: "<module_code>:<action_code>", e.g. "users:create". */
export const PERMISSION_KEY_PATTERN = /^[a-z][a-z0-9_]*:[a-z][a-z0-9_]*$/;

export interface EffectiveAccessData {
  userId: string;
  permVersion: number;
  isSuperAdmin: boolean;
  roles: { id: string; code: string; name: string }[];
  /** key -> widest scope granted by any of the user's roles. */
  permissions: Map<string, PermissionScope>;
}

/**
 * The resolved access of one user: the union of all permissions over all their active roles.
 * This object is what every authorization decision is made against.
 */
export class AccessContext {
  constructor(private readonly data: EffectiveAccessData) {}

  get userId() {
    return this.data.userId;
  }
  get permVersion() {
    return this.data.permVersion;
  }
  get isSuperAdmin() {
    return this.data.isSuperAdmin;
  }
  get roles() {
    return this.data.roles;
  }

  /** True if the user holds the permission (any scope). Super Admin holds everything. */
  can(key: string): boolean {
    return this.data.isSuperAdmin || this.data.permissions.has(key);
  }

  canAll(keys: string[]): boolean {
    return keys.every((k) => this.can(k));
  }

  canAny(keys: string[]): boolean {
    return keys.some((k) => this.can(k));
  }

  /** Data scope for a permission: ALL, OWN, or null when not granted. */
  scopeOf(key: string): PermissionScope | null {
    if (this.data.isSuperAdmin) return 'ALL';
    return this.data.permissions.get(key) ?? null;
  }

  /** Sorted list for API responses. */
  toPermissionList(): { key: string; scope: PermissionScope }[] {
    return [...this.data.permissions.entries()]
      .map(([key, scope]) => ({ key, scope }))
      .sort((a, b) => a.key.localeCompare(b.key));
  }

  /** { users: { view: 'ALL', create: 'OWN' }, ... } - convenient for the frontend permission matrix. */
  toModuleMap(): Record<string, Record<string, PermissionScope>> {
    const out: Record<string, Record<string, PermissionScope>> = {};
    for (const [key, scope] of this.data.permissions) {
      const [module, action] = key.split(':') as [string, string];
      (out[module] ??= {})[action] = scope;
    }
    return out;
  }
}

/** ALL is wider than OWN. */
export function widerScope(a: PermissionScope | undefined, b: PermissionScope): PermissionScope {
  return a === 'ALL' || b === 'ALL' ? 'ALL' : 'OWN';
}

/** Does `holder` cover `required`? ALL covers ALL and OWN; OWN covers only OWN. */
export function scopeCovers(holder: PermissionScope | null, required: PermissionScope): boolean {
  if (!holder) return false;
  return holder === 'ALL' || required === 'OWN';
}
