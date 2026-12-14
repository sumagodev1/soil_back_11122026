import {
  articleProgressSchema,
  langOnlyQuery,
  markReadSchema,
  videoProgressSchema,
  weatherQuery,
} from '../modules/farmer-app/education.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Farmer App API docs: group "education" (F3.1–F3.8, F4.1 dashboard, F4.2 weather).
 * Spread into sctApiRoutes.ts; component schemas from farmerHomeSchemas() are spread into openapi.ts components (after every
 * other group, so a key defined here may also replace an existing component when the contract says so).
 */
const FARMER_APP =
  'Farmer app (role FARMER, no permission key): the caller must be linked to a live farmer profile that is ACTIVE with login on (403 otherwise).';
const LANG =
  'Language: ?lang=mr|hi|en, else the first Accept-Language tag (mr / hi / en), else your app language, else English; English fallback per text.';
const MANDATORY =
  'Only the LIVE version of mandatory farmer videos / articles is shown (non-mandatory and draft items never appear); order = admin sequence, sequence = 1-based position. There is no sequential gating.';
const ITEM_ERRORS =
  'Unknown id, another kind, never published or not mandatory: 404 NOT_FOUND. Published earlier but archived / unpublished now: 410 CONTENT_UNAVAILABLE "This content is no longer available." (the app stops sending progress for it).';
const COUNTED =
  'Progress on versions older than the required version (a republish with requireRedo) does not count: the item is pending again. Completed / Read is final.';
const FILES = 'File URLs are signed download links valid for 5 minutes: call again when one expires.';

export const farmerHomeApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/farmer/education/summary',
    tag: 'Farmer App',
    summary: 'Mandatory education summary and pop-up flag (F3.1)',
    description: `${FARMER_APP} ${MANDATORY} ${COUNTED} pending = total − done; showPopup = anything pending (the app shows the pending-content pop-up and banner). Archived items drop out of the totals; newly published items are pending automatically.`,
    auth: 'bearer',
    response: 'FarmerEducationSummary',
    operationId: 'farmerEduSummary',
  },
  {
    method: 'get',
    path: '/farmer/education/videos',
    tag: 'Farmer App',
    summary: 'Mandatory videos with my status (F3.2)',
    description: `${FARMER_APP} ${MANDATORY} ${LANG} status NOT_STARTED / IN_PROGRESS / COMPLETED; watchedPercent = unique watched share (1 decimal). ${FILES} Not paged.`,
    auth: 'bearer',
    query: langOnlyQuery,
    response: 'FarmerEduVideo[]!',
    operationId: 'farmerEduListVideos',
  },
  {
    method: 'get',
    path: '/farmer/education/videos/{id}',
    tag: 'Farmer App',
    summary: 'Mandatory video player details and resume state (F3.3)',
    description: `${FARMER_APP} ${LANG} streamUrl: signed progressive MP4 (5 minutes; re-call when a seek / resume fails after expiry). lastPositionSec is 0 when the last position was at the end. watchedSegments = merged ranges genuinely played; skippedRanges = gaps up to the furthest point reached. allowForwardSeek is false (Settings → eduFarmer.disableForwardSeek) until the video is COMPLETED. Viewing creates no progress. ${ITEM_ERRORS}`,
    auth: 'bearer',
    query: langOnlyQuery,
    response: 'FarmerEduVideoDetail',
    operationId: 'farmerEduGetVideo',
  },
  {
    method: 'post',
    path: '/farmer/education/videos/{id}/progress',
    tag: 'Farmer App',
    summary: 'Send video playback progress (F3.4)',
    description: `${FARMER_APP} Idempotent by construction (no Idempotency-Key needed): played segments are merged (1 s tolerance), sessions count once per sessionId, events are deduplicated, so a re-sent batch (a retry) changes nothing. Learning is online only (SCT Q91): the app does not queue these calls offline, and every time is the server time. positionSec / segment toSec may exceed the duration by at most 2 s (422 VALIDATION_ERROR otherwise; toSec before fromSec → 422). Events: SEEK_FORWARD / SEEK_BACKWARD need fromSec and toSec. Event at (device time, optional, ISO date-time) is accepted for older builds but never used as a time: the server stores its own receive time. The server alone decides completion: unique watched ≥ Settings → eduFarmer.videoCompletionPercent of the duration AND the final min(10 s, 5 %) genuinely played (seeking to the end never counts). Completed is final (later calls still record re-watching). ${COUNTED} ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: videoProgressSchema,
    response: 'FarmerEduVideoProgress',
    example: {
      sessionId: 'a1b2c3',
      positionSec: 75,
      segments: [
        { fromSec: 0, toSec: 30 },
        { fromSec: 60, toSec: 75 },
      ],
      events: [{ type: 'SEEK_FORWARD', fromSec: 30, toSec: 60 }],
    },
    operationId: 'farmerEduVideoProgress',
  },
  {
    method: 'get',
    path: '/farmer/education/articles',
    tag: 'Farmer App',
    summary: 'Mandatory articles with my status (F3.5)',
    description: `${FARMER_APP} ${MANDATORY} ${LANG} status NOT_READ / OPENED / READ. readTimeMin: the admin's reading minutes, else words ÷ 200 (at least 1). ${FILES} Not paged.`,
    auth: 'bearer',
    query: langOnlyQuery,
    response: 'FarmerEduArticle[]!',
    operationId: 'farmerEduListArticles',
  },
  {
    method: 'get',
    path: '/farmer/education/articles/{id}',
    tag: 'Farmer App',
    summary: 'Mandatory article to read; marks it Opened (F3.6)',
    description: `${FARMER_APP} ${LANG} language = the language shown (English when the article has no text in yours); availableLanguages lists the languages with text. bodyHtml: escaped paragraphs (<p>, <br/>) with images as <img> (signed URLs). minReadingTimeSec: frozen when the version was published (0 = no minimum). Side effect: openedCount + 1, first opening time, status OPENED (Read stays Read). ${ITEM_ERRORS}`,
    auth: 'bearer',
    query: langOnlyQuery,
    response: 'FarmerEduArticleDetail',
    operationId: 'farmerEduGetArticle',
  },
  {
    method: 'post',
    path: '/farmer/education/articles/{id}/progress',
    tag: 'Farmer App',
    summary: 'Send article reading progress (F3.7)',
    description: `${FARMER_APP} Online only (SCT Q91: not queued offline). Idempotent: maxScrollPercent keeps the maximum; timeSpentSec is the cumulative time of one reader session (sessionId, optional; the maximum per session is kept, the article total is the sum of sessions). A Read article still records progress (status unchanged). 422 when out of range. ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: articleProgressSchema,
    response: 'FarmerEduArticleProgress',
    example: { maxScrollPercent: 60, timeSpentSec: 25, sessionId: 'r-1' },
    operationId: 'farmerEduArticleProgress',
  },
  {
    method: 'post',
    path: '/farmer/education/articles/{id}/mark-read',
    tag: 'Farmer App',
    summary: 'Mark an article as Read (F3.8)',
    description: `${FARMER_APP} Optional Idempotency-Key header (≤ 64). Needs maxScrollPercent 100 and timeSpentSec ≥ the minimum reading time, otherwise 422 VALIDATION_ERROR "Please read the complete article to mark it as Read.". Read is final: a repeat answers 200 with the first readAt; the same Idempotency-Key with a different body → 409 DUPLICATE_SUBMISSION. readAt is always the server time (online only, SCT Q91): readAtDevice is accepted from older builds (ISO date-time) and ignored. Marking any language version marks the article. ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: markReadSchema,
    response: 'FarmerEduArticleRead',
    example: { maxScrollPercent: 100, timeSpentSec: 95 },
    operationId: 'farmerEduMarkArticleRead',
  },
  {
    method: 'get',
    path: '/farmer/dashboard',
    tag: 'Farmer App',
    summary: 'Farmer app home: every dashboard block in one call (F4.1)',
    description: `${FARMER_APP} ${LANG} Blocks: farmer, education (same counts as F3.1), todayActivities (DUE_TODAY activities of ACTIVE plantations, max 20), nextActivity (first UPCOMING or null), activePlantations, scheduleCounts (same rows and counts as GET /farmer/schedule), nextMeeting, nextFarmVisit, weather (default location chain, cached), banners (live and within their dates; max 10; link params named as in the app: KNOWLEDGE_VIDEO → videoId, KNOWLEDGE_ARTICLE → articleId; NONE → link null), unreadNotifications. Each block loads on its own: a failed block becomes { error: true } (lists [], numbers null) and its key is listed in failedBlocks. ${FILES}`,
    auth: 'bearer',
    query: langOnlyQuery,
    response: 'FarmerDashboard',
    operationId: 'farmerAppDashboard',
  },
  {
    method: 'get',
    path: '/farmer/weather',
    tag: 'Farmer App',
    summary: 'Weather: current, 24 hours, 7 days (F4.2)',
    description: `${FARMER_APP} ${LANG} Location: lat + lng (CURRENT_LOCATION) → farmId of one of your farms with coordinates (FARM; another farmer's / deleted farm → 404 "Farm not found"; a farm without coordinates falls through) → your registration farm pin (FARM) → your registered village's coordinates (REGISTERED_VILLAGE); nothing → 422 field location. Send both lat and lng, and not together with farmId (422). Server cache per ≈1 km for Settings → weather.cacheMinutes; refresh=true refetches only when older than weather.refreshThresholdMinutes. When the provider fails, data up to 3 h old is served (with its updatedAt), otherwise 503 THIRD_PARTY_ERROR. provider SIMULATED = deterministic test data (no weather API key configured), not real weather. hourly: the next 24 whole hours (UTC times); daily: 7 days from tomorrow (IST dates). conditionCode: CLEAR, PARTLY_CLOUDY, CLOUDY, FOG, HAZE, DRIZZLE, RAIN, HEAVY_RAIN, THUNDERSTORM, SNOW, WINDY; condition = its label in your language.`,
    auth: 'bearer',
    query: weatherQuery,
    response: 'FarmerWeather',
    operationId: 'farmerAppWeather',
  },
];

export function farmerHomeSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const int = { type: 'integer' };
  const num = { type: 'number' };
  const bool = { type: 'boolean' };
  const date = { type: 'string', format: 'date' };
  const dt = { type: 'string', format: 'date-time' };
  const ndt = { type: ['string', 'null'], format: 'date-time' };
  const url = { type: 'string', format: 'uri' };
  const nurl = { type: ['string', 'null'], format: 'uri' };
  const en = (...values: string[]) => ({ type: 'string', enum: values });
  const arr = (items: Record<string, unknown>) => ({ type: 'array', items });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  /** Optional block: the object, null, or { error: true } when it failed. */
  const block = (o: Record<string, unknown>, nullable = true) => ({
    oneOf: [o, ...(nullable ? [{ type: 'null' }] : []), obj({ error: { type: 'boolean', const: true } })],
  });
  const range = obj({ fromSec: int, toSec: int });
  const videoStatus = en('NOT_STARTED', 'IN_PROGRESS', 'COMPLETED');
  const articleStatus = en('NOT_READ', 'OPENED', 'READ');
  const lang = en('mr', 'hi', 'en');
  const condition = en('CLEAR', 'PARTLY_CLOUDY', 'CLOUDY', 'FOG', 'HAZE', 'DRIZZLE', 'RAIN', 'HEAVY_RAIN', 'THUNDERSTORM', 'SNOW', 'WINDY');
  const source = en('CURRENT_LOCATION', 'FARM', 'REGISTERED_VILLAGE');
  const activityStatus = en('UPCOMING', 'DUE_TODAY', 'COMPLETED', 'MISSED');
  const activity = obj({ activityId: uuid, title: str, plantationId: uuid, plantationName: str, dueDate: date, status: activityStatus });

  return {
    FarmerEducationSummary: obj({
      totalVideos: int,
      completedVideos: int,
      pendingVideos: int,
      totalArticles: int,
      readArticles: int,
      pendingArticles: int,
      showPopup: bool,
    }),
    FarmerEduVideo: obj({
      id: uuid,
      sequence: int,
      title: str,
      thumbnailUrl: nurl,
      durationSec: int,
      status: videoStatus,
      watchedPercent: num,
    }),
    FarmerEduVideoDetail: obj({
      id: uuid,
      sequence: int,
      title: str,
      description: nstr,
      durationSec: int,
      thumbnailUrl: nurl,
      streamUrl: nurl,
      lastPositionSec: int,
      watchedSegments: arr(range),
      skippedRanges: arr(range),
      allowForwardSeek: bool,
      status: videoStatus,
      watchedPercent: num,
      completedAt: ndt,
    }),
    FarmerEduVideoProgress: obj({
      watchedPercent: num,
      status: videoStatus,
      skippedRanges: arr(range),
      lastPositionSec: int,
      completedAt: ndt,
    }),
    FarmerEduArticle: obj({ id: uuid, sequence: int, title: str, coverUrl: nurl, readTimeMin: int, status: articleStatus }),
    FarmerEduArticleDetail: obj({
      id: uuid,
      sequence: int,
      title: str,
      coverUrl: nurl,
      language: lang,
      availableLanguages: arr(lang),
      bodyHtml: str,
      readTimeMin: int,
      minReadingTimeSec: int,
      status: articleStatus,
      readAt: ndt,
      maxScrollPercent: int,
      timeSpentSec: int,
    }),
    FarmerEduArticleProgress: obj({ status: articleStatus, maxScrollPercent: int, timeSpentSec: int }),
    FarmerEduArticleRead: obj({ status: en('READ'), readAt: dt }),
    FarmerDashboard: obj({
      farmer: block(obj({ name: str, photoUrl: nurl, initial: str, village: str, language: { type: ['string', 'null'] } }), false),
      education: block(obj({ pendingVideos: int, pendingArticles: int, showPopup: bool }), false),
      todayActivities: arr(activity),
      nextActivity: block(activity),
      activePlantations: { type: ['integer', 'null'] },
      scheduleCounts: block(obj({ upcoming: int, dueToday: int, completed: int, missed: int }), false),
      nextMeeting: block(
        obj({
          meetingId: uuid,
          title: str,
          startAt: dt,
          status: en('UPCOMING', 'TODAY', 'LIVE', 'COMPLETED', 'CANCELLED'),
          canJoin: bool,
          joinOpensAt: ndt,
        }),
      ),
      nextFarmVisit: block(obj({ visitId: uuid, visitDate: date, distributorName: str, status: str })),
      weather: block(
        obj({
          locationLabel: str,
          coordinatesSource: source,
          updatedAt: dt,
          tempC: num,
          condition: str,
          conditionCode: condition,
          humidityPct: int,
          windKmh: int,
          rainChancePct: int,
        }),
      ),
      banners: arr(
        obj({
          id: uuid,
          imageUrl: url,
          link: { oneOf: [{ type: 'null' }, obj({ screen: str, params: { type: 'object', additionalProperties: true } })] },
        }),
      ),
      unreadNotifications: { type: ['integer', 'null'] },
      failedBlocks: arr(str),
    }),
    FarmerWeather: obj({
      locationLabel: str,
      coordinatesSource: source,
      latitude: num,
      longitude: num,
      updatedAt: dt,
      provider: en('SIMULATED', 'OPENWEATHER'),
      current: obj({
        tempC: num,
        feelsLikeC: num,
        condition: str,
        conditionCode: condition,
        humidityPct: int,
        windKmh: int,
        windDirection: en('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'),
        rainfallMm: num,
        rainChancePct: int,
      }),
      hourly: arr(obj({ time: dt, tempC: num, conditionCode: condition, rainChancePct: int })),
      daily: arr(obj({ date, minC: num, maxC: num, conditionCode: condition, rainChancePct: int })),
      alerts: arr(obj({ event: str, severity: nstr, startAt: dt, endAt: dt, description: str })),
    }),
  };
}
