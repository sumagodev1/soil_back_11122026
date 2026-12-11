import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { criticalFarmersService } from './critical-farmers.service';
import {
  changePrioritySchema,
  criticalFarmersExportQuery,
  criticalFarmersQuery,
  farmerOptionsQuery,
  markPrioritySchema,
  resolveSchema,
  returnSchema,
  ticketOptionsQuery,
  type ChangePriorityInput,
  type CriticalFarmersExportQuery,
  type CriticalFarmersQuery,
  type MarkPriorityInput,
  type ResolveInput,
  type ReturnInput,
} from './critical-farmers.validator';

/**
 * Step 18b admin APIs, mounted at /api/v1/critical-farmers (critical_farmers:*; OWN scope = farmers the caller
 * created). Fixed sub-paths come before /:farmerId.
 */
const byFarmer = validate({ params: z.object({ farmerId: z.uuid('Invalid id') }) });
const farmerId = (req: Request) => String(req.params.farmerId);

export const criticalFarmersRouter = Router();
criticalFarmersRouter.use(authenticate);
criticalFarmersRouter.get('/counts', authorize('critical_farmers:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await criticalFarmersService.counts(requireAccess(req)));
});
criticalFarmersRouter.get(
  '/',
  authorize('critical_farmers:list'),
  validate({ query: criticalFarmersQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await criticalFarmersService.list(requireAccess(req), req.validatedQuery as CriticalFarmersQuery);
    sendSuccess(res, items, { meta });
  },
);
criticalFarmersRouter.get(
  '/export',
  authorize('critical_farmers:export'),
  validate({ query: criticalFarmersExportQuery }),
  async (req: Request, res: Response) => {
    await criticalFarmersService.export(requireAccess(req), req.validatedQuery as CriticalFarmersExportQuery, res);
  },
);
criticalFarmersRouter.get(
  '/farmer-options',
  authorize('critical_farmers:create'),
  validate({ query: farmerOptionsQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await criticalFarmersService.farmerOptions(requireAccess(req), (req.validatedQuery as { search?: string }).search));
  },
);
criticalFarmersRouter.get(
  '/ticket-options',
  authorize('critical_farmers:list'),
  validate({ query: ticketOptionsQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await criticalFarmersService.ticketOptions(requireAccess(req), (req.validatedQuery as { farmerId: string }).farmerId));
  },
);
criticalFarmersRouter.post(
  '/',
  authorize('critical_farmers:create'),
  validate({ body: markPrioritySchema }),
  async (req: Request, res: Response) => {
    const r = await criticalFarmersService.mark(requireAccess(req), req.body as MarkPriorityInput, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: 'Priority marked' });
  },
);
criticalFarmersRouter.get('/:farmerId', authorize('critical_farmers:view'), byFarmer, async (req: Request, res: Response) => {
  sendSuccess(res, await criticalFarmersService.get(requireAccess(req), farmerId(req)));
});
criticalFarmersRouter.patch(
  '/:farmerId',
  authorize('critical_farmers:edit'),
  byFarmer,
  validate({ body: changePrioritySchema }),
  async (req: Request, res: Response) => {
    const r = await criticalFarmersService.update(requireAccess(req), farmerId(req), req.body as ChangePriorityInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Priority updated' });
  },
);
criticalFarmersRouter.post(
  '/:farmerId/resolve',
  authorize('critical_farmers:approve'),
  byFarmer,
  validate({ body: resolveSchema }),
  async (req: Request, res: Response) => {
    const r = await criticalFarmersService.resolve(requireAccess(req), farmerId(req), req.body as ResolveInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Follow-up resolved' });
  },
);
criticalFarmersRouter.post(
  '/:farmerId/return-to-pending',
  authorize('critical_farmers:approve'),
  byFarmer,
  validate({ body: returnSchema }),
  async (req: Request, res: Response) => {
    const r = await criticalFarmersService.returnToPending(requireAccess(req), farmerId(req), req.body as ReturnInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Follow-up returned to pending' });
  },
);
