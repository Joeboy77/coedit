import {
  stoppedFrame,
  type DebugAction,
  type DebugFrame,
  type DebugOperation,
  type DebugScope,
  type DebugState,
  type DebugVariable,
  type SharedBreakpoint,
  type Unsubscribe,
} from '@coedit/core';
import * as vscode from 'vscode';
import { VIEW_IDS } from '../constants.js';
import { isRoomUri } from '../fs/coeditFileSystemProvider.js';
import type { Person } from '../presence/person.js';
import type { HostSession } from '../session/hostSession.js';
import type { Session } from '../session/session.js';
import type { SessionManager } from '../session/sessionManager.js';
import { COMMAND_IDS } from '../ui/commandIds.js';
import {
  DEBUG_CONSOLE_NAME,
  DEBUG_GRANT_CHOICE,
  debugAccessText,
  debugErrorText,
  debugGrantWarning,
  debugStartedText,
  debugStatusText,
  HIDDEN_VARIABLES,
} from './debugText.js';

export const DEBUG_CONTEXT = {
  active: 'coedit.debug.active',
  stopped: 'coedit.debug.stopped',
  canDebug: 'coedit.debug.canDebug',
} as const;

const STEP_COMMANDS: readonly (readonly [string, DebugAction])[] = [
  [COMMAND_IDS.debugContinue, 'continue'],
  [COMMAND_IDS.debugStepOver, 'next'],
  [COMMAND_IDS.debugStepInto, 'stepIn'],
  [COMMAND_IDS.debugStepOut, 'stepOut'],
  [COMMAND_IDS.debugPause, 'pause'],
];

export type DebugNode =
  | { readonly kind: 'status'; readonly state: DebugState }
  | { readonly kind: 'stack'; readonly frames: readonly DebugFrame[] }
  | { readonly kind: 'frame'; readonly frame: DebugFrame; readonly top: boolean }
  | { readonly kind: 'scope'; readonly scope: DebugScope; readonly first: boolean }
  | { readonly kind: 'variable'; readonly variable: DebugVariable }
  | { readonly kind: 'note'; readonly text: string };

function isHost(session: Session | null): session is HostSession {
  return session?.role === 'host';
}

function isPerson(value: unknown): value is Person {
  return (
    typeof value === 'object' &&
    value !== null &&
    'userId' in value &&
    'isSelf' in value &&
    'name' in value
  );
}

function isFrameNode(value: unknown): value is Extract<DebugNode, { kind: 'frame' }> {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'frame';
}

export function debugNodes(state: DebugState | null): DebugNode[] {
  if (state === null) {
    return [];
  }
  const nodes: DebugNode[] = [{ kind: 'status', state }];
  if (state.status === 'running') {
    return nodes;
  }
  nodes.push({ kind: 'stack', frames: state.frames });
  if (state.hidden) {
    nodes.push({ kind: 'note', text: HIDDEN_VARIABLES });
  }
  state.scopes.forEach((scope, index) => {
    nodes.push({ kind: 'scope', scope, first: index === 0 });
  });
  return nodes;
}

export function childNodes(node: DebugNode): DebugNode[] {
  switch (node.kind) {
    case 'stack':
      return node.frames.map((frame, index) => ({ kind: 'frame', frame, top: index === 0 }));
    case 'scope': {
      const variables: DebugNode[] = node.scope.variables.map((variable) => ({
        kind: 'variable',
        variable,
      }));
      if (node.scope.more) {
        variables.push({
          kind: 'note',
          text:
            node.scope.variables.length === 0
              ? 'Not loaded. Open it on the host to see it.'
              : 'More variables are not shown.',
        });
      }
      return variables;
    }
    case 'status':
    case 'frame':
    case 'variable':
    case 'note':
      return [];
  }
}

function breakpointKey(fileId: string, line: number): string {
  return `${fileId}#${String(line)}`;
}

export class SharedDebugging implements vscode.TreeDataProvider<DebugNode>, vscode.Disposable {
  private readonly changeTree = new vscode.EventEmitter<DebugNode | undefined>();
  readonly onDidChangeTreeData = this.changeTree.event;
  private readonly disposables: { dispose(): unknown }[] = [];
  private readonly unsubscribeSessions: Unsubscribe;
  private readonly view: vscode.TreeView<DebugNode>;
  private readonly stoppedLine: vscode.TextEditorDecorationType;
  private stopSession: Unsubscribe | null = null;
  private bound: Session | null = null;
  private console: vscode.OutputChannel | null = null;
  private lastState: DebugState | null = null;
  private couldDebug = false;
  private readonly known = new Set<string>();
  private readonly gone = new Set<string>();
  private readonly ghosts = new Set<string>();

  constructor(
    private readonly sessions: SessionManager,
    private readonly onError: (error: unknown) => void,
  ) {
    this.view = vscode.window.createTreeView(VIEW_IDS.debug, { treeDataProvider: this });
    this.stoppedLine = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor('editor.stackFrameHighlightBackground'),
      overviewRulerColor: new vscode.ThemeColor('editor.stackFrameHighlightBackground'),
      overviewRulerLane: vscode.OverviewRulerLane.Full,
    });
    this.disposables.push(
      this.view,
      this.stoppedLine,
      this.changeTree,
      ...STEP_COMMANDS.map(([id, action]) =>
        vscode.commands.registerCommand(id, () => this.guard(() => this.step(action))),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.debugShowConsole, () => {
        this.console?.show(true);
      }),
      vscode.commands.registerCommand(COMMAND_IDS.debugOpenFrame, (node: unknown) =>
        this.guard(async () => {
          if (isFrameNode(node)) {
            await this.reveal(node.frame, false);
          }
        }),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.allowDebugging, (item: unknown) =>
        this.guard(() => this.allow(item)),
      ),
      vscode.commands.registerCommand(COMMAND_IDS.disallowDebugging, (item: unknown) =>
        this.guard(() => this.disallow(item)),
      ),
      vscode.window.onDidChangeVisibleTextEditors(() => {
        this.decorate();
      }),
      vscode.debug.onDidChangeBreakpoints((event) => {
        this.nativeChanged(event);
      }),
    );
    this.unsubscribeSessions = sessions.onDidChange.on((session) => {
      this.bind(session);
    });
    this.bind(sessions.current);
  }

  getTreeItem(node: DebugNode): vscode.TreeItem {
    switch (node.kind) {
      case 'status': {
        const item = new vscode.TreeItem(node.state.name);
        item.description = debugStatusText(node.state);
        item.iconPath = new vscode.ThemeIcon(
          node.state.status === 'stopped' ? 'debug-pause' : 'debug-start',
        );
        return item;
      }
      case 'stack': {
        const item = new vscode.TreeItem('Call Stack', vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon('debug-stackframe');
        return item;
      }
      case 'frame': {
        const item = new vscode.TreeItem(node.frame.name);
        const path =
          node.frame.fileId === null ? null : this.bound?.texts.pathOf(node.frame.fileId);
        item.description =
          path === null || path === undefined ? 'not shared' : `${path}:${String(node.frame.line)}`;
        item.iconPath = new vscode.ThemeIcon(
          node.top ? 'debug-stackframe' : 'debug-stackframe-dot',
        );
        if (node.frame.fileId !== null) {
          item.command = {
            command: COMMAND_IDS.debugOpenFrame,
            title: 'Open',
            arguments: [node],
          };
        }
        return item;
      }
      case 'scope':
        return new vscode.TreeItem(
          node.scope.name,
          node.first
            ? vscode.TreeItemCollapsibleState.Expanded
            : vscode.TreeItemCollapsibleState.Collapsed,
        );
      case 'variable': {
        const item = new vscode.TreeItem(node.variable.name);
        item.description = node.variable.value;
        item.tooltip =
          node.variable.type === null
            ? node.variable.value
            : `${node.variable.type}: ${node.variable.value}`;
        return item;
      }
      case 'note': {
        const item = new vscode.TreeItem(node.text);
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
    }
  }

  getChildren(node?: DebugNode): DebugNode[] {
    return node === undefined ? debugNodes(this.bound?.debug.state() ?? null) : childNodes(node);
  }

  async step(action: DebugAction): Promise<void> {
    const session = this.require();
    const state = session.debug.state();
    if (state === null) {
      throw new Error(debugErrorText('no_session'));
    }
    await this.send(session, { kind: 'step', sessionId: state.sessionId, action });
  }

  dispose(): void {
    this.unsubscribeSessions();
    this.unbind();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  private async send(session: Session, operation: DebugOperation): Promise<boolean> {
    const outcome = await session.debug.request(operation);
    if (!outcome.ok) {
      void vscode.window.showWarningMessage(debugErrorText(outcome.error));
    }
    return outcome.ok;
  }

  private bind(session: Session | null): void {
    this.unbind();
    this.bound = session;
    if (session === null) {
      this.refresh();
      return;
    }
    this.lastState = session.debug.state();
    this.couldDebug = session.debug.canDebug();
    if (!isHost(session)) {
      this.console = vscode.window.createOutputChannel(DEBUG_CONSOLE_NAME);
      this.console.append(session.debug.backlog());
    }
    const stops = [
      session.debug.onDidChange.on(() => {
        this.changed(session);
      }),
      session.debug.onOutput.on((chunk) => {
        this.console?.append(chunk);
      }),
      session.texts.onDidChangeSet.on(() => {
        this.decorate();
        this.syncNative(session);
      }),
    ];
    this.stopSession = () => {
      for (const stop of stops) {
        stop();
      }
    };
    this.syncNative(session);
    this.refresh();
  }

  private unbind(): void {
    this.stopSession?.();
    this.stopSession = null;
    const session = this.bound;
    this.bound = null;
    this.console?.dispose();
    this.console = null;
    this.lastState = null;
    if (session !== null && !isHost(session)) {
      vscode.debug.removeBreakpoints(this.roomBreakpoints(session));
    }
    this.known.clear();
    this.gone.clear();
    this.ghosts.clear();
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(this.stoppedLine, []);
    }
  }

  private changed(session: Session): void {
    const before = this.lastState;
    const state = session.debug.state();
    this.lastState = state;
    const canDebug = session.debug.canDebug();
    if (!isHost(session)) {
      if (state !== null && before?.sessionId !== state.sessionId) {
        const host =
          session.presence.people().find((person) => person.role === 'host')?.name ?? 'The host';
        this.console?.clear();
        void vscode.window
          .showInformationMessage(debugStartedText(host, state), 'Show')
          .then((choice) => {
            if (choice !== undefined) {
              void vscode.commands.executeCommand(`${VIEW_IDS.debug}.focus`);
            }
          });
      }
      if (canDebug !== this.couldDebug) {
        void vscode.window.showInformationMessage(debugAccessText(canDebug));
      }
      const frame = stoppedFrame(state);
      if (
        frame !== null &&
        JSON.stringify(stoppedFrame(before)) !== JSON.stringify(frame) &&
        session.presence.follow.following !== null
      ) {
        void this.reveal(frame, true).catch(() => undefined);
      }
      this.syncNative(session);
    }
    this.couldDebug = canDebug;
    this.refresh();
  }

  private refresh(): void {
    const session = this.bound;
    const state = session?.debug.state() ?? null;
    void vscode.commands.executeCommand('setContext', DEBUG_CONTEXT.active, state !== null);
    void vscode.commands.executeCommand(
      'setContext',
      DEBUG_CONTEXT.stopped,
      state?.status === 'stopped',
    );
    void vscode.commands.executeCommand(
      'setContext',
      DEBUG_CONTEXT.canDebug,
      session !== null && !isHost(session) && session.debug.canDebug(),
    );
    this.changeTree.fire(undefined);
    this.decorate();
  }

  private decorate(): void {
    const session = this.bound;
    const frame = session === null || isHost(session) ? null : stoppedFrame(session.debug.state());
    for (const editor of vscode.window.visibleTextEditors) {
      const here =
        frame !== null &&
        frame.fileId !== null &&
        session?.texts.fileIdAt(editor.document.uri) === frame.fileId;
      editor.setDecorations(
        this.stoppedLine,
        here ? [new vscode.Range(frame.line - 1, 0, frame.line - 1, 0)] : [],
      );
    }
  }

  private async reveal(frame: DebugFrame, preserveFocus: boolean): Promise<void> {
    const session = this.bound;
    const uri = frame.fileId === null ? null : (session?.texts.locate(frame.fileId) ?? null);
    if (uri === null) {
      return;
    }
    const position = new vscode.Position(frame.line - 1, frame.column - 1);
    await vscode.window.showTextDocument(uri, {
      preserveFocus,
      selection: new vscode.Range(position, position),
    });
  }

  private roomBreakpoints(session: Session): vscode.SourceBreakpoint[] {
    const found = vscode.debug.breakpoints.filter(
      (breakpoint): breakpoint is vscode.SourceBreakpoint =>
        breakpoint instanceof vscode.SourceBreakpoint &&
        (this.known.has(breakpoint.id) ||
          isRoomUri(breakpoint.location.uri, session.roomId) ||
          session.texts.fileIdAt(breakpoint.location.uri) !== null),
    );
    for (const breakpoint of found) {
      this.known.add(breakpoint.id);
    }
    return found;
  }

  private sharedAt(session: Session, uri: vscode.Uri, line: number): SharedBreakpoint | null {
    const fileId = session.texts.fileIdAt(uri);
    return (
      session.debug
        .breakpoints()
        .find((breakpoint) => breakpoint.fileId === fileId && breakpoint.line === line) ?? null
    );
  }

  private syncNative(session: Session): void {
    if (isHost(session) || this.bound !== session) {
      return;
    }
    const wanted = new Map<string, { uri: vscode.Uri; breakpoint: SharedBreakpoint }>();
    for (const breakpoint of session.debug.breakpoints()) {
      const uri = session.texts.locate(breakpoint.fileId);
      if (uri !== null) {
        wanted.set(breakpointKey(breakpoint.fileId, breakpoint.line), { uri, breakpoint });
      }
    }
    const existing = new Set<string>();
    const extra: vscode.SourceBreakpoint[] = [];
    for (const native of this.roomBreakpoints(session)) {
      const fileId = session.texts.fileIdAt(native.location.uri);
      const key =
        fileId === null ? null : breakpointKey(fileId, native.location.range.start.line + 1);
      if (key !== null && wanted.has(key) && !existing.has(key)) {
        existing.add(key);
      } else {
        extra.push(native);
      }
    }
    if (extra.length > 0) {
      vscode.debug.removeBreakpoints(extra);
    }
    const missing = [...wanted]
      .filter(([key]) => !existing.has(key))
      .map(
        ([, { uri, breakpoint }]) =>
          new vscode.SourceBreakpoint(
            new vscode.Location(uri, new vscode.Position(breakpoint.line - 1, 0)),
            breakpoint.enabled,
          ),
      );
    if (missing.length > 0) {
      for (const breakpoint of missing) {
        this.known.add(breakpoint.id);
      }
      vscode.debug.addBreakpoints(missing);
    }
  }

  private nativeChanged(event: vscode.BreakpointsChangeEvent): void {
    const session = this.bound;
    if (session === null || isHost(session)) {
      return;
    }
    for (const breakpoint of event.removed) {
      if (this.ghosts.delete(breakpoint.id)) {
        continue;
      }
      this.gone.add(breakpoint.id);
      this.nativeRemoved(session, breakpoint);
    }
    for (const breakpoint of event.added) {
      if (this.gone.has(breakpoint.id)) {
        this.ghosts.add(breakpoint.id);
        vscode.debug.removeBreakpoints([breakpoint]);
        continue;
      }
      this.nativeAdded(session, breakpoint);
    }
  }

  private nativeAdded(session: Session, breakpoint: vscode.Breakpoint): void {
    if (!(breakpoint instanceof vscode.SourceBreakpoint)) {
      return;
    }
    const uri = breakpoint.location.uri;
    const line = breakpoint.location.range.start.line + 1;
    const fileId = session.texts.fileIdAt(uri);
    if (fileId === null) {
      return;
    }
    this.known.add(breakpoint.id);
    if (this.sharedAt(session, uri, line) !== null) {
      this.syncNative(session);
      return;
    }
    void this.send(session, { kind: 'add-breakpoint', fileId, line })
      .then((ok) => {
        if (!ok) {
          vscode.debug.removeBreakpoints([breakpoint]);
        }
      })
      .catch((error: unknown) => {
        vscode.debug.removeBreakpoints([breakpoint]);
        this.onError(error);
      });
  }

  private nativeRemoved(session: Session, breakpoint: vscode.Breakpoint): void {
    if (!(breakpoint instanceof vscode.SourceBreakpoint) || this.bound !== session) {
      return;
    }
    const uri = breakpoint.location.uri;
    const line = breakpoint.location.range.start.line + 1;
    const fileId = session.texts.fileIdAt(uri);
    const stillThere = this.roomBreakpoints(session).some(
      (other) =>
        other.location.range.start.line === line - 1 &&
        session.texts.fileIdAt(other.location.uri) === fileId,
    );
    if (fileId === null || stillThere || this.sharedAt(session, uri, line) === null) {
      return;
    }
    void this.send(session, { kind: 'remove-breakpoint', fileId, line })
      .then((ok) => {
        if (!ok) {
          this.syncNative(session);
        }
      })
      .catch((error: unknown) => {
        this.syncNative(session);
        this.onError(error);
      });
  }

  private async allow(item: unknown): Promise<void> {
    const session = this.requireHost();
    const person = await this.target(session, item, false);
    if (person === null) {
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      debugGrantWarning(person.name),
      { modal: true },
      DEBUG_GRANT_CHOICE,
    );
    if (choice === DEBUG_GRANT_CHOICE) {
      session.debug.grant(person.userId);
    }
  }

  private async disallow(item: unknown): Promise<void> {
    const session = this.requireHost();
    const person = await this.target(session, item, true);
    if (person !== null) {
      session.debug.revoke(person.userId);
    }
  }

  private async target(
    session: HostSession,
    item: unknown,
    granted: boolean,
  ): Promise<Person | null> {
    if (isPerson(item) && !item.isSelf) {
      return item;
    }
    const items = session.presence
      .people()
      .filter((person) => !person.isSelf && person.canDebug === granted)
      .map((person) => ({ person, label: person.name, description: person.role }));
    if (items.length === 0) {
      void vscode.window.showInformationMessage(
        granted ? 'Nobody else can control debugging.' : 'There is nobody to allow.',
      );
      return null;
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: granted ? 'Stop someone controlling debugging' : 'Let someone control debugging',
    });
    return picked?.person ?? null;
  }

  private require(): Session {
    const session = this.sessions.current;
    if (session === null) {
      throw new Error('Start or join a CoEdit session first.');
    }
    return session;
  }

  private requireHost(): HostSession {
    const session = this.sessions.current;
    if (!isHost(session)) {
      throw new Error('Only the host can decide who controls debugging.');
    }
    return session;
  }

  private async guard(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.onError(error);
    }
  }
}
