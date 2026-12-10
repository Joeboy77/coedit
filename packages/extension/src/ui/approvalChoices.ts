import type { JoinRequest } from '@coedit/core';
import type { JoinDecision } from '../session/session.js';

export const APPROVAL_CHOICES = {
  edit: 'Allow Editing',
  suggest: 'Allow Suggesting',
  view: 'Allow Viewing',
  decline: 'Decline',
} as const;

export function describeRequest(request: JoinRequest): string {
  const { github } = request.profile;
  const badge = github === null ? ' (not verified)' : ` (GitHub: ${github.login})`;
  return `${request.profile.name}${badge} wants to join your CoEdit session.`;
}

const decisions: Readonly<Record<string, JoinDecision>> = {
  [APPROVAL_CHOICES.edit]: { accept: true, role: 'editor' },
  [APPROVAL_CHOICES.suggest]: { accept: true, role: 'editor', suggest: true },
  [APPROVAL_CHOICES.view]: { accept: true, role: 'viewer' },
  [APPROVAL_CHOICES.decline]: { accept: false, role: 'viewer' },
};

export function decisionFor(choice: string | undefined): JoinDecision | null {
  return choice === undefined ? null : (decisions[choice] ?? null);
}
