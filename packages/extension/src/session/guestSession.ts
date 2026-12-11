import {
  Compactor,
  Emitter,
  isCreditEmail,
  readRoomMeta,
  GuestAiRoom,
  GuestClassroom,
  RoomTestResults,
  GuestDebugRoom,
  ROOM_MAPS,
  RoomClientError,
  StoredDocs,
  writeCredit,
  type ReviewChanges,
  type RoomMeta,
} from '@coedit/core';
import { canEdit, encodeRoomKey, initCrypto, type Role } from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { CoEditFileSystemProvider, type Mount } from '../fs/coeditFileSystemProvider.js';
import { SharedTexts } from '../files/sharedTexts.js';
import { GuestFiles } from '../guest/guestFiles.js';
import { GuestNotebooks } from '../notebooks/guestNotebooks.js';
import { OfflineEdits } from '../guest/offlineEdits.js';
import { roomKeySecret } from '../identity/deviceKeys.js';
import { GuestRunner } from '../run/guestRunner.js';
import { SessionPresence } from '../presence/sessionPresence.js';
import {
  joinFailureMessage,
  joinNextStep,
  sessionEndReason,
  type JoinNextStep,
} from './closeReasons.js';
import { ConnectionStatus } from './connectionStatus.js';
import { GuestComments } from '../comments/commentService.js';
import { GuestLocks } from '../locks/lockService.js';
import { GuestSuggestions } from '../suggestions/suggestionService.js';
import { suggestionErrorText } from '../suggestions/suggestionText.js';
import { GuestTerminal } from '../terminal/terminalService.js';
import { requestChanges } from '../review/changesShare.js';
import { requestHistory } from '../history/historyShare.js';
import { PortGuest } from '../ports/portGuest.js';
import { lowDataMode } from './networkMode.js';
import type { Invite } from './inviteLink.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
import type {
  Session,
  SessionEnd,
  SessionEnvironment,
  SharedFileEntry,
  StopReason,
} from './session.js';
import { CancelledError, untilAborted, withTimeout } from './timeout.js';

export const HOST_ANSWER_TIMEOUT_MS = 15_000;

export class JoinError extends Error {
  constructor(
    message: string,
    readonly nextStep: JoinNextStep = 'retry',
  ) {
    super(message);
    this.name = 'JoinError';
  }
}

interface KeptParts {
  readonly roomDoc: Y.Doc;
  readonly stored: StoredDocs;
  readonly compactor: Compactor;
}

function publishCredit(roomDoc: Y.Doc, environment: SessionEnvironment): void {
  const email = environment.creditEmail;
  writeCredit(roomDoc, environment.userId, {
    name: environment.displayName,
    email: email !== null && isCreditEmail(email) ? email : null,
  });
}

function isKept(roomDoc: Y.Doc): boolean {
  return readRoomMeta(roomDoc)?.keepAlive === true;
}

export interface JoinCallbacks {
  readonly onWaitingForHost?: () => void;
  readonly signal?: AbortSignal;
}

export class GuestSession implements Session {
  readonly role = 'guest';
  readonly onEnded = new Emitter<SessionEnd>();
  readonly onRoleChanged = new Emitter<Role>();
  readonly status = new ConnectionStatus();
  readonly runs: GuestRunner;
  readonly comments: GuestComments;
  readonly locks: GuestLocks;
  readonly suggestions: GuestSuggestions;
  readonly terminal: GuestTerminal;
  readonly debug: GuestDebugRoom;
  readonly ai: GuestAiRoom;
  readonly classroom: GuestClassroom;
  readonly notebooks: GuestNotebooks;
  readonly tests: RoomTestResults;
  readonly ports: PortGuest;
  readonly onDidChangeRecording = new Emitter<boolean>();
  readonly onDidChangeShared = new Emitter<undefined>();
  private recordingNow = false;
  private readonly historyRequests = new Set<() => void>();
  private readonly stopFollowing: () => void;
  private readonly stopWatchingMeta: () => void;
  private ended = false;
  private sendFailureShown = false;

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
    private readonly kept: KeptParts,
  ) {
    this.stopFollowing = this.status.follow(connection.client);
    this.runs = new GuestRunner({
      roomId,
      roomDoc: kept.roomDoc,
      client: connection.client,
      userId: environment.userId,
      hostUserId: meta.hostUserId,
    });
    this.ports = new PortGuest({
      roomId,
      roomDoc: kept.roomDoc,
      hostUserId: meta.hostUserId,
      client: connection.client,
    });
    this.comments = new GuestComments(
      {
        roomId,
        roomDoc: kept.roomDoc,
        client: connection.client,
        userId: environment.userId,
        displayName: environment.displayName,
      },
      meta.hostUserId,
    );
    this.locks = new GuestLocks(
      {
        roomId,
        roomDoc: kept.roomDoc,
        client: connection.client,
        userId: environment.userId,
        displayName: environment.displayName,
        textOf: (fileId) => texts.get(fileId)?.text ?? null,
      },
      meta.hostUserId,
    );
    this.suggestions = new GuestSuggestions({
      roomId,
      roomDoc: kept.roomDoc,
      client: connection.client,
      userId: environment.userId,
      displayName: environment.displayName,
      textOf: (fileId) => texts.get(fileId)?.text ?? null,
      hostUserId: meta.hostUserId,
      onSendFailed: (error) => {
        environment.log.warn(`A suggestion was not delivered: ${error}`);
        if (!this.sendFailureShown && error !== 'timeout') {
          this.sendFailureShown = true;
          void vscode.window.showWarningMessage(suggestionErrorText(error));
        }
      },
    });
    this.suggestions.onDidChangeMode.on((on) => {
      this.applySuggesting(on, true);
    });
    this.terminal = new GuestTerminal({
      roomId,
      roomDoc: kept.roomDoc,
      client: connection.client,
      userId: environment.userId,
      hostUserId: meta.hostUserId,
    });
    this.ai = new GuestAiRoom({
      roomId,
      roomDoc: kept.roomDoc,
      client: connection.client,
      userId: environment.userId,
      hostUserId: meta.hostUserId,
    });
    this.classroom = new GuestClassroom(
      {
        roomId,
        roomDoc: kept.roomDoc,
        client: connection.client,
        userId: environment.userId,
        hostUserId: meta.hostUserId,
      },
      environment.displayName,
    );
    this.tests = new RoomTestResults(kept.roomDoc);
    this.notebooks = new GuestNotebooks({
      files,
      texts,
      log: environment.log,
      canEdit: () => canEdit(connection.client.role ?? 'viewer') && !this.suggestions.suggesting,
    });
    this.debug = new GuestDebugRoom({
      roomId,
      roomDoc: kept.roomDoc,
      client: connection.client,
      userId: environment.userId,
      hostUserId: meta.hostUserId,
    });
    const metaMap = kept.roomDoc.getMap<unknown>(ROOM_MAPS.meta);
    files.onDidChangePaths.on(() => {
      this.onDidChangeShared.emit(undefined);
    });
    this.recordingNow = readRoomMeta(kept.roomDoc)?.recording === true;
    const onMeta = (): void => {
      this.refreshLink();
      const recording = readRoomMeta(kept.roomDoc)?.recording === true;
      if (recording !== this.recordingNow) {
        this.recordingNow = recording;
        this.onDidChangeRecording.emit(recording);
      }
    };
    metaMap.observe(onMeta);
    this.stopWatchingMeta = () => {
      metaMap.unobserve(onMeta);
    };
    const client = connection.client;
    const refresh = (): void => {
      this.refreshLink();
    };
    client.onParticipantLeft.on(refresh);
    client.onParticipantJoined.on(refresh);
    client.onConnectionChange.on(refresh);
    client.onRoleChanged.on((change) => {
      if (change.userId === environment.userId) {
        if (canEdit(change.role)) {
          publishCredit(kept.roomDoc, environment);
        }
        this.refreshLink();
        this.onRoleChanged.emit(change.role);
      }
    });
    this.status.onChange.on(() => {
      this.offline.setOffline(this.status.state !== 'connected');
    });
    if (this.suggestions.suggesting) {
      this.applySuggesting(true, false);
    }
  }

  private applySuggesting(on: boolean, announce: boolean): void {
    if (this.ended) {
      return;
    }
    const { suggestions, texts, mount } = this;
    if (on) {
      publishCredit(this.kept.roomDoc, this.environment);
      texts.setRedirect({
        textFor: (fileId, live) => suggestions.ensureDraft(fileId, live).draft,
        toLive: (fileId, offset) => suggestions.draftOf(fileId)?.toLive(offset) ?? offset,
        toEditor: (fileId, offset) => suggestions.draftOf(fileId)?.toDraft(offset) ?? offset,
      });
      mount.setDrafts(async (fileId) => {
        const shared = await texts.ensure(fileId);
        return shared === null ? null : suggestions.ensureDraft(fileId, shared.text).draft;
      });
    } else {
      suggestions.closeDrafts();
      texts.setRedirect(null);
      mount.setDrafts(null);
    }
    this.refreshLink();
    if (announce) {
      void vscode.window.showInformationMessage(
        on
          ? `${this.hostName} switched you to suggesting. Your changes are sent as suggestions that the host or an editor accepts.`
          : `${this.hostName} let you edit directly again.`,
      );
    }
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
        ...(callbacks.signal === undefined ? {} : { signal: callbacks.signal }),
      });
    } catch (error) {
      if (callbacks.signal?.aborted === true) {
        throw new CancelledError();
      }
      if (error instanceof RoomClientError && error.close !== null) {
        environment.log.warn(
          `Joining room ${invite.roomId} closed with ${String(error.close.code)} ${error.close.reason}`,
        );
        throw new JoinError(joinFailureMessage(error.close.code), joinNextStep(error.close.code));
      }
      throw error;
    }
    const texts = new SharedTexts(environment.bindings);
    const offline = new OfflineEdits(environment.pendingStore, invite.roomId);
    const stored = new StoredDocs(connection.client);
    const compactor = new Compactor(stored);
    let files: GuestFiles | null = null;
    let mount: Mount | null = null;
    try {
      await environment.secrets.store(roomKeySecret(invite.roomId), encodeRoomKey(invite.key));
      const roomDoc = new Y.Doc({ guid: invite.roomId });
      connection.registry.register(invite.roomId, roomDoc);
      const synced = connection.registry.whenSynced(invite.roomId);
      const keptRoom = stored.load(invite.roomId, roomDoc).then(
        async (state) => (state.available && isKept(roomDoc) ? undefined : synced),
        async () => synced,
      );
      await untilAborted(
        withTimeout(
          Promise.race([synced, keptRoom]),
          HOST_ANSWER_TIMEOUT_MS,
          'The host of this session is not online.',
        ),
        callbacks.signal,
      );
      const meta = readRoomMeta(roomDoc);
      if (meta === null) {
        throw new JoinError('This session is not sharing anything yet. Try again in a moment.');
      }
      if (canEdit(connection.client.role ?? 'viewer')) {
        publishCredit(roomDoc, environment);
      }
      files = new GuestFiles({
        roomId: invite.roomId,
        hostUserId: meta.hostUserId,
        roomDoc,
        connection,
        texts,
        offline,
        uriOf: (path) => CoEditFileSystemProvider.uriFor(invite.roomId, path),
        keptRoom: {
          stored,
          isKept: () => isKept(roomDoc),
          isHostPresent: () => connection.client.participants.has(meta.hostUserId),
        },
        docs: {
          added: (fileId, doc) => {
            compactor.track(fileId, doc);
          },
          removed: (fileId) => {
            compactor.untrack(fileId);
          },
        },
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
        lowData: lowDataMode(),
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
        { roomDoc, stored, compactor },
      );
      session = created;
      created.refreshLink();
      environment.log.info(`Joined room ${invite.roomId} as ${ownRole}`);
      return created;
    } catch (error) {
      mount?.dispose();
      files?.dispose();
      compactor.dispose();
      stored.dispose();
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

  get label(): string {
    return `${this.hostName}'s session`;
  }

  sharedEntries(): SharedFileEntry[] {
    return this.files.entries().map(({ entry }) => ({
      path: entry.path,
      kind: entry.kind,
      protected: entry.protected,
    }));
  }

  uriOfPath(path: string): vscode.Uri {
    return vscode.Uri.joinPath(this.rootUri, ...path.split('/'));
  }

  get recording(): boolean {
    return this.recordingNow;
  }

  async loadHistory(): Promise<string> {
    const request = requestHistory(this.roomId, this.meta.hostUserId, this.connection.client);
    this.historyRequests.add(request.cancel);
    try {
      return await request.result;
    } finally {
      this.historyRequests.delete(request.cancel);
    }
  }

  async loadChanges(): Promise<ReviewChanges> {
    const request = requestChanges(this.roomId, this.meta.hostUserId, this.connection.client);
    this.historyRequests.add(request.cancel);
    try {
      return await request.result;
    } finally {
      this.historyRequests.delete(request.cancel);
    }
  }

  get isKeptRoom(): boolean {
    return isKept(this.kept.roomDoc);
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
    const kept = this.isKeptRoom;
    this.mount.setReadOnly((away && !kept) || (!canEdit(role) && !this.suggestions.suggesting));
    this.kept.compactor.setEnabled(kept && canEdit(role));
    if (away && !wasAway) {
      void vscode.window.showWarningMessage(
        kept
          ? `${this.hostName} is away. Keep editing: your changes are saved encrypted on the server until they come back. Creating, renaming and deleting files waits for them.`
          : `${this.hostName} lost their connection. Files are read-only until they come back.`,
      );
    } else if (!away && wasAway) {
      void vscode.window.showInformationMessage(
        kept
          ? `${this.hostName} is back and is reviewing the changes made while they were away.`
          : `${this.hostName} is back. You can edit again.`,
      );
    }
  }

  private finish(end: SessionEnd): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.stopFollowing();
    this.stopWatchingMeta();
    this.runs.dispose();
    this.comments.dispose();
    this.locks.dispose();
    this.suggestions.dispose();
    this.terminal.dispose();
    this.debug.dispose();
    this.ai.dispose();
    this.classroom.dispose();
    this.notebooks.dispose();
    this.tests.dispose();
    this.ports.dispose();
    for (const cancel of this.historyRequests) {
      cancel();
    }
    this.historyRequests.clear();
    this.onDidChangeRecording.clear();
    this.onDidChangeShared.clear();
    this.kept.compactor.dispose();
    this.kept.stored.dispose();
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
