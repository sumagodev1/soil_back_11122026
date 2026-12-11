import type { OfficerTaskStatus, Prisma, TaskActorKind } from '@prisma/client';
import { prisma } from '../../database/prisma';
import { assertOwnership, type AccessContext } from '../../shared/access';
import { AppError, NotFoundError, type ErrorDetail } from '../../shared/errors/AppError';
import { people, personOf } from '../farmers/farmers.shared';
import { registerFileAccess } from '../files/files.service';
import { fullName, istStart } from '../field-work/field.shared';
import { todayIst } from '../profiles/profiles.shared';
import type { OfficerTaskFieldsInput } from './officer-tasks.validator';

/**
 * Pieces shared by the Admin Panel's Officer Tasks / Task Reports / Daily Work Reports and the Officer app (step 18a):
 * constants, locks, field rules, events, the admin response shapes (frontend/src/api/tasks.api.ts) and file access.
 */
export const TASK_ENTITY = 'officer_task';
export const OfficerTaskAudit = {
  CREATED: 'OFFICER_TASK_CREATED',
  UPDATED: 'OFFICER_TASK_UPDATED',
  CANCELLED: 'OFFICER_TASK_CANCELLED',
  REMINDED: 'OFFICER_TASK_REMINDED',
  STARTED: 'OFFICER_TASK_STARTED',
  COMPLETED: 'OFFICER_TASK_COMPLETED',
  REVIEWED: 'OFFICER_TASK_REVIEWED',
  EXPORTED: 'OFFICER_TASKS_EXPORTED',
  REPORTS_EXPORTED: 'OFFICER_TASK_REPORTS_EXPORTED',
  DAILY_EXPORTED: 'OFFICER_DAILY_REPORTS_EXPORTED',
} as const;
/** StoredFile refTypes. */
export const FileRef = {
  /** Admin attachments at creation (refId = batch id; every copy lists the keys). */
  BATCH: 'officer_task_batch',
  /** Attachments added on an edit or by the officer (refId = task id). */
  TASK: 'officer_task',
  /** Completion photos and documents (refId = task id). */
  COMPLETION: 'officer_task_completion',
} as const;
export const OPEN_STATUSES: OfficerTaskStatus[] = ['PENDING', 'IN_PROGRESS', 'OVERDUE'];
export const DONE_STATUSES: OfficerTaskStatus[] = ['COMPLETED', 'COMPLETED_LATE'];
export const STATUS_LABEL: Record<OfficerTaskStatus, string> = {
  PENDING: 'Pending',
  IN_PROGRESS: 'In Progress',
  OVERDUE: 'Overdue',
  COMPLETED: 'Completed',
  COMPLETED_LATE: 'Completed Late',
  CANCELLED: 'Cancelled',
};
export const SOURCE_LABEL = { ADMIN_ASSIGNED: 'Admin assigned', OFFICER_CREATED: 'Officer created' } as const;
export const PRIORITY_LIST = 'task_priority';
export const CATEGORY_LIST = 'task_category';
export const isOpen = (s: OfficerTaskStatus) => OPEN_STATUSES.includes(s);

export const COMPLETED_OR_CANCELLED_EDIT = 'A completed or cancelled task cannot be edited.';
export const OFFICER_CREATED_VIEW_ONLY = 'Officer-created tasks are view-only.';

// ── File access ─────────────────────────────────────────────────────────────
/** The officer's linked user, or officer_tasks:view / officer_task_reports:view (ALL, or OWN = officers you created). */
function canSee(access: AccessContext, officer: { userId: string | null; createdById: string | null }) {
  if (officer.userId && officer.userId === access.userId) return true;
  return ['officer_tasks:view', 'officer_task_reports:view'].some((k) => {
    const scope = access.scopeOf(k);
    return scope === 'ALL' || (scope === 'OWN' && officer.createdById === access.userId);
  });
}
const officerSel = { officer: { select: { userId: true, createdById: true } } } as const;
registerFileAccess(FileRef.BATCH, async (access, refId) => {
  const tasks = await prisma.officerTask.findMany({ where: { batchId: refId }, select: officerSel });
  return tasks.some((t) => canSee(access, t.officer));
});
for (const ref of [FileRef.TASK, FileRef.COMPLETION]) {
  registerFileAccess(ref, async (access, refId) => {
    const t = await prisma.officerTask.findUnique({ where: { id: refId }, select: officerSel });
    return !!t && canSee(access, t.officer);
  });
}

// ── Find / lock ─────────────────────────────────────────────────────────────
/** A task of a live officer for an admin view or action: 404 otherwise; OWN scope (officer.createdById) on every key. */
export async function findTask(access: AccessContext, id: string, keys: string | string[]) {
  const t = await prisma.officerTask.findUnique({
    where: { id },
    select: { id: true, officer: { select: { createdById: true, deletedAt: true } } },
  });
  if (!t || t.officer.deletedAt) throw new NotFoundError('Task');
  for (const key of ([] as string[]).concat(keys)) assertOwnership(access, key, t.officer.createdById);
  return t;
}

/** Locks the task row for the rest of the transaction and returns it. */
export async function lockTask(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM sct_officer_tasks WHERE id = ${id}::uuid FOR UPDATE`;
  const t = await tx.officerTask.findUnique({ where: { id } });
  if (!t) throw new NotFoundError('Task');
  return t;
}

export function addEvent(
  tx: Prisma.TransactionClient,
  taskId: string,
  event: string,
  status: OfficerTaskStatus,
  actor: { kind: TaskActorKind; id?: string | null },
  note?: string | null,
  at?: Date,
) {
  return tx.officerTaskEvent.create({
    data: { taskId, event, status, actorKind: actor.kind, actorId: actor.id ?? null, note: note ?? null, ...(at ? { at } : {}) },
  });
}

// ── Field rules ─────────────────────────────────────────────────────────────
type Stored = { startAt: Date; endAt: Date; priorityId: string; categoryId: string };

/**
 * Priority / category active, end not in the past, start not before today (IST). On edit (`prev`) each rule only when
 * its value changed. End later than start is checked by the schema.
 */
export async function fieldIssues(input: OfficerTaskFieldsInput, now: Date, db: Prisma.TransactionClient, prev?: Stored) {
  const issues: ErrorDetail[] = [];
  const start = new Date(input.startAt);
  const end = new Date(input.endAt);
  if ((!prev || prev.startAt.getTime() !== start.getTime()) && start.getTime() < istStart(todayIst(now)).getTime())
    issues.push({ field: 'body.startAt', message: 'Start date cannot be before today.' });
  if ((!prev || prev.endAt.getTime() !== end.getTime()) && end.getTime() <= now.getTime())
    issues.push({ field: 'body.endAt', message: 'End date and time cannot be in the past.' });
  const masters: [string, string, string, string | undefined][] = [
    ['priorityId', input.priorityId, PRIORITY_LIST, prev?.priorityId],
    ['categoryId', input.categoryId, CATEGORY_LIST, prev?.categoryId],
  ];
  for (const [field, id, type, before] of masters) {
    if (before === id) continue;
    const v = await db.masterValue.findUnique({ where: { id }, select: { type: true, isActive: true } });
    if (!v || v.type !== type || !v.isActive)
      issues.push({ field: `body.${field}`, message: field === 'priorityId' ? 'Choose a priority.' : 'Choose a category.' });
  }
  return issues;
}

/**
 * The status after the end time moved: an OVERDUE task whose new end is later than now goes back to IN_PROGRESS
 * (started) or PENDING, and is no longer late; an open task given a later end time is no longer late either.
 */
export function afterEndChange(t: { status: OfficerTaskStatus; startedAt: Date | null; isLate: boolean }, end: Date, now: Date) {
  if (!isOpen(t.status) || end.getTime() <= now.getTime()) return { status: t.status, isLate: t.isLate };
  return { status: (t.startedAt ? 'IN_PROGRESS' : 'PENDING') as OfficerTaskStatus, isLate: false };
}

// ── Response shapes ─────────────────────────────────────────────────────────
export const officerRefSelect = {
  id: true,
  code: true,
  firstName: true,
  lastName: true,
  status: true,
  designation: { select: { id: true, name: true } },
} satisfies Prisma.OfficerProfileSelect;
export type OfficerRefRow = Prisma.OfficerProfileGetPayload<{ select: typeof officerRefSelect }>;
export const officerRef = (o: OfficerRefRow) => ({
  id: o.id,
  code: o.code,
  name: fullName(o),
  designation: o.designation,
  status: o.status,
});

export const taskInclude = {
  officer: { select: officerRefSelect },
  priority: { select: { id: true, name: true } },
  category: { select: { id: true, name: true } },
  completion: { select: { reviewStatus: true, reviewedAt: true } },
} satisfies Prisma.OfficerTaskInclude;
export type TaskRow = Prisma.OfficerTaskGetPayload<{ include: typeof taskInclude }>;

/** Live officer profiles' names by id (officer-created tasks). */
async function officerNames(ids: string[]) {
  const wanted = [...new Set(ids)];
  if (!wanted.length) return new Map<string, string>();
  const rows = await prisma.officerProfile.findMany({
    where: { id: { in: wanted } },
    select: { id: true, firstName: true, lastName: true },
  });
  return new Map(rows.map((r) => [r.id, fullName(r)]));
}

/** AdminOfficerTask rows. */
export async function toAdminTasks(rows: TaskRow[]) {
  const admins = await people(rows.filter((r) => r.source === 'ADMIN_ASSIGNED').map((r) => r.createdById));
  return rows.map((t) => {
    const admin = t.source === 'ADMIN_ASSIGNED' ? personOf(admins, t.createdById) : null;
    return {
      id: t.id,
      batchId: t.batchId,
      officer: officerRef(t.officer),
      source: t.source,
      title: t.title,
      priority: t.priority,
      category: t.category,
      startAt: t.startAt,
      endAt: t.endAt,
      status: t.status,
      isLate: t.isLate,
      startedAt: t.startedAt,
      completedAt: t.completedAt,
      cancelledAt: t.cancelledAt,
      reviewStatus: t.completion?.reviewStatus ?? null,
      attachmentCount: t.attachmentKeys.length,
      createdBy:
        t.source === 'OFFICER_CREATED'
          ? { id: t.officer.id, name: fullName(t.officer), kind: 'OFFICER' as const }
          : admin
            ? { ...admin, kind: 'ADMIN' as const }
            : null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
    };
  });
}

/** Stored files by key, in the order of `keys` (TaskFile). */
export async function taskFiles(keys: string[]) {
  if (!keys.length) return [];
  const rows = await prisma.storedFile.findMany({
    where: { key: { in: keys } },
    select: { key: true, originalName: true, mimeType: true, sizeBytes: true },
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return keys
    .map((k) => byKey.get(k))
    .filter((f): f is NonNullable<typeof f> => !!f)
    .map((f) => ({ fileKey: f.key, fileName: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes }));
}

export type StoredPhoto = { fileKey: string; latitude: number; longitude: number; accuracyM: number; capturedAt: string };
export const photosOf = (json: Prisma.JsonValue) => (Array.isArray(json) ? (json as unknown as StoredPhoto[]) : []);

/**
 * Event actors: ADMIN = the admin user's id, OFFICER = the officer profile id, SYSTEM = none. `adminName` replaces
 * admin names (the Officer app shows "SCT Admin").
 */
export async function eventActors(events: { actorKind: TaskActorKind; actorId: string | null }[], adminName?: string) {
  const [admins, officers] = await Promise.all([
    adminName ? Promise.resolve(new Map()) : people(events.filter((e) => e.actorKind === 'ADMIN').map((e) => e.actorId)),
    officerNames(events.filter((e) => e.actorKind === 'OFFICER' && e.actorId).map((e) => e.actorId!)),
  ]);
  return (e: { actorKind: TaskActorKind; actorId: string | null }) => {
    if (e.actorKind === 'SYSTEM') return { name: 'System', kind: e.actorKind };
    if (e.actorKind === 'ADMIN') return { name: adminName ?? personOf(admins, e.actorId)?.name ?? 'SCT Admin', kind: e.actorKind };
    return { name: (e.actorId && officers.get(e.actorId)) || 'Officer', kind: e.actorKind };
  };
}

/** AdminOfficerTaskDetail. */
export async function adminDetail(id: string) {
  const t = await prisma.officerTask.findUnique({
    where: { id },
    include: { ...taskInclude, completion: true, events: { orderBy: [{ at: 'asc' }, { id: 'asc' }] } },
  });
  if (!t) throw new NotFoundError('Task');
  const c = t.completion;
  const [[row], attachments, documents, actorOf, reviewers, batchSize] = await Promise.all([
    toAdminTasks([t]),
    taskFiles(t.attachmentKeys),
    taskFiles(c?.documentKeys ?? []),
    eventActors(t.events),
    people([c?.reviewedById]),
    t.batchId ? prisma.officerTask.count({ where: { batchId: t.batchId } }) : Promise.resolve(1),
  ]);
  return {
    ...row!,
    description: t.description,
    attachments,
    history: t.events.map((e) => ({ id: e.id, event: e.event, status: e.status, by: actorOf(e), note: e.note, at: e.at })),
    completion: c
      ? {
          completionRemarks: c.completionRemarks,
          photos: photosOf(c.photos),
          documents,
          location:
            c.latitude !== null && c.longitude !== null
              ? { latitude: Number(c.latitude), longitude: Number(c.longitude), address: c.address }
              : null,
          completedAt: c.completedAt,
          isLate: c.isLate,
          review: { status: c.reviewStatus, remarks: c.reviewRemarks, by: personOf(reviewers, c.reviewedById), at: c.reviewedAt },
        }
      : null,
    cancelReason: t.cancelReason,
    lastRemindedAt: t.lastRemindedAt,
    batchSize,
  };
}

/** 404 with the contract's message when a task has no completion report. */
export const noReport = () => new AppError(404, 'NOT_FOUND', 'This task has no report yet.');
