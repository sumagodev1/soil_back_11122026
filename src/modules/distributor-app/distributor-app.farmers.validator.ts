import { z } from 'zod';
import { mobileSchema } from '../profiles/profiles.shared';

/** Distributor app: Farmer Management D4.2–D4.4 (Distributor App API §8.4). Field paths: body.<field>. */
const NAME_MESSAGE = 'Enter the farmer’s full name (letters only).';
const LOCATION_MESSAGE = 'Please select the farm location on the map.';
const UNIT_MESSAGE = 'Select a land area unit.';

export const farmerIdParam = z.object({ farmerId: z.uuid('Invalid id') });

/** D4.3. */
export const checkFarmerMobileSchema = z.strictObject({ mobile: mobileSchema });

/** Optional text: blank → null; over `max` → "<label> can be up to <max> characters." */
const text = (max: number, label: string) =>
  z
    .string()
    .trim()
    .max(max, `${label} can be up to ${max} characters.`)
    .transform((v) => v || null)
    .nullable()
    .optional();

const coordinate = (min: number, max: number) => z.number(LOCATION_MESSAGE).min(min, LOCATION_MESSAGE).max(max, LOCATION_MESSAGE);

/** D4.4 🔒 Add manual farmer. */
export const addFarmerSchema = z
  .strictObject({
    farmerName: z
      .string(NAME_MESSAGE)
      .trim()
      .transform((v) => v.replace(/\s+/g, ' '))
      .pipe(
        z
          .string()
          .min(2, NAME_MESSAGE)
          .max(100, NAME_MESSAGE)
          .regex(/^[\p{L}\p{M} ]+$/u, NAME_MESSAGE),
      ),
    mobile: mobileSchema,
    villageId: z.uuid('Choose a village from the list'),
    address: text(200, 'Address'),
    farmLocation: z.strictObject(
      {
        latitude: coordinate(-90, 90),
        longitude: coordinate(-180, 180),
        address: text(300, 'Farm address'),
      },
      LOCATION_MESSAGE,
    ),
    farmName: text(100, 'Farm name'),
    landArea: z
      .number('Enter a land area greater than 0.')
      .positive('Enter a land area greater than 0.')
      .max(1_000_000_000)
      .nullable()
      .optional(),
    landUnitId: z.uuid(UNIT_MESSAGE).nullable().optional(),
    cropIds: z
      .array(z.uuid('Choose crops from the list'))
      .max(20, 'Up to 20 crops')
      .transform((v) => [...new Set(v)])
      .optional(),
  })
  .refine((v) => v.landArea == null || !!v.landUnitId, { message: UNIT_MESSAGE, path: ['landUnitId'] });

export type AddFarmerInput = z.infer<typeof addFarmerSchema>;
