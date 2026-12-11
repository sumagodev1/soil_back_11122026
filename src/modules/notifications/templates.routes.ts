import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { templatesService } from './templates.service';
import { updateTemplateSchema } from './notifications.validator';

/** Mounted at /api/v1/notification-templates. Text of automatic notifications in 3 languages. */
export const notificationTemplatesRouter = Router();
const byCode = validate({ params: z.object({ code: z.string().regex(/^[A-Z0-9_]{2,60}$/) }) });

notificationTemplatesRouter.use(authenticate);
notificationTemplatesRouter.get('/', authorize('notification_templates:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await templatesService.list());
});
notificationTemplatesRouter.put(
  '/:code',
  authorize('notification_templates:edit'),
  byCode,
  validate({ body: updateTemplateSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await templatesService.update(requireAccess(req), String(req.params.code), req.body, getClientInfo(req)), {
      message: 'Template saved',
    });
  },
);
