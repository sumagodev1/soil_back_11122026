import { prisma } from '../../database/prisma';
import { escalationGuard, roleMenus, SUPER_ADMIN_ROLE, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';

export interface RoleSidebarItem {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  route: string | null;
  sortOrder: number;
  isActive: boolean;
  /** The module the item belongs to (its permissions are offered next to it in Roles → By menu). */
  module: { id: string; code: string; name: string } | null;
  /** A group (no route) needs no assignment: it shows when one of its children is visible. */
  isGroup: boolean;
  /** Ticked for this role. */
  assigned: boolean;
  /** The item's permissions (any one unlocks it). Empty = open to every signed-in user. */
  permissions: { key: string; isActive: boolean }[];
  /** The role holds at least one of the item's permissions (always true when there are none). */
  roleHasPermission: boolean;
  /** Users of this role (with no other role) would see it: assigned AND permitted AND active. */
  visible: boolean;
  children: RoleSidebarItem[];
}

async function liveRole(id: string) {
  const role = await prisma.role.findUnique({ where: { id }, select: { id: true, code: true, name: true, deletedAt: true } });
  if (!role || role.deletedAt) throw new NotFoundError('Role');
  return role;
}

/**
 * Roles → Sidebar: which menu items a role shows. An item is visible to a user when one of the
 * user's roles has it ticked AND the user holds one of its permissions (see menuAccess).
 */
export const roleSidebarService = {
  /**
   * A role's sidebar. With roleId null: the blank tree a new role starts from (nothing ticked,
   * no permission held), used by the New role wizard.
   */
  async get(roleId: string | null) {
    const role = roleId ? await liveRole(roleId) : { id: '', code: '', name: '' };
    const isSuperAdmin = role.code === SUPER_ADMIN_ROLE;
    const [menus, grants, assignedRows] = await Promise.all([
      prisma.menu.findMany({
        where: { deletedAt: null },
        select: {
          id: true, parentId: true, title: true, icon: true, route: true, sortOrder: true, isActive: true,
          module: { select: { id: true, code: true, name: true } },
          permissions: { select: { permission: { select: { key: true, isActive: true } } } },
        },
      }),
      roleId
        ? prisma.rolePermission.findMany({ where: { roleId, permission: { deletedAt: null, isActive: true } }, select: { permission: { select: { key: true } } } })
        : Promise.resolve([]),
      roleId ? prisma.roleMenu.findMany({ where: { roleId }, select: { menuId: true } }) : Promise.resolve([]),
    ]);
    const held = new Set(grants.map((g) => g.permission.key));
    const assigned = new Set(assignedRows.map((r) => r.menuId));

    const items = new Map<string, RoleSidebarItem>();
    for (const m of menus) {
      const permissions = m.permissions.map((p) => p.permission).sort((a, b) => a.key.localeCompare(b.key));
      const roleHasPermission = isSuperAdmin || permissions.length === 0 || permissions.some((p) => p.isActive && held.has(p.key));
      const isGroup = !m.route;
      const isAssigned = isSuperAdmin || assigned.has(m.id);
      items.set(m.id, {
        ...m,
        isGroup,
        assigned: isAssigned,
        permissions,
        roleHasPermission,
        visible: m.isActive && roleHasPermission && (isGroup || isAssigned),
        children: [],
      });
    }
    const roots: RoleSidebarItem[] = [];
    for (const item of items.values()) {
      const parent = item.parentId ? items.get(item.parentId) : undefined;
      if (parent) parent.children.push(item);
      else if (!item.parentId) roots.push(item);
    }
    // A hidden parent hides its subtree; a group is visible only with a visible child.
    const settle = (list: RoleSidebarItem[], parentVisible: boolean): void => {
      list.sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
      for (const n of list) {
        n.visible &&= parentVisible;
        settle(n.children, n.visible);
        if (n.isGroup) n.visible &&= n.children.some((c) => c.visible);
      }
    };
    settle(roots, true);

    return { roleId: role.id, roleName: role.name, isSuperAdmin, items: roots };
  },

  async set(access: AccessContext, roleId: string, menuIds: string[], client: ClientInfo) {
    const role = await liveRole(roleId);
    if (role.code === SUPER_ADMIN_ROLE) throw new BadRequestError('Super Admin sees every menu item; its sidebar cannot be edited');
    await escalationGuard.assertCanManageRole(access, roleId);

    const menus = await prisma.menu.findMany({ where: { id: { in: menuIds }, deletedAt: null }, select: { id: true, title: true } });
    if (menus.length !== menuIds.length) throw new NotFoundError('One or more menu items');

    const before = await prisma.roleMenu.findMany({ where: { roleId }, select: { menu: { select: { id: true, title: true } } } });
    const beforeIds = new Set(before.map((b) => b.menu.id));
    const nextIds = new Set(menuIds);
    const added = menus.filter((m) => !beforeIds.has(m.id)).map((m) => m.title);
    const removed = before.filter((b) => !nextIds.has(b.menu.id)).map((b) => b.menu.title);

    if (added.length || removed.length) {
      await prisma.$transaction(async (tx) => {
        await roleMenus.replaceForRole(roleId, menuIds, tx);
        await auditService.log(
          {
            actorId: access.userId,
            action: AuditAction.ROLE_MENUS_UPDATED,
            entityType: 'role',
            entityId: roleId,
            oldValues: { removed },
            newValues: { added },
            client,
          },
          tx,
        );
      });
    }
    return { added: added.length, removed: removed.length, ...(await this.get(roleId)) };
  },
};
