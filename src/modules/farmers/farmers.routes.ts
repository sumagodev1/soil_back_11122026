import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { profileController, searchOnlyQuery } from '../profiles/profiles.controller';
import { monitoringService } from '../schedules/monitoring.service';
import {
  activityRemarkSchema,
  farmerActivityParams,
  farmerScheduleQuery,
  type ActivityRemarkInput,
  type FarmerScheduleQuery,
} from '../schedules/schedules.validator';
import { linkUserSchema, statusSchema } from '../profiles/profiles.shared';
import { meetingsService } from '../meetings/meetings.service';
import { farmerMeetingsQuery, type FarmerMeetingsQuery } from '../meetings/meetings.validator';
import { ticketsService } from '../support/support.tickets.service';
import { adminInvoicesService } from '../commerce/commerce.admin';
import { farmerActivityService } from './farmers.activity';
import { farmerDocumentsService } from './farmers.documents';
import { farmerManagementService } from './farmers.management';
import { farmerNotesService } from './farmers.notes';
import { farmersService } from './farmers.service';
import {
  activityQuery,
  addVideoSchema,
  bulkAssignSchema,
  createFarmerSchema,
  documentSchema,
  documentsQuery,
  editVideoSchema,
  exportFarmersQuery,
  listFarmersQuery,
  noteEditSchema,
  noteParams,
  noteSchema,
  reassignSchema,
  unassignedQuery,
  updateFarmerSchema,
  videoParams,
  videoPreviewSchema,
  type ActivityQuery,
  type AddVideoInput,
  type BulkAssignInput,
  type DocumentInput,
  type EditVideoInput,
  type ExportFarmersQuery,
  type ReassignInput,
  type UnassignedQuery,
} from './farmers.validator';
import { farmerVisitsTab } from '../farm-visits/farmer-visits-tab';
import { cropResultsAdminService } from '../crop-results/crop-results.admin';
import { rankingService } from '../farmer-usage/ranking.service';
import { farmerVideosService } from './farmers.videos';
import type { YouTubeLink } from './farmers.youtube';

/** Mounted at /api/v1/farmers. SCT Farmer profiles and Farmer Management (step 13), protected by farmers:* and farmer_notes:*. */
export const farmersRouter = Router();
const byId = validate({ params: commonSchemas.uuidParam });
const c = profileController('Farmer', farmersService);
const id = (req: Request) => String(req.params.id);

farmersRouter.use(authenticate);
farmersRouter.get('/', authorize('farmers:list'), validate({ query: listFarmersQuery }), c.list);
farmersRouter.get('/options', authorize('farmers:list'), validate({ query: searchOnlyQuery }), c.options);
farmersRouter.get('/linkable-users', authorize('farmers:edit'), validate({ query: searchOnlyQuery }), c.linkableUsers);
// Literal paths before /:id.
farmersRouter.get('/export', authorize('farmers:export'), validate({ query: exportFarmersQuery }), async (req: Request, res: Response) => {
  await farmerManagementService.exportCsv(requireAccess(req), req.validatedQuery as ExportFarmersQuery, res, getClientInfo(req));
});
farmersRouter.get('/unassigned', authorize('farmers:list'), validate({ query: unassignedQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await farmerManagementService.unassigned(requireAccess(req), req.validatedQuery as UnassignedQuery);
  sendSuccess(res, items, { meta });
});
farmersRouter.post('/assign-bulk', authorize('farmers:edit'), validate({ body: bulkAssignSchema }), async (req: Request, res: Response) => {
  const r = await farmerManagementService.bulkAssign(requireAccess(req), req.body as BulkAssignInput, getClientInfo(req));
  sendSuccess(res, r, { message: `${r.updated} farmer(s) assigned` });
});
farmersRouter.post(
  '/videos/preview',
  authorize('farmers:edit'),
  validate({ body: videoPreviewSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await farmerVideosService.preview((req.body as { url: YouTubeLink }).url));
  },
);

farmersRouter.get('/:id', authorize('farmers:view'), byId, c.get);
farmersRouter.post('/', authorize('farmers:create'), validate({ body: createFarmerSchema }), c.create);
farmersRouter.put('/:id', authorize('farmers:edit'), byId, validate({ body: updateFarmerSchema }), c.update);
farmersRouter.patch('/:id/status', authorize('farmers:edit'), byId, validate({ body: statusSchema }), c.setStatus);
farmersRouter.put('/:id/user', authorize('farmers:edit'), byId, validate({ body: linkUserSchema }), c.linkUser);
farmersRouter.delete('/:id', authorize('farmers:delete'), byId, c.remove);
farmersRouter.post('/:id/restore', authorize('farmers:delete'), byId, c.restore);

// Officer / Distributor assignment.
farmersRouter.get('/:id/assignment-options', authorize('farmers:edit'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerManagementService.assignmentOptions(requireAccess(req), id(req)));
});
farmersRouter.post(
  '/:id/reassign',
  authorize('farmers:edit'),
  byId,
  validate({ body: reassignSchema }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await farmerManagementService.reassign(requireAccess(req), id(req), req.body as ReassignInput, getClientInfo(req)), {
      message: 'Farmer reassigned',
    });
  },
);
farmersRouter.get('/:id/assignments', authorize('farmers:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerManagementService.assignments(requireAccess(req), id(req)));
});
farmersRouter.get(
  '/:id/activity',
  authorize('farmers:view'),
  byId,
  validate({ query: activityQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await farmerActivityService.activity(requireAccess(req), id(req), req.validatedQuery as ActivityQuery));
  },
);

// Farms & Plantations and Schedules tabs (step 14), follow-up remarks (schedule_monitoring:create).
farmersRouter.get('/:id/farms', authorize('farmers:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await monitoringService.farmerFarms(requireAccess(req), id(req)));
});
farmersRouter.get(
  '/:id/schedule',
  authorize('farmers:view'),
  byId,
  validate({ query: farmerScheduleQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await monitoringService.farmerSchedule(requireAccess(req), id(req), req.validatedQuery as FarmerScheduleQuery));
  },
);
farmersRouter.get(
  '/:id/schedule/activities/:activityId',
  authorize('farmers:view'),
  validate({ params: farmerActivityParams }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await monitoringService.farmerActivity(requireAccess(req), id(req), String(req.params.activityId)));
  },
);
farmersRouter.post(
  '/:id/activities/:activityId/remarks',
  authorize('schedule_monitoring:create'),
  validate({ params: farmerActivityParams, body: activityRemarkSchema }),
  async (req: Request, res: Response) => {
    const r = await monitoringService.addRemark(
      requireAccess(req),
      String(req.params.activityId),
      req.body as ActivityRemarkInput,
      getClientInfo(req),
      id(req),
    );
    sendSuccess(res, r, { statusCode: 201, message: 'Remark added' });
  },
);

// Support tab (step 15): the farmer's tickets, every status (farmers:view and support_tickets:list, OWN on both).
farmersRouter.get('/:id/tickets', authorize('farmers:view', 'support_tickets:list'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await ticketsService.farmerTickets(requireAccess(req), id(req)));
});
// Crop results tab (step 19): every submission of the farmer, deleted ones flagged, ≤ 100 (farmers:view and crop_results:list, OWN on both).
farmersRouter.get('/:id/crop-results', authorize('farmers:view', 'crop_results:list'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await cropResultsAdminService.forFarmer(requireAccess(req), id(req)));
});
// Usage tab (step 19): app usage totals, sessions and Distributor Locator taps (farmers:view and farmer_ranking:list, OWN on both).
farmersRouter.get('/:id/usage', authorize('farmers:view', 'farmer_ranking:list'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await rankingService.farmerUsage(requireAccess(req), id(req)));
});
// Visits tab (step 18b): visit requests and Distributor visits (farm_visits:list) and Officer visits (officer_visits:list);
// a part the caller cannot list is null.
farmersRouter.get('/:id/visits', authorize('farmers:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerVisitsTab(requireAccess(req), id(req)));
});
// Purchases tab (step 17): the farmer's Farmer Sales Invoices, cancelled ones too (farmers:view + OWN, and invoices:list: OWN = sellers you created).
farmersRouter.get('/:id/purchases', authorize('farmers:view', 'invoices:list'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await adminInvoicesService.farmerPurchases(requireAccess(req), id(req)));
});
// Meetings tab (step 16): meetings that targeted the farmer (farmers:view + OWN, and meetings:list: OWN = meetings you created).
farmersRouter.get(
  '/:id/meetings',
  authorize('farmers:view', 'meetings:list'),
  byId,
  validate({ query: farmerMeetingsQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await meetingsService.farmerMeetings(requireAccess(req), id(req), req.validatedQuery as FarmerMeetingsQuery);
    sendSuccess(res, items, { meta });
  },
);

// Private notes (farmer_notes:*).
farmersRouter.get('/:id/private-notes', authorize('farmer_notes:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerNotesService.list(requireAccess(req), id(req)));
});
farmersRouter.post(
  '/:id/private-notes',
  authorize('farmer_notes:create'),
  byId,
  validate({ body: noteSchema }),
  async (req: Request, res: Response) => {
    const note = await farmerNotesService.create(requireAccess(req), id(req), (req.body as { body: string }).body, getClientInfo(req));
    sendSuccess(res, note, { statusCode: 201, message: 'Note added' });
  },
);
farmersRouter.put(
  '/:id/private-notes/:noteId',
  authorize('farmer_notes:edit'),
  validate({ params: noteParams, body: noteEditSchema }),
  async (req: Request, res: Response) => {
    const note = await farmerNotesService.update(
      requireAccess(req),
      id(req),
      String(req.params.noteId),
      req.body as { body: string; expectedUpdatedAt?: string },
      getClientInfo(req),
    );
    sendSuccess(res, note, { message: 'Note saved' });
  },
);
farmersRouter.get(
  '/:id/private-notes/:noteId/versions',
  authorize('farmer_notes:view'),
  validate({ params: noteParams }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await farmerNotesService.versions(requireAccess(req), id(req), String(req.params.noteId)));
  },
);

// My Videos.
farmersRouter.get('/:id/videos', authorize('farmers:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await farmerVideosService.list(requireAccess(req), id(req)));
});
farmersRouter.post(
  '/:id/videos',
  authorize('farmers:edit'),
  byId,
  validate({ body: addVideoSchema }),
  async (req: Request, res: Response) => {
    const v = await farmerVideosService.add(requireAccess(req), id(req), req.body as AddVideoInput, getClientInfo(req));
    sendSuccess(res, v, { statusCode: 201, message: 'Video added' });
  },
);
farmersRouter.put(
  '/:id/videos/:videoId',
  authorize('farmers:edit'),
  validate({ params: videoParams, body: editVideoSchema }),
  async (req: Request, res: Response) => {
    const v = await farmerVideosService.update(
      requireAccess(req),
      id(req),
      String(req.params.videoId),
      req.body as EditVideoInput,
      getClientInfo(req),
    );
    sendSuccess(res, v, { message: 'Video updated' });
  },
);
farmersRouter.delete(
  '/:id/videos/:videoId',
  authorize('farmers:edit'),
  validate({ params: videoParams }),
  async (req: Request, res: Response) => {
    await farmerVideosService.remove(requireAccess(req), id(req), String(req.params.videoId), getClientInfo(req));
    sendSuccess(res, null, { message: 'Video removed' });
  },
);

// Documents.
farmersRouter.get(
  '/:id/documents',
  authorize('farmers:view'),
  byId,
  validate({ query: documentsQuery }),
  async (req: Request, res: Response) => {
    const q = req.validatedQuery as { type?: DocumentInput['type'] };
    sendSuccess(res, await farmerDocumentsService.list(requireAccess(req), id(req), q.type));
  },
);
farmersRouter.post(
  '/:id/documents',
  authorize('farmers:edit'),
  byId,
  validate({ body: documentSchema }),
  async (req: Request, res: Response) => {
    const docs = await farmerDocumentsService.add(requireAccess(req), id(req), req.body as DocumentInput, getClientInfo(req));
    sendSuccess(res, docs, { statusCode: 201, message: `${docs.length} file(s) added` });
  },
);
