import * as vscode from 'vscode';
import { VIEW_IDS } from '../constants.js';
import type { SessionManager } from '../session/sessionManager.js';
import { ParticipantsView } from './participantsView.js';

class EmptyTreeDataProvider implements vscode.TreeDataProvider<never> {
  getTreeItem(element: never): vscode.TreeItem {
    return element;
  }

  getChildren(): never[] {
    return [];
  }
}

export function registerSidebar(sessions: SessionManager): vscode.Disposable[] {
  const participants = new ParticipantsView(sessions);
  return [
    new vscode.Disposable(() => {
      participants.dispose();
    }),
    vscode.window.registerTreeDataProvider(VIEW_IDS.participants, participants),
    vscode.window.registerTreeDataProvider(VIEW_IDS.sharedFiles, new EmptyTreeDataProvider()),
    vscode.window.registerTreeDataProvider(VIEW_IDS.session, new EmptyTreeDataProvider()),
  ];
}
