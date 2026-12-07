import { join } from 'node:path';
import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  writeRunCommands,
  writeRunners,
  ROOM_MAPS,
  type FilePayload,
  type ReceivedMessage,
  type RoomClient,
  type RunCommand,
  type RunState,
  type SecretMasker,
  type Unsubscribe,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import type { RunDefinition } from './runDefinitions.js';
import { RunProcess, type RunExit, type RunProcessOptions } from './runProcess.js';
import type { RunOutputEvent, RunService, RunStateEvent } from './runService.js';

export type RunAnswer = 'once' | 'always' | 'deny';

export interface RunRequest {
  readonly userId: string;
  readonly name: string;
  readonly label: string;
  readonly command: string;
}

export interface RunLog {
  info(message: string): void;
  warn(message: string): void;
}

export type RunClient = Pick<RoomClient, 'send' | 'roleOf' | 'profileOf' | 'onMessage'>;

export interface HostRunnerOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: RunClient;
  readonly userId: string;
  readonly root: string;
  readonly readDefinitions: () => Promise<Map<string, RunDefinition>>;
  readonly readMasker: () => Promise<SecretMasker>;
  readonly confirm: (request: RunRequest) => Promise<RunAnswer | null>;
  readonly log: RunLog;
  readonly env?: () => NodeJS.ProcessEnv;
  readonly spawn?: RunProcessOptions['spawn'];
  readonly newRunId?: () => string;
}

interface ActiveRun {
  readonly runId: string;
  readonly process: RunProcess;
}

interface CommandStatus {
  readonly state: RunCommand['state'];
  readonly startedBy: string | null;
}

function exitState(exit: RunExit): RunState {
  if (exit.stopped) {
    return 'stopped';
  }
  return exit.failed ? 'failed' : 'exited';
}

export class HostRunner implements RunService {
  readonly onOutput = new Emitter<RunOutputEvent>();
  readonly onState = new Emitter<RunStateEvent>();
  readonly onChange = new Emitter<undefined>();
  private definitions = new Map<string, RunDefinition>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly starting = new Set<string>();
  private readonly status = new Map<string, CommandStatus>();
  private readonly runners = new Set<string>();
  private readonly trusted = new Set<string>();
  private readonly allowed = new Set<string>();
  private readonly prompts = new Map<string, Promise<RunAnswer | null>>();
  private readonly unsubscribes: Unsubscribe[] = [];
  private readonly stopWatchingRoom: () => void;
  private disposed = false;

  constructor(private readonly options: HostRunnerOptions) {
    this.unsubscribes.push(
      options.client.onMessage.on((message) => {
        this.receive(message);
      }),
    );
    const maps = [ROOM_MAPS.run, ROOM_MAPS.runners].map((name) =>
      options.roomDoc.getMap<unknown>(name),
    );
    const onForeignChange = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
      if (!transaction.local) {
        this.publish();
      }
    };
    for (const map of maps) {
      map.observe(onForeignChange);
    }
    this.stopWatchingRoom = () => {
      for (const map of maps) {
        map.unobserve(onForeignChange);
      }
    };
  }

  get selfId(): string {
    return this.options.userId;
  }

  async refresh(): Promise<void> {
    const definitions = await this.options.readDefinitions();
    if (this.disposed) {
      return;
    }
    this.definitions = definitions;
    this.publish();
  }

  commands(): Map<string, RunCommand> {
    const commands = new Map<string, RunCommand>();
    for (const [commandId, definition] of this.definitions) {
      const status = this.status.get(commandId);
      commands.set(commandId, {
        ...definition,
        state: status?.state ?? 'idle',
        startedBy: status?.startedBy ?? null,
      });
    }
    return commands;
  }

  canRun(): boolean {
    return true;
  }

  isAvailable(): boolean {
    return !this.disposed;
  }

  mayRun(userId: string): boolean {
    return this.runners.has(userId);
  }

  grant(userId: string): void {
    this.runners.add(userId);
    this.publish();
  }

  revoke(userId: string): void {
    this.runners.delete(userId);
    this.trusted.delete(userId);
    for (const key of [...this.allowed]) {
      if (key.startsWith(`${userId}\n`)) {
        this.allowed.delete(key);
      }
    }
    this.publish();
  }

  start(commandId: string): void {
    void this.launch(commandId, this.options.userId, null);
  }

  stop(commandId: string): void {
    this.active.get(commandId)?.process.stop();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.stopWatchingRoom();
    for (const run of this.active.values()) {
      run.process.stop();
    }
    this.onOutput.clear();
    this.onState.clear();
    this.onChange.clear();
  }

  private receive(message: ReceivedMessage): void {
    if (message.docId !== this.options.roomId || message.from === this.options.userId) {
      return;
    }
    if (message.type === 'run-start') {
      const payload = decodeFilePayload('run-start', message.payload);
      if (payload !== null) {
        void this.requested(message.from, payload);
      }
    } else if (message.type === 'run-stop') {
      const payload = decodeFilePayload('run-stop', message.payload);
      if (payload !== null && this.mayRun(message.from)) {
        this.stop(payload.commandId);
      }
    }
  }

  private async requested(from: string, payload: FilePayload<'run-start'>): Promise<void> {
    const { commandId, requestId } = payload;
    const definition = this.definitions.get(commandId);
    if (definition === undefined) {
      this.reply(from, commandId, requestId, 'unavailable');
      return;
    }
    if (!this.mayRun(from) || this.options.client.roleOf(from) === null) {
      this.reply(from, commandId, requestId, 'denied');
      return;
    }
    const answer = await this.approval(from, commandId, definition);
    if (this.disposed) {
      return;
    }
    if (answer === null || answer === 'deny' || !this.mayRun(from)) {
      this.reply(from, commandId, requestId, 'denied');
      return;
    }
    await this.launch(commandId, from, requestId);
  }

  private async approval(
    from: string,
    commandId: string,
    definition: RunDefinition,
  ): Promise<RunAnswer | null> {
    const key = `${from}\n${commandId}`;
    if (this.trusted.has(from) || this.allowed.has(key)) {
      return 'once';
    }
    let prompt = this.prompts.get(key);
    if (prompt === undefined) {
      prompt = this.options
        .confirm({
          userId: from,
          name: this.options.client.profileOf(from)?.name ?? 'A guest',
          label: definition.label,
          command: definition.command,
        })
        .catch(() => null);
      this.prompts.set(key, prompt);
    }
    const answer = await prompt;
    this.prompts.delete(key);
    if (answer === 'always') {
      this.trusted.add(from);
    } else if (answer === 'once') {
      this.allowed.add(key);
    }
    return answer;
  }

  private async launch(
    commandId: string,
    startedBy: string,
    requestId: string | null,
  ): Promise<void> {
    const definition = this.definitions.get(commandId);
    if (definition === undefined || this.disposed) {
      return;
    }
    const running = this.active.get(commandId);
    if (running !== undefined || this.starting.has(commandId)) {
      if (requestId !== null) {
        this.reply(startedBy, commandId, requestId, 'running', running?.runId ?? null);
      }
      return;
    }
    this.starting.add(commandId);
    let masker: SecretMasker;
    try {
      masker = await this.options.readMasker();
    } catch {
      this.starting.delete(commandId);
      this.options.log.warn(`Could not read the secrets to mask for ${definition.label}.`);
      this.announce(commandId, null, 'failed', null, startedBy, requestId);
      return;
    }
    this.starting.delete(commandId);
    if (!this.isAvailable()) {
      return;
    }
    const runId = (this.options.newRunId ?? randomId)();
    let process: RunProcess;
    try {
      process = this.spawn(commandId, runId, definition, masker, startedBy);
    } catch {
      this.options.log.warn(`Could not start ${definition.label}.`);
      this.announce(commandId, null, 'failed', null, startedBy, requestId);
      return;
    }
    if (process.isRunning) {
      this.active.set(commandId, { runId, process });
      this.options.log.info(`Running ${definition.label}`);
      this.announce(commandId, runId, 'running', null, startedBy, requestId);
    }
  }

  private spawn(
    commandId: string,
    runId: string,
    definition: RunDefinition,
    masker: SecretMasker,
    startedBy: string,
  ): RunProcess {
    let seq = 0;
    return new RunProcess({
      command: definition.command,
      cwd: join(this.options.root, ...definition.cwd.split('/').filter((part) => part !== '')),
      env: (this.options.env ?? (() => process.env))(),
      masker,
      ...(this.options.spawn === undefined ? {} : { spawn: this.options.spawn }),
      onOutput: (stream, chunk) => {
        seq += 1;
        this.output({ commandId, runId, stream, chunk }, seq);
      },
      onExit: (exit) => {
        this.active.delete(commandId);
        this.announce(commandId, runId, exitState(exit), exit.code, startedBy, null);
      },
    });
  }

  private output(event: RunOutputEvent, seq: number): void {
    this.onOutput.emit(event);
    if (!this.disposed) {
      this.options.client.send(
        'run-output',
        this.options.roomId,
        encodeFilePayload('run-output', { ...event, seq }),
      );
    }
  }

  private announce(
    commandId: string,
    runId: string | null,
    state: RunState,
    exitCode: number | null,
    startedBy: string | null,
    requestId: string | null,
  ): void {
    this.status.set(commandId, { state, startedBy });
    this.onState.emit({
      commandId,
      runId,
      state,
      exitCode,
      startedBy,
      requested: startedBy === this.options.userId,
    });
    if (this.disposed) {
      return;
    }
    this.options.client.send(
      'run-state',
      this.options.roomId,
      encodeFilePayload('run-state', { commandId, runId, requestId, state, exitCode, startedBy }),
    );
    this.publish();
  }

  private reply(
    to: string,
    commandId: string,
    requestId: string,
    state: RunState,
    runId: string | null = null,
  ): void {
    if (this.disposed) {
      return;
    }
    this.options.client.send(
      'run-state',
      this.options.roomId,
      encodeFilePayload('run-state', {
        commandId,
        runId,
        requestId,
        state,
        exitCode: null,
        startedBy: this.status.get(commandId)?.startedBy ?? null,
      }),
      to,
    );
  }

  private publish(): void {
    if (this.disposed) {
      return;
    }
    writeRunCommands(this.options.roomDoc, this.commands());
    writeRunners(this.options.roomDoc, this.runners);
    this.onChange.emit(undefined);
  }
}
