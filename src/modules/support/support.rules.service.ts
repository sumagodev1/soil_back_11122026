import type { TicketRequestType } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { ValidationError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { SUPPORT_TYPE_LISTS, SupportAudit, TYPE_LIST } from './support.shared';
import type { TypeRulesInput } from './support.validator';

/**
 * Ticket type rules (routing + photo requirement) for every Complaint Type and Query Type master value. A value
 * without a stored rule reads as CENTRAL, no photo. Masters stay in the Master Lists screen; only the rule is here.
 */
const ENTITY = 'support_type_rule';
const REQUEST_OF: Record<string, TicketRequestType> = { [TYPE_LIST.COMPLAINT]: 'COMPLAINT', [TYPE_LIST.QUERY]: 'QUERY' };

export const typeRulesService = {
  /** Every complaint_type and query_type value (inactive included), Complaint types first, then by order and name. */
  async list() {
    const values = await prisma.masterValue.findMany({
      where: { type: { in: SUPPORT_TYPE_LISTS } },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, type: true, isActive: true, supportTypeRule: true },
    });
    const rank = (t: string) => (REQUEST_OF[t] === 'COMPLAINT' ? 0 : 1);
    return values
      .sort((a, b) => rank(a.type) - rank(b.type))
      .map((v) => ({
        typeId: v.id,
        requestType: REQUEST_OF[v.type]!,
        name: v.name,
        isActive: v.isActive,
        route: v.supportTypeRule?.route ?? ('CENTRAL' as const),
        photoRequired: v.supportTypeRule?.photoRequired ?? false,
      }));
  },

  /** Upserts the listed rules (other types keep theirs). A type that is not a Complaint / Query Type: 422 body.rules.<i>.typeId. */
  async save(access: AccessContext, input: TypeRulesInput, client: ClientInfo) {
    const ids = input.rules.map((r) => r.typeId);
    const known = new Set(
      (await prisma.masterValue.findMany({ where: { id: { in: ids }, type: { in: SUPPORT_TYPE_LISTS } }, select: { id: true } })).map(
        (v) => v.id,
      ),
    );
    const issues = input.rules.flatMap((r, i) =>
      known.has(r.typeId) ? [] : [{ field: `body.rules.${i}.typeId`, message: 'Not a Complaint Type or Query Type' }],
    );
    if (issues.length) throw new ValidationError(issues);
    await prisma.$transaction(async (tx) => {
      const before = await tx.supportTypeRule.findMany({ where: { typeId: { in: ids } } });
      for (const r of input.rules)
        await tx.supportTypeRule.upsert({
          where: { typeId: r.typeId },
          create: { typeId: r.typeId, route: r.route, photoRequired: r.photoRequired, updatedById: access.userId },
          update: { route: r.route, photoRequired: r.photoRequired, updatedById: access.userId },
        });
      await auditService.log(
        {
          actorId: access.userId,
          action: SupportAudit.TYPE_RULES_UPDATED,
          entityType: ENTITY,
          oldValues: {
            rules: input.rules.map((r) => {
              const b = before.find((x) => x.typeId === r.typeId);
              return { typeId: r.typeId, route: b?.route ?? 'CENTRAL', photoRequired: b?.photoRequired ?? false };
            }),
          },
          newValues: { rules: input.rules },
          client,
        },
        tx,
      );
    });
    return this.list();
  },
};
