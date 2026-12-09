import { spawn as spawnChild, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { MAX_RUN_CHUNK_LENGTH, StreamRedactor, type SecretMasker } from '@coedit/core';

export const OUTPUT_BATCH_MS = 50;
export const OUTPUT_LIMIT_PER_SECOND = 512 * 1024;
export const KILL_GRACE_MS = 2_000;
export const OUTPUT_SKIPPED_NOTICE = '\n[CoEdit: output is too fast to share, some was skipped]\n';

export type RunStream = 'stdout' | 'stderr';

export interface RunExit {
  readonly code: number | null;
  readonly failed: boolean;
  readonly stopped: boolean;
}

export interface RunProcessOptions {
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly masker: SecretMasker;
  readonly onOutput: (stream: RunStream, chunk: string) => void;
  readonly onExit: (exit: RunExit) => void;
  readonly spawn?: (command: string, options: SpawnOptions) => ChildProcess;
  readonly platform?: NodeJS.Platform;
  readonly input?: boolean;
  readonly now?: () => number;
}

export function splitChunk(text: string, limit = MAX_RUN_CHUNK_LENGTH): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + limit, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

class OutputStream {
  private readonly decoder = new StringDecoder('utf8');
  private readonly redactor: StreamRedactor;
  private buffer = '';
  private lastDataAt = 0;
  private settled = true;

  constructor(
    masker: SecretMasker,
    private readonly now: () => number,
  ) {
    this.redactor = new StreamRedactor(masker);
  }

  get pending(): boolean {
    return this.buffer.length > 0 || !this.settled;
  }

  write(data: Buffer): void {
    this.lastDataAt = this.now();
    this.settled = false;
    this.buffer += this.redactor.push(this.decoder.write(data));
  }

  release(): string {
    const text = this.buffer + this.redactor.idle();
    this.buffer = '';
    return text;
  }

  take(final: boolean): string {
    let text = this.buffer;
    this.buffer = '';
    if (final) {
      text += this.redactor.push(this.decoder.end()) + this.redactor.flush();
    } else if (this.now() - this.lastDataAt >= OUTPUT_BATCH_MS) {
      text += this.redactor.idle();
      this.settled = true;
    }
    return text;
  }
}

export class RunProcess {
  private readonly child: ChildProcess;
  private readonly streams: Record<RunStream, OutputStream>;
  private readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private windowStart = 0;
  private windowSent = 0;
  private skipping = false;
  private stopRequested = false;
  private exited = false;
  private failure = false;

  constructor(private readonly options: RunProcessOptions) {
    this.now = options.now ?? Date.now;
    this.streams = {
      stdout: new OutputStream(options.masker, this.now),
      stderr: new OutputStream(options.masker, this.now),
    };
    const platform = options.platform ?? process.platform;
    const spawn = options.spawn ?? ((command, spawnOptions) => spawnChild(command, spawnOptions));
    this.child = spawn(options.command, {
      cwd: options.cwd,
      env: options.env,
      shell: true,
      stdio: [options.input === true ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
    });
    this.child.stdout?.on('data', (data: Buffer) => {
      this.receive('stdout', data);
    });
    this.child.stderr?.on('data', (data: Buffer) => {
      this.receive('stderr', data);
    });
    this.child.stdin?.on('error', () => undefined);
    this.child.on('error', () => {
      this.failure = true;
      this.finish(null);
    });
    this.child.on('close', (code) => {
      this.finish(code);
    });
  }

  get isRunning(): boolean {
    return !this.exited;
  }

  write(text: string): boolean {
    const stdin = this.child.stdin;
    if (this.exited || stdin === null || stdin.destroyed) {
      return false;
    }
    stdin.write(text);
    return true;
  }

  stop(): void {
    if (this.exited || this.stopRequested) {
      return;
    }
    this.stopRequested = true;
    this.signal('SIGTERM');
    this.killTimer = setTimeout(() => {
      this.signal('SIGKILL');
    }, KILL_GRACE_MS);
  }

  private signal(signal: NodeJS.Signals): void {
    const { pid } = this.child;
    if (pid === undefined || this.exited) {
      return;
    }
    const platform = this.options.platform ?? process.platform;
    try {
      if (platform === 'win32') {
        const spawn =
          this.options.spawn ?? ((command, spawnOptions) => spawnChild(command, spawnOptions));
        spawn(`taskkill /pid ${String(pid)} /T /F`, {
          shell: true,
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        process.kill(-pid, signal);
      }
    } catch {
      this.child.kill(signal);
    }
  }

  private receive(stream: RunStream, data: Buffer): void {
    const other = stream === 'stdout' ? 'stderr' : 'stdout';
    if (this.streams[other].pending) {
      this.send(other, this.streams[other].release());
    }
    this.streams[stream].write(data);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.drain(false);
    }, OUTPUT_BATCH_MS);
  }

  private drain(final: boolean): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      this.send(stream, this.streams[stream].take(final));
    }
    if (!final && (this.streams.stdout.pending || this.streams.stderr.pending)) {
      this.timer ??= setTimeout(() => {
        this.timer = null;
        this.drain(false);
      }, OUTPUT_BATCH_MS);
    }
  }

  private send(stream: RunStream, text: string): void {
    if (text.length === 0) {
      return;
    }
    const now = this.now();
    if (now - this.windowStart >= 1_000) {
      this.windowStart = now;
      this.windowSent = 0;
      this.skipping = false;
    }
    if (this.windowSent + text.length > OUTPUT_LIMIT_PER_SECOND) {
      if (!this.skipping) {
        this.skipping = true;
        this.options.onOutput(stream, OUTPUT_SKIPPED_NOTICE);
      }
      return;
    }
    this.windowSent += text.length;
    for (const chunk of splitChunk(text)) {
      this.options.onOutput(stream, chunk);
    }
  }

  private finish(code: number | null): void {
    if (this.exited) {
      return;
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.killTimer !== null) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    this.drain(true);
    this.exited = true;
    this.options.onExit({ code, failed: this.failure, stopped: this.stopRequested });
  }
}
