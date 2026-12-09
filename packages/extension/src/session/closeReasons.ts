import { CLOSE_CODES, type CloseReason } from '@coedit/protocol';
import type { SessionEndReason } from './session.js';

const joinFailures: Partial<Record<CloseReason, string>> = {
  unauthorized: 'This invite link is no longer valid. Ask the host for a new one.',
  declined: 'The host declined your request to join.',
  roomFull: 'This CoEdit session is full.',
  roomNotFound: 'This CoEdit session has ended.',
  removed: 'The host removed you from this session.',
  approvalTimeout: 'The host did not answer your request to join.',
  hostOffline: 'The host of this session is not online.',
  roomEnded: 'This CoEdit session has ended.',
  unsupportedProtocol: 'This CoEdit server needs a different version of the extension.',
  rateLimited: 'Too many attempts to join. Wait a minute and try again.',
  helloTimeout: 'The CoEdit server did not answer in time. Try again.',
  duplicateUser: 'You are already in this session in another VS Code window.',
  notAllowed:
    'The host only lets certain people join this session. If you should be one of them, run "CoEdit: Link GitHub Account" and try again, or ask the host to add you.',
};

export type JoinNextStep = 'retry' | 'newLink' | 'none';

const nextSteps: Partial<Record<CloseReason, JoinNextStep>> = {
  unauthorized: 'newLink',
  roomNotFound: 'newLink',
  roomEnded: 'newLink',
  approvalTimeout: 'retry',
  hostOffline: 'retry',
  rateLimited: 'retry',
  helloTimeout: 'retry',
  duplicateUser: 'none',
  declined: 'none',
  removed: 'none',
  roomFull: 'retry',
  unsupportedProtocol: 'none',
  notAllowed: 'none',
};

function reasonOf(code: number): CloseReason | null {
  const entry = Object.entries(CLOSE_CODES).find(([, value]) => value === code);
  return entry === undefined ? null : (entry[0] as CloseReason);
}

export function joinFailureMessage(code: number): string {
  const reason = reasonOf(code);
  return (
    (reason === null ? undefined : joinFailures[reason]) ??
    `Could not connect to the CoEdit server (code ${String(code)}). Check your connection and try again.`
  );
}

export function joinNextStep(code: number): JoinNextStep {
  const reason = reasonOf(code);
  return (reason === null ? undefined : nextSteps[reason]) ?? 'retry';
}

export function sessionEndReason(code: number): SessionEndReason {
  const reason = reasonOf(code);
  if (reason === 'removed') {
    return 'removed';
  }
  if (reason === 'roomEnded') {
    return 'room_ended';
  }
  if (reason === 'hostOffline') {
    return 'host_left';
  }
  return 'connection_lost';
}
