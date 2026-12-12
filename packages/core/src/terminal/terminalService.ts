import { randomId } from '@coedit/protocol';
import type * as Y from 'yjs';
import { splitText } from '../debug/debugService.js';
import { Emitter, type Unsubscribe } from '../emitter.js';
import { decodeFilePayload, encodeFilePayload } from '../files/fileMessages.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { ROOM_MAPS } from '../roomDocument.js';
import type { SecretMasker } from '../run/secretMasker.js';
import {
  mayType,
  MAX_TERMINAL_WRITERS,
  readTerminal,
  TERMINAL_BACKLOG_CHARS,
  terminalLineSchema,
  writeTerminal,
  type TerminalState,
} from './terminalRoom.js';

export type TerminalClient = Pick<
  RoomClient,
  'send' | 'onMessage' | 'roleOf' | 'profileOf' | 'onParticipantJoined'
>;

export interface TerminalService {
  readonly onDidChange: Emitter<undefined>;
  readonly onOutput: Emitter<string>;
  readonly userId: string;
  state(): TerminalState | null;
  backlog(): string;
  canType(): boolean;
  send(line: string): void;
  dispose(): void;
}

export interface ShellProcess {
  write(text: string): boolean;
  stop(): void;
}

export interface ShellHandlers {
  readonly masker: SecretMasker;
  readonly onOutput: (chunk: string) => void;
  readonly onExit: (code: number | null) => void;
}

export interface TerminalOptions {
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly client: TerminalClient;
  readonly userId: string;
  readonly hostUserId: string;
  readonly newId?: () => string;
  readonly now?: () => number;
}

export interface HostTerminalOptions extends TerminalOptions {
  readonly displayName: string;
  readonly shellName: string;
  readonly readMasker: () => Promise<SecretMasker>;
  readonly startShell: (handlers: ShellHandlers) => ShellProcess;
}

interface Chunk {
  readonly seq: number;
  readonly text: string;
}

export function echoLine(name: string, line: string): string {
  return `${name}$ ${line}\n`;
}

export function exitNotice(code: number | null): string {
  return code === null
    ? '\n[CoEdit: the shared terminal closed]\n'
    : `\n[CoEdit: the shell exited with code ${String(code)}]\n`;
}

abstract class RoomTerminal implements TerminalService {
  readonly onDidChange = new Emitter<undefined>();
  readonly onOutput = new Emitter<string>();
  protected readonly unsubscribes: Unsubscribe[] = [];
  protected chunks: Chunk[] = [];
  protected disposed = false;

  constructor(protected readonly options: TerminalOptions) {
    const map = options.roomDoc.getMap<unknown>(ROOM_MAPS.terminal);
    const observer = (_event: Y.YMapEvent<unknown>, transaction: Y.Transaction): void => {
      this.changed(transaction.local);
    };
    map.observe(observer);
    this.unsubscribes.push(
      () => {
        map.unobserve(observer);
      },
      options.client.onMessage.on((message) => {
        if (message.docId === options.roomId && !this.disposed) {
          this.receive(message);
        }
      }),
    );
  }

  get userId(): string {
    return this.options.userId;
  }

  state(): TerminalState | null {
    return readTerminal(this.options.roomDoc);
  }

  backlog(): string {
    return this.chunks.map((chunk) => chunk.text).join('');
  }

  canType(): boolean {
    return mayType(this.state(), this.options.userId, this.options.hostUserId);
  }

  abstract send(line: string): void;

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    this.onDidChange.clear();
    this.onOutput.clear();
  }

  protected changed(_local: boolean): void {
    this.onDidChange.emit(undefined);
  }

  protected keep(chunk: Chunk): void {
    this.chunks.push(chunk);
    let total = this.chunks.reduce((sum, item) => sum + item.text.length, 0);
    while (total > TERMINAL_BACKLOG_CHARS && this.chunks.length > 1) {
      total -= this.chunks.shift()?.text.length ?? 0;
    }
    this.onOutput.emit(chunk.text);
  }

  protected abstract receive(message: ReceivedMessage): void;
}

export class HostTerminal extends RoomTerminal {
  private shell: ShellProcess | null = null;
  private current: TerminalState | null = null;
  private seq = 0;
  private masker: SecretMasker | null = null;

  constructor(private readonly host: HostTerminalOptions) {
    super(host);
    writeTerminal(host.roomDoc, null);
    this.unsubscribes.push(
      host.client.onParticipantJoined.on((userId) => {
        this.sendBacklog(userId);
      }),
    );
  }

  get isOpen(): boolean {
    return this.current !== null;
  }

  async open(): Promise<void> {
    if (this.current !== null || this.disposed) {
      return;
    }
    const masker = await this.host.readMasker();
    if (this.cannotOpen()) {
      return;
    }
    const terminalId = (this.host.newId ?? (() => randomId()))();
    this.masker = masker;
    this.chunks = [];
    this.current = {
      terminalId,
      shell: this.host.shellName,
      writers: [],
      paused: false,
      openedAt: (this.host.now ?? Date.now)(),
    };
    writeTerminal(this.host.roomDoc, this.current);
    this.shell = this.host.startShell({
      masker,
      onOutput: (chunk) => {
        if (this.current?.terminalId === terminalId) {
          this.output(chunk);
        }
      },
      onExit: (code) => {
        if (this.current?.terminalId === terminalId) {
          this.output(exitNotice(code));
          this.shell = null;
          this.setState(null);
        }
      },
    });
  }

  private cannotOpen(): boolean {
    return this.current !== null || this.disposed;
  }

  close(): void {
    const shell = this.shell;
    this.shell = null;
    if (this.current !== null) {
      this.output(exitNotice(null));
      this.setState(null);
    }
    shell?.stop();
  }

  grant(userId: string): void {
    const state = this.current;
    if (state === null || state.writers.includes(userId)) {
      return;
    }
    if (state.writers.length >= MAX_TERMINAL_WRITERS) {
      throw new Error('Too many people can already type in the shared terminal.');
    }
    this.setState({ ...state, writers: [...state.writers, userId] });
  }

  revoke(userId: string): void {
    const state = this.current;
    if (state?.writers.includes(userId) === true) {
      this.setState({ ...state, writers: state.writers.filter((writer) => writer !== userId) });
    }
  }

  setPaused(paused: boolean): void {
    const state = this.current;
    if (state !== null && state.paused !== paused) {
      this.setState({ ...state, paused });
    }
  }

  send(line: string): void {
    this.input(this.host.userId, this.host.displayName, line);
  }

  override dispose(): void {
    const shell = this.shell;
    this.shell = null;
    this.current = null;
    shell?.stop();
    super.dispose();
  }

  protected override changed(local: boolean): void {
    if (!local && !this.disposed) {
      writeTerminal(this.host.roomDoc, this.current);
      return;
    }
    super.changed(local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'terminal-input') {
      return;
    }
    const payload = decodeFilePayload('terminal-input', message.payload);
    const role = this.host.client.roleOf(message.from);
    if (
      payload === null ||
      role === null ||
      role === 'viewer' ||
      payload.terminalId !== this.current?.terminalId ||
      !mayType(this.current, message.from, this.host.userId)
    ) {
      return;
    }
    this.input(
      message.from,
      this.host.client.profileOf(message.from)?.name ?? 'Guest',
      payload.line,
    );
  }

  private input(userId: string, name: string, line: string): void {
    if (
      this.shell === null ||
      !terminalLineSchema.safeParse(line).success ||
      !mayType(this.current, userId, this.host.userId)
    ) {
      return;
    }
    this.output(echoLine(name, this.masker?.mask(line) ?? line));
    this.shell.write(`${line}\n`);
  }

  private output(text: string): void {
    const state = this.current;
    if (state === null || text.length === 0) {
      return;
    }
    for (const piece of splitText(text)) {
      this.seq += 1;
      const chunk = { seq: this.seq, text: piece };
      this.keep(chunk);
      this.host.client.send(
        'terminal-output',
        this.host.roomId,
        encodeFilePayload('terminal-output', {
          terminalId: state.terminalId,
          seq: chunk.seq,
          chunk: piece,
        }),
      );
    }
  }

  private sendBacklog(userId: string): void {
    const state = this.current;
    if (state === null || this.disposed) {
      return;
    }
    for (const chunk of this.chunks) {
      this.host.client.send(
        'terminal-output',
        this.host.roomId,
        encodeFilePayload('terminal-output', {
          terminalId: state.terminalId,
          seq: chunk.seq,
          chunk: chunk.text,
        }),
        userId,
      );
    }
  }

  private setState(state: TerminalState | null): void {
    this.current = state;
    writeTerminal(this.host.roomDoc, state);
  }
}

export class GuestTerminal extends RoomTerminal {
  private terminalId: string | null = null;
  private lastSeq = 0;

  constructor(options: TerminalOptions) {
    super(options);
    this.terminalId = this.state()?.terminalId ?? null;
  }

  send(line: string): void {
    const state = this.state();
    if (state === null || !this.canType() || !terminalLineSchema.safeParse(line).success) {
      return;
    }
    this.options.client.send(
      'terminal-input',
      this.options.roomId,
      encodeFilePayload('terminal-input', { terminalId: state.terminalId, line }),
      this.options.hostUserId,
    );
  }

  protected override changed(local: boolean): void {
    const terminalId = this.state()?.terminalId ?? null;
    if (terminalId !== null && terminalId !== this.terminalId) {
      this.terminalId = terminalId;
      this.chunks = [];
      this.lastSeq = 0;
    }
    super.changed(local);
  }

  protected receive(message: ReceivedMessage): void {
    if (message.type !== 'terminal-output' || message.from !== this.options.hostUserId) {
      return;
    }
    const payload = decodeFilePayload('terminal-output', message.payload);
    if (payload === null) {
      return;
    }
    if (payload.terminalId !== this.terminalId) {
      this.terminalId = payload.terminalId;
      this.chunks = [];
      this.lastSeq = 0;
    }
    if (payload.seq <= this.lastSeq) {
      return;
    }
    this.lastSeq = payload.seq;
    this.keep({ seq: payload.seq, text: payload.chunk });
  }
}
