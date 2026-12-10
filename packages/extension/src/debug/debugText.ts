import type { DebugError, DebugState } from '@coedit/core';

const ERROR_TEXT: Readonly<Record<DebugError, string>> = {
  no_session: 'Nothing is being debugged on the host right now.',
  forbidden: 'The host has not allowed you to control debugging.',
  not_shared: 'That file is not shared, so it cannot have a shared breakpoint.',
  not_stopped: 'The program is not in the right state for that. Refresh and try again.',
  too_many: 'There are too many breakpoints. Remove some first.',
  failed: 'The debugger on the host could not do that.',
};

export const DEBUG_CONSOLE_NAME = 'CoEdit Debug Console';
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

export function debugStartedText(host: string, state: DebugState): string {
  return `${host} started debugging ${state.name}.`;
}

export function debugAccessText(granted: boolean): string {
  return granted
    ? 'The host let you control debugging: you can step through the program and change breakpoints.'
    : 'The host stopped letting you control debugging. You can still watch.';
}

export function debugGrantWarning(name: string): string {
  return `Let ${name} control debugging? They can set breakpoints in shared files, step through your program, pause and continue it, and see the values of variables where it stops. Values that match secrets are masked.`;
}

export const DEBUG_GRANT_CHOICE = 'Allow Debugging';
