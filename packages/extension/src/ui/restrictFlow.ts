import * as vscode from 'vscode';
import { HostSession } from '../session/hostSession.js';
import type { SessionManager } from '../session/sessionManager.js';
import { parseRestriction, restrictionEntries, restrictionSummary } from './restrictionText.js';

export const RESTRICT_CHOICES = {
  anyone: 'Anyone with the link',
  some: 'Only certain GitHub accounts or email domains…',
} as const;

export async function restrictJoining(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof HostSession)) {
    void vscode.window.showInformationMessage('Only the host can choose who may join.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: RESTRICT_CHOICES.anyone,
        detail: 'Anyone you send the link to can ask to join. You still approve everyone.',
      },
      {
        label: RESTRICT_CHOICES.some,
        detail:
          'The server turns away everyone else before you are asked. People need a linked GitHub account or their organization sign-in.',
      },
    ],
    { placeHolder: restrictionSummary(session.restriction) },
  );
  if (picked === undefined) {
    return;
  }
  if (picked.label === RESTRICT_CHOICES.anyone) {
    await session.setRestriction(null);
    void vscode.window.showInformationMessage(restrictionSummary(null));
    return;
  }
  const text = await vscode.window.showInputBox({
    title: 'Who may ask to join',
    prompt:
      'GitHub accounts and email domains, separated by commas. For example: ada, @example.com',
    value: restrictionEntries(session.restriction),
    validateInput: (value) => {
      const parsed = parseRestriction(value);
      return parsed.ok ? null : parsed.error;
    },
  });
  if (text === undefined) {
    return;
  }
  const parsed = parseRestriction(text);
  if (!parsed.ok) {
    return;
  }
  await session.setRestriction(parsed.restriction);
  void vscode.window.showInformationMessage(restrictionSummary(parsed.restriction));
}
