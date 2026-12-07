import {
  assignColors,
  Emitter,
  LOCAL_ORIGIN,
  Presence,
  type Participant,
  type Unsubscribe,
} from '@coedit/core';
import type { GitHubAccount } from '@coedit/protocol';
import * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { RoomConnection } from '../session/roomConnection.js';
import { CursorDecorations } from './cursorDecorations.js';
import { isTyping, type Person, type PersonRole } from './person.js';
import { toRelativePosition } from './positions.js';
import { nextLabelExpiry, remoteMarksFor } from './remoteMarks.js';

export interface SharedText {
  readonly fileId: string;
  readonly uri: vscode.Uri;
  readonly text: Y.Text;
}

export interface SessionPresenceOptions {
  readonly connection: RoomConnection;
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly userId: string;
  readonly displayName: string;
  readonly shared: SharedText;
}

function roleOrGuest(role: PersonRole | null): PersonRole {
  return role ?? 'editor';
}

export class SessionPresence implements vscode.Disposable {
  readonly onChange = new Emitter<undefined>();

  private readonly presence: Presence;
  private readonly decorations = new CursorDecorations();
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly unsubscribes: Unsubscribe[] = [];
  private labelTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly options: SessionPresenceOptions) {
    const { connection, roomId, userId, displayName, roomDoc, shared } = options;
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
      },
      {
        send: (payload, to) => {
          connection.client.send('awareness', roomId, payload, to);
        },
      },
    );
    this.unsubscribes.push(
      connection.client.onMessage.on((message) => {
        if (message.type === 'awareness' && message.docId === roomId) {
          this.presence.handleMessage(message.from, message.payload);
        }
      }),
      connection.client.onParticipantLeft.on((leftUserId) => {
        this.presence.handlePeerLeft(leftUserId);
      }),
      connection.client.onRoleChanged.on(() => {
        this.onChange.emit(undefined);
      }),
      this.presence.onChange.on(() => {
        this.render();
        this.onChange.emit(undefined);
      }),
    );
    const onTextChange = (_event: Y.YTextEvent, transaction: Y.Transaction): void => {
      if (transaction.origin === LOCAL_ORIGIN) {
        this.presence.update({ typingAt: Date.now() });
      }
      this.render();
    };
    shared.text.observe(onTextChange);
    this.unsubscribes.push(() => {
      shared.text.unobserve(onTextChange);
    });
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

  people(): Person[] {
    const participants = this.presence.participants();
    const colors = this.colors(participants);
    const now = Date.now();
    const self: Person = {
      userId: this.options.userId,
      name: this.options.displayName,
      colorIndex: colors.get(this.options.userId) ?? 0,
      role: this.roleOf(this.options.userId),
      github: this.githubOf(this.options.userId),
      isSelf: true,
      inSharedFile: this.presence.localState?.fileId === this.options.shared.fileId,
      typing: false,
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
        inSharedFile: participant.state.fileId === this.options.shared.fileId,
        typing: isTyping(participant.state.typingAt, now),
      });
    }
    return [self, ...others.sort((first, second) => first.name.localeCompare(second.name))];
  }

  async jumpTo(userId: string): Promise<boolean> {
    const { shared } = this.options;
    const participants = this.presence.participants();
    const marks = remoteMarksFor(
      participants.filter((participant) => participant.userId === userId),
      shared.fileId,
      shared.text,
      this.colors(participants),
      Date.now(),
    );
    const head = marks[0]?.cursors[0];
    if (head === undefined) {
      return false;
    }
    const document = await vscode.workspace.openTextDocument(shared.uri);
    const position = document.positionAt(head);
    const editor = await vscode.window.showTextDocument(document);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    return true;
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
    this.presence.dispose();
    this.decorations.dispose();
    this.onChange.emit(undefined);
    this.onChange.clear();
  }

  private githubOf(userId: string): GitHubAccount | null {
    return this.options.connection.client.profileOf(userId)?.github ?? null;
  }

  private roleOf(userId: string): PersonRole {
    return roleOrGuest(this.options.connection.client.roleOf(userId));
  }

  private colors(participants: readonly Participant[]): Map<string, number> {
    return assignColors([
      this.options.userId,
      ...participants.map((participant) => participant.userId),
    ]);
  }

  private sharedEditors(): vscode.TextEditor[] {
    const key = this.options.shared.uri.toString();
    return vscode.window.visibleTextEditors.filter(
      (editor) => editor.document.uri.toString() === key,
    );
  }

  private publishLocal(): void {
    if (this.disposed) {
      return;
    }
    const editor = vscode.window.activeTextEditor;
    const { shared } = this.options;
    if (editor?.document.uri.toString() !== shared.uri.toString()) {
      this.presence.update({ fileId: null, selections: [], visible: null });
      return;
    }
    const offset = (position: vscode.Position): number => editor.document.offsetAt(position);
    const visibleRange = editor.visibleRanges[0];
    this.presence.update({
      fileId: shared.fileId,
      selections: editor.selections.slice(0, 64).map((selection) => ({
        anchor: toRelativePosition(shared.text, offset(selection.anchor)),
        head: toRelativePosition(shared.text, offset(selection.active)),
      })),
      visible:
        visibleRange === undefined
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
    const { shared } = this.options;
    const participants = this.presence.participants();
    const now = Date.now();
    const marks = remoteMarksFor(
      participants,
      shared.fileId,
      shared.text,
      this.colors(participants),
      now,
    );
    for (const editor of this.sharedEditors()) {
      this.decorations.render(editor, marks);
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
