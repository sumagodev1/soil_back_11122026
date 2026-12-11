import { z } from 'zod';
import { CAMPAIGN_APPS, LANGS } from './notifications.catalog';

const ids = z.array(z.uuid()).max(5000).default([]);
/** Campaigns go to the Farmer, Distributor or Officer app; ADMIN (the Admin Panel inbox) is refused (422 body.app). */
const app = z.enum(CAMPAIGN_APPS, 'Choose the Farmer, Distributor or Officer app');

/** Who receives an admin message (Admin Panel §10.2). */
export const audienceSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('ALL') }),
  z.strictObject({
    mode: z.literal('FILTERED'),
    /** Farmers: their village is in, or under, one of these locations. Distributors: their areas overlap them. */
    locationIds: ids,
    /** Distributors only. */
    tierIds: ids,
    /** Farmers only (step 16): an ACTIVE live plantation of one of these crops. */
    cropIds: ids,
  }),
  z.strictObject({ mode: z.literal('SELECTED'), profileIds: z.array(z.uuid()).min(1, 'Choose at least one recipient').max(5000) }),
]);

export const CROPS_FARMERS_ONLY = 'Crops apply to farmers only.';
/** cropIds is FARMER-only: 422 body.audience.cropIds for any other app. */
export const cropsOnlyForFarmers = (v: { app: string; audience: Audience }, ctx: z.RefinementCtx) => {
  if (v.app !== 'FARMER' && v.audience.mode === 'FILTERED' && v.audience.cropIds.length)
    ctx.addIssue({ code: 'custom', path: ['audience', 'cropIds'], message: CROPS_FARMERS_ONLY });
};
/** Distributor-only audiences (distributor learning content): no crops. */
export const distributorAudienceSchema = audienceSchema.superRefine((a, ctx) => {
  if (a.mode === 'FILTERED' && a.cropIds.length) ctx.addIssue({ code: 'custom', path: ['cropIds'], message: CROPS_FARMERS_ONLY });
});

export const previewSchema = z.strictObject({ app, audience: audienceSchema }).superRefine(cropsOnlyForFarmers);

export const sendSchema = z
  .strictObject({
    app,
    audience: audienceSchema,
    title: z.string().trim().min(1).max(100),
    message: z.string().trim().min(1).max(1000),
    /** Farmer messages: up to the setting's limit of uploaded NOTIFICATION_ATTACHMENT files. */
    attachments: z.array(z.string().min(5).max(200)).max(10).default([]),
    /** Distributor messages: one NOTIFICATION_IMAGE file. */
    imageKey: z.string().min(5).max(200).nullable().optional(),
    /** Distributor messages: the app screen the message opens. */
    link: z
      .strictObject({ screen: z.string().min(2).max(40), params: z.record(z.string(), z.string().max(100)).optional() })
      .nullable()
      .optional(),
    /** Later delivery; must be in the future. Omit to send now. */
    scheduleAt: z.coerce.date().nullable().optional(),
  })
  .superRefine(cropsOnlyForFarmers);

export const listCampaignsQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  app: app.optional(),
  status: z.enum(['SCHEDULED', 'SENT', 'CANCELLED', 'FAILED']).optional(),
  search: z
    .string()
    .trim()
    .max(100)
    .optional()
    .transform((v) => v || undefined),
});

export const cancelSchema = z.strictObject({ reason: z.string().trim().min(3, 'Give a reason').max(500) });

const langText = (max: number) =>
  z.strictObject(
    Object.fromEntries(LANGS.map((l) => [l, z.string().trim().max(max).optional()])) as Record<
      (typeof LANGS)[number],
      z.ZodOptional<z.ZodString>
    >,
  );
export const updateTemplateSchema = z
  .strictObject({ title: langText(200).optional(), message: langText(1000).optional(), isActive: z.boolean().optional() })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'Provide a field to change' });

export const centreListQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  unread: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  lang: z.enum(LANGS).default('en'),
});
export const langQuery = z.object({ lang: z.enum(LANGS).default('en') });

export type Audience = z.infer<typeof audienceSchema>;
export type SendInput = z.infer<typeof sendSchema>;
export type ListCampaignsQuery = z.infer<typeof listCampaignsQuery>;
export type UpdateTemplateInput = z.infer<typeof updateTemplateSchema>;
export type CentreListQuery = z.infer<typeof centreListQuery>;
