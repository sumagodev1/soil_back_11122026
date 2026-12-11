import { z } from 'zod';
import { listQuerySchema } from '../../utils/pagination';

/** Admin Profile Verification queue and change requests (Admin Panel §8.3, §11.5; step 12). */
const VERIFICATION = ['PENDING_VERIFICATION', 'APPROVED', 'REJECTED', 'DRAFT', 'NOT_STARTED'] as const;
const CHANGE_STATUS = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
const expectedUpdatedAt = z.iso.datetime({ offset: true }).optional();

export const verificationQueueQuery = listQuerySchema(['submittedAt', 'businessName', 'code'], 'submittedAt', {
  /** Profile verification status; the queue shows profiles waiting for a decision by default. */
  status: z.enum(VERIFICATION).default('PENDING_VERIFICATION'),
  tierId: z.uuid().optional(),
  /** Oldest submission first by default. */
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
});

export const changeRequestsQuery = listQuerySchema(['createdAt'], 'createdAt', {
  status: z.enum(CHANGE_STATUS).default('PENDING'),
  distributorId: z.uuid().optional(),
  sortOrder: z.enum(['asc', 'desc']).default('asc'),
});

export const distributorParams = z.object({ distributorId: z.uuid('Invalid id') });

/** Approve: the updatedAt the admin saw (409 if the record changed since). */
export const approveSchema = z.strictObject({ expectedUpdatedAt });
export const rejectSchema = z.strictObject({
  remarks: z.string().trim().min(5, 'Remarks: 5–500 characters').max(500, 'Remarks: 5–500 characters'),
  expectedUpdatedAt,
});

/**
 * Change-request decisions: `expectedUpdatedAt` = the request's updatedAt, `expectedProfileUpdatedAt` = the
 * distributor profile's updatedAt (ChangeRequest.profileUpdatedAt) the admin saw; 409 when either changed since.
 */
export const changeApproveSchema = z.strictObject({ expectedUpdatedAt, expectedProfileUpdatedAt: expectedUpdatedAt });
export const changeRejectSchema = z.strictObject({
  remarks: rejectSchema.shape.remarks,
  expectedUpdatedAt,
  expectedProfileUpdatedAt: expectedUpdatedAt,
});

export type VerificationQueueQuery = z.infer<typeof verificationQueueQuery>;
export type ChangeRequestsQuery = z.infer<typeof changeRequestsQuery>;
export type ApproveInput = z.infer<typeof approveSchema>;
export type RejectInput = z.infer<typeof rejectSchema>;
export type ChangeDecisionInput = z.infer<typeof changeApproveSchema>;
export type ChangeRejectInput = z.infer<typeof changeRejectSchema>;
