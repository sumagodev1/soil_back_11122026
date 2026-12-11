import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { loadAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { centreService } from './centre.service';
import { centreListQuery, langQuery, type CentreListQuery } from './notifications.validator';
import type { Lang } from './notifications.catalog';

/** Mounted at /api/v1/notification-centre. Any signed-in user, own notifications only (C16–C20). */
export const notificationCentreRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });

notificationCentreRouter.use(authenticate);
notificationCentreRouter.get('/', validate({ query: centreListQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await centreService.list(await loadAccess(req), req.validatedQuery as CentreListQuery);
  sendSuccess(res, items, { meta });
});
notificationCentreRouter.get('/unread-count', async (req: Request, res: Response) => {
  sendSuccess(res, await centreService.unreadCount(await loadAccess(req)));
});
notificationCentreRouter.patch('/read-all', async (req: Request, res: Response) => {
  sendSuccess(res, await centreService.markAllRead(await loadAccess(req)));
});
notificationCentreRouter.get('/:id', byId, validate({ query: langQuery }), async (req: Request, res: Response) => {
  const { lang } = req.validatedQuery as { lang: Lang };
  sendSuccess(res, await centreService.get(await loadAccess(req), String(req.params.id), lang));
});
notificationCentreRouter.patch('/:id/read', byId, async (req: Request, res: Response) => {
  sendSuccess(res, await centreService.markRead(await loadAccess(req), String(req.params.id)));
});
