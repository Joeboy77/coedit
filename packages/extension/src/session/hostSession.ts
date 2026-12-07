import { Emitter, writeRoomMeta, type RoomMeta } from '@coedit/core';
import {
  encodeRoomKey,
  generateRoomKey,
  initCrypto,
  PROTOCOL_VERSION,
  type GuestRole,
  type Role,
} from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { SharedTexts } from '../files/sharedTexts.js';
import { canonicalRoot } from '../host/canonicalRoot.js';
import { HostFiles, type HostScope } from '../host/hostFiles.js';
import { roomKeySecret } from '../identity/deviceKeys.js';
import { SessionPresence } from '../presence/sessionPresence.js';
import { formatInviteLink } from './inviteLink.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
import { sessionEndReason } from './closeReasons.js';
import { ConnectionStatus } from './connectionStatus.js';
import type { Session, SessionEnd, SessionEnvironment, StopReason } from './session.js';

export interface ShareRequest {
  readonly scope: HostScope;
  readonly focus?: vscode.Uri;
}

function scopeKindOf(scope: HostScope): RoomMeta['scopeKind'] {
  if (scope.onlyFiles === undefined) {
    return 'folder';
  }
  return scope.onlyFiles.size === 1 ? 'file' : 'files';
}

function autoSaveEnabled(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('autoSaveSharedFiles', true);
}

export class HostSession implements Session {
  readonly role = 'host';
  readonly onEnded = new Emitter<SessionEnd>();
  readonly status = new ConnectionStatus();
  private readonly stopFollowing: () => void;
  private ended = false;

  private constructor(
    readonly roomId: string,
    readonly inviteLink: string,
    readonly scope: HostScope,
    readonly files: HostFiles,
    readonly texts: SharedTexts,
    private readonly connection: RoomConnection,
    readonly presence: SessionPresence,
    private readonly environment: SessionEnvironment,
  ) {
    this.stopFollowing = this.status.follow(connection.client);
  }

  static async start(request: ShareRequest, environment: SessionEnvironment): Promise<HostSession> {
    await initCrypto();
    const room = await environment.api.createRoom(environment.token);
    const { roomId } = room;
    const key = generateRoomKey();
    environment.log.protect(encodeRoomKey(key));
    environment.log.protect(room.hostToken);
    environment.log.protect(room.invite.inviteToken);
    const roomDoc = new Y.Doc({ guid: roomId });
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: environment.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: scopeKindOf(request.scope),
    });

    let session: HostSession | null = null;
    let connection: RoomConnection;
    try {
      connection = await openRoomConnection(environment, {
        roomId,
        key,
        credential: { kind: 'host', hostToken: room.hostToken },
        onClose: (info) => {
          session?.finish({ reason: sessionEndReason(info.code) });
        },
      });
    } catch (error) {
      await environment.api.deleteRoom(environment.token, roomId).catch(() => undefined);
      throw error;
    }
    const texts = new SharedTexts(environment.bindings);
    let files: HostFiles;
    try {
      connection.registry.register(roomId, roomDoc);
      files = await HostFiles.start({
        scope: request.scope,
        rootAliases: [await canonicalRoot(request.scope.root)],
        roomId,
        roomDoc,
        connection,
        texts,
        log: environment.log,
        autoSave: autoSaveEnabled(),
        confirmRuleChange: (path) => environment.approvals.confirmRuleChange(path),
      });
      if (request.focus !== undefined) {
        await texts.request(request.focus);
      }
    } catch (error) {
      texts.dispose();
      connection.close();
      await environment.api.deleteRoom(environment.token, roomId).catch(() => undefined);
      throw error;
    }
    await environment.secrets.store(roomKeySecret(roomId), encodeRoomKey(key));
    const presence = new SessionPresence({
      connection,
      roomId,
      roomDoc,
      userId: environment.userId,
      displayName: environment.displayName,
      texts,
    });
    const created = new HostSession(
      roomId,
      formatInviteLink({
        serverUrl: environment.serverUrl,
        roomId,
        inviteToken: room.invite.inviteToken,
        key,
      }),
      request.scope,
      files,
      texts,
      connection,
      presence,
      environment,
    );
    session = created;
    connection.client.onJoinRequest.on((joinRequest) => {
      void created.answer(joinRequest.userId, environment.approvals.ask(joinRequest));
    });
    connection.client.onJoinCancelled.on((userId) => {
      environment.approvals.cancel(userId);
    });
    environment.log.info(`Hosting room ${roomId}`);
    return created;
  }

  roleOf(userId: string): Role | null {
    return this.connection.client.roleOf(userId);
  }

  setRole(userId: string, role: GuestRole): void {
    this.connection.client.sendControl('role-set', { userId, role });
  }

  remove(userId: string): void {
    this.connection.client.sendControl('remove', { userId });
  }

  end(reason: StopReason = 'ended_by_user'): void {
    this.finish({ reason });
  }

  private async answer(
    userId: string,
    decision: Promise<{ accept: boolean; role: GuestRole } | null>,
  ): Promise<void> {
    const answer = await decision;
    if (answer !== null && !this.ended) {
      this.connection.client.sendControl('join-decision', { userId, ...answer });
    }
  }

  private finish(end: SessionEnd): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    const { environment } = this;
    this.stopFollowing();
    this.status.dispose();
    this.presence.dispose();
    this.files.dispose();
    this.texts.dispose();
    this.connection.close();
    if (end.reason === 'ended_by_user' || end.reason === 'window_closed') {
      void environment.api.deleteRoom(environment.token, this.roomId).catch(() => undefined);
    }
    void environment.secrets.delete(roomKeySecret(this.roomId));
    environment.log.info(`Stopped hosting room ${this.roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
  }
}
