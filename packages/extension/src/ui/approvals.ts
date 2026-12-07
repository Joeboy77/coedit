import type { JoinRequest } from '@coedit/core';
import * as vscode from 'vscode';
import type { ApprovalPrompt, JoinDecision } from '../session/session.js';
import { APPROVAL_CHOICES, decisionFor, describeRequest } from './approvalChoices.js';

export class NotificationApprovals implements ApprovalPrompt {
  private readonly cancelled = new Set<string>();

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
}
