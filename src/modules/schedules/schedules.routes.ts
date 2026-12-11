import { Router, type Request, type Response } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { commonSchemas, validate } from '../../middleware/validate';
import { authorize, requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { getClientInfo } from '../../utils/requestContext';
import { alertsService } from './alerts.service';
import { correctPlantation } from './correction.service';
import { monitoringService } from './monitoring.service';
import {
  activityRemarkSchema,
  alertsQuery,
  closeAlertSchema,
  correctionSchema,
  exportMonitoringQuery,
  monitoringQuery,
  remarkSchema,
  type ActivityRemarkInput,
  type AlertsQuery,
  type CorrectionInput,
  type ExportMonitoringQuery,
  type MonitoringQuery,
} from './schedules.validator';

/**
 * Step 14 admin APIs. Mounted at /api/v1/schedule-monitoring (schedule_monitoring:*), /api/v1/schedule-alerts
 * (schedule_alerts:*) and /api/v1/plantations (correction, schedule_monitoring:approve). The farmer record tabs
 * live in the farmers router.
 */
const byId = validate({ params: commonSchemas.uuidParam });
const id = (req: Request) => String(req.params.id);

export const scheduleMonitoringRouter = Router();
scheduleMonitoringRouter.use(authenticate);
scheduleMonitoringRouter.get(
  '/',
  authorize('schedule_monitoring:list'),
  validate({ query: monitoringQuery }),
  async (req: Request, res: Response) => {
    const { items, meta } = await monitoringService.list(requireAccess(req), req.validatedQuery as MonitoringQuery);
    sendSuccess(res, items, { meta });
  },
);
scheduleMonitoringRouter.get(
  '/export',
  authorize('schedule_monitoring:export'),
  validate({ query: exportMonitoringQuery }),
  async (req: Request, res: Response) => {
    await monitoringService.exportCsv(requireAccess(req), req.validatedQuery as ExportMonitoringQuery, res, getClientInfo(req));
  },
);
scheduleMonitoringRouter.get('/activities/:id', authorize('schedule_monitoring:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await monitoringService.activity(requireAccess(req), id(req)));
});
scheduleMonitoringRouter.post(
  '/activities/:id/remarks',
  authorize('schedule_monitoring:create'),
  byId,
  validate({ body: activityRemarkSchema }),
  async (req: Request, res: Response) => {
    const r = await monitoringService.addRemark(requireAccess(req), id(req), req.body as ActivityRemarkInput, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: 'Remark added' });
  },
);

export const scheduleAlertsRouter = Router();
scheduleAlertsRouter.use(authenticate);
scheduleAlertsRouter.get('/', authorize('schedule_alerts:list'), validate({ query: alertsQuery }), async (req: Request, res: Response) => {
  const { items, meta } = await alertsService.list(requireAccess(req), req.validatedQuery as AlertsQuery);
  sendSuccess(res, items, { meta });
});
scheduleAlertsRouter.get('/:id', authorize('schedule_alerts:view'), byId, async (req: Request, res: Response) => {
  sendSuccess(res, await alertsService.get(requireAccess(req), id(req)));
});
scheduleAlertsRouter.post(
  '/:id/remarks',
  authorize('schedule_alerts:create'),
  byId,
  validate({ body: remarkSchema }),
  async (req: Request, res: Response) => {
    const r = await alertsService.addRemark(requireAccess(req), id(req), (req.body as { body: string }).body, getClientInfo(req));
    sendSuccess(res, r, { statusCode: 201, message: 'Remark added' });
  },
);
scheduleAlertsRouter.post(
  '/:id/close',
  authorize('schedule_alerts:edit'),
  byId,
  validate({ body: closeAlertSchema }),
  async (req: Request, res: Response) => {
    const a = await alertsService.close(requireAccess(req), id(req), (req.body as { reason?: string }).reason, getClientInfo(req));
    sendSuccess(res, a, { message: 'Alert closed' });
  },
);

export const plantationsRouter = Router();
plantationsRouter.use(authenticate);
plantationsRouter.post(
  '/:id/correction',
  authorize('schedule_monitoring:approve'),
  byId,
  validate({ body: correctionSchema }),
  async (req: Request, res: Response) => {
    const r = await correctPlantation(requireAccess(req), id(req), req.body as CorrectionInput, getClientInfo(req));
    sendSuccess(res, r, { message: 'Plantation corrected' });
  },
);
