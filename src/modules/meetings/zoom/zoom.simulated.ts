import { randomInt } from 'node:crypto';
import { logger } from '../../../utils/logger';
import type { ZoomDriver, ZoomMeetingRef } from './zoom.driver';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** '9' + 10 random digits, a 6-character passcode and a join link on `.invalid` (it can never open a real meeting). */
export function simulatedMeeting(): ZoomMeetingRef {
  let meetingNumber = '9';
  for (let i = 0; i < 10; i++) meetingNumber += String(randomInt(10));
  let passcode = '';
  for (let i = 0; i < 6; i++) passcode += ALNUM[randomInt(ALNUM.length)];
  return { meetingNumber, passcode, joinUrl: `https://simulated-zoom.invalid/j/${meetingNumber}?pwd=${passcode}` };
}

export function simulatedSignature(meetingNumber: string) {
  const payload = Buffer.from(JSON.stringify({ mn: meetingNumber, iat: Math.floor(Date.now() / 1000) })).toString('base64url');
  return { sdkKey: 'SIMULATED', signature: `SIMULATED.${payload}` };
}

let warned = false;
const warnOnce = () => {
  if (warned) return;
  warned = true;
  logger.warn('Zoom is not configured – meetings are simulated');
};

/** Used while any ZOOM_* variable is empty (outside tests): meetings are saved, but nothing is created in Zoom. */
export const simulatedZoom: ZoomDriver = {
  mode: 'SIMULATED',
  async createMeeting() {
    warnOnce();
    return simulatedMeeting();
  },
  async updateMeeting() {
    warnOnce();
  },
  async deleteMeeting() {
    warnOnce();
  },
  joinSignature(meetingNumber) {
    warnOnce();
    return simulatedSignature(meetingNumber);
  },
};
