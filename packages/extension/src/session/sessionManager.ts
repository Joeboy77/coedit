import { Emitter, type ConnectRelaySocket } from '@coedit/core';
import * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';
import type { CoEditFileSystemProvider } from '../fs/coeditFileSystemProvider.js';
import type { SecretStore } from '../identity/deviceKeys.js';
import type { Profile } from '../identity/profile.js';
import { relayUrl } from '../net/webSocketConnector.js';
import type { RelaySessions } from '../net/relaySessions.js';
import { GuestSession, type JoinCallbacks } from './guestSession.js';
import { HostSession } from './hostSession.js';
import type { Invite } from './inviteLink.js';
import type { ApprovalPrompt, Session, SessionEnd, SessionEnvironment } from './session.js';

export const CONTEXT_KEYS = {
  inSession: 'coedit.inSession',
  isHost: 'coedit.isHost',
} as const;

export interface SessionManagerOptions {
  readonly clientVersion: string;
  readonly connect: ConnectRelaySocket;
  readonly bindings: DocumentBindings;
  readonly fileSystem: CoEditFileSystemProvider;
  readonly relays: RelaySessions;
  readonly profile: () => Promise<Profile>;
  readonly githubToken: () => Promise<string | undefined>;
  readonly secrets: SecretStore;
  readonly approvals: ApprovalPrompt;
  readonly log: vscode.LogOutputChannel;
}

const endMessages: Record<SessionEnd['reason'], string | null> = {
  ended_by_user: null,
  host_left: 'The host ended the CoEdit session.',
  connection_lost: 'The connection to the CoEdit relay was lost.',
  removed: 'The host removed you from the CoEdit session.',
  room_ended: 'The CoEdit session has ended.',
};

export class SessionManager implements vscode.Disposable {
  readonly onDidChange = new Emitter<Session | null>();
  private session: Session | null = null;
  private starting = false;

  constructor(private readonly options: SessionManagerOptions) {}

  get current(): Session | null {
    return this.session;
  }

  async host(document: vscode.TextDocument, serverUrl: string): Promise<HostSession> {
    return this.begin(async () => HostSession.start(document, await this.environment(serverUrl)));
  }

  async join(invite: Invite, callbacks: JoinCallbacks = {}): Promise<GuestSession> {
    return this.begin(async () =>
      GuestSession.join(
        invite,
        await this.environment(invite.serverUrl),
        this.options.fileSystem,
        callbacks,
      ),
    );
  }

  end(): void {
    this.session?.end();
  }

  dispose(): void {
    this.end();
    this.onDidChange.clear();
  }

  private async begin<T extends Session>(start: () => Promise<T>): Promise<T> {
    if (this.session !== null || this.starting) {
      throw new Error('You are already in a CoEdit session.');
    }
    this.starting = true;
    try {
      const session = await start();
      this.adopt(session);
      return session;
    } finally {
      this.starting = false;
    }
  }

  private async environment(serverUrl: string): Promise<SessionEnvironment> {
    const url = relayUrl(serverUrl);
    if (url === null) {
      throw new Error(`The CoEdit server address "${serverUrl}" is not a valid http or https URL.`);
    }
    const profile = await this.options.profile();
    const { api, session } = await this.options.relays.signIn(
      serverUrl,
      profile.displayName,
      await this.options.githubToken(),
    );
    return {
      serverUrl,
      relayUrl: url,
      userId: session.userId,
      token: session.token,
      displayName: profile.displayName,
      api,
      clientVersion: this.options.clientVersion,
      connect: this.options.connect,
      bindings: this.options.bindings,
      secrets: this.options.secrets,
      approvals: this.options.approvals,
      log: this.options.log,
    };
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
