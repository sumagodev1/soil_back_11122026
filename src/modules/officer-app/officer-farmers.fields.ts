import type { FarmerProfile, Prisma } from '@prisma/client';
import { z } from 'zod';
import { getSetting } from '../settings/settings.service';

/**
 * Officer App O4.5 / O4.6: the farmer fields an Officer may edit (Admin Panel A19 "Farmer field-level permissions").
 * The catalog below lists every field the Super Admin can enable; Settings → `officer.farmerEditableFields`
 * (comma-separated keys, default empty = none) says which ones are enabled. Unknown keys in the setting are ignored.
 * Never editable here: village, Officer / Distributor, status, login, photo, documents, private notes.
 */
export const EDITABLE_FIELDS_SETTING = 'officer.farmerEditableFields';

export type FieldType = 'TEXT' | 'MOBILE' | 'DATE' | 'BOOLEAN' | 'ENUM' | 'NUMBER' | 'MASTER' | 'MULTI_MASTER' | 'LOCATION';
type Value = string | number | boolean | string[] | { latitude: number; longitude: number } | null;

interface FieldDef {
  label: string;
  type: FieldType;
  required: boolean;
  masterType?: string;
  options?: { value: string; label: string }[];
  validation?: Record<string, unknown>;
  /** Zod schema of the value sent in PATCH fields.<key>. */
  schema: z.ZodType<Value>;
  /** The current value (API shape). */
  read: (f: FarmerProfile) => Value;
  /** Columns to write for a (valid) value. */
  write: (v: Value) => Prisma.FarmerProfileUncheckedUpdateInput;
}

const MOBILE_RE = /^[6-9]\d{9}$/;
const NAME_RE = /^[\p{L}\p{M} .'-]+$/u;
const num = (d: Prisma.Decimal | null) => (d === null ? null : Number(d));
const optText = (label: string, max: number) =>
  z
    .string(`${label}: text is required`)
    .trim()
    .max(max, `${label} can be up to ${max} characters.`)
    .transform((v) => v || null)
    .nullable();
const LOCATION_MESSAGE = 'Please select the farm location on the map.';

export const FIELD_CATALOG: Record<string, FieldDef> = {
  firstName: {
    label: 'First Name',
    type: 'TEXT',
    required: true,
    validation: { minLength: 2, maxLength: 100 },
    schema: z
      .string('First name is required.')
      .trim()
      .min(2, 'First name: 2–100 characters.')
      .max(100, 'First name: 2–100 characters.')
      .regex(NAME_RE, 'Enter letters only.'),
    read: (f) => f.firstName,
    write: (v) => ({ firstName: v as string }),
  },
  lastName: {
    label: 'Last Name',
    type: 'TEXT',
    required: false,
    validation: { maxLength: 100 },
    schema: optText('Last name', 100).refine((v) => v === null || NAME_RE.test(v), 'Enter letters only.'),
    read: (f) => f.lastName,
    write: (v) => ({ lastName: v as string | null }),
  },
  mobile: {
    label: 'Mobile Number',
    type: 'MOBILE',
    required: true,
    validation: { pattern: MOBILE_RE.source },
    schema: z
      .string('Enter a valid 10-digit mobile number.')
      .trim()
      .transform((v) => v.replace(/^(\+91|0)/, '').replace(/[\s-]/g, ''))
      .pipe(z.string().regex(MOBILE_RE, 'Enter a valid 10-digit mobile number.')),
    read: (f) => f.mobile,
    write: (v) => ({ mobile: v as string }),
  },
  dateOfBirth: {
    label: 'Date of Birth',
    type: 'DATE',
    required: false,
    schema: z.iso
      .date('Use YYYY-MM-DD')
      .refine((d) => new Date(`${d}T00:00:00Z`) < new Date(), 'Date of birth must be in the past')
      .nullable(),
    read: (f) => (f.dateOfBirth ? f.dateOfBirth.toISOString().slice(0, 10) : null),
    write: (v) => ({ dateOfBirth: v ? new Date(`${v as string}T00:00:00Z`) : null }),
  },
  address: {
    label: 'Address / Landmark',
    type: 'TEXT',
    required: false,
    validation: { maxLength: 200 },
    schema: optText('Address', 200),
    read: (f) => f.address,
    write: (v) => ({ address: v as string | null }),
  },
  farmAddress: {
    label: 'Farm Address',
    type: 'TEXT',
    required: false,
    validation: { maxLength: 300 },
    schema: optText('Farm address', 300),
    read: (f) => f.farmAddress,
    write: (v) => ({ farmAddress: v as string | null }),
  },
  farmLocation: {
    label: 'Farm Location',
    type: 'LOCATION',
    required: false,
    schema: z
      .strictObject(
        {
          latitude: z.number(LOCATION_MESSAGE).min(-90, LOCATION_MESSAGE).max(90, LOCATION_MESSAGE),
          longitude: z.number(LOCATION_MESSAGE).min(-180, LOCATION_MESSAGE).max(180, LOCATION_MESSAGE),
        },
        LOCATION_MESSAGE,
      )
      .nullable(),
    read: (f) =>
      f.farmLatitude !== null && f.farmLongitude !== null ? { latitude: Number(f.farmLatitude), longitude: Number(f.farmLongitude) } : null,
    write: (v) => {
      const pin = v as { latitude: number; longitude: number } | null;
      return { farmLatitude: pin?.latitude ?? null, farmLongitude: pin?.longitude ?? null };
    },
  },
  whatsappConfirmed: {
    label: 'Mobile is also WhatsApp',
    type: 'BOOLEAN',
    required: false,
    schema: z.boolean('Choose yes or no').nullable(),
    read: (f) => f.whatsappConfirmed,
    write: (v) => ({ whatsappConfirmed: v as boolean | null, whatsappConfirmedAt: v === null ? null : new Date() }),
  },
  language: {
    label: 'App Language',
    type: 'ENUM',
    required: false,
    options: [
      { value: 'en', label: 'English' },
      { value: 'mr', label: 'मराठी' },
      { value: 'hi', label: 'हिन्दी' },
    ],
    schema: z.enum(['en', 'mr', 'hi'], 'Choose a language').nullable(),
    read: (f) => f.language,
    write: (v) => ({ language: v as string | null }),
  },
  farmName: {
    label: 'Farm Name',
    type: 'TEXT',
    required: false,
    validation: { maxLength: 100 },
    schema: optText('Farm name', 100),
    read: (f) => f.farmName,
    write: (v) => ({ farmName: v as string | null }),
  },
  landArea: {
    label: 'Land Area',
    type: 'NUMBER',
    required: false,
    validation: { min: 0.01, max: 1_000_000_000, decimals: 2 },
    schema: z
      .number('Enter a land area greater than 0.')
      .min(0.01, 'Enter a land area greater than 0.')
      .max(1_000_000_000, 'Enter a smaller land area.')
      .transform((v) => Math.round(v * 100) / 100)
      .nullable(),
    read: (f) => num(f.landArea),
    write: (v) => ({ landArea: v as number | null }),
  },
  landUnitId: {
    label: 'Land Area Unit',
    type: 'MASTER',
    masterType: 'land-units',
    required: false,
    schema: z.uuid('Select a land area unit.').nullable(),
    read: (f) => f.landUnitId,
    write: (v) => ({ landUnitId: v as string | null }),
  },
  cropIds: {
    label: 'Crops Cultivated',
    type: 'MULTI_MASTER',
    masterType: 'crops',
    required: false,
    validation: { maxItems: 20 },
    schema: z
      .array(z.uuid('Choose crops from the list'), 'Choose crops from the list')
      .max(20, 'Up to 20 crops')
      .transform((v) => [...new Set(v)]),
    read: (f) => f.cropIds,
    write: (v) => ({ cropIds: v as string[] }),
  },
};
export const FIELD_KEYS = Object.keys(FIELD_CATALOG);

/** The enabled field keys, in catalog order. */
export async function enabledFields(): Promise<string[]> {
  const raw = await getSetting<string>(EDITABLE_FIELDS_SETTING);
  const wanted = new Set(
    raw
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
  );
  return FIELD_KEYS.filter((k) => wanted.has(k));
}

/** Values compared as JSON (arrays by order-insensitive content). */
export function sameValue(a: Value, b: Value) {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && [...a].sort().join() === [...b].sort().join();
  return JSON.stringify(a) === JSON.stringify(b);
}

export function descriptor(key: string, f: FarmerProfile) {
  const d = FIELD_CATALOG[key]!;
  return {
    fieldKey: key,
    label: d.label,
    type: d.type,
    ...(d.masterType ? { masterType: d.masterType } : {}),
    ...(d.options ? { options: d.options } : {}),
    currentValue: d.read(f),
    required: d.required,
    ...(d.validation ? { validation: d.validation } : {}),
  };
}
