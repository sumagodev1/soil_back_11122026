import {
  articleProgressSchema,
  learningLangQuery,
  learningListQuery,
  markReadSchema,
  summaryNoteSchema,
  videoProgressSchema,
} from '../modules/distributor-app/learning.validator';
import type { RouteDoc } from './apiRoutes';

/**
 * Distributor App API docs: group "learning" (D9.1–D9.9). Spread into sctApiRoutes.ts; component schemas from
 * distributorLearningSchemas() are spread into openapi.ts components.
 */
const APP =
  'Distributor app: DISTRIBUTOR role, live distributor profile (not suspended / deactivated, login on) and an APPROVED profile (403 PROFILE_NOT_APPROVED otherwise).';
const ASSIGNED =
  'Only the LIVE version of distributor learning content whose audience includes you (All, role, areas or selected distributors; the same rule as the admin progress view, so you also get content published before you joined). Order = admin sequence.';
const LANG = 'Title language: ?lang=en|mr|hi, else the first Accept-Language tag (en / mr / hi), else English; English fallback per text.';
const ITEM_ERRORS =
  'Unknown id, another kind, never published or not assigned to you: 404 NOT_FOUND. Published (to you) but archived now: 410 CONTENT_UNAVAILABLE "This content is no longer available.".';
const COUNTED =
  'Progress is shared with the admin progress view / CSV. After a republish that reassigns the content (requireRedo), earlier progress no longer counts: the item is pending again. Completed / Read is final.';
const FILES = 'File URLs are signed download links valid for 5 minutes: call again when one expires.';
const LIST = 'status=PENDING (not completed) | COMPLETED; omitted = both. page / limit (default 20, max 100).';
const IDEM = 'Header Idempotency-Key (optional, ≤ 64 characters).';

export const distributorLearningApiRoutes: RouteDoc[] = [
  {
    method: 'get',
    path: '/distributor/learning/summary',
    tag: 'Distributor App',
    summary: 'Learning tab counts (D9.1)',
    description: `${APP} ${ASSIGNED} ${COUNTED} pending = assigned − completed (videos: not COMPLETED; articles: not READ). overdueCount = pending videos + articles whose due date (IST) has passed.`,
    auth: 'bearer',
    response: 'DistLearningSummary',
    operationId: 'distributorLearningSummary',
  },
  {
    method: 'get',
    path: '/distributor/learning/videos',
    tag: 'Distributor App',
    summary: 'Assigned videos with my status (D9.2)',
    description: `${APP} ${ASSIGNED} ${LANG} ${LIST} status NOT_STARTED / IN_PROGRESS / SUMMARY_NOTE_PENDING / COMPLETED (PENDING tab = the first three); watchedPercent = unique genuinely watched share (1 decimal); isOverdue = due date passed and not COMPLETED. ${FILES}`,
    auth: 'bearer',
    query: learningListQuery,
    response: 'DistLearningVideo[]',
    operationId: 'distributorLearningVideos',
  },
  {
    method: 'get',
    path: '/distributor/learning/videos/{id}',
    tag: 'Distributor App',
    summary: 'Video player details and resume state (D9.3)',
    description: `${APP} ${LANG} Start at lastPositionSec ("Resuming from mm:ss"; 0 when the last position was at the end). Until COMPLETED the player blocks forward seek beyond furthestWatchedSec and any speed above 1x. completionPercent = Settings → eduDistributor.completionPercent (95 provisional). sessionId: a fresh player session id to send with D9.4. summaryNote / noteSubmittedAt once COMPLETED. Viewing creates no progress. ${FILES} ${ITEM_ERRORS}`,
    auth: 'bearer',
    query: learningLangQuery,
    response: 'DistLearningVideoDetail',
    operationId: 'distributorLearningVideo',
  },
  {
    method: 'post',
    path: '/distributor/learning/videos/{id}/progress',
    tag: 'Distributor App',
    summary: 'Save video progress (every 10 s and on pause / close) (D9.4)',
    description: `${APP} Idempotent by construction (no Idempotency-Key needed): watchedSegments are merged into the played ranges (1 s tolerance), sessions count once per sessionId and the highest values are kept, so a re-sent call changes nothing. Numbers are seconds (rounded to whole seconds); positionSec, furthestWatchedSec and segment toSec may exceed the duration by at most 2 s (422 VALIDATION_ERROR otherwise; toSec before fromSec → 422). furthestWatchedSec never goes back and never beyond the end of a played segment; lastPositionSec = the latest position. Unique watched seconds ≥ completionPercent of the duration → SUMMARY_NOTE_PENDING ("Video Watching Completed!" → D38). A COMPLETED video still records re-watching. ${COUNTED} ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: videoProgressSchema,
    response: 'DistLearningVideoProgress',
    example: { sessionId: 'vs_9001', positionSec: 400, furthestWatchedSec: 400, watchedSegments: [{ fromSec: 390, toSec: 400 }] },
    operationId: 'distributorLearningVideoProgress',
  },
  {
    method: 'post',
    path: '/distributor/learning/videos/{id}/summary-note',
    tag: 'Distributor App',
    summary: 'Submit the compulsory summary note (D9.5)',
    description: `${APP} ${IDEM} note: 50–1000 characters after trimming (422 VALIDATION_ERROR "Summary note must be 50–1000 characters."). Only while SUMMARY_NOTE_PENDING: otherwise 409 CONFLICT "Please watch the video before writing the summary note.". The note is saved with the server time and is not editable: the same note again answers 200 with the first noteSubmittedAt; the same Idempotency-Key with another note → 409 DUPLICATE_SUBMISSION; another note → 409 CONFLICT "The summary note was already submitted and cannot be changed.". ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: summaryNoteSchema,
    response: 'DistLearningNoteResult',
    example: {
      note: 'Soil Charger should be given at 1 L per acre through drip within 30 days of planting. Mix with water only, not with chemical fertilizer.',
    },
    operationId: 'distributorLearningSummaryNote',
  },
  {
    method: 'get',
    path: '/distributor/learning/articles',
    tag: 'Distributor App',
    summary: 'Assigned articles with my status (D9.6)',
    description: `${APP} ${ASSIGNED} ${LANG} ${LIST} status NOT_OPENED / OPENED / READ (PENDING tab = NOT_OPENED + OPENED). readingTimeMin: the admin's reading minutes, else the minimum reading time in minutes (at least 1). ${FILES}`,
    auth: 'bearer',
    query: learningListQuery,
    response: 'DistLearningArticle[]',
    operationId: 'distributorLearningArticles',
  },
  {
    method: 'get',
    path: '/distributor/learning/articles/{id}',
    tag: 'Distributor App',
    summary: 'Article to read; marks it Opened (D9.7)',
    description: `${APP} ${LANG} bodyHtml: the text in your language when the article has it, else its own language, else English; escaped paragraphs (<p>, <br/>) with images as <img> (signed URLs). minReadingTimeSec: the per-article minimum, else the word count (content language) at Settings → eduDistributor.readingWpm (200 provisional). canMarkRead = maxScrollPercent 100 and timeSpentSec ≥ minReadingTimeSec (and not READ yet). Side effect: openedCount + 1, first opening time, status OPENED (Read stays Read). ${ITEM_ERRORS}`,
    auth: 'bearer',
    query: learningLangQuery,
    response: 'DistLearningArticleDetail',
    operationId: 'distributorLearningArticle',
  },
  {
    method: 'post',
    path: '/distributor/learning/articles/{id}/progress',
    tag: 'Distributor App',
    summary: 'Save article reading progress (D9.8)',
    description: `${APP} Idempotent: the highest maxScrollPercent (0–100) and timeSpentSec (total foreground reading time) are kept. timeSpentSec counts at most the server time since your first opening + 60 s (genuine reading). Opens the article (OPENED) when it was not opened yet. A Read article still records progress. 422 when out of range. ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: articleProgressSchema,
    response: 'DistLearningArticleProgress',
    example: { maxScrollPercent: 100, timeSpentSec: 250 },
    operationId: 'distributorLearningArticleProgress',
  },
  {
    method: 'post',
    path: '/distributor/learning/articles/{id}/mark-read',
    tag: 'Distributor App',
    summary: 'Mark an article as Read (D9.9)',
    description: `${APP} ${IDEM} Body: none, or { maxScrollPercent, timeSpentSec } as a last progress update (kept even when the call fails). Needs saved maxScrollPercent 100 and timeSpentSec ≥ minReadingTimeSec, otherwise 422 VALIDATION_ERROR "Please read the complete article to mark it as Read." (fields body.maxScrollPercent / body.timeSpentSec "Minimum reading time not reached: N s left."). Read is final (server time): a repeat answers 200 with the first readAt; the same Idempotency-Key with a different body → 409 DUPLICATE_SUBMISSION. ${ITEM_ERRORS}`,
    auth: 'bearer',
    body: markReadSchema,
    response: 'DistLearningArticleRead',
    example: { maxScrollPercent: 100, timeSpentSec: 250 },
    operationId: 'distributorLearningMarkRead',
  },
];

export function distributorLearningSchemas(): Record<string, Record<string, unknown>> {
  const str = { type: 'string' };
  const nstr = { type: ['string', 'null'] };
  const uuid = { type: 'string', format: 'uuid' };
  const int = { type: 'integer' };
  const num = { type: 'number' };
  const bool = { type: 'boolean' };
  const ndate = { type: ['string', 'null'], format: 'date' };
  const dt = { type: 'string', format: 'date-time' };
  const ndt = { type: ['string', 'null'], format: 'date-time' };
  const nurl = { type: ['string', 'null'], format: 'uri' };
  const en = (...values: string[]) => ({ type: 'string', enum: values });
  const obj = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: 'object', properties, required });
  const videoStatus = en('NOT_STARTED', 'IN_PROGRESS', 'SUMMARY_NOTE_PENDING', 'COMPLETED');
  const articleStatus = en('NOT_OPENED', 'OPENED', 'READ');
  const lang = en('en', 'mr', 'hi');

  return {
    DistLearningSummary: obj({
      pendingVideos: int,
      completedVideos: int,
      pendingArticles: int,
      completedArticles: int,
      overdueCount: int,
      totalVideos: int,
      totalArticles: int,
    }),
    DistLearningVideo: obj({
      videoId: uuid,
      title: str,
      language: lang,
      thumbnailUrl: nurl,
      durationSec: int,
      watchedPercent: num,
      status: videoStatus,
      dueDate: ndate,
      isOverdue: bool,
      completedAt: ndt,
    }),
    DistLearningVideoDetail: obj({
      videoId: uuid,
      title: str,
      description: nstr,
      language: lang,
      thumbnailUrl: nurl,
      streamUrl: nurl,
      durationSec: int,
      lastPositionSec: int,
      furthestWatchedSec: int,
      watchedPercent: num,
      status: videoStatus,
      completionPercent: int,
      sessionId: str,
      dueDate: ndate,
      isOverdue: bool,
      summaryNote: nstr,
      noteSubmittedAt: ndt,
    }),
    DistLearningVideoProgress: obj({ watchedPercent: num, lastPositionSec: int, furthestWatchedSec: int, status: videoStatus }),
    DistLearningNoteResult: obj({ videoId: uuid, status: en('COMPLETED'), noteSubmittedAt: dt }),
    DistLearningArticle: obj({
      articleId: uuid,
      title: str,
      language: lang,
      thumbnailUrl: nurl,
      readingTimeMin: int,
      status: articleStatus,
      dueDate: ndate,
      isOverdue: bool,
      readAt: ndt,
    }),
    DistLearningArticleDetail: obj({
      articleId: uuid,
      title: str,
      language: lang,
      thumbnailUrl: nurl,
      bodyHtml: str,
      readingTimeMin: int,
      minReadingTimeSec: int,
      timeSpentSec: int,
      maxScrollPercent: int,
      status: articleStatus,
      canMarkRead: bool,
      readAt: ndt,
      dueDate: ndate,
      isOverdue: bool,
    }),
    DistLearningArticleProgress: obj({
      maxScrollPercent: int,
      timeSpentSec: int,
      minReadingTimeSec: int,
      canMarkRead: bool,
      status: articleStatus,
    }),
    DistLearningArticleRead: obj({ articleId: uuid, status: en('READ'), readAt: dt }),
  };
}
