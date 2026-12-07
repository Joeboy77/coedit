import type { JoinRequest } from '@coedit/core';
import * as vscode from 'vscode';
import type { ApprovalPrompt, JoinDecision, ReturnReview } from '../session/session.js';
import { APPROVAL_CHOICES, decisionFor, describeRequest } from './approvalChoices.js';
import { reviewReturn, type MergePreviews } from './returnReview.js';

export class NotificationApprovals implements ApprovalPrompt {
  private readonly cancelled = new Set<string>();

  constructor(private readonly previews: MergePreviews) {}

  async reviewReturn(review: ReturnReview): Promise<boolean> {
    return reviewReturn(this.previews, review);
  }

  async ask(request: JoinRequest): Promise<JoinDecision | null> {
    this.cancelled.delete(request.userId);
    const choice = await vscode.window.showInformationMessage(
      describeRequest(request),
      APPROVAL_CHOICES.edit,
      APPROVAL_CHOICES.view,
      APPROVAL_CHOICES.decline,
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
