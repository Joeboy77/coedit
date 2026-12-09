import { CLOSE_CODES, type CloseReason } from '@coedit/protocol';

const messages: Partial<Record<CloseReason, string>> = {
  unauthorized: 'This invite link is no longer valid. Ask the host for a new one.',
  declined: 'The host declined your request to join.',
  roomFull: 'This CoEdit session is full.',
  roomNotFound: 'This CoEdit session has ended.',
  removed: 'The host removed you from this session.',
  approvalTimeout: 'The host did not answer your request to join.',
  hostOffline: 'The host of this session is not online.',
  roomEnded: 'This CoEdit session has ended.',
  unsupportedProtocol: 'This page is out of date. Reload it and try again.',
  rateLimited: 'Too many attempts to join. Wait a minute and try again.',
  helloTimeout: 'The CoEdit server did not answer in time. Try again.',
  duplicateUser: 'You are already in this session in another tab.',
  notAllowed:
    'The host only lets certain people join this session, so it cannot be joined from a browser. Use VS Code with a linked GitHub account instead.',
};

export function closeMessage(code: number): string {
  const reason = Object.entries(CLOSE_CODES).find(([, value]) => value === code)?.[0] as
    CloseReason | undefined;
  return (
    (reason === undefined ? undefined : messages[reason]) ??
    `The connection to the CoEdit server closed (code ${String(code)}). Reload the page to try again.`
  );
}
