import type { Unsubscribe } from '@coedit/core';
import * as vscode from 'vscode';
import { GuestSession } from '../session/guestSession.js';
import { HostSession } from '../session/hostSession.js';
import { localAddress, parsePort, portLabel } from '../ports/portText.js';
import type { SessionManager } from '../session/sessionManager.js';

export const OPEN_PORT_CHOICE = 'Open in Browser';

async function openLocal(localPort: number): Promise<void> {
  await vscode.env.openExternal(vscode.Uri.parse(localAddress(localPort)));
}

export async function sharePort(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof HostSession)) {
    return;
  }
  const value = await vscode.window.showInputBox({
    title: 'Share a port',
    prompt: 'The port of a server running on this computer, for example 3000',
    validateInput: (input) => (parsePort(input) === null ? 'Enter a port from 1 to 65535.' : null),
  });
  const port = value === undefined ? null : parsePort(value);
  if (port === null) {
    return;
  }
  const label = await vscode.window.showInputBox({
    title: `Share port ${String(port)}`,
    prompt: 'A name guests see, such as "web app" (optional)',
  });
  if (label === undefined) {
    return;
  }
  session.ports.share(port, label);
  void vscode.window.showInformationMessage(
    `Sharing port ${String(port)}. Everyone in the session can open it on their own computer until you stop sharing it.`,
  );
}

export async function stopSharingPort(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof HostSession)) {
    return;
  }
  const shared = session.ports.shared();
  if (shared.length === 0) {
    void vscode.window.showInformationMessage('You are not sharing any ports.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    shared.map((entry) => ({ label: portLabel(entry), port: entry.port })),
    { title: 'Stop sharing a port', canPickMany: true },
  );
  for (const item of picked ?? []) {
    session.ports.unshare(item.port);
  }
}

export async function openSharedPort(sessions: SessionManager, port?: number): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof GuestSession)) {
    return;
  }
  let target = port ?? null;
  if (target === null) {
    const shared = session.ports.shared();
    if (shared.length === 0) {
      void vscode.window.showInformationMessage('The host is not sharing any ports.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      shared.map((entry) => ({ label: portLabel(entry), port: entry.port })),
      { title: 'Open a shared port' },
    );
    target = picked?.port ?? null;
  }
  if (target === null) {
    return;
  }
  const localPort = await session.ports.open(target);
  const choice = await vscode.window.showInformationMessage(
    `Port ${String(target)} on the host is now ${localAddress(localPort)} on this computer.`,
    OPEN_PORT_CHOICE,
  );
  if (choice === OPEN_PORT_CHOICE) {
    await openLocal(localPort);
  }
}

export async function closeSharedPort(sessions: SessionManager): Promise<void> {
  const session = sessions.current;
  if (!(session instanceof GuestSession)) {
    return;
  }
  const forwarded = session.ports.forwarded();
  if (forwarded.length === 0) {
    void vscode.window.showInformationMessage('No shared ports are open on this computer.');
    return;
  }
  const picked = await vscode.window.showQuickPick(
    forwarded.map((entry) => ({
      label: `Port ${String(entry.port)}`,
      description: localAddress(entry.localPort),
      port: entry.port,
    })),
    { title: 'Close a shared port', canPickMany: true },
  );
  for (const item of picked ?? []) {
    session.ports.close(item.port);
  }
}

export class PortNotices implements vscode.Disposable {
  private readonly unsubscribeSessions: Unsubscribe;
  private unsubscribePorts: Unsubscribe | null = null;
  private known = new Set<number>();

  constructor(private readonly sessions: SessionManager) {
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.unsubscribePorts?.();
      this.unsubscribePorts = null;
      if (session instanceof GuestSession) {
        this.known = new Set(session.ports.shared().map((entry) => entry.port));
        this.unsubscribePorts = session.ports.onDidChange.on(() => {
          this.announce(session);
        });
      }
    });
  }

  dispose(): void {
    this.unsubscribePorts?.();
    this.unsubscribeSessions();
  }

  private announce(session: GuestSession): void {
    const shared = session.ports.shared();
    const added = shared.filter((entry) => !this.known.has(entry.port));
    this.known = new Set(shared.map((entry) => entry.port));
    for (const entry of added) {
      const open = 'Open';
      void vscode.window
        .showInformationMessage(`The host shared ${portLabel(entry)}.`, open)
        .then(async (choice) => {
          if (choice === open && this.sessions.current === session) {
            await openSharedPort(this.sessions, entry.port);
          }
        });
    }
  }
}
