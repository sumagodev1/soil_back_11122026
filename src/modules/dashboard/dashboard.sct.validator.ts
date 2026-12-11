import { z } from 'zod';
import { istDayField } from '../field-work/field.shared';

/** Step 20 SCT dashboard queries (dates are IST `YYYY-MM-DD`; period rules are checked in the service after defaults). */
const period = { from: istDayField.optional(), to: istDayField.optional() };

export const farmerDashboardQuery = z.object({ ...period, locationId: z.uuid('Choose a location.').optional() });
export const distributorDashboardQuery = z.object({
  ...period,
  tierId: z.uuid('Choose a role.').optional(),
  locationId: z.uuid('Choose a location.').optional(),
});
export const officerDashboardQuery = z.object(period);

export type FarmerDashboardQuery = z.infer<typeof farmerDashboardQuery>;
export type DistributorDashboardQuery = z.infer<typeof distributorDashboardQuery>;
export type OfficerDashboardQuery = z.infer<typeof officerDashboardQuery>;
