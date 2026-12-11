import { simulatedMeeting, simulatedSignature } from './zoom.simulated';
import { ZoomError, type ZoomDriver, type ZoomMeetingInput } from './zoom.driver';

type Op = 'create' | 'update' | 'delete' | 'signature';

/** The driver of automated tests (NODE_ENV=test): simulated meetings, recorded calls and injectable failures. */
class TestZoom implements ZoomDriver {
  readonly mode = 'TEST' as const;
  calls: { op: Op; meetingNumber?: string; input?: ZoomMeetingInput }[] = [];
  private failures = new Map<Op, number>();

  /** The next `times` calls of `op` fail with a ZoomError. */
  failNext(op: Op, times = 1) {
    this.failures.set(op, (this.failures.get(op) ?? 0) + times);
  }
  reset() {
    this.calls = [];
    this.failures.clear();
  }
  private maybeFail(op: Op) {
    const n = this.failures.get(op) ?? 0;
    if (n > 0) {
      this.failures.set(op, n - 1);
      throw new ZoomError(`Test Zoom failure (${op})`, 500);
    }
  }

  async createMeeting(input: ZoomMeetingInput) {
    this.maybeFail('create');
    const ref = simulatedMeeting();
    this.calls.push({ op: 'create', meetingNumber: ref.meetingNumber, input });
    return ref;
  }
  async updateMeeting(meetingNumber: string, input: ZoomMeetingInput) {
    this.maybeFail('update');
    this.calls.push({ op: 'update', meetingNumber, input });
  }
  async deleteMeeting(meetingNumber: string) {
    this.maybeFail('delete');
    this.calls.push({ op: 'delete', meetingNumber });
  }
  joinSignature(meetingNumber: string) {
    this.maybeFail('signature');
    this.calls.push({ op: 'signature', meetingNumber });
    return { ...simulatedSignature(meetingNumber), sdkKey: 'TEST' };
  }
}

export const testZoom = new TestZoom();
