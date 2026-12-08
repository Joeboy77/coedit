import * as vscode from 'vscode';
import { VIEW_IDS } from '../constants.js';
import type { SessionManager } from '../session/sessionManager.js';
import { ParticipantsView } from './participantsView.js';
import { SessionView } from './sessionView.js';
import { SharedFilesView } from './sharedFilesView.js';

export interface Sidebar {
  readonly participants: ParticipantsView;
  readonly sharedFiles: SharedFilesView;
  readonly session: SessionView;
  readonly disposables: vscode.Disposable[];
}

export function registerSidebar(sessions: SessionManager): Sidebar {
  const participants = new ParticipantsView(sessions);
  const sharedFiles = new SharedFilesView(sessions);
  const session = new SessionView(sessions);
  const disposables = [
    new vscode.Disposable(() => {
      participants.dispose();
      sharedFiles.dispose();
      session.dispose();
    }),
    vscode.window.registerTreeDataProvider(VIEW_IDS.participants, participants),
    vscode.window.registerTreeDataProvider(VIEW_IDS.sharedFiles, sharedFiles),
    vscode.window.registerTreeDataProvider(VIEW_IDS.session, session),
  ];
  return { participants, sharedFiles, session, disposables };
}
