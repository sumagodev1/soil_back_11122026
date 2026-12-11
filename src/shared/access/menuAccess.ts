import { prisma } from '../../database/prisma';
import type { AccessContext } from './accessContext';

export interface MenuNode {
  id: string;
  title: string;
  icon: string | null;
  route: string | null;
  sortOrder: number;
  /** Permission keys that unlock this item (any one is enough). */
  permissions: string[];
  /** Roles whose sidebar shows this item (internal: removed before the tree is sent to a client). */
  roleIds?: string[];
  children: MenuNode[];
}

interface FlatMenu {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  route: string | null;
  sortOrder: number;
  permissions: string[];
  roleIds?: string[];
}

/** Builds a tree of any depth from a flat list. Orphans (parent inactive/deleted) are dropped. */
export function buildMenuTree(rows: FlatMenu[]): MenuNode[] {
  const nodes = new Map<string, MenuNode & { parentId: string | null }>();
  for (const r of rows) nodes.set(r.id, { ...r, children: [] });

  const roots: MenuNode[] = [];
  for (const node of nodes.values()) {
    if (node.parentId === null) roots.push(node);
    else nodes.get(node.parentId)?.children.push(node); // missing parent -> subtree hidden
  }

  const sort = (list: MenuNode[]) => {
    list.sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
    for (const n of list) sort(n.children);
  };
  sort(roots);

  // Remove the helper parentId from the output.
  const strip = (list: MenuNode[]): MenuNode[] =>
    list.map(({ id, title, icon, route, sortOrder, permissions, roleIds, children }) => ({
      id,
      title,
      icon,
      route,
      sortOrder,
      permissions,
      ...(roleIds && { roleIds }),
      children: strip(children),
    }));
  return strip(roots);
}

/**
 * Keeps only what the user may see. Rules for each item, applied top-down (a hidden item hides its
 * whole subtree):
 *  - Permission: if the item lists permissions, the user must hold at least one of them.
 *  - Role: a page (an item with a route) must be assigned to at least one of the user's active
 *    roles (Roles → Sidebar, or Menus → "Visible to roles").
 *  - A group (no route) needs no role assignment; it is kept only if at least one child survived.
 *  - A Super Admin sees every active item.
 * The returned nodes never carry `roleIds`.
 */
export function filterMenuTree(nodes: MenuNode[], access: AccessContext): MenuNode[] {
  const roleIds = new Set(access.roles.map((r) => r.id));
  const visit = (list: MenuNode[]): MenuNode[] => {
    const out: MenuNode[] = [];
    for (const { roleIds: assigned, ...node } of list) {
      if (!access.isSuperAdmin) {
        if (node.permissions.length > 0 && !access.canAny(node.permissions)) continue;
        if (node.route && !(assigned ?? []).some((id) => roleIds.has(id))) continue;
      }
      const children = visit(node.children);
      if (!node.route && children.length === 0) continue;
      out.push({ ...node, children });
    }
    return out;
  };
  return visit(nodes);
}

export const menuAccess = {
  /** All active menus as a tree, with the permission keys attached (inactive permissions ignored). */
  async loadTree(): Promise<MenuNode[]> {
    const rows = await prisma.menu.findMany({
      where: { isActive: true, deletedAt: null },
      select: {
        id: true,
        parentId: true,
        title: true,
        icon: true,
        route: true,
        sortOrder: true,
        permissions: {
          select: { permission: { select: { key: true, isActive: true, deletedAt: true } } },
        },
        roles: { select: { roleId: true } },
      },
    });
    return buildMenuTree(
      rows.map((r) => ({
        ...r,
        // A menu whose only permissions are inactive keeps them listed: nobody (except Super Admin)
        // can hold an inactive permission, so the item stays hidden rather than becoming public.
        permissions: r.permissions.map((p) => p.permission.key),
        roleIds: r.roles.map((x) => x.roleId),
      })),
    );
  },

  async forUser(access: AccessContext): Promise<MenuNode[]> {
    return filterMenuTree(await this.loadTree(), access);
  },
};
