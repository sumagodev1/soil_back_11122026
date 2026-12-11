import type { DealerEnquiryStatus, Prisma } from '@prisma/client';
import { todayIst } from '../profiles/profiles.shared';
import { recipients } from '../support/support.recipients';

/** Pieces shared by the Farmer App and Admin Panel parts of dealer enquiries (step 19). */
export const DEALER_ENTITY = 'dealer_enquiry';
export const DealerAudit = {
  STATUS_CHANGED: 'DEALER_ENQUIRY_STATUS_CHANGED',
  REMARKS_UPDATED: 'DEALER_ENQUIRY_REMARKS_UPDATED',
} as const;
export const ACTIVE_STATUSES: DealerEnquiryStatus[] = ['NEW', 'UNDER_REVIEW', 'CONTACTED'];
export const STATUS_LABEL: Record<DealerEnquiryStatus, string> = {
  NEW: 'New',
  UNDER_REVIEW: 'Under Review',
  CONTACTED: 'Contacted',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};
/** Allowed status changes (= DEALER_NEXT_STATUSES of monitoring.api.ts). APPROVED / REJECTED are final. */
export const NEXT_STATUSES: Record<DealerEnquiryStatus, DealerEnquiryStatus[]> = {
  NEW: ['UNDER_REVIEW', 'CONTACTED', 'APPROVED', 'REJECTED'],
  UNDER_REVIEW: ['CONTACTED', 'APPROVED', 'REJECTED'],
  CONTACTED: ['UNDER_REVIEW', 'APPROVED', 'REJECTED'],
  APPROVED: [],
  REJECTED: [],
};
export const IN_PROGRESS = 'You already have an enquiry in progress.';
export const DEALER_NOT_FOUND = 'Dealer enquiry not found.';
export const DEALER_LINK = 'DEALER_ENQUIRY';

/** "98XXXXXX21". */
export const maskMobile = (m: string) => (m.length >= 4 ? `${m.slice(0, 2)}${'X'.repeat(m.length - 4)}${m.slice(-2)}` : m);

/** The village and its Taluka / District (ids and names) from the location tree. */
export async function villagePathOf(db: Prisma.TransactionClient, villageId: string) {
  const rows = await db.$queryRaw<{ id: string; name: string; level: string }[]>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, name, level, 0 AS depth FROM sct_locations WHERE id = ${villageId}::uuid
      UNION ALL
      SELECT l.id, l.parent_id, l.name, l.level, up.depth + 1 FROM sct_locations l JOIN up ON l.id = up.parent_id WHERE up.depth < 10
    )
    SELECT id::text AS id, name, level::text AS level FROM up`;
  const at = (level: string) => rows.find((r) => r.level === level) ?? null;
  return { village: at('VILLAGE'), taluka: at('TALUKA'), district: at('DISTRICT') };
}

/** SCT-DLR-YYYYMMDD-XXXX: per IST day (sct_daily_counters scope 'DLR'), 4 digits, grows past 9999. */
export async function nextEnquiryNo(tx: Prisma.TransactionClient, now = new Date()) {
  const day = todayIst(now);
  const [row] = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO sct_daily_counters (scope, day, value) VALUES ('DLR', ${day}::date, 1)
    ON CONFLICT (scope, day) DO UPDATE SET value = sct_daily_counters.value + 1
    RETURNING value`;
  return `SCT-DLR-${day.replace(/-/g, '')}-${String(row!.value).padStart(4, '0')}`;
}

/** Admins who can list AND open dealer enquiries of a farmer created by `ownerId` (+ every Super Admin). */
export const dealerAdmins = (db: Prisma.TransactionClient, ownerId: string | null) =>
  recipients(['dealer_enquiries:list', 'dealer_enquiries:view'], db, { ownerId });
