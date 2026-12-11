import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';
import { csvList } from '../support/support.validator';
import { exportFormat, fromBeforeTo, istDayField, rangeIssue } from '../field-work/field.shared';

/** Dealer Enquiries (step 19): Farmer App F12.4 / F12.5 and Admin Panel §6.8 (frontend/src/api/monitoring.api.ts). */
export const DEALER_STATUSES = ['NEW', 'UNDER_REVIEW', 'CONTACTED', 'APPROVED', 'REJECTED'] as const;
export const NEAREST = ['WITHIN_50_KM', 'MORE_THAN_50_KM'] as const;
export const ANSWERS_MESSAGE = 'Answer all four questions.';
export const OPTION_MESSAGE = 'Choose one of the options.';

/** The four fixed questions (F12.4), in order. The app holds the mr / hi texts. */
export const QUESTIONS = [
  { questionId: 'EXISTING_SCT_USER', text: 'Are you an existing SCT user?', options: ['YES', 'NO'] },
  { questionId: 'FARMER_LICENSE', text: 'Do you have a Farmer License?', options: ['YES', 'NO'] },
  { questionId: 'KRUSHISEVA_LICENSE', text: 'Do you have a KrushiSeva License?', options: ['YES', 'NO'] },
  { questionId: 'NEAREST_DISTRIBUTOR', text: 'How far is the nearest SCT Vedic distributor?', options: [...NEAREST] },
] as const;
const QUESTION_IDS: string[] = QUESTIONS.map((q) => q.questionId);

// ── Farmer App ──────────────────────────────────────────────────────────────
export const submitEnquirySchema = z
  .strictObject({
    answers: z.array(z.object({ questionId: z.string(ANSWERS_MESSAGE), answer: z.string(OPTION_MESSAGE) }), ANSWERS_MESSAGE),
  })
  .superRefine((v, ctx) => {
    const ids = v.answers.map((a) => a.questionId);
    if (ids.length !== QUESTION_IDS.length || new Set(ids).size !== ids.length || !ids.every((id) => QUESTION_IDS.includes(id))) {
      ctx.addIssue({ code: 'custom', message: ANSWERS_MESSAGE, path: ['answers'] });
      return;
    }
    v.answers.forEach((a, i) => {
      const q = QUESTIONS.find((x) => x.questionId === a.questionId)!;
      if (!(q.options as readonly string[]).includes(a.answer))
        ctx.addIssue({ code: 'custom', message: OPTION_MESSAGE, path: ['answers', i, 'answer'] });
    });
  })
  .transform((v) => {
    const of = (id: string) => v.answers.find((a) => a.questionId === id)!.answer;
    return {
      existingSctUser: of('EXISTING_SCT_USER') === 'YES',
      farmerLicense: of('FARMER_LICENSE') === 'YES',
      krushisevaLicense: of('KRUSHISEVA_LICENSE') === 'YES',
      nearestDistributor: of('NEAREST_DISTRIBUTOR') as (typeof NEAREST)[number],
    };
  });
export type SubmitEnquiryInput = z.infer<typeof submitEnquirySchema>;

// ── Admin Panel ─────────────────────────────────────────────────────────────
const yesNo = z.enum(['YES', 'NO'], 'Use YES or NO').optional();
const filters = {
  status: csvList(DEALER_STATUSES).optional(),
  existingSctUser: yesNo,
  farmerLicense: yesNo,
  krushisevaLicense: yesNo,
  nearestDistributor: z.enum(NEAREST, 'Use WITHIN_50_KM or MORE_THAN_50_KM').optional(),
  locationId: z.uuid('Invalid id').optional(),
  from: istDayField.optional(),
  to: istDayField.optional(),
};
const sorts = ['submittedAt', 'statusChangedAt'] as const;
export const dealerEnquiriesQuery = listQuerySchema(sorts, 'submittedAt', filters).refine(fromBeforeTo, rangeIssue);
export type DealerEnquiriesQuery = z.infer<typeof dealerEnquiriesQuery>;
export const dealerEnquiriesExportQuery = listQuerySchema(sorts, 'submittedAt', { ...filters, format: exportFormat }).refine(
  fromBeforeTo,
  rangeIssue,
);
export type DealerEnquiriesExportQuery = z.infer<typeof dealerEnquiriesExportQuery>;

export const statusSchema = z.strictObject({
  status: z.enum(DEALER_STATUSES, 'Choose a status.'),
  /** ≤ 500 (trimmed); '' clears the Admin Remarks; omitted keeps them. */
  remarks: z.string('Remarks must be text').trim().max(500, 'Admin Remarks: at most 500 characters').optional(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }).optional(),
});
export type StatusInput = z.infer<typeof statusSchema>;
