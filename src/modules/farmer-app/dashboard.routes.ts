import { Router, type Request, type Response } from 'express';
import { validate } from '../../middleware/validate';
import { requireAccess } from '../../shared/access';
import { sendSuccess } from '../../utils/apiResponse';
import { apiBase } from '../files/uploads.routes';
import { dashboardService } from './dashboard.service';
import { weatherService } from './dashboard.weather';
import { appLang, langOnlyQuery, weatherQuery, type WeatherQuery } from './education.validator';
import { farmerGuard, meOf } from './farmer-app.guard';

/**
 * Farmer App API: dashboard F4.1 and weather F4.2 (contract "education"), mounted in src/routes.ts at /farmer before
 * farmerAppRouter. Per-route guards only (`...farmerGuard` from farmer-app.guard.ts), never router.use: this router
 * sees every /farmer/* request.
 */
export const farmerDashboardRouter = Router();

farmerDashboardRouter.get('/dashboard', ...farmerGuard, validate({ query: langOnlyQuery }), async (req: Request, res: Response) => {
  const me = meOf(res);
  sendSuccess(res, await dashboardService.get(requireAccess(req), me, appLang(req, me), apiBase(req)));
});
farmerDashboardRouter.get('/weather', ...farmerGuard, validate({ query: weatherQuery }), async (req: Request, res: Response) => {
  const me = meOf(res);
  sendSuccess(res, await weatherService.forFarmer(me, req.validatedQuery as WeatherQuery, appLang(req, me)));
});
