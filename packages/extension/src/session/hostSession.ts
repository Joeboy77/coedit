import { Emitter, writeManifestEntry, writeRoomMeta } from '@coedit/core';
import {
  encodeRoomKey,
  generateRoomKey,
  initCrypto,
  PROTOCOL_VERSION,
  randomId,
  type GuestRole,
  type Role,
} from '@coedit/protocol';
import type * as vscode from 'vscode';
import * as Y from 'yjs';
import { roomKeySecret } from '../identity/deviceKeys.js';
import { SessionPresence } from '../presence/sessionPresence.js';
import { formatInviteLink } from './inviteLink.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
import { sessionEndReason } from './closeReasons.js';
import type { Session, SessionEnd, SessionEnvironment } from './session.js';

const encoder = new TextEncoder();

function sharedPathOf(uri: vscode.Uri): string {
  const name = uri.path.split('/').pop() ?? '';
  return name === '' || name === '.' || name === '..' ? 'shared.txt' : name;
}

export class HostSession implements Session {
  readonly role = 'host';
  readonly onEnded = new Emitter<SessionEnd>();
  private ended = false;

  private constructor(
    readonly roomId: string,
    readonly inviteLink: string,
    readonly fileId: string,
    private readonly sharedUri: vscode.Uri,
    private readonly connection: RoomConnection,
    readonly presence: SessionPresence,
    private readonly environment: SessionEnvironment,
  ) {}

  static async start(
    document: vscode.TextDocument,
    environment: SessionEnvironment,
  ): Promise<HostSession> {
    await initCrypto();
    const room = await environment.api.createRoom(environment.token);
    const { roomId } = room;
    const fileId = randomId();
    const key = generateRoomKey();
    const initialText = document.getText();

    const roomDoc = new Y.Doc({ guid: roomId });
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: environment.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: 'file',
    });
    writeManifestEntry(roomDoc, fileId, {
      path: sharedPathOf(document.uri),
      kind: 'text',
      size: encoder.encode(initialText).byteLength,
      readOnly: false,
      protected: false,
    });
    const fileDoc = new Y.Doc({ guid: fileId });
    fileDoc.getText('content').insert(0, initialText);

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
    await environment.secrets.store(roomKeySecret(roomId), encodeRoomKey(key));
    connection.registry.register(roomId, roomDoc);
    connection.registry.register(fileId, fileDoc);
    const text = fileDoc.getText('content');
    environment.bindings.track(document.uri, text);
    const presence = new SessionPresence({
      connection,
      roomId,
      roomDoc,
      userId: environment.userId,
      displayName: environment.displayName,
      shared: { fileId, uri: document.uri, text },
    });
    const created = new HostSession(
      roomId,
      formatInviteLink({
        serverUrl: environment.serverUrl,
        roomId,
        inviteToken: room.invite.inviteToken,
        key,
      }),
      fileId,
      document.uri,
      connection,
      presence,
      environment,
    );
    session = created;
    connection.client.onJoinRequest.on((request) => {
      void created.answer(request.userId, environment.approvals.ask(request));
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

  end(): void {
    this.finish({ reason: 'ended_by_user' });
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
    this.presence.dispose();
    environment.bindings.untrack(this.sharedUri);
    this.connection.close();
    if (end.reason === 'ended_by_user') {
      void environment.api.deleteRoom(environment.token, this.roomId).catch(() => undefined);
    }
    void environment.secrets.delete(roomKeySecret(this.roomId));
    environment.log.info(`Stopped hosting room ${this.roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
  }
}
