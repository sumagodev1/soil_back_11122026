import { z } from 'zod';
import { booleanQuery, listQuerySchema } from '../../utils/pagination';

export const LOCATION_LEVELS = ['STATE', 'DIVISION', 'DISTRICT', 'TALUKA', 'VILLAGE'] as const;
export type LocationLevelName = (typeof LOCATION_LEVELS)[number];

const name = z.string().trim().min(2, 'Name must be at least 2 characters').max(100);
/** Government LGD code: digits only. Empty means none. */
const code = z
  .string()
  .trim()
  .max(20)
  .regex(/^\d*$/, 'LGD code may contain digits only')
  .transform((v) => v || null)
  .nullable()
  .optional();

/**
 * GET /locations. `parentId` = children of that location; `parentId=root` = top level (States).
 * `ancestorId` = everything below that location at any depth (a State's Districts, under a Division or not);
 * an unknown or malformed id gives an empty list, not an error.
 * `deleted=true` lists deleted locations (needs locations:delete). Default order: newest first (createdAt desc).
 */
export const listLocationsQuery = listQuerySchema(['name', 'createdAt', 'code'] as const, 'createdAt', {
  parentId: z.union([z.literal('root'), z.uuid('Invalid parent id')]).optional(),
  ancestorId: z.string().trim().max(100).optional(),
  level: z.enum(LOCATION_LEVELS).optional(),
  status: z.enum(['active', 'inactive']).optional(),
  deleted: booleanQuery.optional(),
});

/** True for a well-formed UUID (an `ancestorId` that is not one matches nothing). */
export const isUuid = (v: string) => z.uuid().safeParse(v).success;

/** GET /locations/options: active children for cascading pickers (no paging). */
export const locationOptionsQuery = z.object({
  parentId: z.union([z.literal('root'), z.uuid('Invalid parent id')]).default('root'),
  level: z.enum(LOCATION_LEVELS).optional(),
});

const latitude = z.number().min(-90).max(90).nullable().optional();
const longitude = z.number().min(-180).max(180).nullable().optional();
/** Coordinates come as a pair: both or neither (null clears both). */
const pair = (v: { latitude?: number | null; longitude?: number | null }) =>
  v.latitude === undefined && v.longitude === undefined
    ? true
    : (v.latitude ?? null) === null
      ? (v.longitude ?? null) === null
      : (v.longitude ?? null) !== null;
const PAIR_MSG = { message: 'Give both latitude and longitude, or neither', path: ['latitude'] };

export const createLocationSchema = z
  .strictObject({
    /** Null or left out for a State. */
    parentId: z.uuid('Invalid parent id').nullable().optional(),
    level: z.enum(LOCATION_LEVELS),
    name,
    code,
    /** Villages only (weather fallback). */
    latitude,
    longitude,
    isActive: z.boolean().default(true),
  })
  .refine(pair, PAIR_MSG);

/** Level and parent are fixed once created; moving a location is a later merge/split tool. */
export const updateLocationSchema = z
  .strictObject({ name: name.optional(), code, latitude, longitude })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide a field to change' })
  .refine(pair, PAIR_MSG);

/**
 * POST /locations/path: one Village with its whole path, by NAMES (the 8 import-template columns).
 * Division empty or left out = the District sits directly under the State.
 */
export const createLocationPathSchema = z
  .strictObject({
    state: name,
    division: z
      .string()
      .trim()
      .max(100)
      .refine((v) => !v || v.length >= 2, 'Name must be at least 2 characters')
      .transform((v) => v || null)
      .nullable()
      .optional(),
    district: name,
    taluka: name,
    village: name,
    villageCode: code,
    latitude,
    longitude,
  })
  .refine(pair, PAIR_MSG);

export const locationStatusSchema = z.strictObject({ isActive: z.boolean() });

export type ListLocationsQuery = z.infer<typeof listLocationsQuery>;
export type LocationOptionsQuery = z.infer<typeof locationOptionsQuery>;
export type CreateLocationInput = z.infer<typeof createLocationSchema>;
export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;
export type CreateLocationPathInput = z.infer<typeof createLocationPathSchema>;
