import {
  activeLocks,
  assignColors,
  DocRegistry,
  Emitter,
  encodeFilePayload,
  fromBase64,
  decodeFilePayload,
  GuestAiRoom,
  GuestClassroom,
  GuestComments,
  GuestDebugRoom,
  GuestLocks,
  GuestRunner,
  GuestSuggestions,
  GuestTerminal,
  isNotebookDoc,
  MAX_RUN_CELLS,
  PortStreams,
  Presence,
  readLocks,
  readManifest,
  readRoomMeta,
  RelayApi,
  RoomClient,
  RoomClientError,
  RoomTestResults,
  ROOM_MAPS,
  requestChanges,
  requestHistory,
  writeCredit,
  type CloseInfo,
  type ConnectRelaySocket,
  type FileDraft,
  type HttpFetch,
  type Lock,
  type ManifestEntry,
  type PresenceState,
  type FileError,
  type FsOperation,
  type ReviewChanges,
  type RoomMeta,
  type Unsubscribe,
} from '@coedit/core';
import { canEdit, initCrypto, randomId, type DeviceKeyPair, type Role } from '@coedit/protocol';
import * as Y from 'yjs';
import { closeMessage } from './closeText.js';
import { relaySocketUrl, type WebInvite } from './webInvite.js';

export const OPEN_TIMEOUT_MS = 15_000;
export const HOST_ANSWER_TIMEOUT_MS = 15_000;
export const ASK_HOST_TIMEOUT_MS = 15_000;
export const READ_FILE_TIMEOUT_MS = 60_000;

export type HostFailure = FileError | 'timeout' | 'host_away';

export class HostRequestError extends Error {
  constructor(readonly code: HostFailure) {
    super(code);
    this.name = 'HostRequestError';
  }
}

export interface WebGuestOptions {
  readonly invite: WebInvite;
  readonly name: string;
  readonly keys: DeviceKeyPair;
  readonly fetch: HttpFetch;
  readonly connect: ConnectRelaySocket;
  readonly clientVersion: string;
  readonly onWaitingForHost?: () => void;
  readonly now?: () => number;
}

export interface WebPerson {
  readonly userId: string;
  readonly name: string;
  readonly role: Role | null;
  readonly color: number;
  readonly isYou: boolean;
  readonly fileId: string | null;
  readonly state: PresenceState | null;
  readonly isAi: boolean;
  readonly handRaised: boolean;
}

export class WebJoinError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebJoinError';
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new WebJoinError(message));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export class WebGuest {
  readonly onFilesChanged = new Emitter<undefined>();
  readonly onPeopleChanged = new Emitter<undefined>();
  readonly onLocksChanged = new Emitter<undefined>();
  readonly onRoleChanged = new Emitter<Role>();
  readonly onFollowedTo = new Emitter<PresenceState>();
  readonly onEnded = new Emitter<string>();
  readonly onSuggestionsChanged = new Emitter<undefined>();
  readonly onSuggestingChanged = new Emitter<boolean>();
  readonly onAiChanged = new Emitter<undefined>();
  readonly onClassroomChanged = new Emitter<undefined>();
  readonly ai: GuestAiRoom;
  readonly classroom: GuestClassroom;
  readonly comments: GuestComments;
  readonly suggestions: GuestSuggestions;
  readonly presence: Presence;
  readonly runner: GuestRunner;
  readonly terminal: GuestTerminal;
  readonly debug: GuestDebugRoom;
  readonly tests: RoomTestResults;
  readonly ports: PortStreams;
  readonly lockService: GuestLocks;
  private readonly docs = new Map<string, Y.Doc>();
  private readonly opening = new Map<string, Promise<Y.Doc>>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private followingUserId: string | null = null;
  private ended = false;

  private constructor(
    private readonly options: WebGuestOptions,
    readonly userId: string,
    readonly client: RoomClient,
    readonly registry: DocRegistry,
    readonly roomDoc: Y.Doc,
    readonly meta: RoomMeta,
  ) {
    const { roomId } = options.invite;
    this.presence = new Presence(
      roomDoc,
      userId,
      {
        user: { id: userId, name: options.name },
        fileId: null,
        selections: [],
        visible: null,
        following: null,
        typingAt: null,
        rttMs: null,
      },
      {
        send: (payload, to) => {
          client.send('awareness', roomId, payload, to);
        },
      },
    );
    this.comments = new GuestComments(
      { roomId, roomDoc, client, userId, displayName: options.name },
      meta.hostUserId,
    );
    this.suggestions = new GuestSuggestions({
      roomId,
      roomDoc,
      client,
      userId,
      displayName: options.name,
      textOf: (fileId) => this.docs.get(fileId)?.getText('content') ?? null,
      hostUserId: meta.hostUserId,
    });
    this.ai = new GuestAiRoom({
      roomId,
      roomDoc,
      client,
      userId,
      hostUserId: meta.hostUserId,
    });
    this.classroom = new GuestClassroom(
      { roomId, roomDoc, client, userId, hostUserId: meta.hostUserId },
      options.name,
    );
    const shared = { roomId, roomDoc, client, userId, hostUserId: meta.hostUserId };
    this.runner = new GuestRunner(shared);
    this.terminal = new GuestTerminal(shared);
    this.debug = new GuestDebugRoom(shared);
    this.tests = new RoomTestResults(roomDoc);
    this.ports = new PortStreams(shared);
    this.lockService = new GuestLocks(
      {
        roomId,
        roomDoc,
        client,
        userId,
        displayName: options.name,
        textOf: (fileId) => this.docs.get(fileId)?.getText('content') ?? null,
        ...(options.now === undefined ? {} : { now: options.now }),
      },
      meta.hostUserId,
    );
    const manifest = roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
    const locks = roomDoc.getMap<unknown>(ROOM_MAPS.locks);
    const onManifest = (): void => {
      this.forgetRemoved();
      this.onFilesChanged.emit(undefined);
    };
    const onLocks = (): void => {
      this.onLocksChanged.emit(undefined);
    };
    manifest.observe(onManifest);
    locks.observe(onLocks);
    const people = (): void => {
      this.onPeopleChanged.emit(undefined);
    };
    this.unsubscribes.push(
      () => {
        manifest.unobserve(onManifest);
        locks.unobserve(onLocks);
      },
      client.onMessage.on((message) => {
        if (message.docId !== roomId) {
          return;
        }
        if (message.type === 'awareness') {
          this.presence.handleMessage(message.from, message.payload);
        } else if (
          message.type === 'follow-me' &&
          client.roleOf(message.from) === 'host' &&
          decodeFilePayload('follow-me', message.payload) !== null
        ) {
          this.follow(message.from);
        }
      }),
      client.onParticipantLeft.on((left) => {
        this.presence.handlePeerLeft(left);
        if (left === this.followingUserId) {
          this.follow(null);
        }
        people();
      }),
      client.onParticipantJoined.on(people),
      this.classroom.onDidChange.on(() => {
        this.onClassroomChanged.emit(undefined);
        people();
      }),
      this.ai.onDidChange.on(() => {
        this.onAiChanged.emit(undefined);
        people();
      }),
      this.suggestions.onDidChange.on(() => {
        this.onSuggestionsChanged.emit(undefined);
      }),
      this.suggestions.onDidChangeMode.on((on) => {
        if (on) {
          this.publishCredit();
        } else {
          this.suggestions.closeDrafts();
        }
        this.onSuggestingChanged.emit(on);
      }),
      client.onConnectionChange.on((state) => {
        if (state === 'open') {
          this.presence.announce();
          this.classroom.resync();
        }
        people();
      }),
      client.onRoleChanged.on((change) => {
        if (change.userId === userId) {
          if (canEdit(change.role)) {
            this.publishCredit();
          }
          this.onRoleChanged.emit(change.role);
        }
        people();
      }),
      this.presence.onChange.on(() => {
        people();
        this.followTarget();
      }),
      client.onClose.on((info: CloseInfo) => {
        this.finish(closeMessage(info.code));
      }),
    );
    if (canEdit(client.role ?? 'viewer') || this.suggestions.suggesting) {
      this.publishCredit();
    }
  }

  static async join(options: WebGuestOptions): Promise<WebGuest> {
    await initCrypto();
    const { invite } = options;
    const api = new RelayApi(invite.serverUrl, options.fetch);
    const session = await api.authenticate(options.keys, options.name);
    const client = new RoomClient({
      url: relaySocketUrl(invite.serverUrl),
      roomId: invite.roomId,
      userId: session.userId,
      key: invite.key,
      clientVersion: options.clientVersion,
      token: session.token,
      credential: { kind: 'invite', inviteToken: invite.inviteToken },
      connect: options.connect,
      refreshToken: async () => (await api.authenticate(options.keys, options.name)).token,
    });
    const registry = new DocRegistry({
      send: (type, docId, payload, to) => {
        client.send(type, docId, payload, to);
      },
    });
    client.onMessage.on((message) => {
      registry.handleMessage(message);
    });
    client.onConnectionChange.on((state) => {
      if (state === 'open') {
        registry.resync();
      }
    });
    client.onPending.on(() => {
      options.onWaitingForHost?.();
    });
    try {
      await client.connect();
    } catch (error) {
      registry.dispose();
      if (error instanceof RoomClientError && error.close !== null) {
        throw new WebJoinError(closeMessage(error.close.code));
      }
      throw error;
    }
    const roomDoc = new Y.Doc({ guid: invite.roomId });
    registry.register(invite.roomId, roomDoc);
    try {
      await withTimeout(
        registry.whenSynced(invite.roomId),
        HOST_ANSWER_TIMEOUT_MS,
        'The host of this session is not online.',
      );
      const meta = readRoomMeta(roomDoc);
      if (meta === null) {
        throw new WebJoinError('This session is not sharing anything yet. Try again in a moment.');
      }
      return new WebGuest(options, session.userId, client, registry, roomDoc, meta);
    } catch (error) {
      registry.dispose();
      client.close();
      throw error;
    }
  }

  get role(): Role | null {
    return this.client.role;
  }

  get canEdit(): boolean {
    return canEdit(this.client.role ?? 'viewer');
  }

  get suggesting(): boolean {
    return this.suggestions.suggesting;
  }

  get canType(): boolean {
    return this.canEdit || this.suggesting;
  }

  editorText(fileId: string, live: Y.Text): Y.Text {
    return this.suggesting ? this.suggestions.ensureDraft(fileId, live).draft : live;
  }

  draftOf(fileId: string): FileDraft | null {
    return this.suggestions.draftOf(fileId);
  }

  get hostName(): string {
    return this.client.profileOf(this.meta.hostUserId)?.name ?? 'the host';
  }

  get hostPresent(): boolean {
    return this.client.participants.has(this.meta.hostUserId);
  }

  get following(): string | null {
    return this.followingUserId;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  files(): Map<string, ManifestEntry> {
    return readManifest(this.roomDoc);
  }

  locks(fileId: string): Lock[] {
    const now = (this.options.now ?? Date.now)();
    return [...activeLocks(readLocks(this.roomDoc), now).values()].filter(
      (lock) => lock.fileId === fileId,
    );
  }

  people(): WebPerson[] {
    const states = new Map(
      this.presence.participants().map((participant) => [participant.userId, participant.state]),
    );
    const ids = [this.userId, ...this.client.participants].filter(
      (id, index, all) => all.indexOf(id) === index,
    );
    const ai = this.ai.state();
    const colors = assignColors(ai === null ? ids : [...ids, ai.aiId]);
    const aiPeople: WebPerson[] =
      ai === null
        ? []
        : [
            {
              userId: ai.aiId,
              name: ai.name,
              role: 'editor',
              color: colors.get(ai.aiId) ?? 0,
              isYou: false,
              fileId: ai.presence?.fileId ?? null,
              state: ai.presence,
              isAi: true,
              handRaised: false,
            },
          ];
    return ids
      .map((userId) => {
        const isYou = userId === this.userId;
        const state = isYou ? this.presence.localState : (states.get(userId) ?? null);
        return {
          userId,
          name: isYou
            ? this.options.name
            : (this.client.profileOf(userId)?.name ?? state?.user.name ?? 'Someone'),
          role: isYou ? this.client.role : this.client.roleOf(userId),
          color: colors.get(userId) ?? 0,
          isYou,
          fileId: state?.fileId ?? null,
          state,
          isAi: false,
          handRaised: this.classroom.handRaised(userId),
        };
      })
      .concat(aiPeople)
      .sort((first, second) =>
        first.isYou === second.isYou ? first.name.localeCompare(second.name) : first.isYou ? -1 : 1,
      );
  }

  loadedText(fileId: string): Y.Text | null {
    return this.files().get(fileId)?.kind === 'text'
      ? (this.docs.get(fileId)?.getText('content') ?? null)
      : null;
  }

  async openText(fileId: string): Promise<Y.Text> {
    return (await this.openDoc(fileId, 'text')).getText('content');
  }

  async openNotebook(fileId: string): Promise<Y.Doc> {
    const doc = await this.openDoc(fileId, 'notebook');
    if (!isNotebookDoc(doc)) {
      throw new WebJoinError('The host did not send this notebook.');
    }
    return doc;
  }

  async runCells(fileId: string, cellIds: readonly string[]): Promise<void> {
    await this.askHost((requestId) => ({
      type: 'cell-run',
      payload: encodeFilePayload('cell-run', {
        requestId,
        fileId,
        cellIds: cellIds.slice(0, MAX_RUN_CELLS),
      }),
    }));
  }

  async changeFiles(operation: FsOperation): Promise<void> {
    await this.askHost((requestId) => ({
      type: 'fs-op',
      payload: encodeFilePayload('fs-op', { requestId, operation }),
    }));
  }

  async readFile(fileId: string): Promise<Uint8Array> {
    const data = await this.askHost(
      (requestId) => ({
        type: 'blob-read',
        payload: encodeFilePayload('blob-read', { requestId, fileId }),
      }),
      READ_FILE_TIMEOUT_MS,
    );
    return fromBase64(data ?? '');
  }

  private askHost(
    ask: (requestId: string) => {
      readonly type: 'cell-run' | 'fs-op' | 'blob-read';
      readonly payload: Uint8Array;
    },
    timeoutMs = ASK_HOST_TIMEOUT_MS,
  ): Promise<string | null> {
    if (!this.hostPresent) {
      return Promise.reject(new HostRequestError('host_away'));
    }
    const requestId = randomId();
    const { roomId } = this.options.invite;
    const { type, payload } = ask(requestId);
    const answerType = type === 'blob-read' ? 'blob-data' : 'fs-result';
    return new Promise<string | null>((resolve, reject) => {
      const finish = (settle: () => void): void => {
        clearTimeout(timer);
        stop();
        settle();
      };
      const timer = setTimeout(() => {
        finish(() => {
          reject(new HostRequestError('timeout'));
        });
      }, timeoutMs);
      const stop = this.client.onMessage.on((message) => {
        if (
          message.type !== answerType ||
          message.docId !== roomId ||
          message.from !== this.meta.hostUserId
        ) {
          return;
        }
        const answer = decodeFilePayload(answerType, message.payload);
        if (answer?.requestId !== requestId) {
          return;
        }
        finish(() => {
          if (answer.ok) {
            resolve('data' in answer ? answer.data : null);
          } else {
            reject(new HostRequestError(answer.error));
          }
        });
      });
      this.client.send(type, roomId, payload, this.meta.hostUserId);
    });
  }

  requestHistory(): { readonly result: Promise<string>; readonly cancel: () => void } {
    return requestHistory(this.options.invite.roomId, this.meta.hostUserId, this.client);
  }

  requestChanges(): { readonly result: Promise<ReviewChanges>; readonly cancel: () => void } {
    return requestChanges(this.options.invite.roomId, this.meta.hostUserId, this.client);
  }

  private async openDoc(fileId: string, kind: 'text' | 'notebook'): Promise<Y.Doc> {
    const loaded = this.docs.get(fileId);
    if (loaded !== undefined && this.registry.isSynced(fileId)) {
      return loaded;
    }
    const pending = this.opening.get(fileId);
    if (pending !== undefined) {
      return pending;
    }
    const opening = this.startOpening(fileId, kind).finally(() => {
      this.opening.delete(fileId);
    });
    this.opening.set(fileId, opening);
    return opening;
  }

  follow(userId: string | null): void {
    this.followingUserId = userId === this.userId ? null : userId;
    this.presence.update({ following: this.followingUserId });
    this.onPeopleChanged.emit(undefined);
    this.followTarget();
  }

  leave(): void {
    this.finish('You left the session.');
  }

  private async startOpening(fileId: string, kind: 'text' | 'notebook'): Promise<Y.Doc> {
    const entry = this.files().get(fileId);
    if (entry === undefined) {
      throw new WebJoinError('This file is no longer shared.');
    }
    if (entry.protected || entry.kind !== kind) {
      throw new WebJoinError('This file cannot be opened in the browser.');
    }
    let doc = this.docs.get(fileId);
    if (doc === undefined) {
      doc = new Y.Doc({ guid: fileId });
      this.docs.set(fileId, doc);
      this.registry.register(fileId, doc);
    }
    this.client.send(
      'doc-open',
      this.options.invite.roomId,
      encodeFilePayload('doc-open', { fileId }),
      this.meta.hostUserId,
    );
    await withTimeout(
      this.registry.whenSynced(fileId),
      OPEN_TIMEOUT_MS,
      this.hostPresent
        ? 'The host did not send this file.'
        : 'The host is away, so files cannot be opened right now.',
    );
    return doc;
  }

  private forgetRemoved(): void {
    const manifest = this.files();
    for (const fileId of [...this.docs.keys()]) {
      if (!manifest.has(fileId)) {
        this.docs.delete(fileId);
        this.registry.unregister(fileId);
      }
    }
  }

  private followTarget(): void {
    const target = this.followingUserId;
    if (target === null) {
      return;
    }
    const state = this.presence.participants().find((entry) => entry.userId === target)?.state;
    if (state !== undefined) {
      this.onFollowedTo.emit(state);
    }
  }

  private publishCredit(): void {
    writeCredit(this.roomDoc, this.userId, { name: this.options.name, email: null });
  }

  private finish(message: string): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.comments.dispose();
    this.runner.dispose();
    this.terminal.dispose();
    this.debug.dispose();
    this.tests.dispose();
    this.ports.dispose();
    this.lockService.dispose();
    this.ai.dispose();
    this.classroom.dispose();
    this.suggestions.flushDrafts();
    this.suggestions.dispose();
    this.presence.dispose();
    this.registry.flush();
    this.registry.dispose();
    this.client.onClose.clear();
    this.client.close();
    this.onEnded.emit(message);
  }
}
