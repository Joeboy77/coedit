import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const bundle = join(import.meta.dirname, '..', 'packages', 'server', 'dist', 'main.cjs');
const startupTimeoutMs = 10_000;

interface ListeningEvent {
  readonly event: string;
  readonly port: number;
}

function isListening(value: unknown): value is ListeningEvent {
  return (
    typeof value === 'object' &&
    value !== null &&
    'event' in value &&
    value.event === 'server_listening' &&
    'port' in value &&
    typeof value.port === 'number'
  );
}

async function main(): Promise<void> {
  const relay = spawn(process.execPath, [bundle], {
    env: {
      ...process.env,
      PORT: '0',
      HOST: '127.0.0.1',
      DB_PATH: join(mkdtempSync(join(tmpdir(), 'coedit-smoke-')), 'relay.sqlite'),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise<number | null>((resolve) => {
    relay.once('exit', (code) => {
      resolve(code);
    });
  });
  const gracefulExit = process.platform !== 'win32';
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('The relay bundle did not start listening.'));
    }, startupTimeoutMs);
    void exited.then((code) => {
      reject(new Error(`The relay bundle exited during startup with code ${String(code)}.`));
    });
    createInterface({ input: relay.stdout }).on('line', (line) => {
      const parsed: unknown = JSON.parse(line);
      if (isListening(parsed)) {
        clearTimeout(timer);
        resolve(parsed.port);
      }
    });
  });
  const response = await fetch(`http://127.0.0.1:${String(port)}/v1/health`);
  const body: unknown = await response.json();
  relay.kill('SIGTERM');
  const code = await exited;
  const stoppedAsExpected = gracefulExit ? code === 0 : relay.killed;
  if (response.status !== 200 || JSON.stringify(body).length === 0 || !stoppedAsExpected) {
    throw new Error(
      `Relay smoke test failed: status ${String(response.status)}, exit ${String(code)}.`,
    );
  }
  const stop = gracefulExit ? 'stopped cleanly' : 'was stopped';
  console.log(`Relay bundle answered health on port ${String(port)} and ${stop}.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
