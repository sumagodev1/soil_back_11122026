import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { schedulesService } from './schedules.service';
import { activityParams, activitySchema, createScheduleSchema, publishSchema, updateActivitySchema } from './schedules.validator';

/**
 * Mounted at /api/v1/crop-schedules. Reading needs crop_schedules:list / view; creating, editing and
 * publishing are for Super Admin only (checked in the service).
 */
export const cropSchedulesRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const byActivity = validate({ params: activityParams });
const byCrop = validate({ params: z.object({ cropId: z.uuid() }) });
const id = (req: Request) => String(req.params.id);

cropSchedulesRouter.use(authenticate);
cropSchedulesRouter.get('/', authorize('crop_schedules:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await schedulesService.overview());
});
cropSchedulesRouter.get('/crop/:cropId', authorize('crop_schedules:view'), byCrop, async (req: Request, res: Response) => {
  sendSuccess(res, await schedulesService.versions(String(req.params.cropId)));
});
cropSchedulesRouter.get('/:id', authorize('crop_schedules:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await schedulesService.get(id(req)));
});
cropSchedulesRouter.post(
  '/',
  authorize('crop_schedules:view'),
  validate({ body: createScheduleSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await schedulesService.createDraft(requireAccess(req), req.body.cropId, req.body.notes, getClientInfo(req)), {
      statusCode: 201,
      message: 'Draft created',
    });
  },
);
cropSchedulesRouter.post(
  '/:id/activities',
  authorize('crop_schedules:view'),
  byId,
  validate({ body: activitySchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await schedulesService.saveActivity(requireAccess(req), id(req), null, req.body, getClientInfo(req)), {
      statusCode: 201,
      message: 'Activity added',
    });
  },
);
cropSchedulesRouter.put(
  '/:id/activities/:activityId',
  authorize('crop_schedules:view'),
  byActivity,
  validate({ body: updateActivitySchema }),
  async (req: Request, res: Response) => {
    const r = await schedulesService.saveActivity(requireAccess(req), id(req), String(req.params.activityId), req.body, getClientInfo(req));
    sendSuccess(res, r, { message: 'Activity updated' });
  },
);
cropSchedulesRouter.delete(
  '/:id/activities/:activityId',
  authorize('crop_schedules:view'),
  byActivity,
  async (req: Request, res: Response) => {
    sendSuccess(
      res,
      await schedulesService.removeActivity(requireAccess(req), id(req), String(req.params.activityId), getClientInfo(req)),
      {
        message: 'Activity removed',
      },
    );
  },
);
cropSchedulesRouter.post(
  '/:id/publish',
  authorize('crop_schedules:view'),
  byId,
  validate({ body: publishSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await schedulesService.publish(requireAccess(req), id(req), req.body.applyToExisting, getClientInfo(req)), {
      message: 'Schedule published',
    });
  },
);
cropSchedulesRouter.delete('/:id', authorize('crop_schedules:view'), byId, async (req: Request, res: Response) => {
  await schedulesService.discardDraft(requireAccess(req), id(req), getClientInfo(req));
  sendSuccess(res, null, { message: 'Draft discarded' });
});
