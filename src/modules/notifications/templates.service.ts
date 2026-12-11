import type { Prisma } from '@prisma/client';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, NotFoundError } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { EVENT_BY_CODE, LANGS, placeholdersIn, TEMPLATE_EVENTS, type LangText } from './notifications.catalog';
import { NotificationAudit } from './notifications.service';
import type { UpdateTemplateInput } from './notifications.validator';

/** Notification templates (3 languages) for automatic events. Rows exist only once edited. */
export const templatesService = {
  async list() {
    const rows = new Map((await prisma.notificationTemplate.findMany()).map((t) => [t.code, t]));
    return TEMPLATE_EVENTS.map((e) => {
      const t = rows.get(e.code);
      return {
        code: e.code,
        app: e.app,
        name: e.name,
        description: e.description,
        placeholders: e.placeholders,
        title: (t?.title as LangText) ?? { en: e.title },
        message: (t?.message as LangText) ?? { en: e.message },
        isActive: t?.isActive ?? true,
        defaults: { title: e.title, message: e.message },
        updatedAt: t?.updatedAt ?? null,
      };
    });
  },

  async update(access: AccessContext, code: string, input: UpdateTemplateInput, client: ClientInfo) {
    const e = EVENT_BY_CODE.get(code);
    if (!e) throw new NotFoundError('Template');
    const current = (await templatesService.list()).find((t) => t.code === code)!;
    const clean = (v: LangText | undefined, fallback: LangText) => {
      if (!v) return fallback;
      const out: LangText = {};
      for (const l of LANGS) if (v[l]) out[l] = v[l];
      return out;
    };
    const title = clean(input.title, current.title);
    const message = clean(input.message, current.message);
    if (!title.en || !message.en) throw new BadRequestError('English title and message are required');
    for (const [what, text] of [
      ['title', title],
      ['message', message],
    ] as const) {
      for (const l of LANGS) {
        const unknown = placeholdersIn(text[l] ?? '').filter((p) => !e.placeholders.includes(p));
        if (unknown.length)
          throw new BadRequestError(
            `Unknown placeholder {{${unknown[0]}}} in the ${l} ${what}. Use ${e.placeholders.map((p) => `{{${p}}}`).join(', ') || 'none'}`,
          );
      }
    }
    const isActive = input.isActive ?? current.isActive;
    await prisma.$transaction(async (tx) => {
      await tx.notificationTemplate.upsert({
        where: { code },
        create: {
          code,
          app: e.app,
          title: title as Prisma.InputJsonValue,
          message: message as Prisma.InputJsonValue,
          isActive,
          updatedById: access.userId,
        },
        update: { title: title as Prisma.InputJsonValue, message: message as Prisma.InputJsonValue, isActive, updatedById: access.userId },
      });
      await auditService.log(
        {
          actorId: access.userId,
          action: NotificationAudit.TEMPLATE_UPDATED,
          entityType: 'notification_template',

          oldValues: { code, title: current.title, message: current.message, isActive: current.isActive },
          newValues: { code, title, message, isActive },
          client,
        },
        tx,
      );
    });
    return (await templatesService.list()).find((t) => t.code === code)!;
  },
};
