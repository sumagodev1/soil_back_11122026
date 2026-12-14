import type { DistributorProfile, Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../../database/prisma';
import type { AccessContext } from '../../shared/access';
import { auditService } from '../../shared/audit/audit.service';
import { BadRequestError, ConflictError, NotFoundError, ValidationError, type ErrorDetail } from '../../shared/errors/AppError';
import type { ClientInfo } from '../../utils/requestContext';
import { gstin } from '../distributors/distributors.validator';
import { filesService, registerFileAccess } from '../files/files.service';
import { linkedUsers, mobileSchema, optionalEmail, todayIst } from '../profiles/profiles.shared';

/**
 * The Distributor business profile (Admin Panel §8.3; step 12), shared by the admin API
 * (distributor-verification) and the Distributor app API (distributor-app): field rules, the full-profile
 * DTO, the completeness check, the sensitive-field list and the save routine.
 */
export const ENTITY = 'distributor';
export const CR_ENTITY = 'distributor_change_request';

export const ProfileAudit = {
  DRAFT_SAVED: 'DISTRIBUTOR_PROFILE_DRAFT_SAVED',
  SUBMITTED: 'DISTRIBUTOR_PROFILE_SUBMITTED',
  APPROVED: 'DISTRIBUTOR_PROFILE_APPROVED',
  REJECTED: 'DISTRIBUTOR_PROFILE_REJECTED',
  /** The distributor edited non-sensitive fields of an approved profile. */
  UPDATED: 'DISTRIBUTOR_PROFILE_UPDATED',
  /** An administrator corrected the profile directly. */
  CORRECTED: 'DISTRIBUTOR_PROFILE_CORRECTED',
  CHANGE_REQUESTED: 'DISTRIBUTOR_CHANGE_REQUESTED',
  CHANGE_CANCELLED: 'DISTRIBUTOR_CHANGE_CANCELLED',
  CHANGE_APPROVED: 'DISTRIBUTOR_CHANGE_APPROVED',
  CHANGE_REJECTED: 'DISTRIBUTOR_CHANGE_REJECTED',
} as const;

// Profile files and change-request files: the uploader, Super Admin (both in filesService.canOpen), the
// distributor the profile / request belongs to, and distributors:view within its data scope (ALL, or OWN =
// distributors this user created), as on GET /profile-verifications/:id.
type FileOwner = { userId: string | null; createdById: string | null } | null | undefined;
function mayOpenProfileFile(access: AccessContext, d: FileOwner) {
  if (!d) return false;
  if (d.userId && d.userId === access.userId) return true;
  const scope = access.scopeOf('distributors:view');
  return scope === 'ALL' || (scope === 'OWN' && d.createdById === access.userId);
}
const fileOwner = { userId: true, createdById: true } as const;
registerFileAccess(ENTITY, async (access, refId) =>
  mayOpenProfileFile(access, await prisma.distributorProfile.findFirst({ where: { id: refId, deletedAt: null }, select: fileOwner })),
);
registerFileAccess(CR_ENTITY, async (access, refId) => {
  const r = await prisma.profileChangeRequest.findUnique({
    where: { id: refId },
    select: { distributor: { select: { ...fileOwner, deletedAt: true } } },
  });
  return mayOpenProfileFile(access, r && !r.distributor.deletedAt ? r.distributor : null);
});

// ── Field lists ──────────────────────────────────────────────────────────────
/** After approval these change only through a change request (Admin Panel §8.3). */
export const SENSITIVE_FIELDS = [
  'businessName',
  'licenseNumber',
  'licenseDocKey',
  'gstin',
  'addressLine',
  'villageId',
  'pinCode',
  'latitude',
  'longitude',
  'mapAddress',
] as const;
export type SensitiveField = (typeof SENSITIVE_FIELDS)[number];

/** Required to submit (our default until SCT confirms the Distributor PRD list). */
export const REQUIRED_TO_SUBMIT = [
  'ownerName',
  'businessName',
  'dateOfBirth',
  'familyMobile',
  'selfPhotoKey',
  'shopPhotoKey',
  'licenseNumber',
  'licenseDocKey',
  'addressLine',
  'villageId',
  'pinCode',
  'latitude',
  'longitude',
  'isSctVedicUser',
] as const;

/** Columns of sct_distributor_profiles the business profile sets (API name = column field name). */
const SCALAR_FIELDS = [
  'businessName',
  'ownerName',
  'email',
  'gstin',
  'dateOfBirth',
  'familyMobile',
  'selfPhotoKey',
  'shopPhotoKey',
  'additionalPhotoKeys',
  'licenseNumber',
  'licenseDocKey',
  'addressLine',
  'villageId',
  'pinCode',
  'mapAddress',
  'latitude',
  'longitude',
  'landArea',
  'landUnitId',
  'cropIds',
  'isSctVedicUser',
  'fieldOfficerAppointed',
] as const;

export const FIELD_LABELS: Record<string, string> = {
  businessName: 'Firm name',
  ownerName: 'Owner name',
  email: 'Email',
  gstin: 'GSTIN',
  dateOfBirth: 'Date of birth',
  familyMobile: 'Family mobile',
  selfPhotoKey: 'Self photo',
  shopPhotoKey: 'Shop photo',
  additionalPhotoKeys: 'Additional photos',
  licenseNumber: 'License number',
  licenseDocKey: 'License document',
  addressLine: 'Address',
  villageId: 'Village',
  pinCode: 'PIN code',
  mapAddress: 'Map address',
  latitude: 'Map location',
  longitude: 'Map location',
  landArea: 'Land area',
  landUnitId: 'Land unit',
  cropIds: 'Crops',
  isSctVedicUser: 'SCT Vedic user',
  fieldOfficerAppointed: 'Field officer appointed',
  offices: 'Offices',
  fieldOfficers: 'Field officers',
};

/** Upload purpose of each file field. */
const PURPOSE_OF = {
  selfPhotoKey: 'DIST_SELF_PHOTO',
  shopPhotoKey: 'DIST_SHOP_PHOTO',
  additionalPhotoKeys: 'DIST_OFFICE_PHOTO',
  licenseDocKey: 'DIST_LICENSE_DOC',
} as const;

// ── Validation ───────────────────────────────────────────────────────────────
const range = (what: string, min: number, max: number) => `${what}: ${min}–${max} characters`;
const text = (what: string, min: number, max: number) =>
  z
    .string()
    .trim()
    .min(min, range(what, min, max))
    .max(max, range(what, min, max));
const unique = <T>(v: T[]) => [...new Set(v)];
const fileKey = z.string().trim().min(5).max(200);

/** 18 or older today (IST), born 1900 or later. */
function isAdult(d: string) {
  const [y, m, day] = todayIst().split('-');
  return d >= '1900-01-01' && d <= `${Number(y) - 18}-${m}-${day}`;
}
const dateOfBirth = z.iso.date('Use YYYY-MM-DD').refine(isAdult, 'Must be 18 or older');
const firmName = text('Firm name', 2, 150);
const ownerName = text('Owner name', 2, 100);
const licenseNumber = text('License number', 3, 50).regex(/^[A-Za-z0-9/\- ]+$/, 'License number: letters, digits, - / and spaces only');
const addressLine = text('Address', 5, 250);
const pinCode = z
  .string()
  .trim()
  .regex(/^[1-9]\d{5}$/, 'Enter a 6-digit PIN code');
const mapAddress = z
  .string()
  .trim()
  .max(300, 'Map address: up to 300 characters')
  .transform((v) => v || null)
  .nullable()
  .optional();
const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const landArea = z
  .number()
  .positive('Land area must be more than 0')
  .max(100000, 'Land area: up to 1,00,000')
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'Land area: up to 2 decimals');
const office = z.strictObject({ name: text('Office name', 2, 100), address: text('Office address', 5, 250) });
const fieldOfficer = z.strictObject({ name: text('Field officer name', 2, 100), mobile: mobileSchema });
const fieldOfficers = z
  .array(fieldOfficer)
  .max(20, 'Up to 20 field officers')
  .superRefine((list, ctx) => {
    list.forEach((o, i) => {
      if (list.findIndex((x) => x.mobile === o.mobile) !== i)
        ctx.addIssue({ code: 'custom', path: [i, 'mobile'], message: 'This mobile is listed twice' });
    });
  });

/** Every section-1 field, all optional (a draft may be partial); null clears a field. */
export const profileFields = {
  businessName: firmName.optional(),
  ownerName: ownerName.optional(),
  email: optionalEmail,
  gstin,
  dateOfBirth: dateOfBirth.nullable().optional(),
  familyMobile: mobileSchema.nullable().optional(),
  selfPhotoKey: fileKey.nullable().optional(),
  shopPhotoKey: fileKey.nullable().optional(),
  additionalPhotoKeys: z.array(fileKey).max(4, 'Up to 4 additional photos').transform(unique).optional(),
  licenseNumber: licenseNumber.nullable().optional(),
  licenseDocKey: fileKey.nullable().optional(),
  addressLine: addressLine.nullable().optional(),
  villageId: z.uuid('Choose a village').nullable().optional(),
  pinCode: pinCode.nullable().optional(),
  mapAddress,
  latitude: latitude.nullable().optional(),
  longitude: longitude.nullable().optional(),
  landArea: landArea.nullable().optional(),
  landUnitId: z.uuid('Choose a land unit').nullable().optional(),
  cropIds: z.array(z.uuid()).max(20, 'Up to 20 crops').transform(unique).optional(),
  isSctVedicUser: z.boolean().nullable().optional(),
  fieldOfficerAppointed: z.boolean().optional(),
  offices: z.array(office).max(1, 'Only one office can be added').optional(),
  fieldOfficers: fieldOfficers.optional(),
};

/** Draft (app) and the body shared by every profile write. `offices` / `fieldOfficers` replace the whole list when present. */
export const businessProfileSchema = z.strictObject(profileFields);
/** Admin direct correction: any field, sensitive ones included. */
export const adminCorrectionSchema = z.strictObject({
  ...profileFields,
  /** The updatedAt the admin saw: 409 if the profile changed since. */
  expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
});

/** Requested values of a change request: a non-empty subset of the sensitive fields. */
export const sensitiveChangesSchema = z
  .strictObject({
    businessName: firmName.optional(),
    licenseNumber: licenseNumber.optional(),
    licenseDocKey: fileKey.optional(),
    gstin,
    addressLine: addressLine.optional(),
    villageId: z.uuid('Choose a village').optional(),
    pinCode: pinCode.optional(),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
    mapAddress,
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Choose at least one field to change' })
  .refine((v) => (v.latitude === undefined) === (v.longitude === undefined), {
    message: 'Give both latitude and longitude of the new map pin',
    path: ['latitude'],
  });

export type BusinessProfileInput = z.infer<typeof businessProfileSchema>;
export type AdminCorrectionInput = z.infer<typeof adminCorrectionSchema>;
export type SensitiveChanges = z.infer<typeof sensitiveChangesSchema>;

// ── Rows and values ──────────────────────────────────────────────────────────
const listOrder = [{ sortOrder: 'asc' as const }, { createdAt: 'asc' as const }];
const writeInclude = {
  offices: { orderBy: listOrder },
  fieldOfficers: { orderBy: listOrder },
} satisfies Prisma.DistributorProfileInclude;
export type LoadedDistributor = Prisma.DistributorProfileGetPayload<{ include: typeof writeInclude }>;

/** A live distributor with its offices and field officers (404 otherwise). */
export async function loadDistributor(id: string): Promise<LoadedDistributor> {
  const d = await prisma.distributorProfile.findUnique({ where: { id }, include: writeInclude });
  if (!d || d.deletedAt) throw new NotFoundError('Distributor');
  return d;
}

const num = (v: Prisma.Decimal | null) => (v === null ? null : Number(v));
const ymd = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** The sensitive-field values of a profile, by API name (numbers as numbers): change-request `previous` / `current`. */
export function sensitiveValues(d: Pick<DistributorProfile, SensitiveField>): Record<SensitiveField, unknown> {
  return {
    businessName: d.businessName,
    licenseNumber: d.licenseNumber,
    licenseDocKey: d.licenseDocKey,
    gstin: d.gstin,
    addressLine: d.addressLine,
    villageId: d.villageId,
    pinCode: d.pinCode,
    latitude: num(d.latitude),
    longitude: num(d.longitude),
    mapAddress: d.mapAddress,
  };
}

/** The section-1 values of a profile, by API name (audit old/new values, submit snapshot, change-request `previous`). */
export function profileValues(d: LoadedDistributor): Record<string, unknown> {
  return {
    ...sensitiveValues(d),
    ownerName: d.ownerName,
    email: d.email,
    dateOfBirth: ymd(d.dateOfBirth),
    familyMobile: d.familyMobile,
    selfPhotoKey: d.selfPhotoKey,
    shopPhotoKey: d.shopPhotoKey,
    additionalPhotoKeys: d.additionalPhotoKeys,
    landArea: num(d.landArea),
    landUnitId: d.landUnitId,
    cropIds: d.cropIds,
    isSctVedicUser: d.isSctVedicUser,
    fieldOfficerAppointed: d.fieldOfficerAppointed,
    offices: d.offices.map((o) => ({ name: o.name, address: o.address })),
    fieldOfficers: d.fieldOfficers.map((o) => ({ name: o.name, mobile: o.mobile })),
  };
}

export const pick = (values: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((k) => k in values).map((k) => [k, values[k]]));

/** The fields of `input` whose value differs from `before`. */
export function changedFields(before: Record<string, unknown>, input: Record<string, unknown>) {
  return Object.keys(input).filter(
    (k) => k !== 'expectedUpdatedAt' && input[k] !== undefined && JSON.stringify(input[k]) !== JSON.stringify(before[k] ?? null),
  );
}

/** Input → columns (only the scalar fields present in the input). */
export function toColumns(input: Record<string, unknown>): Prisma.DistributorProfileUncheckedUpdateInput {
  const data: Record<string, unknown> = {};
  for (const f of SCALAR_FIELDS) {
    if (input[f] === undefined) continue;
    data[f] = f === 'dateOfBirth' && typeof input[f] === 'string' ? new Date(`${input[f]}T00:00:00Z`) : input[f];
  }
  return data as Prisma.DistributorProfileUncheckedUpdateInput;
}

// ── Completeness and rules ───────────────────────────────────────────────────
/** Required-to-submit fields still empty, by API name (plus fieldOfficers when one is required). */
export function missingFields(d: DistributorProfile, fieldOfficerCount: number): string[] {
  const out: string[] = REQUIRED_TO_SUBMIT.filter((f) => {
    const v = d[f];
    return v === null || v === undefined || v === '';
  });
  if (d.fieldOfficerAppointed && fieldOfficerCount === 0) out.push('fieldOfficers');
  return out;
}

async function villageIssue(id: string): Promise<string | null> {
  const v = await prisma.location.findUnique({ where: { id }, select: { level: true, isActive: true, deletedAt: true } });
  if (!v || v.deletedAt || v.level !== 'VILLAGE') return 'Choose a village from the list';
  if (!v.isActive) return 'This village is inactive';
  return null;
}

/**
 * Rules that depend on the stored profile or other records, checked on the profile as it will be after the
 * write: map pin pair, land unit, family mobile, field officers, and the village / land unit / crops chosen.
 * `complete`: the profile must stay complete (approved profile, admin correction) — a draft may be partial.
 * 422 with per-field messages (`body.<field>`); a field officer mobile used by another distributor is 409.
 */
export async function assertProfileRules(d: LoadedDistributor, input: BusinessProfileInput, opts: { complete: boolean }) {
  const issues: ErrorDetail[] = [];
  const add = (field: string, message: string) => issues.push({ field: `body.${field}`, message });
  const after = { ...profileValues(d), ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) } as Record<
    string,
    unknown
  >;

  if ((after.latitude === null) !== (after.longitude === null))
    add('latitude', 'Give both latitude and longitude of the map pin, or neither');
  if (after.landArea !== null && !after.landUnitId) add('landUnitId', 'Choose the unit of the land area');
  if (after.familyMobile && after.familyMobile === d.mobile)
    add('familyMobile', 'The family mobile must differ from the registered mobile');
  const officers = after.fieldOfficers as { mobile: string }[];
  if (!after.fieldOfficerAppointed && officers.length)
    add('fieldOfficers', 'Turn on "Field officer appointed" or remove the field officers');
  if (opts.complete && after.fieldOfficerAppointed && !officers.length) add('fieldOfficers', 'Add at least one field officer');
  input.fieldOfficers?.forEach((o, i) => {
    if (o.mobile === d.mobile) add(`fieldOfficers.${i}.mobile`, 'A field officer needs a mobile other than the registered mobile');
  });
  if (opts.complete) {
    for (const f of REQUIRED_TO_SUBMIT) if (input[f] === null) add(f, `${FIELD_LABELS[f]} is required`);
  }

  if (input.villageId) {
    const issue = await villageIssue(input.villageId);
    if (issue) add('villageId', issue);
  }
  if (input.landUnitId) {
    const u = await prisma.masterValue.findUnique({ where: { id: input.landUnitId }, select: { type: true, isActive: true } });
    if (!u || u.type !== 'land_unit' || (!u.isActive && input.landUnitId !== d.landUnitId))
      add('landUnitId', 'Choose a land unit from the list');
  }
  const newCrops = (input.cropIds ?? []).filter((c) => !d.cropIds.includes(c));
  if (newCrops.length && (await prisma.crop.count({ where: { id: { in: newCrops }, isActive: true } })) !== newCrops.length)
    add('cropIds', 'A crop was not found or is inactive');
  if (issues.length) throw new ValidationError(issues);

  if (input.fieldOfficers?.length) {
    const taken = await prisma.distributorFieldOfficer.findMany({
      where: { mobile: { in: input.fieldOfficers.map((o) => o.mobile) }, distributorId: { not: d.id } },
      select: { mobile: true },
    });
    if (taken.length) {
      throw new ConflictError(
        `Mobile ${taken.map((t) => t.mobile).join(', ')} is already a field officer of another distributor`,
        input.fieldOfficers
          .map((o, i) => ({ o, i }))
          .filter(({ o }) => taken.some((t) => t.mobile === o.mobile))
          .map(({ i }) => ({ field: `body.fieldOfficers.${i}.mobile`, message: 'Already a field officer of another distributor' })),
      );
    }
  }
}

/** The village of a submitted / changed profile must still be an active village. */
export async function assertVillage(id: string | null | undefined, field = 'body.villageId') {
  if (!id) return;
  const issue = await villageIssue(id);
  if (issue) throw new ValidationError([{ field, message: issue }]);
}

// ── Writes ───────────────────────────────────────────────────────────────────
/**
 * Locks the distributor row for the rest of the transaction and refuses the write when the row changed since
 * it was read (`seen`), so two writes never interleave.
 */
export async function lockDistributor(
  tx: Prisma.TransactionClient,
  id: string,
  seen: Date,
  /** The updatedAt the caller saw (optional): 409 with `message` when the locked row differs. */
  expected?: { at: string | undefined; message: string },
) {
  await tx.$queryRaw`SELECT id FROM sct_distributor_profiles WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.distributorProfile.findUniqueOrThrow({ where: { id } });
  if (expected?.at && row.updatedAt.getTime() !== new Date(expected.at).getTime()) throw new ConflictError(expected.message);
  if (row.updatedAt.getTime() !== seen.getTime())
    throw new ConflictError('This profile changed while the action ran. Reload it and try again.');
  return row;
}

/** 409 when the caller's copy (`expectedUpdatedAt`) is older than the row. */
export function assertFresh(updatedAt: Date, expectedUpdatedAt: string | undefined, what = 'This profile') {
  if (expectedUpdatedAt && updatedAt.getTime() !== new Date(expectedUpdatedAt).getTime())
    throw new ConflictError(`${what} changed since you opened it. Reload it and check the changes first.`);
}

/** Attaches the profile files this distributor does not hold yet (the caller's own uploads of the right purpose). */
async function attachProfileFiles(
  access: AccessContext,
  d: LoadedDistributor,
  input: Record<string, unknown>,
  tx: Prisma.TransactionClient,
) {
  for (const [field, purpose] of Object.entries(PURPOSE_OF)) {
    const v = input[field];
    const keys = Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? [v] : [];
    const current = ([] as (string | null)[]).concat(d[field as keyof typeof PURPOSE_OF]);
    const candidates = keys.filter((k) => !current.includes(k));
    if (!candidates.length) continue;
    const held = await tx.storedFile.findMany({
      where: { key: { in: candidates }, refType: ENTITY, refId: d.id },
      select: { key: true, purpose: true, originalName: true },
    });
    const wrong = held.find((h) => h.purpose !== purpose);
    if (wrong) throw new BadRequestError(`File ${wrong.originalName} was uploaded for another purpose`);
    await filesService.attach(
      access,
      candidates.filter((k) => !held.some((h) => h.key === k)),
      [purpose],
      { type: ENTITY, id: d.id },
      tx,
    );
  }
}

/** Attaches a change request's new license document to the request. */
export async function attachChangeFiles(access: AccessContext, requestId: string, changes: SensitiveChanges, tx: Prisma.TransactionClient) {
  if (changes.licenseDocKey)
    await filesService.attach(access, [changes.licenseDocKey], [PURPOSE_OF.licenseDocKey], { type: CR_ENTITY, id: requestId }, tx);
}

export function audit(
  access: AccessContext,
  action: string,
  entity: { type: string; id: string },
  values: { oldValues?: object; newValues?: object },
  client: ClientInfo,
  tx: Prisma.TransactionClient,
) {
  return auditService.log(
    { actorId: access.userId, action, entityType: entity.type, entityId: entity.id, ...values, client } as Parameters<
      typeof auditService.log
    >[0],
    tx,
  );
}

/**
 * Saves profile fields (draft, approved direct edit, admin correction): checks the rules, then in one
 * transaction locks the row, updates the columns, replaces offices / field officers when sent, attaches new
 * files and writes one audit entry with the old and new values of what changed. `status`: set
 * verificationStatus too (draft). Returns false when nothing changed.
 */
export async function saveProfile(
  access: AccessContext,
  d: LoadedDistributor,
  input: BusinessProfileInput,
  opts: { action: string; complete: boolean; status?: 'DRAFT'; client: ClientInfo },
) {
  await assertProfileRules(d, input, opts);
  const before = profileValues(d);
  const changed = changedFields(before, input as Record<string, unknown>);
  const statusChange = !!opts.status && d.verificationStatus !== opts.status;
  if (!changed.length && !statusChange) return false;
  const i = input as Record<string, unknown>;
  await prisma.$transaction(async (tx) => {
    await lockDistributor(tx, d.id, d.updatedAt);
    await tx.distributorProfile.update({
      where: { id: d.id },
      data: { ...toColumns(pick(i, changed)), ...(opts.status ? { verificationStatus: opts.status } : {}), updatedById: access.userId },
    });
    if (changed.includes('offices')) {
      await tx.distributorOffice.deleteMany({ where: { distributorId: d.id } });
      await tx.distributorOffice.createMany({
        data: input.offices!.map((o, n) => ({ distributorId: d.id, name: o.name, address: o.address, sortOrder: n + 1 })),
      });
    }
    if (changed.includes('fieldOfficers')) {
      await tx.distributorFieldOfficer.deleteMany({ where: { distributorId: d.id } });
      await tx.distributorFieldOfficer.createMany({
        data: input.fieldOfficers!.map((o, n) => ({ distributorId: d.id, name: o.name, mobile: o.mobile, sortOrder: n + 1 })),
      });
    }
    await attachProfileFiles(access, d, pick(i, changed), tx);
    await audit(
      access,
      opts.action,
      { type: ENTITY, id: d.id },
      {
        oldValues: { ...pick(before, changed), ...(statusChange ? { verificationStatus: d.verificationStatus } : {}) },
        newValues: { ...pick(i, changed), ...(statusChange ? { verificationStatus: opts.status } : {}) },
      },
      opts.client,
      tx,
    );
  });
  return true;
}

// ── DTOs ─────────────────────────────────────────────────────────────────────
/** "Village, Taluka, District, State" for each location id. */
export async function locationPaths(ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((x): x is string => !!x))];
  const out = new Map<string, { id: string; name: string; path: string }>();
  if (!wanted.length) return out;
  const rows = await prisma.$queryRaw<{ start: string; name: string; path: string }[]>`
    WITH RECURSIVE up AS (
      SELECT id AS start, id, parent_id, name, 0 AS depth FROM sct_locations WHERE id = ANY(${wanted}::uuid[])
      UNION ALL
      SELECT up.start, l.id, l.parent_id, l.name, up.depth + 1 FROM sct_locations l JOIN up ON l.id = up.parent_id
    )
    SELECT start::text AS start, (array_agg(name ORDER BY depth))[1] AS name, string_agg(name, ', ' ORDER BY depth) AS path
    FROM up GROUP BY start`;
  for (const r of rows) out.set(r.start, { id: r.start, name: r.name, path: r.path });
  return out;
}

const fullInclude = {
  tier: { select: { id: true, code: true, name: true, areaLevel: true } },
  parent: { select: { id: true, code: true, businessName: true } },
  landUnit: { select: { id: true, name: true } },
  offices: { orderBy: listOrder, select: { id: true, name: true, address: true } },
  fieldOfficers: { orderBy: listOrder, select: { id: true, name: true, mobile: true } },
  verifications: { orderBy: { createdAt: 'desc' }, select: { id: true, action: true, remarks: true, actorId: true, createdAt: true } },
  changeRequests: { where: { status: 'PENDING' }, select: { id: true }, take: 1 },
} satisfies Prisma.DistributorProfileInclude;

/** DistributorFullProfile: everything the verification screen and the app's profile screen show. */
export async function fullProfile(id: string) {
  const d = await prisma.distributorProfile.findUniqueOrThrow({ where: { id }, include: fullInclude });
  const [paths, users, crops] = await Promise.all([
    locationPaths([d.villageId]),
    linkedUsers([d.approvedById, ...d.verifications.map((v) => v.actorId)]),
    d.cropIds.length ? prisma.crop.findMany({ where: { id: { in: d.cropIds } }, select: { id: true, name: true } }) : [],
  ]);
  return {
    id: d.id,
    code: d.code,
    businessName: d.businessName,
    ownerName: d.ownerName,
    mobile: d.mobile,
    email: d.email,
    gstin: d.gstin,
    accountStatus: d.accountStatus,
    loginEnabled: d.loginEnabled,
    verificationStatus: d.verificationStatus,
    verificationRemarks: d.verificationRemarks,
    submittedAt: d.submittedAt,
    approvedAt: d.approvedAt,
    approvedBy: d.approvedById ? (users.get(d.approvedById)?.name ?? null) : null,
    updatedAt: d.updatedAt,
    tier: d.tier,
    parent: d.parent,
    dateOfBirth: ymd(d.dateOfBirth),
    familyMobile: d.familyMobile,
    selfPhotoKey: d.selfPhotoKey,
    shopPhotoKey: d.shopPhotoKey,
    additionalPhotoKeys: d.additionalPhotoKeys,
    licenseNumber: d.licenseNumber,
    licenseDocKey: d.licenseDocKey,
    addressLine: d.addressLine,
    pinCode: d.pinCode,
    mapAddress: d.mapAddress,
    village: d.villageId ? (paths.get(d.villageId) ?? null) : null,
    latitude: num(d.latitude),
    longitude: num(d.longitude),
    landArea: num(d.landArea),
    landUnit: d.landUnit,
    crops: d.cropIds.map((c) => crops.find((x) => x.id === c)).filter((c): c is { id: string; name: string } => !!c),
    isSctVedicUser: d.isSctVedicUser,
    fieldOfficerAppointed: d.fieldOfficerAppointed,
    offices: d.offices,
    fieldOfficers: d.fieldOfficers,
    missing: missingFields(d, d.fieldOfficers.length),
    history: d.verifications.map((v) => ({
      id: v.id,
      action: v.action,
      remarks: v.remarks,
      actorName: v.actorId ? (users.get(v.actorId)?.name ?? null) : null,
      createdAt: v.createdAt,
    })),
    pendingChangeRequestId: d.changeRequests[0]?.id ?? null,
  };
}

export const changeRequestInclude = {
  distributor: {
    select: {
      id: true,
      code: true,
      ownerName: true,
      mobile: true,
      updatedAt: true,
      // The live sensitive values (`current`); businessName is also part of `distributor`.
      businessName: true,
      licenseNumber: true,
      licenseDocKey: true,
      gstin: true,
      addressLine: true,
      villageId: true,
      pinCode: true,
      latitude: true,
      longitude: true,
      mapAddress: true,
    },
  },
} satisfies Prisma.ProfileChangeRequestInclude;
type ChangeRequestRow = Prisma.ProfileChangeRequestGetPayload<{ include: typeof changeRequestInclude }>;

/**
 * ChangeRequest DTOs: `previous` = the values when the request was made, `current` = the profile's live values
 * of the same fields now (they differ when the profile was corrected since), `profileUpdatedAt` = the
 * distributor row's updatedAt (send it back as expectedProfileUpdatedAt), and labels for the villages in
 * `changes` / `previous` / `current`.
 */
export async function changeRequestDtos(rows: ChangeRequestRow[]) {
  const villageOf = (j: unknown) => ((j ?? {}) as { villageId?: string | null }).villageId ?? null;
  const items = rows.map((r) => {
    const changes = r.changes as Record<string, unknown>;
    const fields = SENSITIVE_FIELDS.filter((f) => f in changes);
    return { r, changes, fields, current: pick(sensitiveValues(r.distributor), fields) };
  });
  const [paths, users] = await Promise.all([
    locationPaths(items.flatMap(({ r, current }) => [villageOf(r.changes), villageOf(r.previous), villageOf(current)])),
    linkedUsers(rows.map((r) => r.decidedById)),
  ]);
  return items.map(({ r, changes, fields, current }) => {
    const ids = [...new Set([villageOf(r.changes), villageOf(r.previous), villageOf(current)].filter((x): x is string => !!x))];
    const { id, code, businessName, ownerName, mobile } = r.distributor;
    return {
      id: r.id,
      status: r.status,
      note: r.note,
      remarks: r.remarks,
      distributor: { id, code, businessName, ownerName, mobile },
      fields,
      changes,
      previous: r.previous as Record<string, unknown>,
      current,
      profileUpdatedAt: r.distributor.updatedAt,
      villages: ids.map((v) => paths.get(v)).filter((v): v is { id: string; name: string; path: string } => !!v),
      decidedBy: r.decidedById ? (users.get(r.decidedById)?.name ?? null) : null,
      decidedAt: r.decidedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  });
}

export async function changeRequestDto(id: string) {
  const r = await prisma.profileChangeRequest.findUniqueOrThrow({ where: { id }, include: changeRequestInclude });
  return (await changeRequestDtos([r]))[0]!;
}

/** "Firm name, License number" for the change-approved notification. */
export const fieldLabels = (fields: string[]) => [...new Set(fields.map((f) => FIELD_LABELS[f] ?? f))].join(', ');
