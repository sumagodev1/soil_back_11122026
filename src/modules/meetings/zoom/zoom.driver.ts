import type { ZoomMode } from '@prisma/client';

/**
 * The shared Zoom service (Development Plan Step 2.13). One driver per mode: the real Zoom API (ZOOM), the
 * simulated driver used while Zoom is not configured (SIMULATED) and the test driver (TEST). The host start
 * link and host key are dropped inside the driver: they are never stored, logged or returned.
 */
export interface ZoomMeetingInput {
  topic: string;
  agenda: string | null;
  startAt: Date;
  durationMinutes: number;
}

export interface ZoomMeetingRef {
  /** Digits only. */
  meetingNumber: string;
  passcode: string;
  /** Participant join link. */
  joinUrl: string;
}

export interface ZoomDriver {
  readonly mode: ZoomMode;
  createMeeting(input: ZoomMeetingInput): Promise<ZoomMeetingRef>;
  updateMeeting(meetingNumber: string, input: ZoomMeetingInput): Promise<void>;
  /** A meeting Zoom no longer knows (404) counts as deleted. */
  deleteMeeting(meetingNumber: string): Promise<void>;
  /**
   * Meeting SDK signature for a participant (role 0); null when the Meeting SDK app is not configured
   * (ZOOM_SDK_KEY / ZOOM_SDK_SECRET empty): the apps then open the meeting's join link instead.
   */
  joinSignature(meetingNumber: string): { sdkKey: string; signature: string } | null;
}

/** Every Zoom failure. Module-local: the meetings service maps it to 503 THIRD_PARTY_ERROR. */
export class ZoomError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ZoomError';
  }
}

/** Zoom meetings are always sent in India time. */
export const ZOOM_TIMEZONE = 'Asia/Kolkata';
