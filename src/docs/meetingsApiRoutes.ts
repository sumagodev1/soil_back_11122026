import {
  appQuery,
  audiencePreviewSchema,
  cancelMeetingSchema,
  candidatesQuery,
  createMeetingSchema,
  distributorAppMeetingsQuery,
  farmerAppMeetingsQuery,
  farmerMeetingsQuery,
  meetingsQuery,
  participationExportQuery,
  participationQuery,
  updateMeetingSchema,
} from '../modules/meetings/meetings.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Step 16: Meetings (Zoom) for farmers and distributors — Admin Panel §10.1 (DA27–DA28), the farmer record's
 * Meetings tab, Farmer App F8.1–F8.3 and Distributor App D13.1–D13.3.
 */
const FARMER_APP =
  'Farmer app (role FARMER, no permission key): the caller must be linked to a live farmer profile that is ACTIVE with login on (403 otherwise). Only meetings the farmer is in the audience of (404 otherwise).';
const DIST_APP =
  'Distributor app: the user must hold the DISTRIBUTOR role and be linked to a live distributor profile (account not suspended / deactivated, login on), otherwise 403. Profile approval is not required. Only meetings the distributor is in the audience of (404 otherwise).';
const OWN = 'OWN scope: only meetings you created (403 / filtered otherwise).';
const TIMES = 'All dates and times are IST. The Zoom host start link is never stored or returned.';
const RULES =
  'Rules: title 5–100; agenda FARMER ≤ 500 / DISTRIBUTOR ≤ 1000; date today or later and date + startTime later than now (422 body.date / body.startTime); durationMinutes FARMER one of config.farmer.durations, DISTRIBUTOR 5 … Settings → zoom.maxDurationMinutes; hostName FARMER optional ≤ 60, DISTRIBUTOR required 2–100. ' +
  'Audience: FARMER — ALL, FILTERED (locationIds AND cropIds; tierIds must be empty: 422 body.audience.tierIds), SELECTED; DISTRIBUTOR — ALL, FILTERED (tierIds AND locationIds; cropIds must be empty: 422 body.audience.cropIds), SELECTED. FILTERED needs at least one filter. ONE_TO_ONE: SELECTED with exactly one live ACTIVE profile with an app login (422 body.audience / body.audience.profileIds). A group matching nobody: 422 body.audience. ' +
  'More than Settings → zoom.maxParticipants including the host: 409 OVER_CAPACITY (details audienceCount, maxParticipants) unless confirmOverCapacity. Another SCHEDULED meeting of either app overlapping the time (unless zoom.allowOverlap): 409 MEETING_OVERLAP. Zoom failure: 503 THIRD_PARTY_ERROR, nothing saved.';
const STALE =
  'expectedUpdatedAt (the meeting updatedAt): 409 "This meeting was changed by someone else. Reload it and try again." when it changed since.';
const CHANGE =
  'Only before the start: 409 "This meeting has been cancelled." / "This meeting has already started and can no longer be changed." Scope is checked on meetings:edit AND meetings:view.';
const JOIN_ERRORS =
  'Cancelled: 409 MEETING_CANCELLED (details [{ field: "cancellationReason", message }] when a reason exists). Before the join window: 409. After the end: 409 "This meeting has ended." Inside the window a join attempt is recorded (kept even when Zoom then fails: 503 THIRD_PARTY_ERROR "Could not connect to Zoom. Please try again."). Returns joinMethod SDK with the Meeting SDK signature (participant role), or joinMethod LINK with sdkKey / signature null when the server has no Meeting SDK keys: the app then opens joinUrl (Zoom app or browser).';

export const meetingsApiRoutes: RouteDoc[] = [
  // ── Admin Panel ───────────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/meetings/config',
    tag: 'Meetings',
    summary: 'Zoom mode, plan limits and per-app form rules',
    description:
      'Needs meetings:list or meetings:create (the schedule form opens from the farmer record with meetings:create only). zoom.mode: ZOOM (all five ZOOM_* variables set), SIMULATED (any missing: meetings are saved but join links never open a real meeting; missing lists the variables) or TEST. Limits from Settings → Zoom plan and Meetings.',
    auth: 'bearer',
    permissions: ['meetings:list'],
    response: 'MeetingsConfig',
  },
  {
    method: 'get',
    path: '/meetings/audience-options',
    tag: 'Meetings',
    summary: 'Crops (farmers) or roles (distributors) for the audience filters',
    description: 'FARMER: active crops by name (tiers []). DISTRIBUTOR: active roles (tiers) by sort order (crops []).',
    auth: 'bearer',
    permissions: ['meetings:create'],
    query: appQuery,
    response: 'MeetingAudienceOptions',
  },
  {
    method: 'get',
    path: '/meetings/candidates',
    tag: 'Meetings',
    summary: 'Farmers / distributors who can be invited (One-to-One, Selected)',
    description:
      'Live ACTIVE profiles with an app login (linked active user, login on), sorted by name. search: name, mobile, code. limit ≤ 50 (default 20). Not ownership-scoped.',
    auth: 'bearer',
    permissions: ['meetings:create'],
    query: candidatesQuery,
    response: 'MeetingCandidate[]',
  },
  {
    method: 'post',
    path: '/meetings/audience-preview',
    tag: 'Meetings',
    summary: 'Audience size and capacity check',
    description:
      'matched = live ACTIVE profiles (the snapshot size), reachable = those with an app login, overCapacity = matched + 1 (host) > maxParticipants. Same audience rules as scheduling a group (422), without the "matches nobody" error.',
    auth: 'bearer',
    permissions: ['meetings:create'],
    body: audiencePreviewSchema,
    response: 'MeetingAudiencePreview',
    example: {
      app: 'FARMER',
      audience: { mode: 'FILTERED', locationIds: ['00000000-0000-4000-8000-000000000001'], tierIds: [], cropIds: [] },
    },
  },
  {
    method: 'get',
    path: '/meetings',
    tag: 'Meetings',
    summary: 'Meetings of one app',
    description: `${OWN} app is required. period UPCOMING (not cancelled, not ended; start ascending), PAST (ended or cancelled; start descending), ALL (default; start descending); same start: newest created first. status: comma list of SCHEDULED, LIVE, COMPLETED, CANCELLED (worked out from the time). type, from / to (IST start date), search (title, host, one-to-one participant name / code). ${TIMES}`,
    auth: 'bearer',
    permissions: ['meetings:list'],
    query: meetingsQuery,
    response: 'Meeting[]',
    operationId: 'adminMeetingsList',
  },
  {
    method: 'post',
    path: '/meetings',
    tag: 'Meetings',
    summary: 'Schedule a meeting (Zoom)',
    description: `${RULES} Creates the Zoom meeting, snapshots the audience, plans the day-of and before-start reminders and notifies the audience (MEETING_SCHEDULED_<APP>). ${TIMES}`,
    auth: 'bearer',
    permissions: ['meetings:create'],
    body: createMeetingSchema,
    status: 201,
    response: 'MeetingDetail',
    example: {
      app: 'FARMER',
      type: 'GROUP',
      title: 'Sugarcane nutrition webinar',
      agenda: 'Fertiliser schedule for the coming month',
      date: '2026-12-20',
      startTime: '11:00',
      durationMinutes: 40,
      hostName: 'Dr. Patil',
      audience: { mode: 'ALL' },
    },
  },
  {
    method: 'get',
    path: '/meetings/{id}',
    tag: 'Meetings',
    summary: 'Meeting details (join data, audience, reminders)',
    description: `${OWN} Includes the passcode and participant join link (never the host link), the stored audience with names (audienceRefs) and both reminders. canChange = scheduled and not started yet.`,
    auth: 'bearer',
    permissions: ['meetings:view'],
    response: 'MeetingDetail',
    operationId: 'adminMeetingGet',
  },
  {
    method: 'put',
    path: '/meetings/{id}',
    tag: 'Meetings',
    summary: 'Edit / reschedule a meeting',
    description: `${OWN} ${CHANGE} ${STALE} App and type cannot change (extra keys → 422). ${RULES} Zoom is updated when title, agenda, start or duration changed; the audience is resolved again (join attempts are kept); reminders are planned again when the start moved. Kept targets get MEETING_RESCHEDULED_<APP> when title, date, time, duration or host changed; new targets MEETING_SCHEDULED_<APP>; removed ones nothing.`,
    auth: 'bearer',
    permissions: ['meetings:edit'],
    body: updateMeetingSchema,
    response: 'MeetingDetail',
  },
  {
    method: 'post',
    path: '/meetings/{id}/cancel',
    tag: 'Meetings',
    summary: 'Cancel a meeting',
    description: `${OWN} ${CHANGE} ${STALE} reason: DISTRIBUTOR required 3–500 (422 body.reason), FARMER optional ≤ 500. Deletes the Zoom meeting (503 when Zoom fails; nothing changes), skips pending reminders and notifies the audience (MEETING_CANCELLED_<APP>).`,
    auth: 'bearer',
    permissions: ['meetings:edit'],
    body: cancelMeetingSchema,
    response: 'MeetingDetail',
  },
  {
    method: 'get',
    path: '/meetings/{id}/link',
    tag: 'Meetings',
    summary: 'Copy Meeting Link (one-to-one)',
    description: `${OWN} ONE_TO_ONE only (409 otherwise); 409 when cancelled or ended. shareText: title, IST date and time with duration, join link, meeting ID and passcode. Audited (MEETING_LINK_COPIED).`,
    auth: 'bearer',
    permissions: ['meetings:view'],
    response: 'MeetingLink',
  },
  {
    method: 'get',
    path: '/meetings/{id}/participation',
    tag: 'Meetings',
    summary: 'Participation (DA28): targeted profiles and their join attempts',
    description: `${OWN} The current audience snapshot (deleted profiles included) with attempts, first and latest join. status JOINED / NOT_JOINED, search (name, mobile, code). Joined first (latest join descending), then by name. A join attempt only records that the person tapped Join; it does not confirm attendance.`,
    auth: 'bearer',
    permissions: ['meetings:view'],
    query: participationQuery,
    response: 'ParticipationRow[]',
  },
  {
    method: 'get',
    path: '/meetings/{id}/participation/export',
    tag: 'Meetings',
    summary: 'Participation CSV',
    description:
      'Same filters, ≤ 10 000 rows, UTF-8 with BOM, file meeting-participation-YYYYMMDD-<first 8 of id>.csv (IST start date). Columns: Code, Name, Mobile, Village (farmers) / Role (distributors), Area, Status, First join, Latest join (IST dd/mm/yyyy HH:mm), Join attempts. OWN scope checked on meetings:export AND meetings:view. Audited.',
    auth: 'bearer',
    permissions: ['meetings:export'],
    query: participationExportQuery,
    response: 'csv',
  },
  {
    method: 'get',
    path: '/farmers/{id}/meetings',
    tag: 'Farmers',
    summary: 'Meetings tab: meetings that targeted the farmer',
    description:
      'Needs farmers:view (OWN: farmers you created, 403 otherwise) and meetings:list (OWN: only meetings you created). Group and one-to-one (type filters), newest first, each with the farmer’s own join attempts.',
    auth: 'bearer',
    permissions: ['farmers:view', 'meetings:list'],
    query: farmerMeetingsQuery,
    response: 'FarmerMeeting[]',
  },

  // ── Farmer app (F8) ───────────────────────────────────────────────────────
  {
    method: 'get',
    path: '/farmer/meetings',
    tag: 'Farmer App',
    summary: 'My meetings: Upcoming or Past',
    description: `${FARMER_APP} tab is required. UPCOMING: not cancelled and not ended, start ascending. PAST: ended or cancelled and started within Settings → meetingsFarmer.pastListDays days, start descending. status UPCOMING / TODAY / LIVE / COMPLETED / CANCELLED; canJoin from start − meetingsFarmer.joinWindowMinutes until the end. limit ≤ 50.`,
    auth: 'bearer',
    query: farmerAppMeetingsQuery,
    response: 'FarmerAppMeeting[]',
    operationId: 'farmerMeetingsList',
  },
  {
    method: 'get',
    path: '/farmer/meetings/{id}',
    tag: 'Farmer App',
    summary: 'Meeting details',
    description: `${FARMER_APP} Adds agenda, the meeting ID ("845 1234 5678"), passcode and the cancellation reason. No join link.`,
    auth: 'bearer',
    response: 'FarmerAppMeetingDetail',
    operationId: 'farmerMeetingGet',
  },
  {
    method: 'post',
    path: '/farmer/meetings/{id}/join',
    tag: 'Farmer App',
    summary: 'Join a meeting',
    description: `${FARMER_APP} ${JOIN_ERRORS} Before the window: "Join opens at h:mm am IST". displayName = the farmer's full name.`,
    auth: 'bearer',
    response: 'MeetingJoin',
    operationId: 'farmerMeetingJoin',
  },

  // ── Distributor app (D13.1–D13.3) ─────────────────────────────────────────
  {
    method: 'get',
    path: '/distributor/meetings',
    tag: 'Distributor App',
    summary: 'My meetings: Upcoming or Past',
    description: `${DIST_APP} tab UPCOMING (default; not cancelled, not ended, start ascending) or PAST (ended or cancelled, start descending, no day limit). status SCHEDULED / LIVE / COMPLETED / CANCELLED; canJoin from start − meetingsDistributor.joinWindowMinutes until the end. limit ≤ 50.`,
    auth: 'bearer',
    query: distributorAppMeetingsQuery,
    response: 'DistributorAppMeeting[]',
    operationId: 'distributorMeetingsList',
  },
  {
    method: 'get',
    path: '/distributor/meetings/{id}',
    tag: 'Distributor App',
    summary: 'Meeting details',
    description: `${DIST_APP} Adds agenda and the cancellation reason. No meeting ID, passcode or link (D13.2).`,
    auth: 'bearer',
    response: 'DistributorAppMeetingDetail',
    operationId: 'distributorMeetingGet',
  },
  {
    method: 'post',
    path: '/distributor/meetings/{id}/join',
    tag: 'Distributor App',
    summary: 'Join a meeting',
    description: `${DIST_APP} ${JOIN_ERRORS} Before the window: "You can join N minutes before the start time.". displayName = "<owner name> – <business name>".`,
    auth: 'bearer',
    response: 'MeetingJoin',
    operationId: 'distributorMeetingJoin',
  },
];
