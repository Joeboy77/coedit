import type { RunAnswer, RunRequest } from './hostRunner.js';

export { commandDetail, stateLine } from '@coedit/core';

export const RUN_CHOICES = {
  once: 'Allow',
  always: 'Always Allow This Session',
  deny: 'Deny',
} as const;

export const GRANT_CHOICE = 'Allow Running Commands';

export function describeRunRequest(request: RunRequest): string {
  return `${request.name} wants to run “${request.label}” on your computer: ${request.command}`;
}

const answers: Readonly<Record<string, RunAnswer>> = {
  [RUN_CHOICES.once]: 'once',
  [RUN_CHOICES.always]: 'always',
  [RUN_CHOICES.deny]: 'deny',
};

export function runAnswerFor(choice: string | undefined): RunAnswer | null {
  return choice === undefined ? null : (answers[choice] ?? null);
}

export function grantWarning(name: string, canEdit: boolean): string {
  const editing = canEdit
    ? ` ${name} can also edit code, so they could write code that prints your secrets.`
    : '';
  return [
    `Let ${name} run commands on your computer?`,
    `Commands run with your environment and can read your protected files, such as .env.${editing}`,
    'CoEdit masks known secret values in shared output, but masking is not a security boundary. Only allow people you trust.',
  ].join(' ');
}

export function toTerminal(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}
