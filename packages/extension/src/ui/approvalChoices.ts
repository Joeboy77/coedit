import type { JoinRequest } from '@coedit/core';
import type { JoinDecision } from '../session/session.js';

export const APPROVAL_CHOICES = {
  edit: 'Allow Editing',
  view: 'Allow Viewing',
  decline: 'Decline',
} as const;

export function describeRequest(request: JoinRequest): string {
  const badge = request.profile.verified ? ' (verified)' : ' (not verified)';
  return `${request.profile.name}${badge} wants to join your CoEdit session.`;
}

const decisions: Readonly<Record<string, JoinDecision>> = {
  [APPROVAL_CHOICES.edit]: { accept: true, role: 'editor' },
  [APPROVAL_CHOICES.view]: { accept: true, role: 'viewer' },
  [APPROVAL_CHOICES.decline]: { accept: false, role: 'viewer' },
};

export function decisionFor(choice: string | undefined): JoinDecision | null {
  return choice === undefined ? null : (decisions[choice] ?? null);
}
