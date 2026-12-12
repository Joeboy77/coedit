import {
  Compactor,
  Emitter,
  readCredits,
  readManifest,
  readRoomMeta,
  AI_REQUESTS_PER_HOUR,
  aiName,
  HostAiRoom,
  HostClassroom,
  HostTestResults,
  RoomTestResults,
  HostDebugRoom,
  writeCredit,
  toBase64,
  type AiFileChange,
  type AiState,
  ROOM_MAPS,
  StoredDocs,
  UpdateAuthors,
  writeRoomMeta,
  type Contributor,
  type RoomClient,
  type ReviewChanges,
  type RoomMeta,
  type Unsubscribe,
} from '@coedit/core';
import {
  encodeRoomKey,
  generateRoomKey,
  initCrypto,
  PROTOCOL_VERSION,
  type GuestRole,
  type Role,
  type RoomRestriction,
  aiProviderAllowed,
  type AiPolicyInfo,
} from '@coedit/protocol';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { SharedTexts } from '../files/sharedTexts.js';
import { canonicalRoot } from '../host/canonicalRoot.js';
import {
  FileServiceError,
  HostFiles,
  maxTextBytes,
  type DocTracker,
  type HostScope,
} from '../host/hostFiles.js';
import type { KeptRoom } from '../host/keptRooms.js';
import {
  mergeOnReturn,
  summarizeReturn,
  type LeftFile,
  type MergedFile,
} from '../host/returnMerge.js';
import { roomKeySecret } from '../identity/deviceKeys.js';
import { HostRunner } from '../run/hostRunner.js';
import { HostNotebooks } from '../notebooks/hostNotebooks.js';
import { HostTestReports } from '../tests/hostTestReports.js';
import { DEFAULT_REPORT_PATTERNS } from '../tests/reportPaths.js';
import { readMasker, readRunDefinitions, watchRunInputs } from '../run/runInputs.js';
import type { RunService } from '@coedit/core';
import { SessionPresence } from '../presence/sessionPresence.js';
import {
  DEFAULT_INVITE_EXPIRY,
  EXPIRY_SECONDS,
  HostInvites,
  INVITE_EXPIRIES,
  issued,
  type InviteExpiry,
  type InviteState,
  type IssuedInvite,
} from './hostInvites.js';
import { lowDataMode } from './networkMode.js';
import { formatInviteLink } from './inviteLink.js';
import { HostComments } from '../comments/commentService.js';
import { HostLocks } from '../locks/lockService.js';
import { HostSuggestions } from '../suggestions/suggestionService.js';
import { HostTerminal } from '@coedit/core';
import { HostDebugger } from '../debug/hostDebugger.js';
import { AI_CREDIT_EMAIL } from '../ai/aiPrompt.js';
import { AI_FORBIDDEN, AI_PROVIDER_FORBIDDEN } from '../ai/aiText.js';
import { HostAi, type AiModel } from '../ai/hostAi.js';
import { startShell, shellName } from '../terminal/shell.js';
import { HistoryRecorder } from '../history/historyRecorder.js';
import { HistorySharer } from '../history/historyShare.js';
import { PortHost } from '../ports/portHost.js';
import { labelOf } from '../host/shareRequests.js';
import { sameScope, type ScopePaths } from '../host/scopePaths.js';
import { loadGitApi } from '../git/gitApi.js';
import { ChangesSharer } from '@coedit/core';
import { collectChanges } from '../review/collectChanges.js';
import { repositoryChanges } from '../review/gitChanges.js';
import { locatedThreads } from '../comments/commentExport.js';
import { SessionTracker } from '../summary/sessionTracker.js';
import type { AcceptedChange, AiRequest, SessionSummary } from '../summary/summaryText.js';
import { openRoomConnection, type RoomConnection } from './roomConnection.js';
import { sessionEndReason } from './closeReasons.js';
import { ConnectionStatus } from './connectionStatus.js';
import type {
  JoinDecision,
  Session,
  SessionEnd,
  SessionEnvironment,
  SharedFileEntry,
  StopReason,
} from './session.js';

export const CHECKPOINT_DELAY_MS = 2_000;

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class KeptRoomGoneError extends Error {
  constructor() {
    super('The CoEdit server no longer has this room.');
    this.name = 'KeptRoomGoneError';
  }
}

export interface ShareRequest {
  readonly scope: HostScope;
  readonly focus?: vscode.Uri;
}

interface Holder {
  session: HostSession | null;
  closed: boolean;
}

interface HostRoom {
  readonly roomId: string;
  readonly hostToken: string;
  readonly invites: InviteState;
  readonly key: Uint8Array;
  readonly roomDoc: Y.Doc;
  readonly connection: RoomConnection;
  readonly stored: StoredDocs;
  readonly scope: HostScope;
  readonly keepAlive: boolean;
  readonly preloaded?: ReadonlyMap<string, Y.Doc>;
  readonly focus?: vscode.Uri;
}

export interface AuthoredChange {
  readonly fileId: string;
  readonly userIds: readonly string[];
}

interface HostParts {
  readonly files: HostFiles;
  readonly texts: SharedTexts;
  readonly presence: SessionPresence;
  readonly compactor: Compactor;
  readonly stopAuthors: Unsubscribe;
  readonly authored: Emitter<AuthoredChange>;
  readonly runner: HostRunner;
  readonly runInputs: vscode.Disposable;
  readonly recorder: HistoryRecorder;
  readonly stopPaths: () => void;
  readonly notebooks: HostNotebooks;
  readonly tracker: SessionTracker;
}

interface KeptMerge {
  readonly files: MergedFile[];
  readonly updates: number;
  readonly senders: ReadonlySet<string>;
  readonly fileSenders: ReadonlyMap<string, readonly string[]>;
}

function contributorOf(
  roomDoc: Y.Doc,
  client: Pick<RoomClient, 'profileOf'>,
  userId: string,
): Contributor {
  const credit = readCredits(roomDoc).get(userId);
  const profile = client.profileOf(userId);
  return {
    userId,
    name: credit?.name ?? profile?.name ?? 'Collaborator',
    email: credit?.email ?? null,
    githubLogin: profile?.github?.login ?? null,
  };
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const KEEPING_REASONS: ReadonlySet<SessionEnd['reason']> = new Set([
  'window_closed',
  'stepped_away',
  'connection_lost',
  'host_left',
]);

const DELETING_REASONS: ReadonlySet<SessionEnd['reason']> = new Set([
  'ended_by_user',
  'window_closed',
  'stepped_away',
]);

function scopeKindOf(scope: HostScope): RoomMeta['scopeKind'] {
  if (scope.onlyPaths === undefined) {
    return 'folder';
  }
  return scope.onlyPaths.size === 1 ? 'file' : 'files';
}

function autoSaveEnabled(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('autoSaveSharedFiles', true);
}

function aiRequestsPerHour(): number {
  const value = vscode.workspace
    .getConfiguration('coedit')
    .get<number>('ai.requestsPerHour', AI_REQUESTS_PER_HOUR);
  return Number.isFinite(value)
    ? Math.min(1_000, Math.max(1, Math.floor(value)))
    : AI_REQUESTS_PER_HOUR;
}

function aiCoAuthor(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('ai.coAuthor', true);
}

function recordHistoryByDefault(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('recordHistory', true);
}

function keepAliveByDefault(): boolean {
  return vscode.workspace.getConfiguration('coedit').get<boolean>('keepAliveDefault', false);
}

export function configuredInviteExpiry(): InviteExpiry {
  const value = vscode.workspace.getConfiguration('coedit').get<string>('inviteExpiry');
  return INVITE_EXPIRIES.find((expiry) => expiry === value) ?? DEFAULT_INVITE_EXPIRY;
}

function scopeOf(kept: KeptRoom): HostScope {
  const root = vscode.Uri.parse(kept.root);
  return {
    root,
    ...(kept.onlyPaths === null ? {} : { onlyPaths: new Set(kept.onlyPaths) }),
    ...(kept.excluded.length === 0 ? {} : { excluded: new Set(kept.excluded) }),
  };
}

function uriIn(root: vscode.Uri, path: string): vscode.Uri {
  return vscode.Uri.joinPath(root, ...path.split('/'));
}

function openDocument(uri: vscode.Uri): vscode.TextDocument | null {
  const key = uri.toString();
  return (
    vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === key && !candidate.isClosed,
    ) ?? null
  );
}

async function readLocal(uri: vscode.Uri): Promise<string | null> {
  const document = openDocument(uri);
  if (document?.isDirty === true) {
    return document.getText();
  }
  return vscode.workspace.fs.readFile(uri).then(
    (bytes) => decoder.decode(bytes),
    () => null,
  );
}

async function mergeKeptFiles(
  stored: StoredDocs,
  roomDoc: Y.Doc,
  scope: HostScope,
  left: ReadonlyMap<string, LeftFile>,
): Promise<KeptMerge> {
  const files: MergedFile[] = [];
  const senders = new Set<string>();
  const fileSenders = new Map<string, readonly string[]>();
  let updates = 0;
  for (const [fileId, entry] of readManifest(roomDoc)) {
    if (entry.kind !== 'text' || entry.protected) {
      continue;
    }
    const state = await stored.read(fileId);
    const disk = state.available ? await readLocal(uriIn(scope.root, entry.path)) : null;
    if (disk === null) {
      continue;
    }
    updates += state.loggedUpdates;
    fileSenders.set(fileId, state.senders);
    for (const sender of state.senders) {
      senders.add(sender);
    }
    files.push(
      mergeOnReturn({
        fileId,
        path: entry.path,
        left: left.get(fileId) ?? null,
        stored: state,
        disk,
      }),
    );
  }
  return { files, updates, senders, fileSenders };
}

const MERGED_WRITE_ATTEMPTS = 10;
const MERGED_WRITE_RETRY_MS = 100;

async function replaceDocumentText(document: vscode.TextDocument, text: string): Promise<boolean> {
  for (let attempt = 0; attempt < MERGED_WRITE_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, MERGED_WRITE_RETRY_MS));
    }
    const edit = new vscode.WorkspaceEdit();
    edit.replace(
      document.uri,
      new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)),
      text,
    );
    if (await vscode.workspace.applyEdit(edit)) {
      return true;
    }
  }
  return false;
}

async function writeMerged(root: vscode.Uri, files: readonly MergedFile[]): Promise<void> {
  for (const file of files) {
    const uri = uriIn(root, file.path);
    const document = openDocument(uri);
    if (document !== null) {
      if (!(await replaceDocumentText(document, file.merged))) {
        throw new Error(`Could not update ${file.path}. Close it and resume again.`);
      }
      if (await document.save()) {
        continue;
      }
    }
    await vscode.workspace.fs.writeFile(uri, encoder.encode(file.merged));
  }
}

export class HostSession implements Session {
  readonly role = 'host';
  readonly onEnded = new Emitter<SessionEnd>();
  readonly onKeepAliveChanged = new Emitter<boolean>();
  readonly onRestrictionChanged = new Emitter<RoomRestriction | null>();
  readonly status = new ConnectionStatus();
  readonly files: HostFiles;
  readonly texts: SharedTexts;
  readonly presence: SessionPresence;
  readonly runner: HostRunner;
  readonly notebooks: HostNotebooks;
  private readonly changes: SessionTracker;
  private readonly accepted: AcceptedChange[] = [];
  private readonly asked: AiRequest[] = [];
  private readonly met = new Set<string>();
  private readonly startedAt = Date.now();
  private ending: SessionSummary | null = null;
  private readonly compactor: Compactor;
  private readonly stopAuthors: Unsubscribe;
  readonly onDidAuthor: Emitter<AuthoredChange>;
  private readonly runInputs: vscode.Disposable;
  private readonly stopFollowing: () => void;
  private readonly invites: HostInvites;
  readonly comments: HostComments;
  readonly locks: HostLocks;
  readonly suggestions: HostSuggestions;
  readonly terminal: HostTerminal;
  readonly debug: HostDebugRoom;
  private readonly debugger: HostDebugger;
  readonly ai: HostAiRoom;
  readonly classroom: HostClassroom;
  readonly tests: RoomTestResults;
  private readonly testResults: HostTestResults;
  private readonly testReports: HostTestReports;
  private agent: HostAi | null = null;
  readonly onDidChangeRecording = new Emitter<boolean>();
  readonly onDidChangeShared = new Emitter<undefined>();
  readonly onDidChangeInvites = new Emitter<undefined>();
  private readonly stopWatchingShared: () => void;
  private readonly recorder: HistoryRecorder;
  private readonly stopPaths: () => void;
  private readonly sharer: HistorySharer;
  private readonly changesSharer: ChangesSharer;
  readonly ports: PortHost;
  private keepAliveOn = false;
  private restrictionValue: RoomRestriction | null = null;
  private checkpointTimer: ReturnType<typeof setTimeout> | null = null;
  private keepAliveWork: Promise<void> = Promise.resolve();
  private settling: Promise<void> = Promise.resolve();
  private ended = false;

  private constructor(
    private readonly room: HostRoom,
    parts: HostParts,
    private readonly environment: SessionEnvironment,
  ) {
    this.comments = new HostComments({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      displayName: environment.displayName,
      flush: () => {
        room.connection.registry.flush();
      },
    });
    this.locks = new HostLocks({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      displayName: environment.displayName,
      textOf: (fileId) => parts.texts.get(fileId)?.text ?? null,
      load: async (fileId) => (await parts.texts.ensure(fileId))?.text ?? null,
      applied: room.connection.registry.onApplied,
      textChanged: parts.texts.onDidChangeText,
      flush: () => {
        room.connection.registry.flush();
      },
      onReverted: (lock, from) => {
        const name = room.connection.client.profileOf(from)?.name ?? 'A guest';
        environment.log.warn(
          `Reverted an edit by ${name} inside a line lock held by ${lock.name}.`,
        );
        parts.tracker.undone(lock.fileId, from);
      },
    });
    this.suggestions = new HostSuggestions({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      displayName: environment.displayName,
      textOf: (fileId) => parts.texts.get(fileId)?.text ?? null,
      load: async (fileId) => (await parts.texts.ensure(fileId))?.text ?? null,
      setRole: (userId, role) => {
        this.setRole(userId, role);
      },
      credit: (fileId, authorId) => {
        this.creditFile(fileId, authorId);
      },
      locked: (userId, fileId, edit) => this.locks.lockAgainst(userId, fileId, edit) !== null,
      flush: () => {
        room.connection.registry.flush();
      },
    });
    this.terminal = new HostTerminal({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      hostUserId: environment.userId,
      displayName: environment.displayName,
      shellName: shellName(),
      readMasker: () =>
        readMasker(room.scope.root, parts.files.protectedFilePaths(), () => undefined),
      startShell: (handlers) => startShell(room.scope.root.fsPath, handlers),
    });
    this.debug = new HostDebugRoom({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      hostUserId: environment.userId,
    });
    this.debugger = new HostDebugger({
      room: this.debug,
      placeOf: (uri) => parts.files.placeOf(uri),
      uriOfFile: (fileId) => parts.files.uriOfFile(fileId),
      readMasker: () =>
        readMasker(room.scope.root, parts.files.protectedFilePaths(), () => undefined),
    });
    this.classroom = new HostClassroom({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      hostUserId: environment.userId,
      displayName: environment.displayName,
    });
    this.tests = new RoomTestResults(room.roomDoc);
    this.testResults = new HostTestResults(room.roomDoc);
    this.testReports = new HostTestReports({
      root: room.scope.root,
      results: this.testResults,
      sharedTexts: () =>
        new Map(parts.files.sharedTextFiles().map(({ fileId, path }) => [path, fileId])),
      readMask: async () => {
        const masker = await readMasker(
          room.scope.root,
          parts.files.protectedFilePaths(),
          () => undefined,
        );
        return (text) => masker.mask(text);
      },
      log: environment.log,
      enabled: () =>
        vscode.workspace.getConfiguration('coedit').get<boolean>('shareTestResults', true),
      patterns: () =>
        vscode.workspace
          .getConfiguration('coedit')
          .get<string[]>('testReports', [...DEFAULT_REPORT_PATTERNS]),
    });
    this.ai = new HostAiRoom({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
      userId: environment.userId,
      hostUserId: environment.userId,
      displayName: environment.displayName,
      limit: aiRequestsPerHour,
    });
    this.invites = new HostInvites(
      {
        create: async (ttlSeconds) => {
          const invite = await environment.api.createInvite(
            await environment.refreshToken(),
            room.roomId,
            ttlSeconds,
          );
          environment.log.protect(invite.inviteToken);
          return invite;
        },
        revoke: async (inviteId) => {
          await environment.api.revokeInvite(
            await environment.refreshToken(),
            room.roomId,
            inviteId,
          );
        },
      },
      room.invites,
    );
    this.files = parts.files;
    this.texts = parts.texts;
    this.presence = parts.presence;
    this.compactor = parts.compactor;
    this.stopAuthors = parts.stopAuthors;
    this.onDidAuthor = parts.authored;
    this.runner = parts.runner;
    this.notebooks = parts.notebooks;
    this.changes = parts.tracker;
    this.suggestions.onDidAccept.on(({ suggestion, reviewerId }) => {
      this.accepted.push({
        path: this.texts.pathOf(suggestion.fileId) ?? 'a file that is no longer shared',
        author: suggestion.name,
        acceptedBy: this.changes.nameOf(reviewerId),
        original: suggestion.original,
        insert: suggestion.insert,
      });
    });
    this.ai.onDidAsk.on((ask) => {
      this.asked.push({
        name: ask.name,
        text: ask.text,
        path: ask.fileId === null ? null : this.texts.pathOf(ask.fileId),
      });
    });
    this.runInputs = parts.runInputs;
    this.recorder = parts.recorder;
    this.stopPaths = parts.stopPaths;
    this.ports = new PortHost({
      roomId: room.roomId,
      roomDoc: room.roomDoc,
      client: room.connection.client,
    });
    this.sharer = new HistorySharer(room.roomId, room.connection.client, {
      recording: () => this.recorder.enabled,
      size: () => this.historySize(),
      text: () => this.historyText(),
      confirm: (name) => environment.approvals.confirmHistoryShare(name),
    });
    this.changesSharer = new ChangesSharer(room.roomId, room.connection.client, {
      confirm: (name) => environment.approvals.confirmChangesShare(name),
      collect: () => this.collectChanges(),
    });
    this.stopFollowing = this.status.follow(room.connection.client);
    const manifest = room.roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
    const sharedChanged = (): void => {
      this.onDidChangeShared.emit(undefined);
    };
    manifest.observe(sharedChanged);
    this.stopWatchingShared = () => {
      manifest.unobserve(sharedChanged);
    };
  }

  static async start(request: ShareRequest, environment: SessionEnvironment): Promise<HostSession> {
    await initCrypto();
    const created = await environment.api.createRoom(environment.token);
    const { roomId } = created;
    const key = generateRoomKey();
    environment.log.protect(encodeRoomKey(key));
    environment.log.protect(created.hostToken);
    environment.log.protect(created.invite.inviteToken);
    const createdAt = Date.now();
    let invites: InviteState = {
      issued: [issued(created.invite, createdAt)],
      currentId: created.invite.inviteId,
    };
    const roomDoc = new Y.Doc({ guid: roomId });
    writeRoomMeta(roomDoc, {
      protocolVersion: PROTOCOL_VERSION,
      hostUserId: environment.userId,
      createdAt: Date.now(),
      keepAlive: false,
      scopeKind: scopeKindOf(request.scope),
      recording: recordHistoryByDefault(),
    });
    const holder: Holder = { session: null, closed: false };
    let connection: RoomConnection;
    try {
      invites = await HostSession.firstInvites(
        environment,
        roomId,
        created.invite.inviteId,
        invites,
      );
      connection = await HostSession.connect(environment, roomId, key, created.hostToken, holder);
    } catch (error) {
      await environment.api.deleteRoom(environment.token, roomId).catch(() => undefined);
      throw error;
    }
    const stored = new StoredDocs(connection.client);
    let session: HostSession;
    try {
      session = await HostSession.assemble(
        {
          roomId,
          hostToken: created.hostToken,
          invites,
          key,
          roomDoc,
          connection,
          stored,
          scope: request.scope,
          keepAlive: false,
          ...(request.focus === undefined ? {} : { focus: request.focus }),
        },
        environment,
        holder,
      );
    } catch (error) {
      await environment.api.deleteRoom(environment.token, roomId).catch(() => undefined);
      throw error;
    }
    if (keepAliveByDefault()) {
      void session.setKeepAlive(true).catch((error: unknown) => {
        environment.log.warn(`Could not keep room ${roomId} alive: ${messageOf(error)}`);
        void vscode.window.showWarningMessage(
          'This CoEdit server cannot keep rooms alive, so the room ends when you leave.',
        );
      });
    }
    return session;
  }

  static async resume(
    kept: KeptRoom,
    environment: SessionEnvironment,
  ): Promise<HostSession | null> {
    await initCrypto();
    environment.log.protect(encodeRoomKey(kept.key));
    environment.log.protect(kept.hostToken);
    for (const invite of kept.invites.issued) {
      environment.log.protect(invite.inviteToken);
    }
    const holder: Holder = { session: null, closed: false };
    const connection = await HostSession.connect(
      environment,
      kept.roomId,
      kept.key,
      kept.hostToken,
      holder,
    );
    const stored = new StoredDocs(connection.client);
    try {
      const roomDoc = new Y.Doc({ guid: kept.roomId });
      const roomState = await stored.load(kept.roomId, roomDoc);
      if (!roomState.available || readRoomMeta(roomDoc) === null) {
        throw new KeptRoomGoneError();
      }
      const scope = scopeOf(kept);
      const merge = await mergeKeptFiles(
        stored,
        roomDoc,
        scope,
        await environment.leaveStore.read(kept.roomId),
      );
      const changed = merge.files.filter(
        (file) => file.change === 'guests' || file.change === 'both',
      );
      if (changed.length > 0) {
        const people = [...merge.senders]
          .filter((userId) => userId !== environment.userId)
          .map((userId) => connection.client.profileOf(userId)?.name ?? 'a guest');
        const approved = await environment.approvals.reviewReturn({
          root: scope.root,
          summary: summarizeReturn(merge.files, merge.updates),
          people: [...new Set(people)],
          files: changed,
        });
        if (!approved || holder.closed) {
          stored.dispose();
          connection.close();
          return null;
        }
        await writeMerged(scope.root, changed);
      }
      const session = await HostSession.assemble(
        {
          roomId: kept.roomId,
          hostToken: kept.hostToken,
          invites: kept.invites,
          key: kept.key,
          roomDoc,
          connection,
          stored,
          scope,
          keepAlive: true,
          preloaded: new Map(merge.files.map((file) => [file.fileId, file.doc])),
        },
        environment,
        holder,
      );
      for (const file of changed) {
        const senders = (merge.fileSenders.get(file.fileId) ?? []).filter(
          (userId) => userId !== environment.userId,
        );
        session.changes.returned(file.fileId, file.disk, senders);
        const people = senders.map((userId) => contributorOf(roomDoc, connection.client, userId));
        await environment.authorship
          .record(uriIn(scope.root, file.path), people)
          .catch(() => undefined);
      }
      return session;
    } catch (error) {
      stored.dispose();
      connection.close();
      throw error;
    }
  }

  private static async connect(
    environment: SessionEnvironment,
    roomId: string,
    key: Uint8Array,
    hostToken: string,
    holder: Holder,
  ): Promise<RoomConnection> {
    return openRoomConnection(environment, {
      roomId,
      key,
      credential: { kind: 'host', hostToken },
      onClose: (info) => {
        holder.closed = true;
        holder.session?.finish({ reason: sessionEndReason(info.code) });
      },
    });
  }

  private static async assemble(
    room: HostRoom,
    environment: SessionEnvironment,
    holder: Holder,
  ): Promise<HostSession> {
    const { connection, roomId, roomDoc } = room;
    const texts = new SharedTexts(environment.bindings);
    const compactor = new Compactor(room.stored);
    compactor.track(roomId, roomDoc);
    const nameOf = (userId: string): string | null =>
      userId === environment.userId
        ? environment.displayName
        : (connection.client.profileOf(userId)?.name ??
          readCredits(roomDoc).get(userId)?.name ??
          null);
    const summaryTracker = new SessionTracker({
      roomDoc,
      hostUserId: environment.userId,
      applied: connection.registry.onApplied,
      nameOf,
    });
    const recorder = new HistoryRecorder({
      roomId,
      label: labelOf({ scope: room.scope }),
      hostUserId: environment.userId,
      store: environment.historyStore,
      applied: connection.registry.onApplied,
      enabled: readRoomMeta(roomDoc)?.recording === true,
      nameOf,
      onError: (error) => {
        environment.log.warn(`Could not write session history: ${messageOf(error)}`);
      },
    });
    const notePaths = (): void => {
      for (const [fileId, entry] of readManifest(roomDoc)) {
        if (entry.kind === 'text' && !entry.protected) {
          recorder.notePath(fileId, entry.path);
        }
      }
    };
    const manifestMap = roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
    manifestMap.observe(notePaths);
    const stopPaths = (): void => {
      manifestMap.unobserve(notePaths);
    };
    const tracker: DocTracker = {
      added: (fileId, doc) => {
        notePaths();
        recorder.addDoc(fileId, doc);
        summaryTracker.addDoc(fileId, doc);
        compactor.track(fileId, doc);
        if (compactor.isEnabled) {
          void compactor.compact(fileId);
        }
      },
      removed: (fileId) => {
        recorder.removeDoc(fileId);
        summaryTracker.removeDoc(fileId);
        compactor.untrack(fileId);
      },
    };
    let files: HostFiles | null = null;
    let runnerRef: HostRunner | null = null;
    const notebooks = new HostNotebooks({
      roomId,
      connection,
      texts,
      log: environment.log,
      autoSave: autoSaveEnabled(),
      docs: {
        added: (fileId, doc) => {
          summaryTracker.addDoc(fileId, doc);
          compactor.track(fileId, doc);
          if (compactor.isEnabled) {
            void compactor.compact(fileId);
          }
        },
        removed: (fileId) => {
          summaryTracker.removeDoc(fileId);
          compactor.untrack(fileId);
        },
      },
      readMask: async () => {
        const masker = await readMasker(
          room.scope.root,
          files?.protectedFilePaths() ?? [],
          () => undefined,
        );
        return (text) => masker.mask(text);
      },
      mayRun: (userId) => runnerRef?.mayRun(userId) ?? false,
      ...(room.preloaded === undefined ? {} : { preloaded: room.preloaded }),
    });
    try {
      connection.registry.register(roomId, roomDoc);
      files = await HostFiles.start({
        scope: room.scope,
        rootAliases: [await canonicalRoot(room.scope.root)],
        roomId,
        roomDoc,
        connection,
        texts,
        log: environment.log,
        autoSave: autoSaveEnabled(),
        confirmRuleChange: (path) => environment.approvals.confirmRuleChange(path),
        docs: tracker,
        notebooks,
        onSaved: () => {
          holder.session?.scheduleCheckpoint();
        },
        onPerformed: (userId, operation) => {
          summaryTracker.performed(userId, operation);
        },
        ...(room.preloaded === undefined ? {} : { preloaded: room.preloaded }),
      });
      summaryTracker.start();
      if (room.preloaded !== undefined) {
        await files.openAll(room.preloaded.keys());
      }
      if (room.focus !== undefined) {
        await texts.request(room.focus);
      }
    } catch (error) {
      stopPaths();
      summaryTracker.dispose();
      notebooks.dispose();
      void recorder.dispose();
      compactor.dispose();
      room.stored.dispose();
      texts.dispose();
      connection.close();
      throw error;
    }
    await environment.secrets.store(roomKeySecret(roomId), encodeRoomKey(room.key));
    const authors = new UpdateAuthors(environment.userId);
    const authored = new Emitter<AuthoredChange>();
    const stopAuthors = connection.client.onMessage.on((message) => {
      if (
        (message.type !== 'doc-update' && message.type !== 'sync-step2') ||
        message.docId === roomId
      ) {
        return;
      }
      const uri = files.uriOfFile(message.docId);
      const userIds =
        uri === null
          ? []
          : authors.authorsOf(message.docId, message.type, message.from, message.payload);
      if (uri !== null && userIds.length > 0) {
        authored.emit({ fileId: message.docId, userIds });
        const people = userIds.map((userId) => contributorOf(roomDoc, connection.client, userId));
        void environment.authorship.record(uri, people).catch(() => undefined);
      }
    });
    const presence = new SessionPresence({
      connection,
      roomId,
      roomDoc,
      userId: environment.userId,
      displayName: environment.displayName,
      texts,
      lowData: lowDataMode(),
    });
    const runner = new HostRunner({
      roomId,
      roomDoc,
      client: connection.client,
      userId: environment.userId,
      root: room.scope.root.fsPath,
      readDefinitions: () => readRunDefinitions(room.scope.root),
      readMasker: () =>
        readMasker(room.scope.root, files.protectedFilePaths(), (pattern) => {
          environment.log.warn(
            `Ignoring coedit.redactPatterns entry that is not a valid pattern: ${pattern}`,
          );
        }),
      confirm: (request) => environment.approvals.confirmRun(request),
      log: environment.log,
    });
    const refreshRuns = (): void => {
      void runner.refresh().catch(() => {
        environment.log.warn('Could not read the commands to share.');
      });
    };
    runnerRef = runner;
    refreshRuns();
    const runInputs = watchRunInputs(room.scope.root, refreshRuns);
    const session = new HostSession(
      room,
      {
        files,
        texts,
        presence,
        compactor,
        stopAuthors,
        authored,
        runner,
        runInputs,
        recorder,
        stopPaths,
        notebooks,
        tracker: summaryTracker,
      },
      environment,
    );
    holder.session = session;
    connection.client.onJoinRequest.on((joinRequest) => {
      void session.answer(
        joinRequest.userId,
        environment.approvals.ask(joinRequest, { classroom: session.classroom.state() !== null }),
      );
    });
    connection.client.onParticipantJoined.on((userId) => {
      session.met.add(userId);
      session.changes.nameOf(userId);
      session.classroom.assign(userId);
    });
    connection.client.onJoinCancelled.on((userId) => {
      environment.approvals.cancel(userId);
    });
    if (room.keepAlive) {
      await session.applyKeepAlive(true);
    }
    environment.log.info(`Hosting room ${roomId}`);
    return session;
  }

  get inviteLink(): string | null {
    const current = this.invites.current;
    return current === null
      ? null
      : formatInviteLink({
          serverUrl: this.environment.serverUrl,
          roomId: this.room.roomId,
          inviteToken: current.inviteToken,
          key: this.room.key,
        });
  }

  get currentInviteId(): string | null {
    return this.invites.current?.inviteId ?? null;
  }

  get activeInvites(): readonly IssuedInvite[] {
    return this.invites.active();
  }

  async createInvite(expiry: InviteExpiry): Promise<string> {
    await this.invites.create(expiry);
    this.onDidChangeInvites.emit(undefined);
    await this.rememberIfKept();
    const link = this.inviteLink;
    if (link === null) {
      throw new Error('The new invite link expired before it could be used.');
    }
    return link;
  }

  async revokeInvites(inviteIds: readonly string[]): Promise<number> {
    const revoked = await this.invites.revoke(inviteIds);
    this.onDidChangeInvites.emit(undefined);
    await this.rememberIfKept();
    return revoked;
  }

  private async rememberIfKept(): Promise<void> {
    if (this.keepAliveOn && this.isActive()) {
      await this.rememberRoom();
    }
  }

  private static async firstInvites(
    environment: SessionEnvironment,
    roomId: string,
    defaultInviteId: string,
    invites: InviteState,
  ): Promise<InviteState> {
    const expiry = configuredInviteExpiry();
    if (EXPIRY_SECONDS[expiry] === EXPIRY_SECONDS[DEFAULT_INVITE_EXPIRY]) {
      return invites;
    }
    const invite = await environment.api.createInvite(
      environment.token,
      roomId,
      EXPIRY_SECONDS[expiry],
    );
    environment.log.protect(invite.inviteToken);
    await environment.api.revokeInvite(environment.token, roomId, defaultInviteId);
    return { issued: [issued(invite, Date.now())], currentId: invite.inviteId };
  }

  get roomId(): string {
    return this.room.roomId;
  }

  get runs(): RunService {
    return this.runner;
  }

  get recording(): boolean {
    return this.recorder.enabled;
  }

  setRecording(recording: boolean): void {
    if (!this.isActive() || recording === this.recorder.enabled) {
      return;
    }
    this.recorder.setEnabled(recording);
    const { roomDoc } = this.room;
    const meta = readRoomMeta(roomDoc);
    if (meta !== null) {
      writeRoomMeta(roomDoc, { ...meta, recording });
    }
    this.onDidChangeRecording.emit(recording);
  }

  async collectChanges(): Promise<ReviewChanges | null> {
    const root = this.files.scope.root;
    const found = await repositoryChanges(await loadGitApi(), root);
    if (found === null) {
      return null;
    }
    const masker = await readMasker(root, this.files.protectedFilePaths(), () => undefined);
    return collectChanges({
      branch: found.branch,
      changes: found.changes,
      reviewable: (path, exists) => this.files.reviewable(path, exists),
      readOriginal: found.readOriginal,
      textLimit: maxTextBytes(),
      mask: (text) => masker.mask(text),
    });
  }

  async loadHistory(): Promise<string> {
    return (await this.historyText()) ?? '';
  }

  async historyText(): Promise<string | null> {
    await this.recorder.flush();
    return this.environment.historyStore.read(this.roomId);
  }

  async historySize(): Promise<number> {
    await this.recorder.flush();
    return this.environment.historyStore.size(this.roomId);
  }

  async deleteHistory(): Promise<void> {
    await this.recorder.flush();
    await this.environment.historyStore.remove(this.roomId);
    this.recorder.forget();
  }

  get finalSummary(): SessionSummary | null {
    return this.ending;
  }

  async summarize(): Promise<SessionSummary> {
    await this.prepareSummary();
    return this.ending ?? this.captureSummary();
  }

  async prepareSummary(): Promise<void> {
    const fileIds = new Set(
      [...this.comments.threads().values()]
        .filter((thread) => !thread.resolved)
        .map((thread) => thread.fileId),
    );
    await Promise.all([...fileIds].map((fileId) => this.texts.ensure(fileId).catch(() => null)));
  }

  async summaryMask(): Promise<(text: string) => string> {
    const masker = await readMasker(
      this.files.scope.root,
      this.files.protectedFilePaths(),
      () => undefined,
    );
    return (text) => masker.mask(text);
  }

  private captureSummary(): SessionSummary {
    const files = this.changes.summary();
    return {
      label: this.label,
      startedAt: this.startedAt,
      endedAt: Date.now(),
      people: [
        ...new Set([
          ...[this.environment.userId, ...this.met].map((userId) => this.changes.nameOf(userId)),
          ...files.flatMap((file) => file.people),
        ]),
      ],
      files,
      comments: locatedThreads(this.comments.threads(), (fileId) => {
        const path = this.texts.pathOf(fileId);
        return path === null ? null : { path, text: this.texts.get(fileId)?.text ?? null };
      }),
      accepted: [...this.accepted],
      asked: [...this.asked],
    };
  }

  get label(): string {
    return labelOf({ scope: this.files.scope });
  }

  sharedEntries(): SharedFileEntry[] {
    return [...readManifest(this.room.roomDoc).values()].map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      protected: entry.protected,
    }));
  }

  uriOfPath(path: string): vscode.Uri {
    return this.files.uriOf(path);
  }

  get scope(): HostScope {
    return this.files.scope;
  }

  async changeScope(edit: (scope: ScopePaths) => ScopePaths | null): Promise<boolean> {
    const next = edit(this.files.scope);
    if (next === null || !this.isActive()) {
      return false;
    }
    if (sameScope(next, this.files.scope)) {
      return true;
    }
    await this.changes.withoutFollowing(() => this.files.setScope(next));
    const { roomDoc } = this.room;
    const meta = readRoomMeta(roomDoc);
    const scopeKind = scopeKindOf(this.files.scope);
    if (meta !== null && meta.scopeKind !== scopeKind) {
      writeRoomMeta(roomDoc, { ...meta, scopeKind });
    }
    await this.rememberIfKept();
    return true;
  }

  get keepAlive(): boolean {
    return this.keepAliveOn;
  }

  get restriction(): RoomRestriction | null {
    return this.restrictionValue;
  }

  async setRestriction(restriction: RoomRestriction | null): Promise<void> {
    if (this.ended) {
      return;
    }
    const { environment } = this;
    await environment.api.setRestriction(
      await environment.refreshToken(),
      this.roomId,
      restriction,
    );
    if (this.isActive()) {
      this.restrictionValue = restriction;
      this.onRestrictionChanged.emit(restriction);
    }
  }

  get settled(): Promise<void> {
    return this.settling;
  }

  roleOf(userId: string): Role | null {
    return this.room.connection.client.roleOf(userId);
  }

  guests(): { readonly userId: string; readonly name: string }[] {
    const client = this.room.connection.client;
    return [...client.participants]
      .filter((userId) => userId !== this.environment.userId)
      .map((userId) => ({ userId, name: client.profileOf(userId)?.name ?? 'Guest' }));
  }

  aiPolicy(): Promise<AiPolicyInfo> {
    return this.environment.api.aiPolicy();
  }

  async inviteAi(model: AiModel): Promise<AiState> {
    const policy = await this.aiPolicy();
    if (policy.mode === 'forbid') {
      throw new Error(AI_FORBIDDEN);
    }
    if (!aiProviderAllowed(policy, model.provider)) {
      throw new Error(AI_PROVIDER_FORBIDDEN);
    }
    this.removeAi();
    const state = this.ai.invite(model.name, aiName(model.name));
    writeCredit(this.room.roomDoc, state.aiId, { name: state.name, email: AI_CREDIT_EMAIL });
    this.agent = new HostAi({
      room: this.ai,
      model,
      suggestions: this.suggestions,
      comments: this.comments,
      sharedFiles: () => this.files.sharedTextFiles(),
      canCreate: (path) => this.files.canCreate(path),
      changeFile: (change, aiId) => this.changeFile(change, aiId),
      load: async (fileId) => (await this.texts.ensure(fileId))?.text ?? null,
      readMasker: () =>
        readMasker(this.room.scope.root, this.files.protectedFilePaths(), () => undefined),
      credit: (fileId, authorId) => {
        this.creditFile(fileId, authorId);
      },
      flush: () => {
        this.room.connection.registry.flush();
      },
      locked: (aiId, fileId, edit) => this.locks.lockAgainst(aiId, fileId, edit) !== null,
      newToken: () => {
        const source = new vscode.CancellationTokenSource();
        return {
          token: source.token,
          cancel: () => {
            source.cancel();
          },
          dispose: () => {
            source.dispose();
          },
        };
      },
    });
    this.room.connection.registry.flush();
    return state;
  }

  removeAi(): void {
    this.agent?.dispose();
    this.agent = null;
    if (this.ai.state() !== null) {
      this.ai.remove();
      this.room.connection.registry.flush();
    }
  }

  private async changeFile(change: AiFileChange, aiId: string): Promise<string | null> {
    try {
      switch (change.kind) {
        case 'create':
          await this.files.createWithFolders(
            change.path,
            toBase64(new TextEncoder().encode(change.content ?? '')),
          );
          this.changes.performed(aiId, { op: 'create', path: change.path, kind: 'file' });
          break;
        case 'rename':
          await this.files.perform({ op: 'rename', from: change.path, to: change.to ?? '' });
          this.changes.performed(aiId, {
            op: 'rename',
            from: change.path,
            to: change.to ?? '',
          });
          break;
        case 'delete':
          await this.files.perform({ op: 'delete', path: change.path });
          this.changes.performed(aiId, { op: 'delete', path: change.path });
          return null;
      }
    } catch (error) {
      return error instanceof FileServiceError
        ? `the change was refused (${error.code.replace(/_/g, ' ')})`
        : 'the host could not change that file';
    }
    const fileId = this.files.fileIdOf(change.kind === 'rename' ? (change.to ?? '') : change.path);
    if (fileId !== null && change.kind === 'create') {
      this.creditFile(fileId, aiId);
    }
    this.room.connection.registry.flush();
    return null;
  }

  private creditFile(fileId: string, authorId: string): void {
    const credit = readCredits(this.room.roomDoc).get(authorId);
    if (credit?.email === AI_CREDIT_EMAIL && !aiCoAuthor()) {
      return;
    }
    const uri = this.files.uriOfFile(fileId);
    if (uri !== null) {
      void this.environment.authorship
        .record(uri, [contributorOf(this.room.roomDoc, this.room.connection.client, authorId)])
        .catch(() => undefined);
    }
  }

  setRole(userId: string, role: GuestRole): void {
    this.room.connection.client.sendControl('role-set', { userId, role });
  }

  remove(userId: string): void {
    this.room.connection.client.sendControl('remove', { userId });
  }

  async setKeepAlive(keepAlive: boolean): Promise<void> {
    if (this.ended || keepAlive === this.keepAliveOn) {
      return;
    }
    const { environment } = this;
    const accepted = await environment.api.setKeepAlive(
      await environment.refreshToken(),
      this.roomId,
      keepAlive,
    );
    if (this.isActive()) {
      await this.applyKeepAlive(accepted);
    }
  }

  private isActive(): boolean {
    return !this.ended;
  }

  end(reason: StopReason = 'ended_by_user'): void {
    this.finish({ reason });
  }

  private async applyKeepAlive(keepAlive: boolean): Promise<void> {
    const work = this.keepAliveWork.then(() => this.switchKeepAlive(keepAlive));
    this.keepAliveWork = work.catch(() => undefined);
    await work;
  }

  private async switchKeepAlive(keepAlive: boolean): Promise<void> {
    if (!this.isActive()) {
      return;
    }
    this.keepAliveOn = keepAlive;
    const { roomDoc } = this.room;
    const meta = readRoomMeta(roomDoc);
    if (meta !== null && meta.keepAlive !== keepAlive) {
      writeRoomMeta(roomDoc, { ...meta, keepAlive });
    }
    this.compactor.setEnabled(keepAlive);
    this.onKeepAliveChanged.emit(keepAlive);
    if (!keepAlive) {
      await this.forgetRoom();
      return;
    }
    await this.compactor.compactAll();
    if (this.isActive()) {
      await this.rememberRoom();
      await this.checkpoint();
    }
  }

  private scheduleCheckpoint(): void {
    if (!this.keepAliveOn || this.ended) {
      return;
    }
    if (this.checkpointTimer !== null) {
      clearTimeout(this.checkpointTimer);
    }
    this.checkpointTimer = setTimeout(() => {
      this.checkpointTimer = null;
      void this.checkpoint().catch(() => {
        this.environment.log.warn('Could not save the kept room state.');
      });
    }, CHECKPOINT_DELAY_MS);
  }

  private async checkpoint(): Promise<void> {
    if (this.keepAliveOn && !this.ended) {
      await this.environment.leaveStore.write(this.roomId, await this.files.leaveState());
    }
  }

  private async rememberRoom(): Promise<void> {
    const { room, environment } = this;
    environment.log.info(`Keeping room ${room.roomId} for when you come back`);
    await environment.keptRooms.save({
      serverUrl: environment.serverUrl,
      roomId: room.roomId,
      hostToken: room.hostToken,
      invites: this.invites.state(),
      key: room.key,
      root: room.scope.root.toString(),
      onlyPaths: this.scope.onlyPaths === undefined ? null : [...this.scope.onlyPaths],
      excluded: [...(this.scope.excluded ?? [])],
      savedAt: Date.now(),
    });
  }

  private async forgetRoom(): Promise<void> {
    this.environment.log.info(`Forgetting kept room ${this.roomId}`);
    await this.environment.keptRooms.forget(this.roomId);
    await this.environment.leaveStore.clear(this.roomId);
  }

  private async answer(userId: string, decision: Promise<JoinDecision | null>): Promise<void> {
    const answer = await decision;
    if (answer !== null && !this.ended) {
      const role = answer.accept
        ? this.suggestions.admit(userId, answer.role, answer.suggest === true)
        : answer.role;
      this.room.connection.client.sendControl('join-decision', {
        userId,
        accept: answer.accept,
        role,
      });
    }
  }

  private finish(end: SessionEnd): void {
    if (this.ended) {
      return;
    }
    const keep = this.keepAliveOn && KEEPING_REASONS.has(end.reason);
    const left = keep ? this.files.leaveState() : Promise.resolve([]);
    this.ending = this.captureSummary();
    this.changes.dispose();
    this.ended = true;
    const { environment, roomId } = this;
    if (this.checkpointTimer !== null) {
      clearTimeout(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    this.stopFollowing();
    this.stopAuthors();
    this.onDidAuthor.clear();
    this.runInputs.dispose();
    this.runner.dispose();
    this.comments.dispose();
    this.locks.dispose();
    this.suggestions.dispose();
    this.terminal.dispose();
    this.debugger.dispose();
    this.agent?.dispose();
    this.agent = null;
    this.ai.dispose();
    this.classroom.dispose();
    this.testReports.dispose();
    this.testResults.dispose();
    this.tests.dispose();
    this.debug.dispose();
    this.status.dispose();
    this.compactor.dispose();
    this.room.stored.dispose();
    this.presence.dispose();
    this.notebooks.dispose();
    this.files.dispose();
    this.texts.dispose();
    this.room.connection.close();
    this.stopPaths();
    this.stopWatchingShared();
    this.onDidChangeShared.clear();
    this.onDidChangeInvites.clear();
    this.sharer.dispose();
    this.changesSharer.dispose();
    this.ports.dispose();
    const recorded = this.recorder.dispose();
    this.onDidChangeRecording.clear();
    const settle = async (): Promise<void> => {
      await recorded;
      await this.keepAliveWork;
      const tasks: Promise<unknown>[] = [];
      if (keep) {
        tasks.push(
          left.then(async (files) => environment.leaveStore.write(roomId, files)),
          this.rememberRoom(),
        );
      } else {
        tasks.push(
          this.forgetRoom(),
          Promise.resolve(environment.secrets.delete(roomKeySecret(roomId))),
        );
        if (DELETING_REASONS.has(end.reason)) {
          tasks.push(
            environment.refreshToken().then((token) => environment.api.deleteRoom(token, roomId)),
          );
        }
      }
      for (const result of await Promise.allSettled(tasks)) {
        if (result.status === 'rejected') {
          environment.log.warn(
            `Could not finish leaving room ${roomId}: ${messageOf(result.reason)}`,
          );
        }
      }
    };
    this.settling = settle().catch(() => undefined);
    environment.log.info(`Stopped hosting room ${roomId}: ${end.reason}`);
    this.onEnded.emit(end);
    this.onEnded.clear();
    this.onKeepAliveChanged.clear();
    this.onRestrictionChanged.clear();
  }
}
