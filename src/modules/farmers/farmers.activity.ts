import { Prisma, type DealerEnquiryStatus } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { progressService } from '../content/content.progress';
import { dayOf, tally, today } from '../schedules/schedules.shared';
import { STATUS_LABEL as DEALER_STATUS_LABEL } from '../dealer-enquiries/dealer-enquiries.shared';
import { ENTITY, FarmerAudit, findLive, fullName, people, personOf, type Person } from './farmers.shared';
import type { ActivityQuery } from './farmers.validator';

/**
 * Activity History tab (Admin Panel §6.1): one timeline built from what is recorded elsewhere — the farmer's
 * audit trail, assignment history, documents, the linked user's first sign-in and education progress — with
 * the Journey Summary on top. Private notes and exports are never part of it.
 */
type ActivityType =
  | 'REGISTERED'
  | 'PROFILE_UPDATED'
  | 'STATUS_CHANGED'
  | 'USER_LINKED'
  | 'DELETED'
  | 'RESTORED'
  | 'OFFICER_CHANGED'
  | 'DISTRIBUTOR_CHANGED'
  | 'DOCUMENT_ADDED'
  | 'VIDEO_ADDED'
  | 'VIDEO_UPDATED'
  | 'VIDEO_REMOVED'
  | 'FIRST_LOGIN'
  | 'CONTENT_OPENED'
  | 'CONTENT_COMPLETED'
  // Step 14: plantations and their schedule.
  | 'PLANTATION_REGISTERED'
  | 'PLANTATION_HARVESTED'
  | 'PLANTATION_CORRECTED'
  | 'ACTIVITY_COMPLETED'
  | 'ACTIVITY_MISSED'
  | 'LATE_REGISTRATION'
  | 'FOLLOW_UP_REMARK'
  // Step 19: crop results and dealer enquiries (usage sessions and Distributor Locator taps are not part of it).
  | 'CROP_RESULT_SUBMITTED'
  | 'CROP_RESULT_DELETED'
  | 'DEALER_ENQUIRY_SUBMITTED'
  | 'DEALER_ENQUIRY_STATUS_CHANGED';

interface Event {
  id: string;
  type: ActivityType;
  at: Date;
  title: string;
  actorId: string | null;
  actor?: Person | null;
  data: Record<string, unknown>;
}

const AUDIT_TYPES: Record<string, ActivityType> = {
  [FarmerAudit.CREATED]: 'REGISTERED',
  [FarmerAudit.UPDATED]: 'PROFILE_UPDATED',
  [FarmerAudit.STATUS_CHANGED]: 'STATUS_CHANGED',
  [FarmerAudit.USER_LINKED]: 'USER_LINKED',
  [FarmerAudit.DELETED]: 'DELETED',
  [FarmerAudit.RESTORED]: 'RESTORED',
  [FarmerAudit.VIDEO_ADDED]: 'VIDEO_ADDED',
  [FarmerAudit.VIDEO_UPDATED]: 'VIDEO_UPDATED',
  [FarmerAudit.VIDEO_REMOVED]: 'VIDEO_REMOVED',
};

/** Field names in "Profile updated" sentences. */
const FIELD_LABEL: Record<string, string> = {
  firstName: 'first name',
  lastName: 'last name',
  mobile: 'mobile',
  dateOfBirth: 'date of birth',
  villageId: 'village',
  farmLatitude: 'farm location',
  farmLongitude: 'farm location',
  photoKey: 'photo',
  whatsappConfirmed: 'WhatsApp',
  address: 'address',
  farmAddress: 'farm address',
  language: 'language',
  // Officer App O4.6 / Distributor App D4.4 fields.
  farmLocation: 'farm location',
  farmName: 'farm name',
  landArea: 'land area',
  landUnitId: 'land area unit',
  cropIds: 'crops',
};
/** Changes that are not profile edits of their own: assignment rows tell those. */
const NOT_PROFILE = new Set([
  'officerId',
  'distributorId',
  'updatedById',
  'whatsappConfirmedAt',
  'sessionsEnded',
  // Officer App O4.6: the Update Remarks and where the edit came from.
  'updateRemarks',
  'channel',
]);

const DOC_LABEL: Record<string, string> = { SOIL_REPORT: 'soil report', PRODUCT_BILL: 'product bill', FARM_PHOTO: 'farm photo' };
const STATUS_WORD: Record<string, string> = { ACTIVE: 'Active', SUSPENDED: 'Suspended' };

function auditEvent(r: { id: string; action: string; createdAt: Date; actorId: string | null; oldValues: unknown; newValues: unknown }) {
  const type = AUDIT_TYPES[r.action];
  if (!type) return null;
  const nv = (r.newValues ?? {}) as Record<string, unknown>;
  const ov = (r.oldValues ?? {}) as Record<string, unknown>;
  let title: string;
  let data: Record<string, unknown> = {};
  switch (type) {
    case 'REGISTERED':
      title = 'Farmer record created';
      break;
    case 'PROFILE_UPDATED': {
      const fields = Object.keys(nv).filter((k) => !NOT_PROFILE.has(k));
      if (!fields.length) return null;
      const labels = [...new Set(fields.map((k) => FIELD_LABEL[k] ?? k))];
      title = `Profile updated: ${labels.join(', ')}`;
      data = { fields };
      // Officer App O4.6 edits carry the Officer's Update Remarks and old / new values.
      if (nv.channel === 'OFFICER_APP')
        data = {
          fields,
          channel: nv.channel,
          remarks: nv.updateRemarks ?? null,
          oldValues: Object.fromEntries(fields.map((k) => [k, ov[k] ?? null])),
          newValues: Object.fromEntries(fields.map((k) => [k, nv[k] ?? null])),
        };
      break;
    }
    case 'STATUS_CHANGED': {
      const parts: string[] = [];
      if (typeof nv.status === 'string') parts.push(`Status changed to ${STATUS_WORD[nv.status] ?? nv.status}`);
      if (typeof nv.loginEnabled === 'boolean') parts.push(nv.loginEnabled ? 'App login turned on' : 'App login turned off');
      title = parts.join('; ') || 'Status changed';
      data = { status: nv.status ?? null, loginEnabled: nv.loginEnabled ?? null, reason: nv.statusReason ?? null };
      break;
    }
    case 'USER_LINKED':
      title = nv.userId ? 'App login linked' : 'App login unlinked';
      break;
    case 'DELETED':
      title = 'Farmer record deleted';
      break;
    case 'RESTORED':
      title = 'Farmer record restored';
      break;
    case 'VIDEO_ADDED':
      title = `Video added: ${String(nv.title ?? '')}`;
      data = { videoId: nv.videoId ?? null, title: nv.title ?? null };
      break;
    case 'VIDEO_UPDATED':
      title = `Video updated: ${String(nv.title ?? ov.title ?? '')}`;
      data = { videoId: nv.videoId ?? ov.videoId ?? null };
      break;
    default:
      title = `Video removed: ${String(ov.title ?? '')}`;
      data = { videoId: ov.videoId ?? null };
  }
  return { id: `audit:${r.id}`, type, at: r.createdAt, title, actorId: r.actorId, data } satisfies Event;
}

/** Where the previous page ended: events after it in the timeline order (time desc, then event id desc). */
type Cursor = NonNullable<ActivityQuery['before']>;
type Key = { at: Date; id: string };

/** The timeline order: newest first; within one millisecond, event id descending. */
const order = (a: Key, b: Key) => b.at.getTime() - a.at.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** True when the event comes after the cursor in the timeline order (a cursor without id: strictly older). */
const afterCursor = (cur: Cursor | undefined, e: Key) =>
  !cur || e.at.getTime() < cur.at.getTime() || (e.at.getTime() === cur.at.getTime() && cur.id !== undefined && e.id < cur.id);

/** Times at the precision the API returns them (milliseconds), so the SQL order matches the timeline order. */
const ms = (col: Prisma.Sql) => Prisma.sql`date_trunc('milliseconds', ${col})`;

/** afterCursor in SQL, for a source whose event id is `eventId` (text, compared byte-wise as in JavaScript). */
function afterSql(cur: Cursor | undefined, col: Prisma.Sql, eventId: Prisma.Sql) {
  if (!cur) return Prisma.sql`TRUE`;
  const at = Prisma.sql`${cur.at.toISOString()}::timestamptz`;
  if (cur.id === undefined) return Prisma.sql`${ms(col)} < ${at}`;
  return Prisma.sql`(${ms(col)} < ${at} OR (${ms(col)} = ${at} AND (${eventId}) COLLATE "C" < ${cur.id}))`;
}
const orderSql = (col: Prisma.Sql, eventId: Prisma.Sql) => Prisma.sql`${ms(col)} DESC, (${eventId}) COLLATE "C" DESC`;

/** Farmer education items only: the linked user may also use the Distributor App (same person, one login). */
const FARMER_CONTENT = ['FARMER_VIDEO', 'FARMER_ARTICLE'] as const;

const counts = (items: { status: string }[]) => ({
  total: items.length,
  completed: items.filter((i) => i.status === 'COMPLETED').length,
  inProgress: items.filter((i) => i.status === 'IN_PROGRESS' || i.status === 'SUMMARY_NOTE_PENDING').length,
  notStarted: items.filter((i) => i.status === 'NOT_STARTED').length,
});

export const farmerActivityService = {
  async activity(access: AccessContext, id: string, q: ActivityQuery) {
    const f = await findLive(id);
    assertOwnership(access, 'farmers:view', f.createdById);
    const cur = q.before;
    const take = q.limit + 1;
    const auditTake = take * 2; // profile updates that only moved the Officer / Distributor are hidden below
    const createdAt = Prisma.sql`created_at`;

    type AuditRow = { id: string; action: string; created_at: Date; actor_id: string | null; old_values: unknown; new_values: unknown };
    type AssignmentRow = {
      id: string;
      kind: string;
      from_id: string | null;
      to_id: string | null;
      reason: string | null;
      source: string;
      batch_id: string | null;
      changed_by: string | null;
      created_at: Date;
    };
    type DocumentRow = { type: string; created_at: Date; uploaded_by: string | null; by_farmer: boolean; n: bigint; first_id: string };
    type ScheduleRow = { event_id: string; at: Date; type: string; actor_id: string | null; data: Record<string, unknown> };
    type MonitoringRow = ScheduleRow;
    const auditId = Prisma.sql`'audit:' || id::text`;
    const assignId = Prisma.sql`'assign:' || id::text`;
    const docId = Prisma.sql`'doc:' || MIN(id::text COLLATE "C")`;

    // Each source is read in the timeline order, after the cursor, so paging never skips or repeats an event
    // (ties included: one write often stores several rows with the same time).
    const at = Prisma.sql`at`;
    const eventId = Prisma.sql`event_id`;
    const [audit, assignments, documents, firstLogin, user, schedule, monitoring] = await Promise.all([
      prisma.$queryRaw<AuditRow[]>`
        SELECT id::text AS id, action, created_at, actor_id::text AS actor_id, old_values, new_values
          FROM audit_logs
         WHERE entity_type = ${ENTITY} AND entity_id = ${id} AND action = ANY(${Object.keys(AUDIT_TYPES)}::text[])
           AND ${afterSql(cur, createdAt, auditId)}
         ORDER BY ${orderSql(createdAt, auditId)}
         LIMIT ${auditTake}`,
      prisma.$queryRaw<AssignmentRow[]>`
        SELECT id::text AS id, kind::text AS kind, from_id::text AS from_id, to_id::text AS to_id, reason, source::text AS source,
               batch_id::text AS batch_id, changed_by::text AS changed_by, created_at
          FROM sct_farmer_assignments
         WHERE farmer_id = ${id}::uuid AND ${afterSql(cur, createdAt, assignId)}
         ORDER BY ${orderSql(createdAt, assignId)}
         LIMIT ${take}`,
      // One event per upload: rows of one upload share type, uploader and created_at (one transaction).
      prisma.$queryRaw<DocumentRow[]>`
        SELECT type::text AS type, created_at, uploaded_by::text AS uploaded_by, bool_or(uploaded_by_farmer) AS by_farmer,
               COUNT(*) AS n, MIN(id::text COLLATE "C") AS first_id
          FROM sct_farmer_documents
         WHERE farmer_id = ${id}::uuid
         GROUP BY type, created_at, uploaded_by
        HAVING ${afterSql(cur, createdAt, docId)}
         ORDER BY ${orderSql(createdAt, docId)}
         LIMIT ${take}`,
      f.userId
        ? prisma.loginAttempt.findFirst({
            where: { userId: f.userId, success: true },
            orderBy: { createdAt: 'asc' },
            select: { id: true, createdAt: true },
          })
        : null,
      f.userId ? prisma.user.findUnique({ where: { id: f.userId }, select: { lastLoginAt: true } }) : null,
      // Plantations and their schedule (step 14), one stream: registrations, harvests, corrections, completions,
      // missed activities (one event per plantation and day), late registrations and follow-up remarks.
      prisma.$queryRaw<ScheduleRow[]>`
        SELECT event_id, at, type, actor_id, data FROM (
          SELECT 'plant:' || p.id::text AS event_id, p.registered_at AS at, 'PLANTATION_REGISTERED' AS type, p.created_by::text AS actor_id,
                 jsonb_build_object('plantationId', p.id, 'crop', c.name, 'farm', fm.name, 'plantationDate', p.plantation_date) AS data
            FROM sct_plantations p JOIN sct_crops c ON c.id = p.crop_id JOIN sct_farms fm ON fm.id = p.farm_id
           WHERE p.farmer_id = ${id}::uuid
          UNION ALL
          SELECT 'harv:' || p.id::text, p.harvested_at, 'PLANTATION_HARVESTED', p.updated_by::text,
                 jsonb_build_object('plantationId', p.id, 'crop', c.name)
            FROM sct_plantations p JOIN sct_crops c ON c.id = p.crop_id
           WHERE p.farmer_id = ${id}::uuid AND p.harvested_at IS NOT NULL
          UNION ALL
          SELECT 'corr:' || l.id::text, l.created_at, 'PLANTATION_CORRECTED', l.actor_id::text,
                 jsonb_build_object('plantationId', l.entity_id, 'old', l.old_values, 'new', l.new_values)
            FROM audit_logs l
           WHERE l.entity_type = 'plantation' AND l.action = 'PLANTATION_CORRECTED'
             AND l.entity_id IN (SELECT id::text FROM sct_plantations WHERE farmer_id = ${id}::uuid)
          UNION ALL
          SELECT 'actdone:' || a.id::text, a.completed_at, 'ACTIVITY_COMPLETED', a.submitted_by::text,
                 jsonb_build_object('activityId', a.id, 'plantationId', a.plantation_id, 'title', sa.title->>'en', 'crop', c.name,
                                    'completedLate', a.completed_late)
            FROM sct_plantation_activities a JOIN sct_schedule_activities sa ON sa.id = a.schedule_activity_id
            JOIN sct_plantations p ON p.id = a.plantation_id JOIN sct_crops c ON c.id = p.crop_id
           WHERE a.farmer_id = ${id}::uuid AND a.status = 'COMPLETED' AND a.completed_at IS NOT NULL
          UNION ALL
          SELECT 'missed:' || a.plantation_id::text || '-' || to_char(a.missed_on, 'YYYY-MM-DD'),
                 (a.missed_on::timestamp AT TIME ZONE 'Asia/Kolkata'), 'ACTIVITY_MISSED', NULL,
                 jsonb_build_object('plantationId', a.plantation_id, 'crop', MIN(c.name), 'date', a.missed_on, 'count', COUNT(*),
                                    'titles', jsonb_agg(sa.title->>'en' ORDER BY a.due_date))
            FROM sct_plantation_activities a JOIN sct_schedule_activities sa ON sa.id = a.schedule_activity_id
            JOIN sct_plantations p ON p.id = a.plantation_id JOIN sct_crops c ON c.id = p.crop_id
           WHERE a.farmer_id = ${id}::uuid AND a.status = 'MISSED' AND NOT a.missed_before_registration AND a.missed_on IS NOT NULL
           GROUP BY a.plantation_id, a.missed_on
          UNION ALL
          SELECT 'late:' || s.id::text, s.created_at, 'LATE_REGISTRATION', NULL,
                 jsonb_build_object('plantationId', s.plantation_id, 'crop', c.name, 'count', s.missed_count)
            FROM sct_schedule_alerts s JOIN sct_plantations p ON p.id = s.plantation_id JOIN sct_crops c ON c.id = p.crop_id
           WHERE s.farmer_id = ${id}::uuid AND s.type = 'LATE_REGISTRATION'
          UNION ALL
          SELECT 'remark:' || r.id::text, r.created_at, 'FOLLOW_UP_REMARK', r.author_id::text,
                 jsonb_build_object('remarkId', r.id, 'plantationId', r.plantation_id, 'activityId', r.activity_id, 'alertId', r.alert_id,
                                    'body', r.body)
            FROM sct_activity_remarks r
           WHERE r.farmer_id = ${id}::uuid
        ) ev
        WHERE ${afterSql(cur, at, eventId)}
        ORDER BY ${orderSql(at, eventId)}
        LIMIT ${take}`,
      // Step 19: crop results (submitted / deleted by the farmer) and dealer enquiries (submitted, admin status changes;
      // remarks are never part of the timeline).
      prisma.$queryRaw<MonitoringRow[]>`
        SELECT event_id, at, type, actor_id, data FROM (
          SELECT 'crop:' || c.id::text AS event_id, c.submitted_at AS at, 'CROP_RESULT_SUBMITTED' AS type, NULL::text AS actor_id,
                 jsonb_build_object('cropResultId', c.id, 'photoCount', cardinality(c.photo_keys), 'crop', COALESCE(cr.name, c.other_crop_name)) AS data
            FROM sct_crop_results c LEFT JOIN sct_crops cr ON cr.id = c.crop_id
           WHERE c.farmer_id = ${id}::uuid
          UNION ALL
          SELECT 'cropdel:' || c.id::text, c.deleted_by_farmer_at, 'CROP_RESULT_DELETED', NULL::text,
                 jsonb_build_object('cropResultId', c.id)
            FROM sct_crop_results c
           WHERE c.farmer_id = ${id}::uuid AND c.deleted_by_farmer_at IS NOT NULL
          UNION ALL
          SELECT 'dealer:' || e.id::text, e.submitted_at, 'DEALER_ENQUIRY_SUBMITTED', NULL::text,
                 jsonb_build_object('enquiryId', e.id, 'enquiryNo', e.enquiry_no)
            FROM sct_dealer_enquiries e
           WHERE e.farmer_id = ${id}::uuid
          UNION ALL
          SELECT 'dealerst:' || v.id::text, v.at, 'DEALER_ENQUIRY_STATUS_CHANGED', v.actor_id::text,
                 jsonb_build_object('enquiryId', e.id, 'enquiryNo', e.enquiry_no, 'fromStatus', v.from_status, 'toStatus', v.to_status)
            FROM sct_dealer_enquiry_events v JOIN sct_dealer_enquiries e ON e.id = v.enquiry_id
           WHERE e.farmer_id = ${id}::uuid AND v.actor_kind = 'ADMIN'
        ) ev
        WHERE ${afterSql(cur, at, eventId)}
        ORDER BY ${orderSql(at, eventId)}
        LIMIT ${take}`,
    ]);

    // A source that returned its full batch may have more rows after its last one: nothing older than the
    // first such last row (in the timeline order) can be shown yet — it comes on the next page.
    const lastOf = <T>(rows: T[], max: number, key: (r: T) => Key) => (rows.length >= max ? [key(rows[rows.length - 1]!)] : []);
    const horizon = [
      ...lastOf(audit, auditTake, (r) => ({ at: r.created_at, id: `audit:${r.id}` })),
      ...lastOf(assignments, take, (r) => ({ at: r.created_at, id: `assign:${r.id}` })),
      ...lastOf(documents, take, (r) => ({ at: r.created_at, id: `doc:${r.first_id}` })),
      ...lastOf(schedule, take, (r) => ({ at: r.at, id: r.event_id })),
      ...lastOf(monitoring, take, (r) => ({ at: r.at, id: r.event_id })),
    ].sort(order)[0];

    // Hidden events (audit rows that tell nothing of their own) still move the cursor.
    const events: (Event & { hidden?: boolean })[] = [];
    for (const r of audit) {
      const e = auditEvent({
        id: r.id,
        action: r.action,
        createdAt: r.created_at,
        actorId: r.actor_id,
        oldValues: r.old_values,
        newValues: r.new_values,
      });
      events.push(
        e ?? { id: `audit:${r.id}`, type: 'PROFILE_UPDATED', at: r.created_at, title: '', actorId: null, data: {}, hidden: true },
      );
    }
    const officerIds = assignments.filter((a) => a.kind === 'OFFICER').flatMap((a) => [a.from_id, a.to_id]);
    const distIds = assignments.filter((a) => a.kind === 'DISTRIBUTOR').flatMap((a) => [a.from_id, a.to_id]);
    const [officers, distributors] = await Promise.all([
      prisma.officerProfile.findMany({
        where: { id: { in: officerIds.filter((x): x is string => !!x) } },
        select: { id: true, firstName: true, lastName: true, code: true },
      }),
      prisma.distributorProfile.findMany({
        where: { id: { in: distIds.filter((x): x is string => !!x) } },
        select: { id: true, businessName: true },
      }),
    ]);
    const nameOf = (kind: string, pid: string | null) => {
      if (!pid) return null;
      if (kind === 'OFFICER') {
        const o = officers.find((x) => x.id === pid);
        return o ? fullName(o) : 'an officer no longer listed';
      }
      return distributors.find((x) => x.id === pid)?.businessName ?? 'a distributor no longer listed';
    };
    for (const a of assignments) {
      const who = a.kind === 'OFFICER' ? 'Officer' : 'Distributor';
      const from = nameOf(a.kind, a.from_id);
      const to = nameOf(a.kind, a.to_id);
      const title = from && to ? `${who} changed from ${from} to ${to}` : to ? `${who} set to ${to}` : `${who} removed (${from})`;
      events.push({
        id: `assign:${a.id}`,
        type: a.kind === 'OFFICER' ? 'OFFICER_CHANGED' : 'DISTRIBUTOR_CHANGED',
        at: a.created_at,
        title,
        actorId: a.changed_by,
        data: { fromId: a.from_id, toId: a.to_id, source: a.source, reason: a.reason, batchId: a.batch_id },
      });
    }
    for (const d of documents) {
      const n = Number(d.n);
      const label = DOC_LABEL[d.type] ?? d.type.toLowerCase();
      events.push({
        id: `doc:${d.first_id}`,
        type: 'DOCUMENT_ADDED',
        at: d.created_at,
        title: `${n} ${label}${n === 1 ? '' : 's'} added${d.by_farmer ? ' by the farmer' : ''}`,
        actorId: d.uploaded_by,
        data: { type: d.type, count: n },
      });
    }
    for (const e of schedule) {
      const d = e.data;
      const crop = String(d.crop ?? '');
      let title: string;
      switch (e.type) {
        case 'PLANTATION_REGISTERED':
          title = `Plantation registered: ${crop} on ${String(d.farm ?? '')}`;
          break;
        case 'PLANTATION_HARVESTED':
          title = `Plantation harvested: ${crop}`;
          break;
        case 'PLANTATION_CORRECTED': {
          const o = (d.old ?? {}) as Record<string, unknown>;
          const n = (d.new ?? {}) as Record<string, unknown>;
          const parts: string[] = [];
          if (o.plantationDate !== n.plantationDate) parts.push(`date ${String(o.plantationDate)} → ${String(n.plantationDate)}`);
          if (o.cropId !== n.cropId) parts.push(`crop ${String(o.crop)} → ${String(n.crop)}`);
          title = `Plantation corrected${parts.length ? `: ${parts.join(', ')}` : ''}`;
          break;
        }
        case 'ACTIVITY_COMPLETED':
          title = `Activity completed${d.completedLate ? ' late' : ''}: ${String(d.title ?? '')} (${crop})`;
          break;
        case 'ACTIVITY_MISSED': {
          const n = Number(d.count ?? 0);
          title =
            n === 1
              ? `Activity missed: ${String((d.titles as string[] | undefined)?.[0] ?? '')} (${crop})`
              : `${n} activities missed (${crop})`;
          break;
        }
        case 'LATE_REGISTRATION':
          title = `Late registration: ${String(d.count ?? 0)} activities missed before registration (${crop})`;
          break;
        default:
          title = 'Follow-up remark recorded';
      }
      events.push({ id: e.event_id, type: e.type as ActivityType, at: e.at, title, actorId: e.actor_id, data: d });
    }
    const farmerPerson = f.userId ? { id: f.userId, name: fullName(f) } : null;
    for (const e of monitoring) {
      const d = e.data;
      const no = String(d.enquiryNo ?? '');
      switch (e.type) {
        case 'CROP_RESULT_SUBMITTED':
          events.push({
            id: e.event_id,
            type: 'CROP_RESULT_SUBMITTED',
            at: e.at,
            title: `Crop result submitted: ${String(d.crop ?? '')}`,
            actorId: null,
            actor: farmerPerson,
            data: { cropResultId: d.cropResultId, photoCount: d.photoCount },
          });
          break;
        case 'CROP_RESULT_DELETED':
          events.push({
            id: e.event_id,
            type: 'CROP_RESULT_DELETED',
            at: e.at,
            title: 'Crop result deleted by the farmer',
            actorId: null,
            actor: farmerPerson,
            data: { cropResultId: d.cropResultId },
          });
          break;
        case 'DEALER_ENQUIRY_SUBMITTED':
          events.push({
            id: e.event_id,
            type: 'DEALER_ENQUIRY_SUBMITTED',
            at: e.at,
            title: `Dealer enquiry ${no} submitted`,
            actorId: null,
            actor: farmerPerson,
            data: { enquiryId: d.enquiryId, enquiryNo: no },
          });
          break;
        default:
          events.push({
            id: e.event_id,
            type: 'DEALER_ENQUIRY_STATUS_CHANGED',
            at: e.at,
            title: `Dealer enquiry ${no}: ${DEALER_STATUS_LABEL[d.toStatus as DealerEnquiryStatus] ?? String(d.toStatus)}`,
            actorId: e.actor_id,
            data: { enquiryId: d.enquiryId, enquiryNo: no, fromStatus: d.fromStatus ?? null, toStatus: d.toStatus },
          });
      }
    }
    if (firstLogin && afterCursor(cur, { at: firstLogin.createdAt, id: `login:${firstLogin.id}` })) {
      events.push({
        id: `login:${firstLogin.id}`,
        type: 'FIRST_LOGIN',
        at: firstLogin.createdAt,
        title: 'First sign-in',
        actorId: null,
        actor: farmerPerson,
        data: {},
      });
    }
    if (f.userId) {
      // Education: the first opening and the completion of each item (earliest over its versions).
      const progress = await prisma.contentProgress.findMany({
        where: { userId: f.userId, OR: [{ firstOpenedAt: { not: null } }, { completedAt: { not: null } }] },
        select: { contentId: true, firstOpenedAt: true, completedAt: true },
      });
      const items = await prisma.contentItem.findMany({
        where: { id: { in: [...new Set(progress.map((p) => p.contentId))] }, kind: { in: [...FARMER_CONTENT] } },
        select: { id: true, title: true, kind: true },
      });
      const firstOf = new Map<string, { opened?: Date; completed?: Date }>();
      for (const p of progress) {
        const cur = firstOf.get(p.contentId) ?? {};
        if (p.firstOpenedAt && (!cur.opened || p.firstOpenedAt < cur.opened)) cur.opened = p.firstOpenedAt;
        if (p.completedAt && (!cur.completed || p.completedAt < cur.completed)) cur.completed = p.completedAt;
        firstOf.set(p.contentId, cur);
      }
      for (const [contentId, t] of firstOf) {
        const item = items.find((i) => i.id === contentId);
        if (!item) continue;
        // Titles are { en, mr, hi }: the timeline is in English.
        const title = (item.title as { en?: string } | null)?.en ?? '';
        const data = { contentId, kind: item.kind, title };
        if (t.opened && afterCursor(cur, { at: t.opened, id: `open:${contentId}` }))
          events.push({
            id: `open:${contentId}`,
            type: 'CONTENT_OPENED',
            at: t.opened,
            title: `Opened "${title}"`,
            actorId: null,
            actor: farmerPerson,
            data,
          });
        if (t.completed && afterCursor(cur, { at: t.completed, id: `done:${contentId}` }))
          events.push({
            id: `done:${contentId}`,
            type: 'CONTENT_COMPLETED',
            at: t.completed,
            title: `Completed "${title}"`,
            actorId: null,
            actor: farmerPerson,
            data,
          });
      }
    }

    // Merge in the timeline order, up to the horizon; the page ends after `limit` visible events.
    const merged = events.filter((e) => afterCursor(cur, e) && (!horizon || order(e, horizon) <= 0)).sort(order);
    const page: Event[] = [];
    let last: Key | undefined;
    let more = false;
    for (const e of merged) {
      if (page.length === q.limit) {
        more = true;
        break;
      }
      if (!e.hidden) page.push(e);
      last = e;
    }
    if (horizon) more = true;
    const actors = await people(page.map((e) => e.actorId));
    const education = f.userId ? await educationSummary(id) : null;
    const journey = await scheduleSummary(id);
    return {
      summary: {
        registeredAt: f.createdAt,
        source: f.source,
        firstLoginAt: firstLogin?.createdAt ?? null,
        lastLoginAt: user?.lastLoginAt ?? null,
        plantationDate: journey.plantationDate,
        schedule: journey.schedule,
        education,
      },
      events: page.map((e) => ({
        id: e.id,
        type: e.type,
        at: e.at,
        title: e.title,
        actor: e.actor !== undefined ? e.actor : personOf(actors, e.actorId),
        data: e.data,
      })),
      // Opaque cursor: the client passes it back unchanged as `before`.
      nextBefore: more && last ? `${last.at.toISOString()}|${last.id}` : null,
    };
  },
};

/**
 * Journey summary (step 14): the earliest ACTIVE plantation date, and Completed (incl. late) / Missed / Upcoming
 * (upcoming + due today) counts with the compliance % over the non-superseded activities of live plantations;
 * schedule null when the farmer has no plantation.
 */
async function scheduleSummary(farmerId: string) {
  const [plantations, rows] = await Promise.all([
    prisma.plantation.findMany({ where: { farmerId, deletedAt: null }, select: { plantationDate: true, status: true } }),
    prisma.plantationActivity.findMany({
      where: { farmerId, supersededAt: null, plantation: { deletedAt: null } },
      select: { status: true, dueDate: true, windowEndDate: true, missedBeforeRegistration: true, completedLate: true },
    }),
  ]);
  const active = plantations.filter((p) => p.status === 'ACTIVE').map((p) => dayOf(p.plantationDate));
  const { counts, compliancePercent } = tally(rows, today());
  return {
    plantationDate: active.length ? active.sort()[0]! : null,
    schedule: plantations.length
      ? { completed: counts.completed, missed: counts.missed, upcoming: counts.upcoming + counts.dueToday, compliancePercent }
      : null,
  };
}

/** Video and article status over the live farmer education items (as in the Education tab). */
async function educationSummary(farmerId: string) {
  const p = await progressService.forProfile('farmer', farmerId);
  if (!p.hasLogin) return null;
  return {
    videos: counts(p.items.filter((i) => i.kind === 'FARMER_VIDEO')),
    articles: counts(p.items.filter((i) => i.kind === 'FARMER_ARTICLE')),
  };
}
