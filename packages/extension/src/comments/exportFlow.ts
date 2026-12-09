import * as vscode from 'vscode';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { commentsMarkdown, openThreads, type ExportedThread } from './commentExport.js';

export async function sessionThreads(session: Session): Promise<ExportedThread[]> {
  return openThreads(session.comments.threads(), async (fileId) => {
    const path = session.texts.pathOf(fileId);
    if (path === null) {
      return null;
    }
    const shared = await session.texts.ensure(fileId).catch(() => null);
    return { path, text: shared?.text ?? null };
  });
}

export async function exportComments(sessions: SessionManager): Promise<vscode.TextDocument> {
  const session = sessions.current;
  if (session === null) {
    throw new Error('Comments can be exported during a CoEdit session.');
  }
  const threads = await sessionThreads(session);
  const document = await vscode.workspace.openTextDocument({
    language: 'markdown',
    content: commentsMarkdown(`Review comments: ${session.label}`, threads, (at) =>
      new Date(at).toLocaleString(),
    ),
  });
  await vscode.window.showTextDocument(document);
  return document;
}
