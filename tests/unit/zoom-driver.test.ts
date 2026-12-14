import jwt from 'jsonwebtoken';
import { describe, expect, it } from 'vitest';
import { driverFor, testZoom, zoomConfig, ZoomError } from '../../src/modules/meetings/zoom';
import { simulatedZoom } from '../../src/modules/meetings/zoom/zoom.simulated';
import { ZoomS2SDriver } from '../../src/modules/meetings/zoom/zoom.s2s';

/** Step 16: the shared Zoom service (Server-to-Server OAuth driver with a mocked fetch, simulated and test drivers). */

type Call = { url: string; init: RequestInit };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function mockFetch(handler: (c: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (url: string | URL | Request, init: RequestInit = {}) => {
    const c = { url: String(url), init };
    calls.push(c);
    return handler(c, calls.length);
  }) as typeof fetch;
  return { fn, calls };
}

const opts = {
  accountId: 'acc-1',
  clientId: 'client-1',
  clientSecret: 'secret-1',
  sdkKey: 'sdk-key',
  sdkSecret: 'sdk-secret-0123456789',
  oauthBase: 'https://oauth.test',
  apiBase: 'https://api.test/v2',
};
const input = { topic: 'Webinar', agenda: 'Agenda', startAt: new Date('2026-12-20T05:30:00.000Z'), durationMinutes: 40 };
const created = {
  id: 84512345678,
  password: 'Ab12cd',
  join_url: 'https://zoom.us/j/84512345678?pwd=x',
  start_url: 'https://zoom.us/s/HOST-SECRET',
};

describe('Zoom Server-to-Server driver', () => {
  it('gets a token once (cached), creates a meeting in IST and drops the host start_url', async () => {
    const m = mockFetch((c) =>
      c.url.startsWith('https://oauth.test') ? json(200, { access_token: 'tok-1', expires_in: 3600 }) : json(201, created),
    );
    const d = new ZoomS2SDriver({ ...opts, fetch: m.fn });
    const ref = await d.createMeeting(input);
    expect(ref).toEqual({ meetingNumber: '84512345678', passcode: 'Ab12cd', joinUrl: created.join_url });
    expect(JSON.stringify(ref)).not.toContain('HOST-SECRET');
    await d.createMeeting(input);
    expect(m.calls.filter((c) => c.url.startsWith('https://oauth.test'))).toHaveLength(1);
    const token = m.calls[0]!;
    expect(token.url).toBe('https://oauth.test/oauth/token?grant_type=account_credentials&account_id=acc-1');
    expect((token.init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`,
    );
    const create = m.calls[1]!;
    expect(create.url).toBe('https://api.test/v2/users/me/meetings');
    expect((create.init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1');
    expect(JSON.parse(String(create.init.body))).toEqual({
      topic: 'Webinar',
      start_time: '2026-12-20T05:30:00Z',
      duration: 40,
      timezone: 'Asia/Kolkata',
      agenda: 'Agenda',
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
  });

  it('a 401 clears the token and retries once; update / delete; 404 on delete is success', async () => {
    let tokens = 0;
    const m = mockFetch((c) => {
      if (c.url.startsWith('https://oauth.test')) return json(200, { access_token: `tok-${++tokens}`, expires_in: 3600 });
      const auth = (c.init.headers as Record<string, string>).Authorization;
      if (auth === 'Bearer tok-1') return json(401, { message: 'expired' });
      if (c.init.method === 'PATCH') return new Response(null, { status: 204 });
      if (c.url.endsWith('/meetings/111')) return json(404, { message: 'gone' });
      return json(500, { message: 'boom' });
    });
    const d = new ZoomS2SDriver({ ...opts, fetch: m.fn });
    await d.updateMeeting('84512345678', input);
    expect(tokens).toBe(2);
    const patch = m.calls.filter((c) => c.init.method === 'PATCH');
    expect(patch).toHaveLength(2);
    expect(patch[1]!.url).toBe('https://api.test/v2/meetings/84512345678');
    await expect(d.deleteMeeting('111')).resolves.toBeUndefined();
    await expect(d.deleteMeeting('222')).rejects.toBeInstanceOf(ZoomError);
  });

  it('a second 401 fails; sign-in failure and timeouts are ZoomErrors', async () => {
    const always401 = mockFetch((c) =>
      c.url.startsWith('https://oauth.test') ? json(200, { access_token: 't', expires_in: 3600 }) : json(401, {}),
    );
    await expect(new ZoomS2SDriver({ ...opts, fetch: always401.fn }).createMeeting(input)).rejects.toBeInstanceOf(ZoomError);
    expect(always401.calls.filter((c) => !c.url.startsWith('https://oauth.test'))).toHaveLength(2);
    const badLogin = mockFetch(() => json(400, { reason: 'Invalid client' }));
    await expect(new ZoomS2SDriver({ ...opts, fetch: badLogin.fn }).createMeeting(input)).rejects.toThrow('Zoom sign-in failed (400)');
    const hang = mockFetch(
      (c) =>
        new Promise<Response>((_, reject) =>
          c.init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))),
        ),
    );
    await expect(new ZoomS2SDriver({ ...opts, fetch: hang.fn, timeoutMs: 20 }).createMeeting(input)).rejects.toThrow(
      'Zoom did not answer in time',
    );
  });

  it('join signature: HS256 JWT for the participant role, verifiable with the SDK secret, valid 2 hours', () => {
    const d = new ZoomS2SDriver({ ...opts, fetch: mockFetch(() => json(500, {})).fn });
    const sig = d.joinSignature('84512345678');
    expect(sig).not.toBeNull();
    const { sdkKey, signature } = sig!;
    expect(sdkKey).toBe('sdk-key');
    const p = jwt.verify(signature, opts.sdkSecret, { algorithms: ['HS256'] }) as Record<string, number | string>;
    expect(p).toMatchObject({ appKey: 'sdk-key', sdkKey: 'sdk-key', mn: '84512345678', role: 0 });
    expect(Number(p.exp) - Number(p.iat)).toBe(7200);
    expect(p.tokenExp).toBe(p.exp);
    expect(Math.abs(Number(p.iat) - (Math.floor(Date.now() / 1000) - 30))).toBeLessThanOrEqual(2);
    expect(() => jwt.verify(signature, 'wrong-secret')).toThrow();
  });

  it('join signature: null without Meeting SDK keys (the apps then open the join link)', () => {
    for (const sdk of [{ sdkKey: '', sdkSecret: '' }, { sdkKey: 'sdk-key', sdkSecret: '' }, { sdkKey: '', sdkSecret: 'x' }]) {
      const d = new ZoomS2SDriver({ ...opts, ...sdk, fetch: mockFetch(() => json(500, {})).fn });
      expect(d.joinSignature('84512345678')).toBeNull();
    }
  });
});

describe('Simulated and test drivers', () => {
  it('simulated meetings never open a real meeting', async () => {
    const ref = await simulatedZoom.createMeeting(input);
    expect(ref.meetingNumber).toMatch(/^9\d{10}$/);
    expect(ref.passcode).toMatch(/^[A-Za-z0-9]{6}$/);
    expect(ref.joinUrl).toBe(`https://simulated-zoom.invalid/j/${ref.meetingNumber}?pwd=${ref.passcode}`);
    const sig = simulatedZoom.joinSignature(ref.meetingNumber)!;
    expect(sig.sdkKey).toBe('SIMULATED');
    expect(JSON.parse(Buffer.from(sig.signature.replace('SIMULATED.', ''), 'base64url').toString())).toMatchObject({
      mn: ref.meetingNumber,
    });
  });

  it('tests use the TEST driver: recorded calls and injected failures', async () => {
    expect(zoomConfig().mode).toBe('TEST');
    expect(driverFor('TEST')).toBe(testZoom);
    expect(driverFor('SIMULATED')).toBe(simulatedZoom);
    testZoom.reset();
    testZoom.failNext('create');
    await expect(testZoom.createMeeting(input)).rejects.toBeInstanceOf(ZoomError);
    const ref = await testZoom.createMeeting(input);
    expect(testZoom.calls).toEqual([{ op: 'create', meetingNumber: ref.meetingNumber, input }]);
    testZoom.reset();
  });
});
