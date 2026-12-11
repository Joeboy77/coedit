import {
  assignColors,
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  LOCAL_ORIGIN,
  Presence,
  readRunners,
  readSuggesters,
  readAiState,
  readClassroom,
  readDebuggers,
  readTerminal,
  ROOM_MAPS,
  type Participant,
  type PresenceState,
  type Unsubscribe,
} from '@coedit/core';
import type { GitHubAccount } from '@coedit/protocol';
import * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { SharedText, SharedTexts } from '../files/sharedTexts.js';
import type { RoomConnection } from '../session/roomConnection.js';
import { LOW_DATA_PRESENCE_MS, rttWorthSharing } from '../session/connectionQuality.js';
import { CursorDecorations } from './cursorDecorations.js';
import { FollowMode } from './followMode.js';
import { RecentChanges } from './recentChanges.js';
import { isTyping, type Person, type PersonRole } from './person.js';
import { toAbsoluteIndex, toRelativePosition } from './positions.js';
import { editorMarks, nextLabelExpiry, remoteMarksFor } from './remoteMarks.js';

export interface SessionPresenceOptions {
  readonly connection: RoomConnection;
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly userId: string;
  readonly displayName: string;
  readonly texts: SharedTexts;
  readonly lowData?: boolean;
}

function roleOrGuest(role: PersonRole | null): PersonRole {
  return role ?? 'editor';
}

export class SessionPresence implements vscode.Disposable {
  readonly onChange = new Emitter<undefined>();
  readonly onSummoned = new Emitter<string>();

  private readonly presence: Presence;
  readonly follow: FollowMode;
  readonly recentChanges: RecentChanges;
  private readonly decorations = new CursorDecorations();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly unsubscribes: Unsubscribe[] = [];
  private labelTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly options: SessionPresenceOptions) {
    const { connection, roomId, userId, displayName, roomDoc, texts } = options;
    this.presence = new Presence(
      roomDoc,
      userId,
      {
        user: { id: userId, name: displayName },
        fileId: null,
        selections: [],
        visible: null,
        following: null,
        typingAt: null,
        rttMs: null,
      },
      {
        send: (payload, to) => {
          connection.client.send('awareness', roomId, payload, to);
        },
      },
      options.lowData === true ? { throttleMs: LOW_DATA_PRESENCE_MS } : {},
    );
    this.recentChanges = new RecentChanges({
      texts,
      applied: connection.registry.onApplied,
      colorOf: (author) => this.colors(this.participants()).get(author) ?? 0,
      enabled: () =>
        vscode.workspace.getConfiguration('coedit').get<boolean>('highlightRecentChanges', true),
    });
    this.follow = new FollowMode({
      stateOf: (target) =>
        this.participants().find((participant) => participant.userId === target)?.state ?? null,
      ensure: async (fileId, state) =>
        (await texts.ensure(fileId)) ?? (await this.cellFor(fileId, state)),
      announce: (following) => {
        this.presence.update({ following });
      },
    });
    this.unsubscribes.push(
      connection.client.onMessage.on((message) => {
        if (message.docId !== roomId) {
          return;
        }
        if (message.type === 'awareness') {
          this.presence.handleMessage(message.from, message.payload);
        } else if (message.type === 'follow-me') {
          this.summonedBy(message.from, message.payload);
        }
      }),
      connection.client.onParticipantLeft.on((leftUserId) => {
        this.presence.handlePeerLeft(leftUserId);
      }),
      connection.client.onRoleChanged.on(() => {
        this.onChange.emit(undefined);
      }),
      connection.client.onConnectionChange.on((state) => {
        if (state === 'open') {
          this.presence.announce();
        }
        this.onChange.emit(undefined);
      }),
      connection.client.onRtt.on(() => {
        this.shareRtt();
        this.onChange.emit(undefined);
      }),
      this.presence.onChange.on(() => {
        this.render();
        this.follow.refresh();
        this.onChange.emit(undefined);
      }),
      this.follow.onDidChange.on(() => {
        this.onChange.emit(undefined);
      }),
    );
    const runnersMap = roomDoc.getMap<unknown>(ROOM_MAPS.runners);
    const onRunners = (): void => {
      this.onChange.emit(undefined);
    };
    runnersMap.observe(onRunners);
    const terminalMap = roomDoc.getMap<unknown>(ROOM_MAPS.terminal);
    terminalMap.observe(onRunners);
    const suggestersMap = roomDoc.getMap<unknown>(ROOM_MAPS.suggesters);
    suggestersMap.observe(onRunners);
    const debugMap = roomDoc.getMap<unknown>(ROOM_MAPS.debug);
    debugMap.observe(onRunners);
    const classroomMap = roomDoc.getMap<unknown>(ROOM_MAPS.classroom);
    classroomMap.observe(onRunners);
    const aiMap = roomDoc.getMap<unknown>(ROOM_MAPS.ai);
    const onAi = (): void => {
      this.render();
      this.onChange.emit(undefined);
    };
    aiMap.observe(onAi);
    this.unsubscribes.push(() => {
      runnersMap.unobserve(onRunners);
      terminalMap.unobserve(onRunners);
      suggestersMap.unobserve(onRunners);
      debugMap.unobserve(onRunners);
      classroomMap.unobserve(onRunners);
      aiMap.unobserve(onAi);
    });
    this.unsubscribes.push(
      texts.onDidChangeText.on((change) => {
        if (change.origin === LOCAL_ORIGIN) {
          this.presence.update({ typingAt: Date.now() });
          this.follow.typed();
        } else {
          this.follow.quiet();
        }
        this.render();
      }),
      texts.onDidChangeSet.on(() => {
        this.publishLocal();
        this.render();
      }),
    );
    this.subscriptions.push(
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (event.textEditor === vscode.window.activeTextEditor) {
          this.publishLocal();
        }
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges((event) => {
        if (event.textEditor === vscode.window.activeTextEditor) {
          this.publishLocal();
        }
      }),
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.publishLocal();
      }),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.render();
      }),
    );
    this.publishLocal();
  }

  participants(): Participant[] {
    const ai = readAiState(this.options.roomDoc);
    const people = this.presence.participants();
    const state = ai?.presence ?? null;
    return ai === null || state === null
      ? people
      : [...people, { userId: ai.aiId, clientId: -1, state }];
  }

  people(): Person[] {
    const ai = readAiState(this.options.roomDoc);
    const participants = this.participants();
    const colors = this.colors(participants);
    const now = Date.now();
    const runners = readRunners(this.options.roomDoc);
    const writers = new Set(readTerminal(this.options.roomDoc)?.writers ?? []);
    const debuggers = readDebuggers(this.options.roomDoc);
    const suggesters = readSuggesters(this.options.roomDoc);
    const hands = readClassroom(this.options.roomDoc)?.hands ?? {};
    const self: Person = {
      userId: this.options.userId,
      name: this.options.displayName,
      colorIndex: colors.get(this.options.userId) ?? 0,
      role: this.roleOf(this.options.userId),
      github: this.githubOf(this.options.userId),
      isSelf: true,
      filePath: this.pathOf(this.presence.localState?.fileId ?? null),
      typing: false,
      rttMs: this.options.connection.client.rttMs,
      canRun: runners.has(this.options.userId),
      canType: writers.has(this.options.userId),
      canDebug: debuggers.has(this.options.userId),
      isAi: false,
      suggesting: suggesters.has(this.options.userId),
      handRaised: this.options.userId in hands,
      followedByYou: false,
      followsYou: false,
    };
    const seen = new Set<string>([this.options.userId]);
    const others: Person[] = [];
    for (const participant of participants) {
      if (seen.has(participant.userId)) {
        continue;
      }
      seen.add(participant.userId);
      others.push({
        userId: participant.userId,
        name:
          this.options.connection.client.profileOf(participant.userId)?.name ??
          participant.state.user.name,
        colorIndex: colors.get(participant.userId) ?? 0,
        role: this.roleOf(participant.userId),
        github: this.githubOf(participant.userId),
        isSelf: false,
        filePath: this.pathOf(participant.state.fileId),
        typing: isTyping(participant.state.typingAt, now),
        rttMs: participant.state.rttMs ?? null,
        canRun: runners.has(participant.userId),
        canType: writers.has(participant.userId),
        canDebug: debuggers.has(participant.userId),
        isAi: participant.userId === ai?.aiId,
        suggesting: suggesters.has(participant.userId),
        handRaised: participant.userId in hands,
        followedByYou: this.follow.following === participant.userId,
        followsYou: participant.state.following === this.options.userId,
      });
    }
    return [self, ...others.sort((first, second) => first.name.localeCompare(second.name))];
  }

  openFiles(): { uri: vscode.Uri; name: string; colorIndex: number }[] {
    const participants = this.participants();
    const colors = this.colors(participants);
    const seen = new Set<string>();
    return participants.flatMap((participant) => {
      const { fileId } = participant.state;
      const uri = fileId === null ? null : this.options.texts.locate(fileId);
      if (
        uri === null ||
        participant.userId === this.options.userId ||
        seen.has(participant.userId)
      ) {
        return [];
      }
      seen.add(participant.userId);
      return [
        {
          uri,
          name:
            this.options.connection.client.profileOf(participant.userId)?.name ??
            participant.state.user.name,
          colorIndex: colors.get(participant.userId) ?? 0,
        },
      ];
    });
  }

  bringEveryoneHere(): void {
    this.options.connection.client.send(
      'follow-me',
      this.options.roomId,
      encodeFilePayload('follow-me', {}),
    );
  }

  async jumpTo(userId: string): Promise<boolean> {
    const participants = this.participants();
    const target = participants.find((participant) => participant.userId === userId);
    const fileId = target?.state.fileId ?? null;
    if (target === undefined || fileId === null) {
      return false;
    }
    const shared = await this.options.texts.ensure(fileId);
    if (shared === null) {
      return this.jumpToCell(target, fileId, this.colors(participants));
    }
    const marks = remoteMarksFor(
      [target],
      fileId,
      shared.text,
      this.colors(participants),
      Date.now(),
    );
    const head = marks[0]?.cursors[0];
    if (head === undefined) {
      return false;
    }
    const document = await vscode.workspace.openTextDocument(shared.uri);
    const position = document.positionAt(this.options.texts.toEditor(fileId, head));
    const editor = await vscode.window.showTextDocument(document);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    return true;
  }

  private async jumpToCell(
    target: Participant,
    fileId: string,
    colors: ReadonlyMap<string, number>,
  ): Promise<boolean> {
    const cell = await this.cellFor(fileId, target.state);
    const head =
      cell === null
        ? undefined
        : remoteMarksFor([target], fileId, cell.text, colors, Date.now())[0]?.cursors[0];
    if (cell === null || head === undefined) {
      return false;
    }
    const document = await vscode.workspace.openTextDocument(cell.uri);
    const position = document.positionAt(head);
    const editor = await vscode.window.showTextDocument(document);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    return true;
  }

  private async cellFor(fileId: string, state: PresenceState): Promise<SharedText | null> {
    const { texts } = this.options;
    const head = state.selections[0]?.head;
    if (head === undefined) {
      return null;
    }
    const find = (): SharedText | null =>
      texts.cellsOf(fileId).find((cell) => toAbsoluteIndex(cell.text, head) !== null) ?? null;
    const found = find();
    const notebookUri = texts.locate(fileId);
    if (found !== null || notebookUri === null) {
      return found;
    }
    await vscode.window.showNotebookDocument(
      await vscode.workspace.openNotebookDocument(notebookUri),
      { preview: true },
    );
    return texts.whenCell(find);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.labelTimer !== null) {
      clearTimeout(this.labelTimer);
    }
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
    this.follow.dispose();
    this.recentChanges.dispose();
    this.presence.dispose();
    this.decorations.dispose();
    this.onChange.emit(undefined);
    this.onChange.clear();
    this.onSummoned.clear();
  }

  private summonedBy(from: string, payload: Uint8Array): void {
    if (
      from === this.options.userId ||
      this.options.connection.client.roleOf(from) !== 'host' ||
      decodeFilePayload('follow-me', payload) === null
    ) {
      return;
    }
    if (this.follow.follow(from)) {
      this.onSummoned.emit(from);
    }
  }

  private shareRtt(): void {
    const measured = this.options.connection.client.rttMs;
    const rounded = measured === null ? null : Math.round(measured);
    const shared = this.presence.localState?.rttMs ?? null;
    if (rttWorthSharing(shared, rounded)) {
      this.presence.update({ rttMs: rounded });
    }
  }

  private pathOf(fileId: string | null): string | null {
    return fileId === null ? null : this.options.texts.pathOf(fileId);
  }

  private githubOf(userId: string): GitHubAccount | null {
    return this.options.connection.client.profileOf(userId)?.github ?? null;
  }

  private roleOf(userId: string): PersonRole {
    return roleOrGuest(this.options.connection.client.roleOf(userId));
  }

  colorOf(userId: string): number {
    return this.colors(this.participants()).get(userId) ?? 0;
  }

  private colors(participants: readonly Participant[]): Map<string, number> {
    return assignColors([
      this.options.userId,
      ...participants.map((participant) => participant.userId),
    ]);
  }

  private publishLocal(): void {
    if (this.disposed) {
      return;
    }
    const editor = vscode.window.activeTextEditor;
    const { texts } = this.options;
    const shared = editor === undefined ? null : texts.textAt(editor.document.uri);
    if (editor === undefined || shared === null) {
      this.presence.update({ fileId: null, selections: [], visible: null });
      if (editor !== undefined && texts.isShared(editor.document.uri)) {
        void texts.request(editor.document.uri).catch(() => null);
      }
      return;
    }
    const isCell = texts.at(editor.document.uri) === null;
    const offset = (position: vscode.Position): number =>
      isCell
        ? editor.document.offsetAt(position)
        : texts.toLive(shared.fileId, editor.document.offsetAt(position));
    const visibleRange = editor.visibleRanges[0];
    this.presence.update({
      fileId: shared.fileId,
      selections: editor.selections.slice(0, 64).map((selection) => ({
        anchor: toRelativePosition(shared.text, offset(selection.anchor)),
        head: toRelativePosition(shared.text, offset(selection.active)),
      })),
      visible:
        visibleRange === undefined || this.options.lowData === true
          ? null
          : {
              start: toRelativePosition(shared.text, offset(visibleRange.start)),
              end: toRelativePosition(shared.text, offset(visibleRange.end)),
            },
    });
  }

  private render(): void {
    if (this.disposed) {
      return;
    }
    const participants = this.participants();
    const now = Date.now();
    const colors = this.colors(participants);
    for (const editor of vscode.window.visibleTextEditors) {
      const shared = this.options.texts.textAt(editor.document.uri);
      const isCell = this.options.texts.at(editor.document.uri) === null;
      this.decorations.render(
        editor,
        shared === null
          ? []
          : remoteMarksFor(participants, shared.fileId, shared.text, colors, now).map((marks) =>
              isCell
                ? marks
                : editorMarks(marks, (offset) =>
                    this.options.texts.toEditor(shared.fileId, offset),
                  ),
            ),
      );
    }
    this.scheduleLabelExpiry(participants, now);
  }

  private notifyLabelExpired(): void {
    this.render();
    this.onChange.emit(undefined);
  }

  private scheduleLabelExpiry(participants: readonly Participant[], now: number): void {
    if (this.labelTimer !== null) {
      clearTimeout(this.labelTimer);
      this.labelTimer = null;
    }
    const expiry = nextLabelExpiry(participants, now);
    if (expiry !== null) {
      this.labelTimer = setTimeout(
        () => {
          this.labelTimer = null;
          this.render();
        },
        Math.max(0, expiry - now) + 10,
      );
    }
  }
}
