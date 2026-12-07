import { spawn, type SpawnOptions } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maskFor, MAX_RUN_CHUNK_LENGTH, SecretMasker } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  OUTPUT_LIMIT_PER_SECOND,
  OUTPUT_SKIPPED_NOTICE,
  RunProcess,
  splitChunk,
  type RunExit,
  type RunStream,
} from '../../src/run/runProcess.js';

const node = JSON.stringify(process.execPath);
const masker = new SecretMasker([{ name: 'API_KEY', value: 'sk_live_abcdef123' }]);

interface Ran {
  readonly output: Record<RunStream, string>;
  readonly exit: RunExit;
}

async function run(
  script: string,
  options: { stopAfterMs?: number; masker?: SecretMasker } = {},
): Promise<Ran> {
  const output: Record<RunStream, string> = { stdout: '', stderr: '' };
  return new Promise((resolve) => {
    const process = new RunProcess({
      command: `${node} -e ${JSON.stringify(script)}`,
      cwd: '.',
      env: { ...globalThis.process.env },
      masker: options.masker ?? masker,
      onOutput: (stream, chunk) => {
        output[stream] += chunk;
      },
      onExit: (exit) => {
        resolve({ output, exit });
      },
    });
    if (options.stopAfterMs !== undefined) {
      setTimeout(() => {
        process.stop();
        process.stop();
      }, options.stopAfterMs);
    }
  });
}

describe('splitChunk', () => {
  it('never splits a surrogate pair', () => {
    const text = `${'a'.repeat(3)}😀${'b'.repeat(3)}`;
    const chunks = splitChunk(text, 4);
    expect(chunks.join('')).toBe(text);
    expect(chunks[0]).toBe('aaa');
    expect(chunks.every((chunk) => chunk.length <= 4)).toBe(true);
    expect(splitChunk('x'.repeat(MAX_RUN_CHUNK_LENGTH + 1))).toHaveLength(2);
  });
});

describe('RunProcess', () => {
  it('masks a secret printed in pieces, on both streams', async () => {
    const script = [
      "process.stdout.write('key=sk_live_');",
      "setTimeout(() => { console.log('abcdef123'); console.error('err sk_live_abcdef123'); }, 120);",
    ].join('');
    const { output, exit } = await run(script);
    expect(output.stdout).toBe(`key=${maskFor('API_KEY')}\n`);
    expect(output.stderr).toBe(`err ${maskFor('API_KEY')}\n`);
    expect(exit).toEqual({ code: 0, failed: false, stopped: false });
  });

  it('keeps the order of lines printed on the two streams', async () => {
    const events: string[] = [];
    const script =
      "console.log('first sk_live_abcdef123'); setTimeout(() => { console.error('second'); setTimeout(() => console.log('third'), 20); }, 20);";
    await new Promise<void>((resolve) => {
      new RunProcess({
        command: `${node} -e ${JSON.stringify(script)}`,
        cwd: '.',
        env: { ...globalThis.process.env },
        masker,
        onOutput: (stream, chunk) => {
          events.push(`${stream}:${chunk}`);
        },
        onExit: () => {
          resolve();
        },
      });
    });
    expect(events.join('')).toBe(
      `stdout:first ${maskFor('API_KEY')}\nstderr:second\nstdout:third\n`,
    );
  });

  it('keeps multi-byte characters whole across pipe chunks', async () => {
    const script =
      'const b = Buffer.from([0xc3, 0xa9, 0xf0, 0x9f, 0x98, 0x80]); process.stdout.write(b.subarray(0, 1)); setTimeout(() => process.stdout.write(b.subarray(1)), 80);';
    const { output } = await run(script);
    expect(output.stdout).toBe('é😀');
  });

  it('reports the exit code', async () => {
    const { exit } = await run('process.exit(3)');
    expect(exit).toEqual({ code: 3, failed: false, stopped: false });
  });

  it('stops the whole process tree', async () => {
    const child = `${node} -e "setInterval(() => console.log('child'), 20)"`;
    const script = `require('child_process').spawn(${JSON.stringify(child)}, { shell: true, stdio: 'inherit' }); setInterval(() => {}, 1000);`;
    const started = Date.now();
    const { exit } = await run(script, { stopAfterMs: 300 });
    expect(exit.stopped).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('skips output beyond the rate limit and says so', async () => {
    const size = OUTPUT_LIMIT_PER_SECOND + 1_000;
    const { output } = await run(`process.stdout.write('x'.repeat(${String(size)}))`, {
      masker: new SecretMasker([]),
    });
    expect(output.stdout.endsWith(OUTPUT_SKIPPED_NOTICE)).toBe(true);
    expect(output.stdout.length).toBeLessThan(size);
  });

  it('reports a process that could not start', async () => {
    let options: SpawnOptions | undefined;
    const exit = await new Promise<RunExit>((resolve) => {
      const process = new RunProcess({
        command: 'echo never',
        cwd: join(tmpdir(), 'coedit-missing-directory', String(Date.now())),
        env: {},
        masker,
        platform: 'win32',
        onOutput: () => undefined,
        onExit: resolve,
        spawn: (command, spawnOptions) => {
          options = spawnOptions;
          return spawn(command, spawnOptions);
        },
      });
      process.stop();
    });
    expect(options?.detached).toBe(false);
    expect(exit.failed).toBe(true);
  });
});
