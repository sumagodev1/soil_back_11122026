import { Router } from 'express';
import { apiDocsEnabled } from './config/env';
import { buildOpenApiDocument } from './docs/openapi';
import { actionsRouter } from './modules/actions/actions.routes';
import { modulesRouter } from './modules/app-modules/modules.routes';
import { auditRouter } from './modules/audit/audit.routes';
import { authRouter } from './modules/auth/auth.routes';
import { dashboardRouter } from './modules/dashboard/dashboard.routes';
import { designationsRouter } from './modules/designations/designations.routes';
import { officersRouter } from './modules/officers/officers.routes';
import { distributorsRouter } from './modules/distributors/distributors.routes';
import {
  profileChangeRequestsRouter,
  profileVerificationsRouter,
} from './modules/distributor-verification/distributor-verification.routes';
import { distributorAppRouter } from './modules/distributor-app/distributor-app.routes';
import { distributorQueriesRouter } from './modules/distributor-queries/distributor-queries.routes';
import { farmersRouter } from './modules/farmers/farmers.routes';
import { farmerAppRouter } from './modules/farmer-app/farmer-app.routes';
import { plantationsRouter, scheduleAlertsRouter, scheduleMonitoringRouter } from './modules/schedules/schedules.routes';
import { supportTicketsRouter, supportTicketTypesRouter } from './modules/support/support.routes';
import { mastersRouter } from './modules/masters/masters.routes';
import { meetingsRouter } from './modules/meetings/meetings.routes';
import {
  invoiceDocumentsRouter,
  invoicesRouter,
  ordersRouter,
  paymentModesRouter,
  paymentsRouter,
} from './modules/commerce/commerce.routes';
import { settingsRouter } from './modules/settings/settings.routes';
import { locationsRouter } from './modules/locations/locations.routes';
import { otherVillagesRouter } from './modules/other-villages/other-villages.routes';
import { filesRouter } from './modules/files/files.routes';
import { uploadsRouter } from './modules/files/uploads.routes';
import { notificationsRouter } from './modules/notifications/notifications.routes';
import { productsRouter } from './modules/products/products.routes';
import { cropsRouter } from './modules/crops/crops.routes';
import { cropSchedulesRouter } from './modules/crop-schedules/schedules.routes';
import { contentRouter } from './modules/content/content.routes';
import { notificationTemplatesRouter } from './modules/notifications/templates.routes';
import { notificationCentreRouter } from './modules/notifications/centre.routes';
import { meRouter } from './modules/me/me.routes';
import { menusRouter } from './modules/menus/menus.routes';
import { permissionsRouter } from './modules/permissions/permissions.routes';
import { rolesRouter } from './modules/roles/roles.routes';
import { tiersRouter } from './modules/tiers/tiers.routes';
import { usersRouter } from './modules/users/users.routes';
import { distributorTasksRouter } from './modules/distributor-tasks/distributor-tasks.routes';
import { dailyWorkReportsRouter, officerTaskReportsRouter, officerTasksRouter } from './modules/officer-tasks/officer-tasks.routes';
import { criticalFarmersRouter } from './modules/critical-farmers/critical-farmers.routes';
import { distributorVisitRequestsRouter, farmerVisitRequestsRouter, farmVisitsRouter } from './modules/farm-visits/farm-visits.routes';
import { assignedVisitsRouter, farmerEnquiriesRouter, officerVisitsRouter } from './modules/officer-visits/officer-visits.routes';
import { recognitionsRouter } from './modules/recognitions/recognitions.routes';
import { weeklyReportsRouter } from './modules/weekly-reports/weekly-reports.routes';
import { officerDistributorMapRouter } from './modules/officer-distributor-map/officer-distributor-map.routes';
import { officerAppRouter } from './modules/officer-app/officer-app.routes';
import { areaAlertsRouter } from './modules/area-alerts/area-alerts.routes';
import { cropResultsRouter } from './modules/crop-results/crop-results.routes';
import { dealerEnquiriesRouter } from './modules/dealer-enquiries/dealer-enquiries.routes';
import { farmerRankingRouter } from './modules/farmer-usage/farmer-usage.routes';
import { reportsRouter } from './modules/reports/reports.routes';
// Side effect: adds the app report endpoints (D14, O9.2–O9.5) to the Distributor and Officer app routers.
import './modules/reports/reports.app.routes';

/**
 * Root API router mounted at API_PREFIX (/api/v1).
 */
export const apiRouter = Router();

apiRouter.get('/', (_req, res) => {
  res.json({ success: true, data: { name: 'RBAC Management API', version: '1.0.0' } });
});

// The OpenAPI document (generated from the route table and the Zod validators). Off in production
// unless API_DOCS_ENABLED=true.
if (apiDocsEnabled) {
  let doc: object | undefined;
  apiRouter.get('/openapi.json', (_req, res) => {
    doc ??= buildOpenApiDocument();
    res.json(doc);
  });
}

apiRouter.use('/auth', authRouter);
apiRouter.use('/me', meRouter);
apiRouter.use('/users', usersRouter);
apiRouter.use('/roles', rolesRouter);
apiRouter.use('/modules', modulesRouter);
apiRouter.use('/actions', actionsRouter);
apiRouter.use('/permissions', permissionsRouter);
apiRouter.use('/menus', menusRouter);
apiRouter.use('/dashboard', dashboardRouter);
apiRouter.use('/audit-logs', auditRouter);

// SCT modules: built on the RBAC system above, which they use as it is.
apiRouter.use('/locations', locationsRouter);
apiRouter.use('/other-villages', otherVillagesRouter);
apiRouter.use('/uploads', uploadsRouter);
apiRouter.use('/files', filesRouter);
apiRouter.use('/notifications', notificationsRouter);
apiRouter.use('/products', productsRouter);
apiRouter.use('/crops', cropsRouter);
apiRouter.use('/crop-schedules', cropSchedulesRouter);
apiRouter.use('/content', contentRouter);
apiRouter.use('/notification-templates', notificationTemplatesRouter);
apiRouter.use('/notification-centre', notificationCentreRouter);
apiRouter.use('/tiers', tiersRouter);
apiRouter.use('/designations', designationsRouter);
apiRouter.use('/officers', officersRouter);
apiRouter.use('/distributors', distributorsRouter);
apiRouter.use('/profile-verifications', profileVerificationsRouter);
apiRouter.use('/profile-change-requests', profileChangeRequestsRouter);
apiRouter.use('/distributor', distributorAppRouter);
apiRouter.use('/farmers', farmersRouter);
apiRouter.use('/farmer', farmerAppRouter);
apiRouter.use('/schedule-monitoring', scheduleMonitoringRouter);
apiRouter.use('/schedule-alerts', scheduleAlertsRouter);
apiRouter.use('/plantations', plantationsRouter);
apiRouter.use('/support-tickets', supportTicketsRouter);
apiRouter.use('/support-ticket-types', supportTicketTypesRouter);
apiRouter.use('/distributor-queries', distributorQueriesRouter);
apiRouter.use('/meetings', meetingsRouter);
apiRouter.use('/orders', ordersRouter);
apiRouter.use('/invoices', invoicesRouter);
apiRouter.use('/payments', paymentsRouter);
apiRouter.use('/payment-modes', paymentModesRouter);
apiRouter.use('/invoice-documents', invoiceDocumentsRouter);
// Step 18a: field work (tasks, task reports, daily work reports, officer–distributor mapping) and the Officer app.
apiRouter.use('/distributor-tasks', distributorTasksRouter);
apiRouter.use('/officer-tasks', officerTasksRouter);
// Step 18b: visits & visit requests, enquiries, critical farmers, weekly distributor reports, recognition.
apiRouter.use('/farm-visits', farmVisitsRouter);
apiRouter.use('/farmer-visit-requests', farmerVisitRequestsRouter);
apiRouter.use('/distributor-visit-requests', distributorVisitRequestsRouter);
apiRouter.use('/officer-visits', officerVisitsRouter);
apiRouter.use('/assigned-visits', assignedVisitsRouter);
apiRouter.use('/farmer-enquiries', farmerEnquiriesRouter);
apiRouter.use('/critical-farmers', criticalFarmersRouter);
apiRouter.use('/weekly-reports', weeklyReportsRouter);
apiRouter.use('/recognitions', recognitionsRouter);
apiRouter.use('/officer-task-reports', officerTaskReportsRouter);
apiRouter.use('/officer-daily-work-reports', dailyWorkReportsRouter);
apiRouter.use('/officer-distributor-map', officerDistributorMapRouter);
apiRouter.use('/officer', officerAppRouter);
// Step 19: monitoring.
apiRouter.use('/area-alerts', areaAlertsRouter);
apiRouter.use('/crop-results', cropResultsRouter);
apiRouter.use('/dealer-enquiries', dealerEnquiriesRouter);
apiRouter.use('/farmer-ranking', farmerRankingRouter);
// Step 20: reports & downloads.
apiRouter.use('/reports', reportsRouter);
apiRouter.use('/masters', mastersRouter);
apiRouter.use('/settings', settingsRouter);
