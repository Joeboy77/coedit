import { Emitter, readManifest, readRoomMeta, RoomClientError } from '@coedit/core';
import { canEdit, encodeRoomKey, initCrypto, type Role } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import type { CoEditFileSystemProvider, Mount } from '../fs/coeditFileSystemProvider.js';
import { roomKeySecret } from '../identity/deviceKeys.js';
import { SessionPresence } from '../presence/sessionPresence.js';
import { joinFailureMessage, sessionEndReason } from './closeReasons.js';
import type { Invite } from './inviteLink.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
import type { Session, SessionEnd, SessionEnvironment } from './session.js';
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
  private ended = false;

  private constructor(
    readonly roomId: string,
    readonly document: vscode.TextDocument,
    private readonly mount: Mount,
    private readonly connection: RoomConnection,
    readonly presence: SessionPresence,
    private readonly environment: SessionEnvironment,
  ) {}

  static async join(
    invite: Invite,
    environment: SessionEnvironment,
    fileSystem: CoEditFileSystemProvider,
    callbacks: JoinCallbacks = {},
  ): Promise<GuestSession> {
    await initCrypto();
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
      const shared = [...readManifest(roomDoc)].find(([, entry]) => entry.kind === 'text');
      if (meta === null || shared === undefined) {
        throw new JoinError('This session is not sharing a file.');
      }
      const [fileId, entry] = shared;
      const fileDoc = new Y.Doc({ guid: fileId });
      connection.registry.register(fileId, fileDoc);
      await withTimeout(
        connection.registry.whenSynced(fileId),
        HOST_ANSWER_TIMEOUT_MS,
        'The host did not send the shared file.',
      );
      const text = fileDoc.getText('content');
      const ownRole = connection.client.role ?? 'viewer';
      const mount = fileSystem.mount(invite.roomId, entry.path, text, !canEdit(ownRole));
      environment.bindings.track(mount.uri, text);
      const document = await vscode.workspace.openTextDocument(mount.uri);
      const presence = new SessionPresence({
        connection,
        roomId: invite.roomId,
        roomDoc,
        userId: environment.userId,
        displayName: environment.displayName,
        shared: { fileId, uri: mount.uri, text },
      });
      const created = new GuestSession(
        invite.roomId,
        document,
        mount,
        connection,
        presence,
        environment,
      );
      session = created;
      connection.client.onParticipantLeft.on((userId) => {
        if (userId === meta.hostUserId) {
          created.finish({ reason: 'host_left' });
        }
      });
      connection.client.onRoleChanged.on((change) => {
        if (change.userId === environment.userId) {
          mount.setReadOnly(!canEdit(change.role));
          created.onRoleChanged.emit(change.role);
        }
      });
      environment.log.info(`Joined room ${invite.roomId} as ${ownRole}`);
      return created;
    } catch (error) {
      connection.close();
      void environment.secrets.delete(roomKeySecret(invite.roomId));
      throw error;
    }
  }

  get ownRole(): Role | null {
    return this.connection.client.role;
  }

  roleOf(userId: string): Role | null {
    return this.connection.client.roleOf(userId);
  }

  end(): void {
    this.finish({ reason: 'ended_by_user' });
  }

  private finish(end: SessionEnd): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.presence.dispose();
    this.environment.bindings.untrack(this.mount.uri);
    this.mount.dispose();
    this.connection.close();
    void this.environment.secrets.delete(roomKeySecret(this.roomId));
    this.environment.log.info(`Left room ${this.roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
    this.onRoleChanged.clear();
  }
}
