import { randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import type { GuestSession } from '../session/guestSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { reviewPairs, reviewTitle, skippedSummary } from './reviewText.js';

export const REVIEW_BASE_SCHEME = 'coedit-base';

export class ReviewBaseProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, string>();
  private readonly registration: vscode.Disposable;
  lastOpened: ReviewOpened | null = null;

  constructor() {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(
      REVIEW_BASE_SCHEME,
      this,
    );
  }

  add(key: string, path: string, text: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: REVIEW_BASE_SCHEME, path: `/${key}/${path}` });
    this.contents.set(uri.toString(), text);
    return uri;
  }

  clear(): void {
    this.contents.clear();
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  dispose(): void {
    this.contents.clear();
    this.registration.dispose();
  }
}

function isGuest(session: Session | null): session is GuestSession {
  return session?.role === 'guest';
}

export interface ReviewOpened {
  readonly title: string;
  readonly skipped: string | null;
  readonly resources: readonly (readonly [vscode.Uri, vscode.Uri, vscode.Uri])[];
}

export async function reviewHostChanges(
  sessions: SessionManager,
  bases: ReviewBaseProvider,
): Promise<ReviewOpened | null> {
  const session = sessions.current;
  if (!isGuest(session)) {
    throw new Error('Join a CoEdit session to review the host’s changes.');
  }
  const changes = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `Asking ${session.hostName} for their changes…`,
    },
    () => session.loadChanges(),
  );
  const skipped = skippedSummary(changes);
  const pairs = reviewPairs(changes);
  if (pairs.length === 0) {
    void vscode.window.showInformationMessage(
      skipped ?? `${session.hostName} has no uncommitted changes in the shared files.`,
    );
    return null;
  }
  bases.clear();
  const key = randomId();
  const resources = pairs.map((pair) => {
    const original = bases.add(`${key}/before`, pair.path, pair.original);
    const current = pair.currentIsLive
      ? session.uriOfPath(pair.path)
      : bases.add(`${key}/after`, pair.path, '');
    return [current, original, current] as const;
  });
  const title = reviewTitle(session.hostName, changes);
  await vscode.commands.executeCommand('vscode.changes', title, resources);
  if (skipped !== null) {
    void vscode.window.showInformationMessage(skipped);
  }
  bases.lastOpened = { title, resources, skipped };
  return bases.lastOpened;
}
