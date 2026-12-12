import {
  clip,
  HIDE_ALL,
  maskDebugState,
  MAX_DEBUG_FRAMES,
  MAX_DEBUG_NAME,
  MAX_DEBUG_SCOPES,
  MAX_DEBUG_VARIABLES,
  type DebugAction,
  type DebugError,
  type DebugFrame,
  type DebugHandler,
  type DebugOperation,
  type DebugScope,
  type DebugState,
  type HostDebugRoom,
  type SecretMasker,
  type SharedBreakpoint,
  StreamRedactor,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';
import * as vscode from 'vscode';
import { z } from 'zod';

export type DebugPlace = { readonly fileId: string } | 'hidden' | 'outside';

export interface HostDebuggerOptions {
  readonly room: HostDebugRoom;
  readonly placeOf: (uri: vscode.Uri) => DebugPlace;
  readonly uriOfFile: (fileId: string) => vscode.Uri | null;
  readonly readMasker: () => Promise<SecretMasker>;
  readonly newId?: () => string;
  readonly now?: () => number;
}

export const OUTPUT_IDLE_MS = 50;
export const HIDDEN_FRAME = '(not shared)';

const RESUMING = new Set([
  'continue',
  'next',
  'stepIn',
  'stepOut',
  'stepBack',
  'reverseContinue',
  'goto',
]);

const STEP_COMMANDS: Readonly<Record<DebugAction, string>> = {
  continue: 'workbench.action.debug.continue',
  next: 'workbench.action.debug.stepOver',
  stepIn: 'workbench.action.debug.stepInto',
  stepOut: 'workbench.action.debug.stepOut',
  pause: 'workbench.action.debug.pause',
};

const eventSchema = z.object({
  type: z.literal('event'),
  event: z.string(),
  body: z.unknown().optional(),
});

const requestSchema = z.object({ type: z.literal('request'), command: z.string() });

const stoppedBodySchema = z.object({
  reason: z.string().optional(),
  threadId: z.number().int().optional(),
});

const outputBodySchema = z.object({ category: z.string().optional(), output: z.string() });

const threadsSchema = z.object({ threads: z.array(z.object({ id: z.number().int() })) });

const stackSchema = z.object({
  stackFrames: z.array(
    z.object({
      id: z.number().int(),
      name: z.string(),
      line: z.number().int(),
      column: z.number().int(),
      source: z.object({ path: z.string().optional() }).optional(),
    }),
  ),
});

const scopesSchema = z.object({
  scopes: z.array(
    z.object({
      name: z.string(),
      variablesReference: z.number().int(),
      expensive: z.boolean().optional(),
    }),
  ),
});

const variablesSchema = z.object({
  variables: z.array(
    z.object({ name: z.string(), value: z.string(), type: z.string().optional() }),
  ),
});

interface Target {
  readonly session: vscode.DebugSession;
  readonly threadId: number | null;
}

interface Shared {
  readonly root: vscode.DebugSession;
  readonly id: string;
  readonly startedAt: number;
  target: Target | null;
  generation: number;
}

function rootOf(session: vscode.DebugSession): vscode.DebugSession {
  let current = session;
  while (current.parentSession !== undefined) {
    current = current.parentSession;
  }
  return current;
}

function toLine(value: number): number {
  return Math.min(Math.max(1, value), 10_000_000);
}

export function frameFrom(
  frame: z.infer<typeof stackSchema>['stackFrames'][number],
  place: DebugPlace | null,
): DebugFrame {
  const shown = place !== 'hidden';
  return {
    name: shown ? clip(frame.name, MAX_DEBUG_NAME) : HIDDEN_FRAME,
    fileId: place === null || place === 'hidden' || place === 'outside' ? null : place.fileId,
    line: toLine(frame.line),
    column: toLine(frame.column),
  };
}

export class HostDebugger implements DebugHandler, vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private readonly live = new Set<vscode.DebugSession>();
  private shared: Shared | null = null;
  private masker: Promise<SecretMasker> | null = null;
  private outputs: Promise<void> = Promise.resolve();
  private readonly redactors = new Map<string, StreamRedactor>();
  private outputTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly options: HostDebuggerOptions) {
    this.disposables.push(
      vscode.debug.registerDebugAdapterTrackerFactory('*', {
        createDebugAdapterTracker: (session) => ({
          onWillReceiveMessage: (message: unknown) => {
            const request = requestSchema.safeParse(message);
            if (request.success && RESUMING.has(request.data.command)) {
              this.resumed(session);
            }
          },
          onDidSendMessage: (message: unknown) => {
            this.event(session, message);
          },
        }),
      }),
      vscode.debug.onDidStartDebugSession((session) => {
        this.started(session);
      }),
      vscode.debug.onDidTerminateDebugSession((session) => {
        this.ended(session);
      }),
      vscode.debug.onDidChangeBreakpoints(() => {
        this.shareBreakpoints();
      }),
    );
    options.room.setHandler(this);
    this.shareBreakpoints();
  }

  async step(operation: Extract<DebugOperation, { kind: 'step' }>): Promise<DebugError | null> {
    const shared = this.shared;
    if (shared?.id !== operation.sessionId) {
      return 'no_session';
    }
    const target = shared.target ?? { session: shared.root, threadId: null };
    try {
      if (vscode.debug.activeDebugSession === target.session) {
        await vscode.commands.executeCommand(STEP_COMMANDS[operation.action]);
        return null;
      }
      const threadId = target.threadId ?? (await this.firstThread(target.session));
      if (threadId === null) {
        return 'failed';
      }
      await target.session.customRequest(operation.action, { threadId });
      return null;
    } catch {
      return 'failed';
    }
  }

  addBreakpoint(fileId: string, line: number): Promise<DebugError | null> {
    const uri = this.options.uriOfFile(fileId);
    if (uri === null) {
      return Promise.resolve('not_shared');
    }
    if (this.breakpointsAt(uri, line).length === 0) {
      vscode.debug.addBreakpoints([
        new vscode.SourceBreakpoint(new vscode.Location(uri, new vscode.Position(line - 1, 0))),
      ]);
    }
    return Promise.resolve(null);
  }

  removeBreakpoint(fileId: string, line: number): Promise<DebugError | null> {
    const uri = this.options.uriOfFile(fileId);
    if (uri === null) {
      return Promise.resolve('not_shared');
    }
    vscode.debug.removeBreakpoints(this.breakpointsAt(uri, line));
    return Promise.resolve(null);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.releaseOutput(true);
    this.options.room.setHandler(null);
    this.options.room.publish(null);
    this.options.room.setBreakpoints([]);
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.live.clear();
    this.shared = null;
  }

  private started(session: vscode.DebugSession): void {
    this.live.add(session);
    if (this.shared === null && session.parentSession === undefined) {
      this.share(session);
    }
  }

  private share(root: vscode.DebugSession): void {
    this.masker = this.options.readMasker();
    this.masker.catch(() => undefined);
    this.shared = {
      root,
      id: (this.options.newId ?? (() => randomId()))(),
      startedAt: (this.options.now ?? Date.now)(),
      target: null,
      generation: 0,
    };
    this.publishRunning();
  }

  private ended(session: vscode.DebugSession): void {
    this.live.delete(session);
    const shared = this.shared;
    if (shared === null) {
      return;
    }
    if (shared.target?.session === session) {
      shared.target = null;
    }
    if (session !== shared.root) {
      return;
    }
    this.releaseOutput(true);
    this.shared = null;
    this.options.room.publish(null);
    const next = [...this.live].find((candidate) => candidate.parentSession === undefined);
    if (next !== undefined) {
      this.share(next);
    }
  }

  private sharing(session: vscode.DebugSession): Shared | null {
    const shared = this.shared;
    return shared !== null && rootOf(session) === shared.root && !this.disposed ? shared : null;
  }

  private event(session: vscode.DebugSession, message: unknown): void {
    const parsed = eventSchema.safeParse(message);
    if (!parsed.success) {
      return;
    }
    const { event, body } = parsed.data;
    if (event === 'stopped') {
      const stopped = stoppedBodySchema.safeParse(body ?? {});
      if (stopped.success) {
        void this.stopped(session, stopped.data.threadId ?? null, stopped.data.reason ?? null);
      }
    } else if (event === 'continued') {
      this.resumed(session);
    } else if (event === 'output') {
      const output = outputBodySchema.safeParse(body);
      if (output.success && output.data.category !== 'telemetry') {
        this.output(session, output.data.category ?? 'console', output.data.output);
      }
    }
  }

  private resumed(session: vscode.DebugSession): void {
    const shared = this.sharing(session);
    if (shared === null) {
      return;
    }
    shared.generation += 1;
    this.publishRunning();
  }

  private output(session: vscode.DebugSession, category: string, text: string): void {
    const shared = this.sharing(session);
    const masker = this.masker;
    if (shared === null || masker === null) {
      return;
    }
    this.outputs = this.outputs
      .then(async () => {
        const masking = await masker;
        if (this.shared === shared) {
          const redactor = this.redactors.get(category) ?? new StreamRedactor(masking);
          this.redactors.set(category, redactor);
          this.options.room.output(redactor.push(text));
          this.outputTimer ??= setTimeout(() => {
            this.releaseOutput(false);
          }, OUTPUT_IDLE_MS);
        }
      })
      .catch(() => undefined);
  }

  private releaseOutput(ending: boolean): void {
    if (this.outputTimer !== null) {
      clearTimeout(this.outputTimer);
      this.outputTimer = null;
    }
    for (const redactor of this.redactors.values()) {
      this.options.room.output(ending ? redactor.flush() : redactor.idle());
    }
    if (ending) {
      this.redactors.clear();
    }
  }

  private async stopped(
    session: vscode.DebugSession,
    threadId: number | null,
    reason: string | null,
  ): Promise<void> {
    const shared = this.sharing(session);
    if (shared === null) {
      return;
    }
    shared.generation += 1;
    const generation = shared.generation;
    const thread = threadId ?? (await this.firstThread(session));
    shared.target = { session, threadId: thread };
    let state: DebugState;
    try {
      state = await this.inspect(shared, session, thread, reason);
    } catch {
      state = this.base(shared, 'stopped', reason);
    }
    const masking = await (this.masker ?? this.options.readMasker()).catch(() => null);
    if (this.shared === shared && shared.generation === generation) {
      this.options.room.publish(
        maskDebugState(state, masking === null ? HIDE_ALL : (text) => masking.mask(text)),
      );
    }
  }

  private async inspect(
    shared: Shared,
    session: vscode.DebugSession,
    threadId: number | null,
    reason: string | null,
  ): Promise<DebugState> {
    const base = this.base(shared, 'stopped', reason);
    if (threadId === null) {
      return base;
    }
    const stack = stackSchema.parse(
      await session.customRequest('stackTrace', {
        threadId,
        startFrame: 0,
        levels: MAX_DEBUG_FRAMES,
      }),
    );
    const raw = stack.stackFrames.slice(0, MAX_DEBUG_FRAMES);
    const frames = raw.map((frame) => {
      const path = frame.source?.path;
      return frameFrom(frame, path === undefined ? null : this.placeOfPath(path));
    });
    const top = raw[0];
    const topFrame = frames[0];
    if (top === undefined || topFrame === undefined || topFrame.fileId === null) {
      return { ...base, frames, hidden: top !== undefined };
    }
    return { ...base, frames, scopes: await this.scopes(session, top.id) };
  }

  private async scopes(session: vscode.DebugSession, frameId: number): Promise<DebugScope[]> {
    const listed = scopesSchema.parse(await session.customRequest('scopes', { frameId }));
    const scopes: DebugScope[] = [];
    for (const scope of listed.scopes.slice(0, MAX_DEBUG_SCOPES)) {
      if (scope.expensive === true || scope.variablesReference <= 0) {
        scopes.push({ name: clip(scope.name, MAX_DEBUG_NAME), variables: [], more: true });
        continue;
      }
      const variables = variablesSchema.parse(
        await session.customRequest('variables', {
          variablesReference: scope.variablesReference,
          start: 0,
          count: MAX_DEBUG_VARIABLES + 1,
        }),
      ).variables;
      scopes.push({
        name: clip(scope.name, MAX_DEBUG_NAME),
        variables: variables.slice(0, MAX_DEBUG_VARIABLES).map((variable) => ({
          name: clip(variable.name, MAX_DEBUG_NAME),
          value: variable.value,
          type: variable.type === undefined ? null : clip(variable.type, MAX_DEBUG_NAME),
        })),
        more: variables.length > MAX_DEBUG_VARIABLES,
      });
    }
    return scopes;
  }

  private placeOfPath(path: string): DebugPlace | null {
    try {
      return this.options.placeOf(vscode.Uri.file(path));
    } catch {
      return null;
    }
  }

  private base(shared: Shared, status: DebugState['status'], reason: string | null): DebugState {
    return {
      sessionId: shared.id,
      name: clip(shared.root.name.trim() || shared.root.type || 'Debug', MAX_DEBUG_NAME),
      type: clip(shared.root.type, 80),
      status,
      reason: reason === null ? null : clip(reason, 80),
      frames: [],
      scopes: [],
      hidden: false,
      startedAt: shared.startedAt,
    };
  }

  private publishRunning(): void {
    const shared = this.shared;
    if (shared !== null && !this.disposed) {
      this.options.room.publish(this.base(shared, 'running', null));
    }
  }

  private async firstThread(session: vscode.DebugSession): Promise<number | null> {
    try {
      const parsed = threadsSchema.parse(await session.customRequest('threads'));
      return parsed.threads[0]?.id ?? null;
    } catch {
      return null;
    }
  }

  private breakpointsAt(uri: vscode.Uri, line: number): vscode.SourceBreakpoint[] {
    const key = uri.toString();
    return vscode.debug.breakpoints.filter(
      (breakpoint): breakpoint is vscode.SourceBreakpoint =>
        breakpoint instanceof vscode.SourceBreakpoint &&
        breakpoint.location.uri.toString() === key &&
        breakpoint.location.range.start.line === line - 1,
    );
  }

  private shareBreakpoints(): void {
    if (this.disposed) {
      return;
    }
    const seen = new Set<string>();
    const shared: SharedBreakpoint[] = [];
    for (const breakpoint of vscode.debug.breakpoints) {
      if (!(breakpoint instanceof vscode.SourceBreakpoint)) {
        continue;
      }
      const place = this.options.placeOf(breakpoint.location.uri);
      if (place === 'hidden' || place === 'outside') {
        continue;
      }
      const line = breakpoint.location.range.start.line + 1;
      const key = `${place.fileId}:${String(line)}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      shared.push({
        fileId: place.fileId,
        line,
        enabled: breakpoint.enabled,
        conditional:
          breakpoint.condition !== undefined ||
          breakpoint.hitCondition !== undefined ||
          breakpoint.logMessage !== undefined,
      });
    }
    this.options.room.setBreakpoints(shared);
  }
}
