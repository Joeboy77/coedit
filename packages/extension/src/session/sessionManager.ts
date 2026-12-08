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
import type { HistoryStore } from '../history/historyStore.js';
import type { KeptRoom, KeptRooms } from '../host/keptRooms.js';
import type { LeaveStore } from '../host/leaveFiles.js';
import { roomKeySecret } from '../identity/deviceKeys.js';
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
import type {
  ApprovalPrompt,
  Authorship,
  Session,
  SessionEnd,
  SessionEnvironment,
  StopReason,
} from './session.js';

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
  readonly leaveStore: LeaveStore;
  readonly keptRooms: KeptRooms;
  readonly historyStore: HistoryStore;
  readonly authorship: Authorship;
  readonly approvals: ApprovalPrompt;
  readonly log: RedactingLog;
}

const endMessages: Record<SessionEnd['reason'], string | null> = {
  ended_by_user: null,
  window_closed: null,
  stepped_away: null,
  host_left: 'The host did not come back, so the CoEdit session ended.',
  connection_lost: 'The connection to the CoEdit relay was lost.',
  removed: 'The host removed you from the CoEdit session.',
  room_ended: 'The CoEdit session has ended.',
};

class ResumeCancelled extends Error {
  constructor() {
    super('The host cancelled resuming the room.');
    this.name = 'ResumeCancelled';
  }
}

export class SessionManager implements vscode.Disposable {
  readonly onDidChange = new Emitter<Session | null>();
  private session: Session | null = null;
  private starting = false;

  constructor(private readonly options: SessionManagerOptions) {
    void this.updateContext();
  }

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

  async resumeHost(kept: KeptRoom): Promise<HostSession | null> {
    let resumed: HostSession | null = null;
    try {
      await this.begin(async () => {
        resumed = await HostSession.resume(kept, await this.environment(kept.serverUrl));
        if (resumed === null) {
          throw new ResumeCancelled();
        }
        return resumed;
      });
    } catch (error) {
      if (error instanceof ResumeCancelled) {
        return null;
      }
      throw error;
    }
    return resumed;
  }

  async keptRooms(): Promise<KeptRoom[]> {
    return this.options.keptRooms.load(Date.now());
  }

  async endKeptRoom(kept: KeptRoom): Promise<void> {
    const environment = await this.environment(kept.serverUrl);
    await environment.api.deleteRoom(environment.token, kept.roomId).catch(() => undefined);
    await this.forgetKept(kept.roomId);
  }

  async forgetKept(roomId: string): Promise<void> {
    await this.options.keptRooms.forget(roomId);
    await this.options.leaveStore.clear(roomId);
    await this.options.secrets.delete(roomKeySecret(roomId));
  }

  end(reason: StopReason = 'ended_by_user'): void {
    this.session?.end(reason);
  }

  async shutdown(): Promise<void> {
    const session = this.session;
    session?.end('window_closed');
    if (session instanceof HostSession) {
      await session.settled;
    }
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
      leaveStore: this.options.leaveStore,
      keptRooms: this.options.keptRooms,
      historyStore: this.options.historyStore,
      serverUrl,
      relayUrl: url,
      userId: session.userId,
      token: session.token,
      displayName: profile.displayName,
      creditEmail: profile.creditEmail,
      authorship: this.options.authorship,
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
