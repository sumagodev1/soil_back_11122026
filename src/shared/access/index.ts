/**
 * Public API of the access-control core. Feature modules import from here only.
 *
 *   authorize / authorizeAny     route guards                 (middleware/authorize.ts)
 *   AccessContext                effective permissions of one user
 *   ownershipFilter / assertOwnership   data-level (ALL / OWN) access
 *   escalationGuard              privilege-escalation rules for admin actions
 *   permissionVersion            invalidate permissions after a change
 *   menuAccess                   permission- and role-filtered menu tree
 *   roleMenus                    which roles show which sidebar items
 */
export { authorize, authorizeAny, loadAccess, requireAccess } from '../../middleware/authorize';
export { AccessContext, SUPER_ADMIN_ROLE, PERMISSION_KEY_PATTERN } from './accessContext';
export { ownershipFilter, ownershipFilterBy, assertOwnership } from './dataScope';
export { escalationGuard, type Grant, type UserAction } from './escalationGuard';
export { permissionVersion } from './permissionVersion';
export { permissionResolver } from './permissionResolver';
export { menuAccess, buildMenuTree, filterMenuTree, type MenuNode } from './menuAccess';
export { roleMenus } from './roleMenus';
