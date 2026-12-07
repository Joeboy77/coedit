import { Emitter, readManifest, readRoomMeta } from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { SessionPresence } from '../presence/sessionPresence.js';
import type { CoEditFileSystemProvider, Mount } from '../fs/coeditFileSystemProvider.js';
import type { JoinCode } from './joinCode.js';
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

export class GuestSession implements Session {
  readonly role = 'guest';
  readonly onEnded = new Emitter<SessionEnd>();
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
    code: JoinCode,
    environment: SessionEnvironment,
    fileSystem: CoEditFileSystemProvider,
  ): Promise<GuestSession> {
    await initCrypto();
    let session: GuestSession | null = null;
    const connection = await openRoomConnection(environment, code.roomId, code.key, () => {
      session?.finish({ reason: 'connection_lost' });
    });
    try {
      const roomDoc = new Y.Doc({ guid: code.roomId });
      connection.registry.register(code.roomId, roomDoc);
      await withTimeout(
        connection.registry.whenSynced(code.roomId),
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
      const mount = fileSystem.mount(code.roomId, entry.path, text);
      environment.bindings.track(mount.uri, text);
      const document = await vscode.workspace.openTextDocument(mount.uri);
      const presence = new SessionPresence({
        connection,
        roomId: code.roomId,
        roomDoc,
        userId: environment.userId,
        displayName: environment.displayName,
        shared: { fileId, uri: mount.uri, text },
      });
      const created = new GuestSession(
        code.roomId,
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
      environment.log.info(`Joined room ${code.roomId}`);
      return created;
    } catch (error) {
      connection.close();
      throw error;
    }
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
    this.environment.log.info(`Left room ${this.roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
  }
}
