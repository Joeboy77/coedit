import { Emitter, writeManifestEntry, writeRoomMeta } from '@coedit/core';
import { generateRoomKey, initCrypto, PROTOCOL_VERSION, randomId } from '@coedit/protocol';
import type * as vscode from 'vscode';
import * as Y from 'yjs';
import { SessionPresence } from '../presence/sessionPresence.js';
import { formatJoinCode } from './joinCode.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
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
    readonly joinCode: string,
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
    const roomId = randomId();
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
    const connection = await openRoomConnection(environment, roomId, key, () => {
      session?.finish({ reason: 'connection_lost' });
    });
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
    session = new HostSession(
      roomId,
      formatJoinCode({ roomId, key }),
      fileId,
      document.uri,
      connection,
      presence,
      environment,
    );
    environment.log.info(`Hosting room ${roomId}`);
    return session;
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
    this.environment.bindings.untrack(this.sharedUri);
    this.connection.close();
    this.environment.log.info(`Stopped hosting room ${this.roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
  }
}
