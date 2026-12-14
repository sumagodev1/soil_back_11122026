import { Router, type NextFunction, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { validate } from '../../middleware/validate';
import { loadAccess, requireAccess } from '../../shared/access';
import { ValidationError } from '../../shared/errors/AppError';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { idempotencyKey } from '../commerce/commerce.validator';
import {
  appCreateTaskSchema,
  appLangQuery,
  appTasksQuery,
  appUpdateTaskSchema,
  completeTaskSchema,
  dailyWorkQuery,
  taskIdParam,
  type AppOfficerTasksQuery,
  type CompleteTaskInput,
  type OfficerTaskFieldsInput,
} from '../officer-tasks/officer-tasks.validator';
import { officerAppService } from './officer-app.service';
import { z } from 'zod';
import { apiBase } from '../files/uploads.routes';
import { criticalFarmersAppService } from '../critical-farmers/critical-farmers.service';
import { followUpSchema, myCriticalQuery, type FollowUpInput, type MyCriticalQuery } from '../critical-farmers/critical-farmers.validator';
import { officerVisitsAppService } from '../officer-visits/officer-visits.app';
import {
  appCloseEnquirySchema,
  appLangQuery as visitLangQuery,
  enquirySchema,
  myAssignedQuery,
  myEnquiriesQuery,
  myFarmersQuery,
  myVisitsQuery,
  recordVisitSchema,
  type EnquiryInput,
  type MyAssignedQuery,
  type MyEnquiriesQuery,
  type MyFarmersQuery,
  type MyVisitsQuery,
  type RecordVisitInput,
} from '../officer-visits/officer-visits.validator';
import { announcementsAppService } from '../recognitions/recognitions.service';
import { weeklyReportsAppService } from '../weekly-reports/weekly-reports.service';
import {
  myReportsQuery,
  submitReportSchema,
  type MyReportsQuery,
  type SubmitReportInput,
} from '../weekly-reports/weekly-reports.validator';
import {
  activityQuery,
  myDistributorsQuery,
  officerDistributorsService,
  type ActivityQuery,
  type MyDistributorsQuery,
} from './officer-distributors';
import { officerProfileRouter } from './officer-app.profile.routes';
import { officerFarmersRouter } from './officer-farmers.routes';

/**
 * Mounted at /api/v1/officer: the Officer app's tasks (O2.1–O2.6) and Daily Work Report (O3.1), step 18a.
 * Role-based, no RBAC permission key: the signed-in user must hold OFFICER and be linked to a live ACTIVE officer
 * profile whose login is on (403 otherwise). Own tasks only (404 otherwise). 🔒 = optional Idempotency-Key header.
 * Step 18b adds farmers (O4.1), enquiries (O4.7–O4.10), visits (O5), critical farmers (O6), distributors (O7),
 * weekly reports (O8) and announcements (O9.1).
 */
export const officerAppRouter = Router();

async function ownOfficer(req: Request, res: Response, next: NextFunction) {
  const o = await officerAppService.resolve(await loadAccess(req));
  res.locals.officerId = o.id;
  next();
}
const me = (res: Response) => String(res.locals.officerId);
const taskId = (req: Request) => String(req.params.taskId);
const langOf = (req: Request) => (req.validatedQuery as { lang: string }).lang;
const byTask = validate({ params: taskIdParam });
function idemKey(req: Request) {
  const r = idempotencyKey.safeParse(req.header('Idempotency-Key') ?? undefined);
  if (!r.success) throw new ValidationError([{ field: 'headers.Idempotency-Key', message: 'Idempotency-Key: 1–64 characters' }]);
  return r.data;
}

officerAppRouter.use(authenticate, ownOfficer);
officerAppRouter.get('/task-options', validate({ query: appLangQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await officerAppService.taskOptions(langOf(req)));
});
officerAppRouter.get('/tasks', validate({ query: appTasksQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await officerAppService.list(me(res), req.validatedQuery as AppOfficerTasksQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.post('/tasks', validate({ body: appCreateTaskSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await officerAppService.create(requireAccess(req), me(res), req.body as OfficerTaskFieldsInput, key, getClientInfo(req));
  sendSuccess(res, r, { statusCode: 201, message: 'Task created.' });
});
officerAppRouter.get('/tasks/:taskId', validate({ params: taskIdParam, query: appLangQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await officerAppService.get(me(res), taskId(req), langOf(req)));
});
officerAppRouter.put(
  '/tasks/:taskId',
  validate({ params: taskIdParam, body: appUpdateTaskSchema }),
  async (req: Request, res: Response) => {
    const r = await officerAppService.update(
      requireAccess(req),
      me(res),
      taskId(req),
      req.body as OfficerTaskFieldsInput,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Task updated.' });
  },
);
officerAppRouter.post('/tasks/:taskId/start', byTask, async (req: Request, res: Response) => {
  sendSuccess(res, await officerAppService.start(requireAccess(req), me(res), taskId(req), getClientInfo(req)), {
    message: 'Task started.',
  });
});
officerAppRouter.post(
  '/tasks/:taskId/complete',
  validate({ params: taskIdParam, body: completeTaskSchema }),
  async (req: Request, res: Response) => {
    const key = idemKey(req);
    const r = await officerAppService.complete(
      requireAccess(req),
      me(res),
      taskId(req),
      req.body as CompleteTaskInput,
      key,
      getClientInfo(req),
    );
    sendSuccess(res, r, { message: 'Task completed.' });
  },
);
officerAppRouter.get('/daily-work-report', validate({ query: dailyWorkQuery }), async (req: Request, res: Response) => {
  const q = req.validatedQuery as { date: string; lang: string };
  sendSuccess(res, await officerAppService.dailyWork(me(res), q.date, q.lang));
});

// ── Step 18b ──
const uuidParam = (name: string, label = 'Invalid id') => validate({ params: z.object({ [name]: z.uuid(label) }) });
const param = (req: Request, name: string) => String(req.params[name]);
const lang = (req: Request) => (req.validatedQuery as { lang?: string }).lang ?? 'en';

officerAppRouter.get('/farmers', validate({ query: myFarmersQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await officerVisitsAppService.farmers(me(res), req.validatedQuery as MyFarmersQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.get('/visit-options', validate({ query: visitLangQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsAppService.options(lang(req)));
});

officerAppRouter.get('/enquiries', validate({ query: myEnquiriesQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await officerVisitsAppService.enquiries(me(res), req.validatedQuery as MyEnquiriesQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.post('/enquiries', validate({ body: enquirySchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await officerVisitsAppService.createEnquiry(requireAccess(req), me(res), req.body as EnquiryInput, key);
  sendSuccess(res, r, { statusCode: 201, message: 'Enquiry saved.' });
});
officerAppRouter.get(
  '/enquiries/:enquiryId',
  uuidParam('enquiryId'),
  validate({ query: visitLangQuery }),
  async (req: Request, res: Response) => {
    sendSuccess(res, await officerVisitsAppService.enquiry(me(res), param(req, 'enquiryId'), lang(req)));
  },
);
officerAppRouter.post(
  '/enquiries/:enquiryId/close',
  uuidParam('enquiryId'),
  validate({ body: appCloseEnquirySchema }),
  async (req: Request, res: Response) => {
    const { closingRemarks } = req.body as { closingRemarks: string };
    const r = await officerVisitsAppService.closeEnquiry(me(res), requireAccess(req).userId, param(req, 'enquiryId'), closingRemarks);
    sendSuccess(res, r, { message: 'Enquiry closed.' });
  },
);

officerAppRouter.get('/visits', validate({ query: myVisitsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await officerVisitsAppService.visits(me(res), req.validatedQuery as MyVisitsQuery, apiBase(req));
  sendSuccess(res, items, { meta });
});
officerAppRouter.post('/visits', validate({ body: recordVisitSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await officerVisitsAppService.record(requireAccess(req), me(res), req.body as RecordVisitInput, key);
  sendSuccess(res, r, { statusCode: 201, message: 'Visit recorded.' });
});
officerAppRouter.get('/visits/:visitId', uuidParam('visitId'), validate({ query: visitLangQuery }), async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsAppService.visit(me(res), param(req, 'visitId'), apiBase(req), lang(req)));
});
officerAppRouter.get('/assigned-visits', validate({ query: myAssignedQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await officerVisitsAppService.assignedVisits(me(res), req.validatedQuery as MyAssignedQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.get('/assigned-visits/:id', uuidParam('id'), async (req: Request, res: Response) => {
  sendSuccess(res, await officerVisitsAppService.assignedVisit(me(res), param(req, 'id')));
});

officerAppRouter.get('/critical-farmers', validate({ query: myCriticalQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await criticalFarmersAppService.list(me(res), req.validatedQuery as MyCriticalQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.get('/critical-farmers/:farmerId', uuidParam('farmerId'), async (req: Request, res: Response) => {
  sendSuccess(res, await criticalFarmersAppService.get(me(res), param(req, 'farmerId')));
});
officerAppRouter.post(
  '/critical-farmers/:farmerId/follow-ups',
  uuidParam('farmerId'),
  validate({ body: followUpSchema }),
  async (req: Request, res: Response) => {
    const key = idemKey(req);
    const r = await criticalFarmersAppService.followUp(me(res), param(req, 'farmerId'), req.body as FollowUpInput, key);
    sendSuccess(res, r, { statusCode: 201, message: 'Follow-up saved.' });
  },
);

officerAppRouter.get('/distributors', validate({ query: myDistributorsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await officerDistributorsService.list(me(res), req.validatedQuery as MyDistributorsQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.get(
  '/distributors/:distributorId/activity',
  uuidParam('distributorId'),
  validate({ query: activityQuery }),
  async (req: Request, res: Response) => {
    const { meta, ...data } = await officerDistributorsService.activity(
      me(res),
      param(req, 'distributorId'),
      req.validatedQuery as ActivityQuery,
    );
    sendSuccess(res, data, { meta });
  },
);

officerAppRouter.get('/weekly-reports', validate({ query: myReportsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await weeklyReportsAppService.list(me(res), req.validatedQuery as MyReportsQuery);
  sendSuccess(res, items, { meta });
});
officerAppRouter.post('/weekly-reports', validate({ body: submitReportSchema }), async (req: Request, res: Response) => {
  const key = idemKey(req);
  const r = await weeklyReportsAppService.submit(requireAccess(req), me(res), req.body as SubmitReportInput, key);
  sendSuccess(res, r, { statusCode: 201, message: 'Report submitted.' });
});
officerAppRouter.get('/weekly-reports/:reportId', uuidParam('reportId'), async (req: Request, res: Response) => {
  sendSuccess(res, await weeklyReportsAppService.get(me(res), param(req, 'reportId'), apiBase(req)));
});

officerAppRouter.get('/announcements/:id', uuidParam('id'), async (req: Request, res: Response) => {
  sendSuccess(res, await announcementsAppService.get(me(res), param(req, 'id'), apiBase(req)));
});

// Officer App API O1.1–O1.3: profile, language and dashboard.
officerAppRouter.use(officerProfileRouter);

// Officer App API O4.2–O4.6: farmer record (details, schedule, remarks, editable fields, update).
officerAppRouter.use(officerFarmersRouter);
