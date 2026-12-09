import { CLOSE_CODES } from '@coedit/protocol';
import { describe, expect, it } from 'vitest';
import {
  joinFailureMessage,
  joinNextStep,
  sessionEndReason,
} from '../../src/session/closeReasons.js';

describe('close reasons', () => {
  it.each([
    [CLOSE_CODES.declined, /declined/],
    [CLOSE_CODES.unauthorized, /no longer valid/],
    [CLOSE_CODES.approvalTimeout, /did not answer/],
    [CLOSE_CODES.hostOffline, /not online/],
    [CLOSE_CODES.rateLimited, /Wait a minute/],
    [1006, /Could not connect to the CoEdit server \(code 1006\)/],
    [CLOSE_CODES.helloTimeout, /did not answer in time/],
    [CLOSE_CODES.duplicateUser, /another VS Code window/],
    [CLOSE_CODES.notAllowed, /only lets certain people join/],
  ])('explain code %i', (code, message) => {
    expect(joinFailureMessage(code)).toMatch(message);
  });

  it('map closes to the reason a session ended', () => {
    expect(sessionEndReason(CLOSE_CODES.removed)).toBe('removed');
    expect(sessionEndReason(CLOSE_CODES.roomEnded)).toBe('room_ended');
    expect(sessionEndReason(1006)).toBe('connection_lost');
  });

  it.each([
    [CLOSE_CODES.unauthorized, 'newLink'],
    [CLOSE_CODES.roomEnded, 'newLink'],
    [CLOSE_CODES.hostOffline, 'retry'],
    [CLOSE_CODES.declined, 'none'],
    [CLOSE_CODES.duplicateUser, 'none'],
    [CLOSE_CODES.notAllowed, 'none'],
    [1006, 'retry'],
  ])('suggest a next step for code %i', (code, step) => {
    expect(joinNextStep(code)).toBe(step);
  });
});
