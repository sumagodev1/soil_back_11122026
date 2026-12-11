import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { notificationsService } from './notifications.service';
import { cancelSchema, listCampaignsQuery, previewSchema, sendSchema, type ListCampaignsQuery } from './notifications.validator';

/** Mounted at /api/v1/notifications. Admin "Send Notification" and history (A16). */
export const notificationsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

notificationsRouter.use(authenticate);
notificationsRouter.get(
  '/',
  authorize('notifications:list'),
  validate({ query: listCampaignsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await notificationsService.list(req.validatedQuery as ListCampaignsQuery);
    sendSuccess(res, items, { meta });
  },
);
notificationsRouter.post(
  '/preview',
  authorize('notifications:create'),
  validate({ body: previewSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await notificationsService.preview(req.body.app, req.body.audience));
  },
);
notificationsRouter.post('/', authorize('notifications:create'), validate({ body: sendSchema }), async (req: Request, res: Response) => {
  const c = await notificationsService.send(requireAccess(req), req.body, getClientInfo(req));
  sendSuccess(res, c, {
    statusCode: 201,
    message: c.status === 'SCHEDULED' ? 'Message scheduled' : `Sent to ${c.recipientCount} recipient(s)`,
  });
});
notificationsRouter.get('/:id', authorize('notifications:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await notificationsService.get(id(req)));
});
notificationsRouter.post(
  '/:id/cancel',
  authorize('notifications:edit'),
  byId,
  validate({ body: cancelSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await notificationsService.cancel(requireAccess(req), id(req), req.body.reason, getClientInfo(req)), {
      message: 'Scheduled message cancelled',
    });
  },
);
