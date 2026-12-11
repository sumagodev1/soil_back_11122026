import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { verificationService } from './distributor-verification.service';
import {
  approveSchema,
  changeApproveSchema,
  changeRejectSchema,
  changeRequestsQuery,
  distributorParams,
  rejectSchema,
  verificationQueueQuery,
  type ChangeRequestsQuery,
  type VerificationQueueQuery,
} from './distributor-verification.validator';

/**
 * Mounted at /api/v1/profile-verifications: the Distributor Profile Verification queue (Admin Panel §8.3).
 * RBAC module `distributors`: list / view, approve (distributors:approve), reject (distributors:reject).
 */
export const profileVerificationsRouter = Router();
const byDistributor = validate({ params: distributorParams });
const distributorId = (req: Request) => String(req.params.distributorId);

profileVerificationsRouter.use(authenticate);
profileVerificationsRouter.get(
  '/',
  authorize('distributors:list'),
  validate({ query: verificationQueueQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await verificationService.queue(requireAccess(req), req.validatedQuery as VerificationQueueQuery);
    sendSuccess(res, items, { meta });
  },
);
profileVerificationsRouter.get('/:distributorId', authorize('distributors:view'), byDistributor, async (req: Request, res: Response) => {
  sendSuccess(res, await verificationService.get(requireAccess(req), distributorId(req)));
});
profileVerificationsRouter.post(
  '/:distributorId/approve',
  authorize('distributors:approve'),
  byDistributor,
  validate({ body: approveSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await verificationService.decide(requireAccess(req), distributorId(req), req.body, getClientInfo(req)), {
      message: 'Profile approved',
    });
  },
);
profileVerificationsRouter.post(
  '/:distributorId/reject',
  authorize('distributors:reject'),
  byDistributor,
  validate({ body: rejectSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await verificationService.decide(requireAccess(req), distributorId(req), req.body, getClientInfo(req)), {
      message: 'Profile rejected',
    });
  },
);

/**
 * Mounted at /api/v1/profile-change-requests: changes to sensitive fields of approved Distributor profiles.
 * distributors:list / view; approve applies the changes (distributors:approve); reject needs remarks (distributors:reject).
 */
export const profileChangeRequestsRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

profileChangeRequestsRouter.use(authenticate);
profileChangeRequestsRouter.get(
  '/',
  authorize('distributors:list'),
  validate({ query: changeRequestsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await verificationService.changeRequests(requireAccess(req), req.validatedQuery as ChangeRequestsQuery);
    sendSuccess(res, items, { meta });
  },
);
profileChangeRequestsRouter.get('/:id', authorize('distributors:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await verificationService.changeRequest(requireAccess(req), id(req)));
});
profileChangeRequestsRouter.post(
  '/:id/approve',
  authorize('distributors:approve'),
  byId,
  validate({ body: changeApproveSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await verificationService.decideChange(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Change approved',
    });
  },
);
profileChangeRequestsRouter.post(
  '/:id/reject',
  authorize('distributors:reject'),
  byId,
  validate({ body: changeRejectSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await verificationService.decideChange(requireAccess(req), id(req), req.body, getClientInfo(req)), {
      message: 'Change rejected',
    });
  },
);
