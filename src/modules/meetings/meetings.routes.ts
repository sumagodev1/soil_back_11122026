import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, authorizeAny, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { meetingsService } from './meetings.service';
import {
  appQuery,
  audiencePreviewSchema,
  cancelMeetingSchema,
  candidatesQuery,
  createMeetingSchema,
  meetingsQuery,
  participationExportQuery,
  participationQuery,
  updateMeetingSchema,
  type AudiencePreviewInput,
  type CancelMeetingInput,
  type CandidatesQuery,
  type CreateMeetingInput,
  type MeetingsQuery,
  type ParticipationExportQuery,
  type ParticipationQuery,
  type UpdateMeetingInput,
} from './meetings.validator';

/**
 * Step 16 admin APIs, mounted at /api/v1/meetings (meetings:*; OWN scope = meetings you created). The farmer
 * record's Meetings tab lives in the farmers router; the apps' screens in the farmer-app / distributor-app routers.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const meetingsRouter = Router();
meetingsRouter.use(authenticate);
meetingsRouter.get('/config', authorizeAny('meetings:list', 'meetings:create'), async (_req: Request, res: Response) => {
  sendSuccess(res, await meetingsService.config());
});
meetingsRouter.get(
  '/audience-options',
  authorize('meetings:create'),
  validate({ query: appQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await meetingsService.audienceOptions((req.validatedQuery as { app: 'FARMER' | 'DISTRIBUTOR' }).app));
  },
);
meetingsRouter.get(
  '/candidates',
  authorize('meetings:create'),
  validate({ query: candidatesQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await meetingsService.candidates(req.validatedQuery as CandidatesQuery);
    sendSuccess(res, items, { meta });
  },
);
meetingsRouter.post(
  '/audience-preview',
  authorize('meetings:create'),
  validate({ body: audiencePreviewSchema }),
  async (req: Request, res: Response) => {
    const input = req.body as AudiencePreviewInput;
    sendSuccess(res, await meetingsService.preview(input.app, input.audience));
  },
);
meetingsRouter.get('/', authorize('meetings:list'), validate({ query: meetingsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await meetingsService.list(requireAccess(req), req.validatedQuery as MeetingsQuery);
  sendSuccess(res, items, { meta });
});
meetingsRouter.post('/', authorize('meetings:create'), validate({ body: createMeetingSchema }), async (req: Request, res: Response) => {
  const m = await meetingsService.create(requireAccess(req), req.body as CreateMeetingInput, getClientInfo(req));
  sendSuccess(res, m, { statusCode: 201, message: 'Meeting scheduled' });
});
meetingsRouter.get('/:id', authorize('meetings:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await meetingsService.get(requireAccess(req), id(req)));
});
meetingsRouter.put(
  '/:id',
  authorize('meetings:edit'),
  byId,
  validate({ body: updateMeetingSchema }),
  async (req: Request, res: Response) => {
    const m = await meetingsService.update(requireAccess(req), id(req), req.body as UpdateMeetingInput, getClientInfo(req));
    sendSuccess(res, m, { message: 'Meeting updated' });
  },
);
meetingsRouter.post(
  '/:id/cancel',
  authorize('meetings:edit'),
  byId,
  validate({ body: cancelMeetingSchema }),
  async (req: Request, res: Response) => {
    const m = await meetingsService.cancel(requireAccess(req), id(req), req.body as CancelMeetingInput, getClientInfo(req));
    sendSuccess(res, m, { message: 'Meeting cancelled' });
  },
);
meetingsRouter.get('/:id/link', authorize('meetings:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await meetingsService.link(requireAccess(req), id(req), getClientInfo(req)));
});
meetingsRouter.get(
  '/:id/participation',
  authorize('meetings:view'),
  byId,
  validate({ query: participationQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await meetingsService.participation(requireAccess(req), id(req), req.validatedQuery as ParticipationQuery);
    sendSuccess(res, items, { meta });
  },
);
meetingsRouter.get(
  '/:id/participation/export',
  authorize('meetings:export'),
  byId,
  validate({ query: participationExportQuery }),
  async (req: Request, res: Response) => {
    await meetingsService.exportParticipation(
      requireAccess(req),
      id(req),
      req.validatedQuery as ParticipationExportQuery,
      res,
      getClientInfo(req),
    );
  },
);
