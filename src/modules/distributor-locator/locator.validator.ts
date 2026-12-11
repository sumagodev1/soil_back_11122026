import { z } from 'zod';

/** Distributor Locator (Farmer App Module 14, F9.1–F9.4; step 19). */
export const STATE_DISTRICT_MESSAGE = 'Choose a State and District.';
export const TALUKA_MESSAGE = 'Choose a taluka of the selected district.';
const LAT_MESSAGE = 'Send lat (−90 to 90) and lng (−180 to 180) together, or neither.';

export const searchDistributorsQuery = z
  .object({
    stateId: z.uuid(STATE_DISTRICT_MESSAGE),
    districtId: z.uuid(STATE_DISTRICT_MESSAGE),
    talukaId: z.uuid(TALUKA_MESSAGE).optional(),
    lat: z.coerce.number(LAT_MESSAGE).min(-90, LAT_MESSAGE).max(90, LAT_MESSAGE).optional(),
    lng: z.coerce.number(LAT_MESSAGE).min(-180, LAT_MESSAGE).max(180, LAT_MESSAGE).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .refine((v) => (v.lat === undefined) === (v.lng === undefined), { message: LAT_MESSAGE, path: ['lat'] });
export type SearchDistributorsQuery = z.infer<typeof searchDistributorsQuery>;

export const contactLogSchema = z.strictObject({
  action: z.enum(['CALL', 'WHATSAPP', 'DIRECTIONS'], 'Use action CALL, WHATSAPP or DIRECTIONS.'),
});
export type ContactLogInput = z.infer<typeof contactLogSchema>;
