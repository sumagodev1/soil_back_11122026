import jwt from 'jsonwebtoken';
import { ZoomError, ZOOM_TIMEZONE, type ZoomDriver, type ZoomMeetingInput, type ZoomMeetingRef } from './zoom.driver';

export interface ZoomS2SOptions {
  accountId: string;
  clientId: string;
  clientSecret: string;
  /** Meeting SDK app; both empty = no in-app join signature (joinSignature returns null). */
  sdkKey: string;
  sdkSecret: string;
  /** Default https://zoom.us (OAuth). */
  oauthBase?: string;
  /** Default https://api.zoom.us/v2. */
  apiBase?: string;
  /** Default the global fetch (tests inject a mock). */
  fetch?: typeof fetch;
  /** Per request; default 15 s. */
  timeoutMs?: number;
}

/** Zoom wants UTC without milliseconds: 2026-12-12T05:30:00Z. */
const zoomTime = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

/**
 * The real Zoom API (mode ZOOM): Server-to-Server OAuth (account credentials) for the REST API, and the Meeting
 * SDK key / secret for join signatures. The access token is cached until 60 s before it expires; a 401 from the
 * API clears it and the call is retried once. The host start_url is discarded. Secrets are never logged.
 */
export class ZoomS2SDriver implements ZoomDriver {
  readonly mode = 'ZOOM' as const;
  private token: { value: string; expiresAt: number } | null = null;
  private readonly oauthBase: string;
  private readonly apiBase: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly opts: ZoomS2SOptions) {
    this.oauthBase = (opts.oauthBase ?? 'https://zoom.us').replace(/\/$/, '');
    this.apiBase = (opts.apiBase ?? 'https://api.zoom.us/v2').replace(/\/$/, '');
    this.fetchFn = opts.fetch ?? ((...args) => fetch(...args));
    this.timeoutMs = opts.timeoutMs ?? 15_000;
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      return await this.fetchFn(url, { ...init, signal: ctrl.signal });
    } catch (err) {
      const aborted = (err as { name?: string })?.name === 'AbortError';
      throw new ZoomError(aborted ? 'Zoom did not answer in time' : 'Zoom could not be reached');
    } finally {
      clearTimeout(timer);
    }
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token.value;
    const basic = Buffer.from(`${this.opts.clientId}:${this.opts.clientSecret}`).toString('base64');
    const url = `${this.oauthBase}/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(this.opts.accountId)}`;
    const res = await this.send(url, { method: 'POST', headers: { Authorization: `Basic ${basic}` } });
    if (!res.ok) throw new ZoomError(`Zoom sign-in failed (${res.status})`, res.status);
    const body = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
    if (!body?.access_token) throw new ZoomError('Zoom sign-in returned no token');
    const ttl = Math.max(0, (body.expires_in ?? 3600) - 60) * 1000;
    this.token = { value: body.access_token, expiresAt: Date.now() + ttl };
    return body.access_token;
  }

  /** An API call with the cached token; a 401 clears the token and retries once. */
  private async call(method: string, path: string, body?: unknown, retried = false): Promise<Response> {
    const token = await this.accessToken();
    const res = await this.send(`${this.apiBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status === 401 && !retried) {
      this.token = null;
      return this.call(method, path, body, true);
    }
    return res;
  }

  private meetingBody(i: ZoomMeetingInput) {
    return {
      topic: i.topic,
      start_time: zoomTime(i.startAt),
      duration: i.durationMinutes,
      timezone: ZOOM_TIMEZONE,
      agenda: i.agenda ?? '',
    };
  }

  async createMeeting(input: ZoomMeetingInput): Promise<ZoomMeetingRef> {
    const res = await this.call('POST', '/users/me/meetings', {
      ...this.meetingBody(input),
      type: 2,
      settings: {
        join_before_host: true,
        waiting_room: false,
        approval_type: 2,
        mute_upon_entry: true,
        participant_video: false,
        meeting_authentication: false,
      },
    });
    if (!res.ok) throw new ZoomError(`Zoom refused to create the meeting (${res.status})`, res.status);
    // start_url (the host link) is read past and dropped here.
    const body = (await res.json().catch(() => null)) as { id?: number | string; password?: string; join_url?: string } | null;
    const meetingNumber = body?.id === undefined ? '' : String(body.id);
    if (!/^\d{9,12}$/.test(meetingNumber) || !body?.join_url) throw new ZoomError('Zoom returned an unexpected meeting');
    return { meetingNumber, passcode: body.password ?? '', joinUrl: body.join_url };
  }

  async updateMeeting(meetingNumber: string, input: ZoomMeetingInput) {
    const res = await this.call('PATCH', `/meetings/${encodeURIComponent(meetingNumber)}`, this.meetingBody(input));
    if (!res.ok) throw new ZoomError(`Zoom refused to update the meeting (${res.status})`, res.status);
  }

  async deleteMeeting(meetingNumber: string) {
    const res = await this.call('DELETE', `/meetings/${encodeURIComponent(meetingNumber)}`);
    if (res.status === 404) return; // already gone
    if (!res.ok) throw new ZoomError(`Zoom refused to delete the meeting (${res.status})`, res.status);
  }

  /** HS256 JWT for the Meeting SDK, participant role only (never role 1), valid for 2 hours; null without SDK keys. */
  joinSignature(meetingNumber: string) {
    if (!this.opts.sdkKey || !this.opts.sdkSecret) return null;
    try {
      const iat = Math.floor(Date.now() / 1000) - 30;
      const exp = iat + 2 * 3600;
      const payload = { appKey: this.opts.sdkKey, sdkKey: this.opts.sdkKey, mn: meetingNumber, role: 0, iat, exp, tokenExp: exp };
      return { sdkKey: this.opts.sdkKey, signature: jwt.sign(payload, this.opts.sdkSecret, { algorithm: 'HS256' }) };
    } catch {
      throw new ZoomError('Could not sign the Zoom join request');
    }
  }
}
