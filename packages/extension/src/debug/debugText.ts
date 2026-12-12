import type { DebugState } from '@coedit/core';

export { debugErrorText, debugStatusText, HIDDEN_VARIABLES } from '@coedit/core';

export const DEBUG_CONSOLE_NAME = 'CoEdit Debug Console';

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
