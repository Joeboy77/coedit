import { Emitter, readRoomMeta, RoomClientError, type RoomMeta } from '@coedit/core';
import { canEdit, encodeRoomKey, initCrypto, type Role } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { CoEditFileSystemProvider, type Mount } from '../fs/coeditFileSystemProvider.js';
import { SharedTexts } from '../files/sharedTexts.js';
import { GuestFiles } from '../guest/guestFiles.js';
import { OfflineEdits } from '../guest/offlineEdits.js';
import { roomKeySecret } from '../identity/deviceKeys.js';
import { SessionPresence } from '../presence/sessionPresence.js';
import { joinFailureMessage, sessionEndReason } from './closeReasons.js';
import { ConnectionStatus } from './connectionStatus.js';
import type { Invite } from './inviteLink.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
import type { Session, SessionEnd, SessionEnvironment, StopReason } from './session.js';
import { withTimeout } from './timeout.js';

export const HOST_ANSWER_TIMEOUT_MS = 15_000;

export class JoinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JoinError';
  }
}

export interface JoinCallbacks {
  readonly onWaitingForHost?: () => void;
}

export class GuestSession implements Session {
  readonly role = 'guest';
  readonly onEnded = new Emitter<SessionEnd>();
  readonly onRoleChanged = new Emitter<Role>();
  readonly status = new ConnectionStatus();
  private readonly stopFollowing: () => void;
  private ended = false;

  private constructor(
    readonly roomId: string,
    readonly meta: RoomMeta,
    readonly files: GuestFiles,
    readonly texts: SharedTexts,
    private readonly mount: Mount,
    private readonly connection: RoomConnection,
    readonly presence: SessionPresence,
    private readonly environment: SessionEnvironment,
    private readonly offline: OfflineEdits,
  ) {
    this.stopFollowing = this.status.follow(connection.client);
    const client = connection.client;
    const refresh = (): void => {
      this.refreshLink();
    };
    client.onParticipantLeft.on(refresh);
    client.onParticipantJoined.on(refresh);
    client.onConnectionChange.on(refresh);
    client.onRoleChanged.on((change) => {
      if (change.userId === environment.userId) {
        this.refreshLink();
        this.onRoleChanged.emit(change.role);
      }
    });
    this.status.onChange.on(() => {
      this.offline.setOffline(this.status.state !== 'connected');
    });
  }

  static async join(
    invite: Invite,
    environment: SessionEnvironment,
    fileSystem: CoEditFileSystemProvider,
    callbacks: JoinCallbacks = {},
  ): Promise<GuestSession> {
    await initCrypto();
    environment.log.protect(encodeRoomKey(invite.key));
    environment.log.protect(invite.inviteToken);
    let session: GuestSession | null = null;
    let connection: RoomConnection;
    try {
      connection = await openRoomConnection(environment, {
        roomId: invite.roomId,
        key: invite.key,
        credential: { kind: 'invite', inviteToken: invite.inviteToken },
        onClose: (info) => {
          session?.finish({ reason: sessionEndReason(info.code) });
        },
        onPending: () => {
          callbacks.onWaitingForHost?.();
        },
      });
    } catch (error) {
      if (error instanceof RoomClientError && error.close !== null) {
        throw new JoinError(joinFailureMessage(error.close.code));
      }
      throw error;
    }
    const texts = new SharedTexts(environment.bindings);
    const offline = new OfflineEdits(environment.pendingStore, invite.roomId);
    let files: GuestFiles | null = null;
    let mount: Mount | null = null;
    try {
      await environment.secrets.store(roomKeySecret(invite.roomId), encodeRoomKey(invite.key));
      const roomDoc = new Y.Doc({ guid: invite.roomId });
      connection.registry.register(invite.roomId, roomDoc);
      await withTimeout(
        connection.registry.whenSynced(invite.roomId),
        HOST_ANSWER_TIMEOUT_MS,
        'The host of this session is not online.',
      );
      const meta = readRoomMeta(roomDoc);
      if (meta === null) {
        throw new JoinError('This session is not sharing anything yet.');
      }
      files = new GuestFiles({
        roomId: invite.roomId,
        hostUserId: meta.hostUserId,
        roomDoc,
        connection,
        texts,
        offline,
        uriOf: (path) => CoEditFileSystemProvider.uriFor(invite.roomId, path),
      });
      const ownRole = connection.client.role ?? 'viewer';
      mount = fileSystem.mount(invite.roomId, files, !canEdit(ownRole));
      const presence = new SessionPresence({
        connection,
        roomId: invite.roomId,
        roomDoc,
        userId: environment.userId,
        displayName: environment.displayName,
        texts,
      });
      const created = new GuestSession(
        invite.roomId,
        meta,
        files,
        texts,
        mount,
        connection,
        presence,
        environment,
        offline,
      );
      session = created;
      environment.log.info(`Joined room ${invite.roomId} as ${ownRole}`);
      return created;
    } catch (error) {
      mount?.dispose();
      files?.dispose();
      offline.dispose();
      texts.dispose();
      connection.close();
      void environment.secrets.delete(roomKeySecret(invite.roomId));
      throw error;
    }
  }

  get ownRole(): Role | null {
    return this.connection.client.role;
  }

  get rootUri(): vscode.Uri {
    return this.mount.uri;
  }

  get hostName(): string {
    return this.connection.client.profileOf(this.meta.hostUserId)?.name ?? 'the host';
  }

  firstSharedFile(): vscode.Uri | null {
    const first = this.files
      .entries()
      .filter(({ entry }) => entry.kind === 'text' && !entry.protected)
      .sort((left, right) => left.entry.path.localeCompare(right.entry.path))[0];
    return first === undefined
      ? null
      : CoEditFileSystemProvider.uriFor(this.roomId, first.entry.path);
  }

  get isHostAway(): boolean {
    return this.status.isHostAway;
  }

  roleOf(userId: string): Role | null {
    return this.connection.client.roleOf(userId);
  }

  end(reason: StopReason = 'ended_by_user'): void {
    this.finish({ reason });
  }

  private refreshLink(): void {
    if (this.ended) {
      return;
    }
    const { client } = this.connection;
    const away = client.isOpen && !client.participants.has(this.meta.hostUserId);
    const wasAway = this.status.isHostAway;
    this.status.setHostAway(away);
    const role = client.role ?? 'viewer';
    this.mount.setReadOnly(away || !canEdit(role));
    if (away && !wasAway) {
      void vscode.window.showWarningMessage(
        `${this.hostName} lost their connection. Files are read-only until they come back.`,
      );
    } else if (!away && wasAway) {
      void vscode.window.showInformationMessage(`${this.hostName} is back. You can edit again.`);
    }
  }

  private finish(end: SessionEnd): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.stopFollowing();
    this.status.dispose();
    this.presence.dispose();
    this.offline.dispose();
    if (end.reason !== 'window_closed') {
      void this.offline.discard();
    }
    this.files.dispose();
    this.texts.dispose();
    this.mount.dispose();
    this.connection.close();
    if (end.reason !== 'window_closed') {
      void this.environment.secrets.delete(roomKeySecret(this.roomId));
    }
    this.environment.log.info(`Left room ${this.roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
    this.onRoleChanged.clear();
  }
}
