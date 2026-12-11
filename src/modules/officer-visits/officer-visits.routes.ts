import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { officerVisitsService } from './officer-visits.service';
import {
  assignedVisitsExportQuery,
  assignedVisitsQuery,
  assignVisitSchema,
  cancelAssignedSchema,
  closeEnquirySchema,
  enquiriesExportQuery,
  enquiriesQuery,
  fieldOfficersQuery,
  officerVisitsExportQuery,
  officerVisitsQuery,
  remarksSchema,
  targetsQuery,
  type AssignedVisitsExportQuery,
  type AssignedVisitsQuery,
  type AssignVisitInput,
  type CancelAssignedInput,
  type CloseEnquiryInput,
  type EnquiriesExportQuery,
  type EnquiriesQuery,
  type FieldOfficersQuery,
  type OfficerVisitsExportQuery,
  type OfficerVisitsQuery,
  type RemarksInput,
  type TargetsQuery,
} from './officer-visits.validator';

/**
 * Step 18b admin APIs (officer_visits:*; OWN scope = officers the caller created): /api/v1/officer-visits,
 * /api/v1/assigned-visits and /api/v1/farmer-enquiries. Fixed sub-paths come before /:id.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const officerVisitsRouter = Router();
officerVisitsRouter.use(authenticate);
officerVisitsRouter.get('/options', authorize('officer_visits:list'), async (_req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsService.options());
});
officerVisitsRouter.get(
  '/officers',
  authorize('officer_visits:list'),
  validate({ query: fieldOfficersQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officerVisitsService.officers(requireAccess(req), req.validatedQuery as FieldOfficersQuery));
  },
);
officerVisitsRouter.get('/counts', authorize('officer_visits:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsService.counts(requireAccess(req)));
});
officerVisitsRouter.get(
  '/',
  authorize('officer_visits:list'),
  validate({ query: officerVisitsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerVisitsService.list(requireAccess(req), req.validatedQuery as OfficerVisitsQuery);
    sendSuccess(res, items, { meta });
  },
);
officerVisitsRouter.get(
  '/export',
  authorize('officer_visits:export'),
  validate({ query: officerVisitsExportQuery }),
  async (req: Request, res: Response) => {
    await officerVisitsService.export(requireAccess(req), req.validatedQuery as OfficerVisitsExportQuery, res);
  },
);
officerVisitsRouter.get('/:id', authorize('officer_visits:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsService.get(requireAccess(req), id(req)));
});
officerVisitsRouter.post(
  '/:id/remarks',
  authorize('officer_visits:edit'),
  byId,
  validate({ body: remarksSchema }),
  async (req: Request, res: Response) => {
    const r = await officerVisitsService.saveRemarks(requireAccess(req), id(req), req.body as RemarksInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Admin Remarks saved' });
  },
);

export const assignedVisitsRouter = Router();
assignedVisitsRouter.use(authenticate);
assignedVisitsRouter.get(
  '/',
  authorize('officer_visits:list'),
  validate({ query: assignedVisitsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerVisitsService.assigned(requireAccess(req), req.validatedQuery as AssignedVisitsQuery);
    sendSuccess(res, items, { meta });
  },
);
assignedVisitsRouter.get(
  '/export',
  authorize('officer_visits:export'),
  validate({ query: assignedVisitsExportQuery }),
  async (req: Request, res: Response) => {
    await officerVisitsService.exportAssigned(requireAccess(req), req.validatedQuery as AssignedVisitsExportQuery, res);
  },
);
assignedVisitsRouter.get(
  '/targets',
  authorize('officer_visits:create'),
  validate({ query: targetsQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officerVisitsService.targets(requireAccess(req), req.validatedQuery as TargetsQuery));
  },
);
assignedVisitsRouter.post(
  '/',
  authorize('officer_visits:create'),
  validate({ body: assignVisitSchema }),
  async (req: Request, res: Response) => {
    const r = await officerVisitsService.assign(requireAccess(req), req.body as AssignVisitInput, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: 'Visit assigned' });
  },
);
assignedVisitsRouter.get('/:id', authorize('officer_visits:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsService.getAssigned(requireAccess(req), id(req)));
});
assignedVisitsRouter.post(
  '/:id/cancel',
  authorize('officer_visits:edit'),
  byId,
  validate({ body: cancelAssignedSchema }),
  async (req: Request, res: Response) => {
    const r = await officerVisitsService.cancelAssigned(requireAccess(req), id(req), req.body as CancelAssignedInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Assigned visit cancelled' });
  },
);

export const farmerEnquiriesRouter = Router();
farmerEnquiriesRouter.use(authenticate);
farmerEnquiriesRouter.get('/counts', authorize('officer_visits:list'), async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsService.enquiryCounts(requireAccess(req)));
});
farmerEnquiriesRouter.get(
  '/',
  authorize('officer_visits:list'),
  validate({ query: enquiriesQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await officerVisitsService.enquiries(requireAccess(req), req.validatedQuery as EnquiriesQuery);
    sendSuccess(res, items, { meta });
  },
);
farmerEnquiriesRouter.get(
  '/export',
  authorize('officer_visits:export'),
  validate({ query: enquiriesExportQuery }),
  async (req: Request, res: Response) => {
    await officerVisitsService.exportEnquiries(requireAccess(req), req.validatedQuery as EnquiriesExportQuery, res);
  },
);
farmerEnquiriesRouter.get('/:id', authorize('officer_visits:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsService.enquiry(requireAccess(req), id(req)));
});
farmerEnquiriesRouter.post(
  '/:id/close',
  authorize('officer_visits:edit'),
  byId,
  validate({ body: closeEnquirySchema }),
  async (req: Request, res: Response) => {
    const r = await officerVisitsService.closeEnquiry(requireAccess(req), id(req), req.body as CloseEnquiryInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Enquiry closed' });
  },
);
