import type { JoinRequest } from '@coedit/core';
import * as vscode from 'vscode';
import type { RunAnswer, RunRequest } from '../run/hostRunner.js';
import { describeRunRequest, RUN_CHOICES, runAnswerFor } from '../run/runText.js';
import type {
  ApprovalPrompt,
  JoinContext,
  JoinDecision,
  ReturnReview,
} from '../session/session.js';
import { APPROVAL_CHOICES, decisionFor, describeRequest } from './approvalChoices.js';
import { reviewReturn, type MergePreviews } from './returnReview.js';

export class NotificationApprovals implements ApprovalPrompt {
  private readonly cancelled = new Set<string>();

  constructor(private readonly previews: MergePreviews) {}

  async reviewReturn(review: ReturnReview): Promise<boolean> {
    return reviewReturn(this.previews, review);
  }

  async confirmRun(request: RunRequest): Promise<RunAnswer | null> {
    const choice = await vscode.window.showWarningMessage(
      describeRunRequest(request),
      RUN_CHOICES.once,
      RUN_CHOICES.always,
      RUN_CHOICES.deny,
    );
    return runAnswerFor(choice);
  }

  async confirmHistoryShare(name: string): Promise<boolean> {
    const share = 'Share History';
    const choice = await vscode.window.showInformationMessage(
      `${name} asks to see this session's history: every change, who made it and when. Share it with them?`,
      share,
      'Not Now',
    );
    return choice === share;
  }

  async confirmChangesShare(name: string): Promise<boolean> {
    const share = 'Show Changes';
    const choice = await vscode.window.showInformationMessage(
      `${name} asks to see your uncommitted changes to the shared files. Protected files are never included. Show them?`,
      share,
      'Not Now',
    );
    return choice === share;
  }

  async ask(request: JoinRequest, context?: JoinContext): Promise<JoinDecision | null> {
    this.cancelled.delete(request.userId);
    const choices =
      context?.classroom === true
        ? [APPROVAL_CHOICES.view, APPROVAL_CHOICES.edit, APPROVAL_CHOICES.decline]
        : [
            APPROVAL_CHOICES.edit,
            APPROVAL_CHOICES.suggest,
            APPROVAL_CHOICES.view,
            APPROVAL_CHOICES.decline,
          ];
    const choice = await vscode.window.showInformationMessage(
      context?.classroom === true
        ? `${describeRequest(request)} Students join as viewers and work in their own copies.`
        : describeRequest(request),
      ...choices,
    );
    if (this.cancelled.delete(request.userId)) {
      if (choice !== undefined) {
        void vscode.window.showInformationMessage(
          `${request.profile.name} stopped waiting to join.`,
        );
      }
      return null;
    }
    return decisionFor(choice);
  }

  cancel(userId: string): void {
    this.cancelled.add(userId);
  }

  async confirmRuleChange(path: string): Promise<boolean> {
    const apply = 'Apply New Rules';
    const choice = await vscode.window.showWarningMessage(
      `A participant changed ${path}, which decides which files are shared and protected. Apply the new rules?`,
      { modal: true },
      apply,
    );
    return choice === apply;
  }
}
