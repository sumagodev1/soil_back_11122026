import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { settingsService } from './settings.service';

export const settingKeyParam = z.object({ key: z.string().regex(/^[A-Za-z0-9.]{3,80}$/, 'Invalid setting key') });
export const updateSettingSchema = z.strictObject({
  value: z.union([z.number(), z.boolean(), z.string()]),
  reason: z
    .string()
    .trim()
    .max(250)
    .optional()
    .transform((v) => v || undefined),
});

/** Mounted at /api/v1/settings. SCT configurable settings, protected by settings:view / settings:edit. */
export const settingsRouter = Router();

settingsRouter.use(authenticate);
settingsRouter.get('/', authorize('settings:view'), async (_req: Request, res: Response) => {
  sendSuccess(res, await settingsService.list());
});
settingsRouter.put(
  '/:key',
  authorize('settings:edit'),
  validate({ params: settingKeyParam, body: updateSettingSchema }),
  async (req: Request, res: Response) => {
    const { value, reason } = req.body as z.infer<typeof updateSettingSchema>;
    sendSuccess(res, await settingsService.update(requireAccess(req), String(req.params.key), value, reason, getClientInfo(req)), {
      message: 'Setting saved',
    });
  },
);
