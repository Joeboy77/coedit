import { CLOSE_CODES } from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import { joinFailureMessage, sessionEndReason } from '../../src/session/closeReasons.js';

describe('close reasons', () => {
  it.each([
    [CLOSE_CODES.declined, /declined/],
    [CLOSE_CODES.unauthorized, /no longer valid/],
    [CLOSE_CODES.approvalTimeout, /did not answer/],
    [CLOSE_CODES.hostOffline, /not online/],
    [CLOSE_CODES.rateLimited, /Wait a minute/],
    [1006, /Could not connect/],
    [CLOSE_CODES.helloTimeout, /Could not connect/],
  ])('explain code %i', (code, message) => {
    expect(joinFailureMessage(code)).toMatch(message);
  });

  it('map closes to the reason a session ended', () => {
    expect(sessionEndReason(CLOSE_CODES.removed)).toBe('removed');
    expect(sessionEndReason(CLOSE_CODES.roomEnded)).toBe('room_ended');
    expect(sessionEndReason(1006)).toBe('connection_lost');
  });
});
