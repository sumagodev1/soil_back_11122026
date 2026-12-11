import { prisma } from '../../database/prisma';
import { roleMenus, SUPER_ADMIN_ROLE, type AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, ConflictError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import { toTree, wouldCreateCycle } from '../../utils/tree';
import { menusRepository, toMenuDto, type MenuRow } from './menus.repository';
import type { CreateMenuInput, ReorderItem, UpdateMenuInput } from './menus.validator';

const ENTITY = 'menu';

async function getLiveMenu(id: string): Promise<MenuRow> {
  const m = await menusRepository.findById(id);
  if (!m || m.deletedAt) throw new NotFoundError('Menu');
  return m;
}

async function assertReferences(input: { parentId?: string | null; moduleId?: string | null; permissionIds?: string[]; roleIds?: string[] }) {
  if (input.roleIds?.length) {
    const roles = await prisma.role.findMany({ where: { id: { in: input.roleIds }, deletedAt: null }, select: { code: true } });
    if (roles.length !== input.roleIds.length) throw new NotFoundError('One or more roles');
    if (roles.some((r) => r.code === SUPER_ADMIN_ROLE)) {
      throw new BadRequestError('Super Admin sees every menu item; leave it out of roleIds');
    }
  }
  if (input.parentId) await getLiveMenu(input.parentId).catch(() => Promise.reject(new NotFoundError('Parent menu')));
  if (input.moduleId) {
    const m = await prisma.module.findUnique({ where: { id: input.moduleId }, select: { deletedAt: true } });
    if (!m || m.deletedAt) throw new NotFoundError('Module');
  }
  if (input.permissionIds?.length) {
    const found = await prisma.permission.count({ where: { id: { in: input.permissionIds }, deletedAt: null } });
    if (found !== input.permissionIds.length) throw new NotFoundError('One or more permissions');
  }
}

const sortTree = <T extends { sortOrder: number; title: string; children: T[] }>(nodes: T[]): T[] => {
  nodes.sort((a, b) => a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
  for (const n of nodes) sortTree(n.children);
  return nodes;
};

/**
 * Menu management. Changes take effect on the next GET /me/menus; no permission
 * invalidation is needed because menus are filtered per request.
 */
export const menusService = {
  /** Full tree for the menu builder, including inactive items. */
  async tree() {
    const items = (await menusRepository.allLive()).map(toMenuDto);
    return sortTree(toTree(items) as never) as unknown[];
  },

  async get(id: string) {
    return toMenuDto(await getLiveMenu(id));
  },

  /** GET /menus/deleted - flat list for the "Deleted" view. */
  async deleted() {
    return (await menusRepository.allDeleted()).map(({ parent, ...m }) => ({ ...toMenuDto(m), parent }));
  },

  /**
   * Restores an item together with the sub-items deleted with it (same deletion time). They come
   * back disabled; enable them when ready. The parent must not be deleted.
   */
  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const menu = await menusRepository.findById(id);
    if (!menu) throw new NotFoundError('Menu');
    if (!menu.deletedAt) throw new BadRequestError('Menu is not deleted');
    if (menu.parentId) {
      const parent = await prisma.menu.findUnique({ where: { id: menu.parentId }, select: { title: true, deletedAt: true } });
      if (parent?.deletedAt) throw new ConflictError(`Restore its parent "${parent.title}" first`);
    }
    const deletedAt = menu.deletedAt;
    const rows = await prisma.menu.findMany({ where: { deletedAt }, select: { id: true, parentId: true } });
    const ids = [id];
    for (let i = 0; i < ids.length; i++) for (const r of rows) if (r.parentId === ids[i]) ids.push(r.id);
    await prisma.$transaction(async (tx) => {
      await tx.menu.updateMany({ where: { id: { in: ids } }, data: { deletedAt: null } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MENU_RESTORED,
          entityType: ENTITY,
          entityId: id,
          newValues: { title: menu.title, restoredIds: ids },
          client,
        },
        tx,
      );
    });
    return { restored: ids.length };
  },

  async create(access: AccessContext, input: CreateMenuInput, client: ClientInfo) {
    await assertReferences(input);
    const { permissionIds, roleIds, ...data } = input;
    const menu = await prisma.$transaction(async (tx) => {
      const m = await tx.menu.create({
        data: { ...data, parentId: data.parentId ?? null, moduleId: data.moduleId ?? null, icon: data.icon ?? null, route: data.route ?? null },
      });
      await menusRepository.replacePermissions(m.id, permissionIds, tx);
      // Sidebar: the given roles, or by default every role holding one of the item's permissions.
      await roleMenus.replaceForMenu(m.id, roleIds ?? (await roleMenus.defaultRoleIdsForMenu(permissionIds, tx)), tx);
      await auditService.log(
        { actorId: access.userId, action: AuditAction.MENU_CREATED, entityType: ENTITY, entityId: m.id, newValues: input, client },
        tx,
      );
      return menusRepository.findById(m.id, tx);
    });
    return toMenuDto(menu!);
  },

  async update(access: AccessContext, id: string, input: UpdateMenuInput, client: ClientInfo) {
    const menu = await getLiveMenu(id);
    await assertReferences(input);
    if (input.parentId !== undefined && wouldCreateCycle(await menusRepository.parentMap(), id, input.parentId)) {
      throw new BadRequestError('A menu cannot be moved under itself or one of its descendants');
    }
    const { permissionIds, roleIds, ...fields } = input;
    const { oldValues, newValues, changed } = diff(menu as unknown as Record<string, unknown>, fields);
    const currentPerms = menu.permissions.map((p) => p.permission.id).sort();
    const permsChanged = permissionIds !== undefined && JSON.stringify([...permissionIds].sort()) !== JSON.stringify(currentPerms);
    const currentRoles = menu.roles.map((r) => r.role.id).sort();
    const rolesChanged = roleIds !== undefined && JSON.stringify([...roleIds].sort()) !== JSON.stringify(currentRoles);
    if (!changed && !permsChanged && !rolesChanged) return toMenuDto(menu);

    const updated = await prisma.$transaction(async (tx) => {
      if (changed) await tx.menu.update({ where: { id }, data: newValues });
      if (permsChanged) await menusRepository.replacePermissions(id, permissionIds!, tx);
      if (rolesChanged) await roleMenus.replaceForMenu(id, roleIds!, tx);
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MENU_UPDATED,
          entityType: ENTITY,
          entityId: id,
          oldValues: {
            ...oldValues,
            ...(permsChanged && { permissions: menu.permissions.map((p) => p.permission.key) }),
            ...(rolesChanged && { roles: menu.roles.map((r) => r.role.code) }),
          },
          newValues: { ...newValues, ...(permsChanged && { permissionIds }), ...(rolesChanged && { roleIds }) },
          client,
        },
        tx,
      );
      return menusRepository.findById(id, tx);
    });
    return toMenuDto(updated!);
  },

  async setStatus(access: AccessContext, id: string, isActive: boolean, client: ClientInfo) {
    const menu = await getLiveMenu(id);
    if (menu.isActive === isActive) return toMenuDto(menu);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.menu.update({ where: { id }, data: { isActive } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MENU_STATUS_CHANGED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { isActive: menu.isActive },
          newValues: { isActive },
          client,
        },
        tx,
      );
      return menusRepository.findById(id, tx);
    });
    return toMenuDto(updated!);
  },

  /**
   * PUT /menus/reorder - moves/reorders many items at once (drag & drop in the menu builder).
   * The whole batch is validated against the resulting tree before anything is written.
   */
  async reorder(access: AccessContext, items: ReorderItem[], client: ClientInfo) {
    const parentOf = await menusRepository.parentMap();
    for (const item of items) {
      if (!parentOf.has(item.id)) throw new NotFoundError(`Menu ${item.id}`);
      if (item.parentId && !parentOf.has(item.parentId)) throw new NotFoundError(`Parent menu ${item.parentId}`);
    }
    const next = new Map(parentOf);
    for (const item of items) next.set(item.id, item.parentId);
    for (const item of items) {
      // Check the final tree: walking up from the item's new parent must never reach the item.
      if (wouldCreateCycle(next, item.id, item.parentId)) {
        throw new BadRequestError(`Moving menu ${item.id} would create a loop`);
      }
    }
    await prisma.$transaction(async (tx) => {
      for (const item of items) {
        await tx.menu.update({ where: { id: item.id }, data: { parentId: item.parentId, sortOrder: item.sortOrder } });
      }
      await auditService.log(
        { actorId: access.userId, action: AuditAction.MENUS_REORDERED, entityType: ENTITY, newValues: { items }, client },
        tx,
      );
    });
    return this.tree();
  },

  /** Soft delete. With children: refused unless cascade=true, which deletes the whole subtree. */
  async remove(access: AccessContext, id: string, cascade: boolean, client: ClientInfo) {
    const menu = await getLiveMenu(id);
    const parentOf = await menusRepository.parentMap();
    const subtree = [id];
    for (let i = 0; i < subtree.length; i++) {
      for (const [child, parent] of parentOf) if (parent === subtree[i]) subtree.push(child);
    }
    if (subtree.length > 1 && !cascade) {
      throw new ConflictError(
        `Menu has ${subtree.length - 1} sub-item(s). Move them, or delete with ?cascade=true to remove the whole branch.`,
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.menu.updateMany({ where: { id: { in: subtree } }, data: { deletedAt: new Date(), isActive: false } });
      await auditService.log(
        {
          actorId: access.userId,
          action: AuditAction.MENU_DELETED,
          entityType: ENTITY,
          entityId: id,
          oldValues: { title: menu.title, route: menu.route, deletedIds: subtree },
          client,
        },
        tx,
      );
    });
    return { deleted: subtree.length };
  },
};
