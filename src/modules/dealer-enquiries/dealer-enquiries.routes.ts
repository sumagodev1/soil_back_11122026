import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { dealerEnquiriesAdminService } from './dealer-enquiries.admin';
import {
  dealerEnquiriesExportQuery,
  dealerEnquiriesQuery,
  statusSchema,
  type DealerEnquiriesExportQuery,
  type DealerEnquiriesQuery,
  type StatusInput,
} from './dealer-enquiries.validator';

/**
 * Step 19 admin APIs, mounted at /api/v1/dealer-enquiries (dealer_enquiries:*; OWN scope = farmers the caller
 * created). Fixed sub-paths come before /:id. The Farmer App routes are on /farmer (farmer-app.routes.ts).
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const dealerEnquiriesRouter = Router();
dealerEnquiriesRouter.use(authenticate);
dealerEnquiriesRouter.get('/counts', authorize('dealer_enquiries:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await dealerEnquiriesAdminService.counts(requireAccess(req)));
});
dealerEnquiriesRouter.get(
  '/',
  authorize('dealer_enquiries:list'),
  validate({ query: dealerEnquiriesQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await dealerEnquiriesAdminService.list(requireAccess(req), req.validatedQuery as DealerEnquiriesQuery);
    sendSuccess(res, items, { meta });
  },
);
dealerEnquiriesRouter.get(
  '/export',
  authorize('dealer_enquiries:export'),
  validate({ query: dealerEnquiriesExportQuery }),
  async (req: Request, res: Response) => {
    await dealerEnquiriesAdminService.export(requireAccess(req), req.validatedQuery as DealerEnquiriesExportQuery, res);
  },
);
dealerEnquiriesRouter.get('/:id', authorize('dealer_enquiries:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await dealerEnquiriesAdminService.get(requireAccess(req), id(req)));
});
dealerEnquiriesRouter.patch(
  '/:id/status',
  authorize('dealer_enquiries:edit'),
  byId,
  validate({ body: statusSchema }),
  async (req: Request, res: Response) => {
    const r = await dealerEnquiriesAdminService.setStatus(requireAccess(req), id(req), req.body as StatusInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Enquiry updated' });
  },
);
