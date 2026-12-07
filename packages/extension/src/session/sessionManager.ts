import { Emitter, type ConnectRelaySocket } from '@coedit/core';
import * as vscode from 'vscode';
import type { DocumentBindings } from '../binding/documentBindings.js';
import type { CoEditFileSystemProvider } from '../fs/coeditFileSystemProvider.js';
import type { SecretStore } from '../identity/deviceKeys.js';
import type { Profile } from '../identity/profile.js';
import type { RedactingLog } from '../log/redactingLog.js';
import { relayUrl } from '../net/webSocketConnector.js';
import type { RelaySessions } from '../net/relaySessions.js';
import type { PendingStore } from '../guest/offlineEdits.js';
import { clearRestore, loadRestore, saveRestore } from '../guest/restore.js';
import {
  addRoomFolder,
  hasRoomFolder,
  removeRoomFolder,
  shouldAddRoomFolder,
  staleRoomFolders,
} from '../guest/workspaceFolder.js';
import { GuestSession, type JoinCallbacks } from './guestSession.js';
import { HostSession, type ShareRequest } from './hostSession.js';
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
  readonly pendingStore: PendingStore;
  readonly approvals: ApprovalPrompt;
  readonly log: RedactingLog;
}

const endMessages: Record<SessionEnd['reason'], string | null> = {
  ended_by_user: null,
  window_closed: null,
  host_left: 'The host did not come back, so the CoEdit session ended.',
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

  async host(request: ShareRequest, serverUrl: string): Promise<HostSession> {
    return this.begin(async () => HostSession.start(request, await this.environment(serverUrl)));
  }

  async join(invite: Invite, callbacks: JoinCallbacks = {}): Promise<GuestSession> {
    const session = await this.begin(async () =>
      GuestSession.join(
        invite,
        await this.environment(invite.serverUrl),
        this.options.fileSystem,
        callbacks,
      ),
    );
    if (shouldAddRoomFolder()) {
      await saveRestore(this.options.secrets, invite, Date.now());
      addRoomFolder(invite.roomId, `CoEdit · ${session.hostName}`);
    }
    return session;
  }

  async restore(): Promise<GuestSession | null> {
    const invite = await loadRestore(this.options.secrets, Date.now());
    const restoring = invite !== null && hasRoomFolder(invite.roomId);
    for (const roomId of staleRoomFolders(restoring ? invite.roomId : null)) {
      removeRoomFolder(roomId);
    }
    if (!restoring) {
      return null;
    }
    try {
      return await this.join(invite);
    } catch (error) {
      this.options.log.warn(`Could not rejoin room ${invite.roomId} after a reload.`);
      await clearRestore(this.options.secrets);
      removeRoomFolder(invite.roomId);
      throw error;
    }
  }

  end(): void {
    this.session?.end('ended_by_user');
  }

  dispose(): void {
    this.session?.end('window_closed');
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
    const githubToken = await this.options.githubToken();
    const { api, session } = await this.options.relays.signIn(
      serverUrl,
      profile.displayName,
      githubToken,
    );
    this.options.log.protect(session.token);
    const refreshToken = async (): Promise<string> => {
      const refreshed = await this.options.relays.signIn(
        serverUrl,
        profile.displayName,
        githubToken,
      );
      this.options.log.protect(refreshed.session.token);
      return refreshed.session.token;
    };
    return {
      refreshToken,
      pendingStore: this.options.pendingStore,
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
      if (session instanceof GuestSession && end.reason !== 'window_closed') {
        void clearRestore(this.options.secrets);
        removeRoomFolder(session.roomId);
      }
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
