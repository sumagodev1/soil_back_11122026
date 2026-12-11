import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { AuditAction } from '../../shared/audit/auditActions';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../shared/errors/AppError';
import { diff } from '../../utils/diff';
import type { ClientInfo } from '../../utils/requestContext';
import { actionsRepository, toActionDto } from './actions.repository';
import type { CreateActionInput, UpdateActionInput } from './actions.validator';

const ENTITY = 'action';

/**
 * Actions are the columns of the permission matrix (view, create, approve, ...).
 * The code is immutable because it is part of every permission key that uses it.
 */
export const actionsService = {
  async list(access: AccessContext, deleted = false) {
    if (deleted && !access.can('permissions:delete')) {
      throw new ForbiddenError('Missing permission: permissions:delete (required to list deleted actions)');
    }
    return (await actionsRepository.list(deleted)).map(toActionDto);
  },

  async create(access: AccessContext, input: CreateActionInput, client: ClientInfo) {
    const existing = await actionsRepository.findByCode(input.code);
    if (existing?.deletedAt) throw new ConflictError(`Action "${input.code}" was deleted. Restore it instead of creating it again.`);
    if (existing) throw new ConflictError(`Action "${input.code}" already exists`);
    const action = await prisma.$transaction(async (tx) => {
      const created = await tx.action.create({ data: { ...input, isSystem: false } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.ACTION_CREATED, entityType: ENTITY, entityId: created.id, newValues: input, client },
        tx,
      );
      return actionsRepository.findById(created.id, tx);
    });
    return toActionDto(action!);
  },

  async update(access: AccessContext, id: string, input: UpdateActionInput, client: ClientInfo) {
    const action = await actionsRepository.findById(id);
    if (!action || action.deletedAt) throw new NotFoundError('Action');
    const { oldValues, newValues, changed } = diff(action as unknown as Record<string, unknown>, input);
    if (!changed) return toActionDto(action);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.action.update({ where: { id }, data: newValues });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.ACTION_UPDATED, entityType: ENTITY, entityId: id, oldValues, newValues, client },
        tx,
      );
      return actionsRepository.findById(id, tx);
    });
    return toActionDto(updated!);
  },

  /** Soft delete - only for non-system actions that no live permission uses. Restorable. */
  async remove(access: AccessContext, id: string, client: ClientInfo) {
    const action = await actionsRepository.findById(id);
    if (!action || action.deletedAt) throw new NotFoundError('Action');
    if (action.isSystem) throw new BadRequestError('System actions cannot be deleted');
    const used = await actionsRepository.usageCount(id);
    if (used > 0) throw new ConflictError(`Action is used by ${used} permission(s). Delete those permissions first.`);
    await prisma.$transaction(async (tx) => {
      await tx.action.update({ where: { id }, data: { deletedAt: new Date() } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.ACTION_DELETED, entityType: ENTITY, entityId: id, oldValues: { code: action.code, name: action.name }, client },
        tx,
      );
    });
  },

  async restore(access: AccessContext, id: string, client: ClientInfo) {
    const action = await actionsRepository.findById(id);
    if (!action) throw new NotFoundError('Action');
    if (!action.deletedAt) throw new BadRequestError('Action is not deleted');
    const restored = await prisma.$transaction(async (tx) => {
      await tx.action.update({ where: { id }, data: { deletedAt: null } });
      await auditService.log(
        { actorId: access.userId, action: AuditAction.ACTION_RESTORED, entityType: ENTITY, entityId: id, newValues: { code: action.code }, client },
        tx,
      );
      return actionsRepository.findById(id, tx);
    });
    return toActionDto(restored!);
  },
};
