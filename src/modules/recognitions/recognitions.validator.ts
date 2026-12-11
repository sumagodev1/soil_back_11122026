import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { fromBeforeTo, istDayField, optionalText, rangeIssue, searchField, textOf } from '../field-work/field.shared';

/** Employee Recognition (step 18b): Admin Panel A15 (frontend/src/api/officerOps.api.ts) and Officer App O9.1. */
export const CATEGORIES = ['EMPLOYEE_OF_THE_MONTH', 'EMPLOYEE_OF_THE_QUARTER', 'EMPLOYEE_OF_THE_YEAR'] as const;

export const recognitionOfficersQuery = z.object({
  search: searchField,
  designationId: z.uuid('Invalid id').optional(),
  districtId: z.uuid('Invalid id').optional(),
});
export type RecognitionOfficersQuery = z.infer<typeof recognitionOfficersQuery>;

export const recognitionsQuery = listQuerySchema(['sentAt'] as const, 'sentAt', {
  category: z.enum(CATEGORIES, `Use one of ${CATEGORIES.join(', ')}`).optional(),
  officerId: z.uuid('Invalid id').optional(),
  from: istDayField.optional(),
  to: istDayField.optional(),
}).refine(fromBeforeTo, rangeIssue);
export type RecognitionsQuery = z.infer<typeof recognitionsQuery>;

export const recognitionSchema = z.strictObject({
  category: z.enum(CATEGORIES, 'Choose a category.'),
  officerId: z.uuid('Choose an active officer.'),
  period: textOf('Period', 1, 50),
  title: textOf('Title', 5, 100),
  message: textOf('Message', 10, 1000),
  rewardDetails: optionalText('Reward details', 250).nullable(),
  recipients: z.discriminatedUnion(
    'mode',
    [
      z.strictObject({ mode: z.literal('ALL') }),
      z.strictObject({
        mode: z.literal('SELECTED'),
        officerIds: z
          .array(z.uuid('Invalid officer id'), 'Choose 1 to 500 officers.')
          .min(1, 'Choose 1 to 500 officers.')
          .max(500, 'Choose 1 to 500 officers.')
          .refine((v) => new Set(v).size === v.length, 'Each officer can be chosen once.'),
      }),
    ],
    'Choose the recipients.',
  ),
});
export type RecognitionInput = z.infer<typeof recognitionSchema>;
