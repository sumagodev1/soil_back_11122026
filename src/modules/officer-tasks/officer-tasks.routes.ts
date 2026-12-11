import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { reviewSchema, type ReviewInput } from '../distributor-tasks/distributor-tasks.validator';
import { apiBase } from '../files/uploads.routes';
import { dailyWorkService } from './daily-work.service';
import { officerTaskReportsService } from './officer-task-reports.service';
import { officerTasksService } from './officer-tasks.service';
import {
  cancelOfficerTaskSchema,
  createOfficerTaskSchema,
  dailyReportsQuery,
  dailySummaryQuery,
  exportDailyReportsQuery,
  exportOfficerTasksQuery,
  exportTaskReportsQuery,
  officerAudiencePreviewSchema,
  officerCandidatesQuery,
  officerTasksQuery,
  taskIdParam,
  taskReportsQuery,
  updateOfficerTaskSchema,
  type CancelOfficerTaskInput,
  type CreateOfficerTaskInput,
  type DailyReportsQuery,
  type DailySummaryQuery,
  type ExportDailyReportsQuery,
  type ExportOfficerTasksQuery,
  type ExportTaskReportsQuery,
  type OfficerAudiencePreviewInput,
  type OfficerCandidatesQuery,
  type OfficerTasksQuery,
  type TaskReportsQuery,
  type UpdateOfficerTaskInput,
} from './officer-tasks.validator';

/**
 * Step 18a admin APIs: /api/v1/officer-tasks (officer_tasks:*), /api/v1/officer-task-reports (officer_task_reports:*)
 * and /api/v1/officer-daily-work-reports (officer_daily_reports:*). OWN scope = officers the caller created. The
 * Officer app's own tasks live in the officer-app router.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const byTask = validate({ params: taskIdParam });
const id = (req: Request) => String(req.params.id);
const taskId = (req: Request) => String(req.params.taskId);

export const officerTasksRouter = Router();
officerTasksRouter.use(authenticate);
officerTasksRouter.get('/options', authorize('officer_tasks:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await officerTasksService.options());
});
officerTasksRouter.get(
  '/officers',
  authorize('officer_tasks:list'),
  validate({ query: officerCandidatesQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officerTasksService.officers(requireAccess(req), req.validatedQuery as OfficerCandidatesQuery));
  },
);
officerTasksRouter.get(
  '/',
  authorize('officer_tasks:list'),
  validate({ query: officerTasksQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerTasksService.list(requireAccess(req), req.validatedQuery as OfficerTasksQuery);
    sendSuccess(res, items, { meta });
  },
);
officerTasksRouter.get('/counts', authorize('officer_tasks:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await officerTasksService.counts(requireAccess(req)));
});
officerTasksRouter.get(
  '/export',
  authorize('officer_tasks:export'),
  validate({ query: exportOfficerTasksQuery }),
  async (req: Request, res: Response) => {
    await officerTasksService.export(requireAccess(req), req.validatedQuery as ExportOfficerTasksQuery, res, getClientInfo(req));
  },
);
officerTasksRouter.post(
  '/audience-preview',
  authorize('officer_tasks:create'),
  validate({ body: officerAudiencePreviewSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officerTasksService.preview(requireAccess(req), (req.body as OfficerAudiencePreviewInput).audience));
  },
);
officerTasksRouter.post(
  '/',
  authorize('officer_tasks:create'),
  validate({ body: createOfficerTaskSchema }),
  async (req: Request, res: Response) => {
    const r = await officerTasksService.create(requireAccess(req), req.body as CreateOfficerTaskInput, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: `Task assigned to ${r.created} officer${r.created === 1 ? '' : 's'}` });
  },
);
officerTasksRouter.get('/:id', authorize('officer_tasks:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await officerTasksService.get(requireAccess(req), id(req)));
});
officerTasksRouter.put(
  '/:id',
  authorize('officer_tasks:edit'),
  byId,
  validate({ body: updateOfficerTaskSchema }),
  async (req: Request, res: Response) => {
    const t = await officerTasksService.update(requireAccess(req), id(req), req.body as UpdateOfficerTaskInput, getClientInfo(req));
    sendSuccess(res, t, { message: 'Task updated' });
  },
);
officerTasksRouter.post(
  '/:id/cancel',
  authorize('officer_tasks:edit'),
  byId,
  validate({ body: cancelOfficerTaskSchema }),
  async (req: Request, res: Response) => {
    const t = await officerTasksService.cancel(requireAccess(req), id(req), req.body as CancelOfficerTaskInput, getClientInfo(req));
    sendSuccess(res, t, { message: 'Task cancelled' });
  },
);
officerTasksRouter.post('/:id/remind', authorize('officer_tasks:edit'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await officerTasksService.remind(requireAccess(req), id(req), getClientInfo(req)), { message: 'Reminder sent' });
});

export const officerTaskReportsRouter = Router();
officerTaskReportsRouter.use(authenticate);
officerTaskReportsRouter.get(
  '/',
  authorize('officer_task_reports:list'),
  validate({ query: taskReportsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerTaskReportsService.list(requireAccess(req), req.validatedQuery as TaskReportsQuery);
    sendSuccess(res, items, { meta });
  },
);
officerTaskReportsRouter.get(
  '/export',
  authorize('officer_task_reports:export'),
  validate({ query: exportTaskReportsQuery }),
  async (req: Request, res: Response) => {
    await officerTaskReportsService.export(requireAccess(req), req.validatedQuery as ExportTaskReportsQuery, res, getClientInfo(req));
  },
);
officerTaskReportsRouter.get('/:taskId', authorize('officer_task_reports:view'), byTask, async (req: Request, res: Response) => {
  sendSuccess(res, await officerTaskReportsService.get(requireAccess(req), taskId(req)));
});
officerTaskReportsRouter.post(
  '/:taskId/review',
  authorize('officer_task_reports:approve'),
  byTask,
  validate({ body: reviewSchema }),
  async (req: Request, res: Response) => {
    const t = await officerTaskReportsService.review(requireAccess(req), taskId(req), req.body as ReviewInput, getClientInfo(req));
    sendSuccess(res, t, { message: 'Report marked as reviewed' });
  },
);
officerTaskReportsRouter.get('/:taskId/evidence', authorize('officer_task_reports:view'), byTask, async (req: Request, res: Response) => {
  sendSuccess(res, await officerTaskReportsService.evidence(requireAccess(req), taskId(req), apiBase(req)));
});

export const dailyWorkReportsRouter = Router();
dailyWorkReportsRouter.use(authenticate);
dailyWorkReportsRouter.get('/officers', authorize('officer_daily_reports:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await dailyWorkService.officers(requireAccess(req)));
});
dailyWorkReportsRouter.get(
  '/',
  authorize('officer_daily_reports:list'),
  validate({ query: dailyReportsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await dailyWorkService.list(requireAccess(req), req.validatedQuery as DailyReportsQuery);
    sendSuccess(res, items, { meta });
  },
);
dailyWorkReportsRouter.get(
  '/summary',
  authorize('officer_daily_reports:list'),
  validate({ query: dailySummaryQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await dailyWorkService.summary(requireAccess(req), req.validatedQuery as DailySummaryQuery));
  },
);
dailyWorkReportsRouter.get(
  '/export',
  authorize('officer_daily_reports:export'),
  validate({ query: exportDailyReportsQuery }),
  async (req: Request, res: Response) => {
    await dailyWorkService.export(requireAccess(req), req.validatedQuery as ExportDailyReportsQuery, res, getClientInfo(req));
  },
);
