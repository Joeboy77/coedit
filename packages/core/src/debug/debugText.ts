import type { DebugError, DebugState } from './debugRoom.js';

const ERROR_TEXT: Readonly<Record<DebugError, string>> = {
  no_session: 'Nothing is being debugged on the host right now.',
  forbidden: 'The host has not allowed you to control debugging.',
  not_shared: 'That file is not shared, so it cannot have a shared breakpoint.',
  not_stopped: 'The program is not in the right state for that. Refresh and try again.',
  too_many: 'There are too many breakpoints. Remove some first.',
  failed: 'The debugger on the host could not do that.',
};

export const HIDDEN_VARIABLES =
  'Variables are hidden because execution stopped outside the shared files.';

export function debugErrorText(error: DebugError): string {
  return ERROR_TEXT[error];
}

export function debugStatusText(state: DebugState): string {
  if (state.status === 'running') {
    return 'Running';
  }
  return state.reason === null ? 'Paused' : `Paused on ${state.reason}`;
}
