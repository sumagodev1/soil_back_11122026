import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { distributorTasksService } from './distributor-tasks.service';
import {
  assigneeParams,
  assigneesQuery,
  cancelDistributorTaskSchema,
  createDistributorTaskSchema,
  distributorAudiencePreviewSchema,
  distributorTasksQuery,
  exportAssigneesQuery,
  exportDistributorTasksQuery,
  reviewSchema,
  updateDistributorTaskSchema,
  type AssigneesQuery,
  type CancelDistributorTaskInput,
  type CreateDistributorTaskInput,
  type DistributorAudiencePreviewInput,
  type DistributorTasksQuery,
  type ExportAssigneesQuery,
  type ExportDistributorTasksQuery,
  type ReviewInput,
  type UpdateDistributorTaskInput,
} from './distributor-tasks.validator';

/**
 * Step 18a admin APIs, mounted at /api/v1/distributor-tasks (distributor_tasks:*; OWN scope = tasks the caller
 * created). The Distributor app's own tasks live in the distributor-app router (D10.1–D10.3).
 */
const byId = validate({ params: commonSchemas.uuidParam });
const byAssignee = validate({ params: assigneeParams });
const id = (req: Request) => String(req.params.id);
const distributorId = (req: Request) => String(req.params.distributorId);

export const distributorTasksRouter = Router();
distributorTasksRouter.use(authenticate);
distributorTasksRouter.get('/options', authorize('distributor_tasks:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await distributorTasksService.options());
});
distributorTasksRouter.get(
  '/',
  authorize('distributor_tasks:list'),
  validate({ query: distributorTasksQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await distributorTasksService.list(requireAccess(req), req.validatedQuery as DistributorTasksQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorTasksRouter.get('/counts', authorize('distributor_tasks:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await distributorTasksService.counts(requireAccess(req)));
});
distributorTasksRouter.get(
  '/export',
  authorize('distributor_tasks:export'),
  validate({ query: exportDistributorTasksQuery }),
  async (req: Request, res: Response) => {
    await distributorTasksService.export(requireAccess(req), req.validatedQuery as ExportDistributorTasksQuery, res, getClientInfo(req));
  },
);
distributorTasksRouter.post(
  '/audience-preview',
  authorize('distributor_tasks:create'),
  validate({ body: distributorAudiencePreviewSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorTasksService.preview(requireAccess(req), (req.body as DistributorAudiencePreviewInput).audience));
  },
);
distributorTasksRouter.post(
  '/',
  authorize('distributor_tasks:create'),
  validate({ body: createDistributorTaskSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorTasksService.create(requireAccess(req), req.body as CreateDistributorTaskInput, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: `Task assigned to ${r.created} distributor${r.created === 1 ? '' : 's'}` });
  },
);
distributorTasksRouter.get('/:id', authorize('distributor_tasks:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await distributorTasksService.get(requireAccess(req), id(req)));
});
distributorTasksRouter.put(
  '/:id',
  authorize('distributor_tasks:edit'),
  byId,
  validate({ body: updateDistributorTaskSchema }),
  async (req: Request, res: Response) => {
    const t = await distributorTasksService.update(requireAccess(req), id(req), req.body as UpdateDistributorTaskInput, getClientInfo(req));
    sendSuccess(res, t, { message: 'Task updated' });
  },
);
distributorTasksRouter.post(
  '/:id/cancel',
  authorize('distributor_tasks:edit'),
  byId,
  validate({ body: cancelDistributorTaskSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorTasksService.cancel(requireAccess(req), id(req), req.body as CancelDistributorTaskInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Task cancelled' });
  },
);
distributorTasksRouter.post('/:id/remind', authorize('distributor_tasks:edit'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await distributorTasksService.remind(requireAccess(req), id(req), getClientInfo(req)), { message: 'Reminder sent' });
});
distributorTasksRouter.get(
  '/:id/assignees',
  authorize('distributor_tasks:view'),
  byId,
  validate({ query: assigneesQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await distributorTasksService.assignees(requireAccess(req), id(req), req.validatedQuery as AssigneesQuery);
    sendSuccess(res, items, { meta });
  },
);
distributorTasksRouter.get(
  '/:id/assignees/export',
  authorize('distributor_tasks:export'),
  byId,
  validate({ query: exportAssigneesQuery }),
  async (req: Request, res: Response) => {
    await distributorTasksService.exportAssignees(
      requireAccess(req),
      id(req),
      req.validatedQuery as ExportAssigneesQuery,
      res,
      getClientInfo(req),
    );
  },
);
distributorTasksRouter.get(
  '/:id/assignees/:distributorId',
  authorize('distributor_tasks:view'),
  byAssignee,
  async (req: Request, res: Response) => {
    sendSuccess(res, await distributorTasksService.assignee(requireAccess(req), id(req), distributorId(req)));
  },
);
distributorTasksRouter.post(
  '/:id/assignees/:distributorId/review',
  authorize('distributor_tasks:approve'),
  byAssignee,
  validate({ body: reviewSchema }),
  async (req: Request, res: Response) => {
    const r = await distributorTasksService.review(
      requireAccess(req),
      id(req),
      distributorId(req),
      req.body as ReviewInput,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Report marked as reviewed' });
  },
);
