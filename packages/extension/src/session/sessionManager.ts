import { Emitter, type ConnectRelaySocket } from '@coedit/core';
import * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';
import type { CoEditFileSystemProvider } from '../fs/coeditFileSystemProvider.js';
import { GuestSession } from './guestSession.js';
import { HostSession } from './hostSession.js';
import type { JoinCode } from './joinCode.js';
import type { Session, SessionEnd, SessionEnvironment } from './session.js';

export const CONTEXT_KEYS = {
  inSession: 'coedit.inSession',
  isHost: 'coedit.isHost',
} as const;

export interface SessionManagerOptions {
  readonly userId: string;
  readonly displayName: () => Promise<string>;
  readonly clientVersion: string;
  readonly connect: ConnectRelaySocket;
  readonly bindings: DocumentBindings;
  readonly fileSystem: CoEditFileSystemProvider;
  readonly log: vscode.LogOutputChannel;
}

const endMessages: Record<SessionEnd['reason'], string | null> = {
  ended_by_user: null,
  host_left: 'The host ended the CoEdit session.',
  connection_lost: 'The connection to the CoEdit relay was lost.',
};

export class SessionManager implements vscode.Disposable {
  readonly onDidChange = new Emitter<Session | null>();
  private session: Session | null = null;

  constructor(private readonly options: SessionManagerOptions) {}

  get current(): Session | null {
    return this.session;
  }

  async host(document: vscode.TextDocument, relayUrl: string): Promise<HostSession> {
    this.requireNoSession();
    const session = await HostSession.start(document, await this.environment(relayUrl));
    this.adopt(session);
    return session;
  }

  async join(code: JoinCode, relayUrl: string): Promise<GuestSession> {
    this.requireNoSession();
    const session = await GuestSession.join(
      code,
      await this.environment(relayUrl),
      this.options.fileSystem,
    );
    this.adopt(session);
    return session;
  }

  end(): void {
    this.session?.end();
  }

  dispose(): void {
    this.end();
    this.onDidChange.clear();
  }

  private async environment(relayUrl: string): Promise<SessionEnvironment> {
    return {
      relayUrl,
      userId: this.options.userId,
      displayName: await this.options.displayName(),
      clientVersion: this.options.clientVersion,
      connect: this.options.connect,
      bindings: this.options.bindings,
      log: this.options.log,
    };
  }

  private requireNoSession(): void {
    if (this.session !== null) {
      throw new Error('You are already in a CoEdit session.');
    }
  }

  private adopt(session: Session): void {
    this.session = session;
    void this.updateContext();
    this.onDidChange.emit(session);
    session.onEnded.on((end) => {
      this.session = null;
      void this.updateContext();
      this.onDidChange.emit(null);
      const message = endMessages[end.reason];
      if (message !== null) {
        void vscode.window.showWarningMessage(message);
      }
    });
  }

  private async updateContext(): Promise<void> {
    await vscode.commands.executeCommand(
      'setContext',
      CONTEXT_KEYS.inSession,
      this.session !== null,
    );
    await vscode.commands.executeCommand(
      'setContext',
      CONTEXT_KEYS.isHost,
      this.session?.role === 'host',
    );
  }
}
