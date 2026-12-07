import { describe, expect, it } from 'vitest';
import {
  MAX_RUN_DEFINITIONS,
  relativeCwd,
  runDefinitions,
  type RunInputs,
} from '../../src/run/runDefinitions.js';

const none: RunInputs = {
  packageJson: null,
  lockfiles: new Set(),
  tasks: undefined,
  launch: undefined,
  extra: undefined,
};

describe('runDefinitions', () => {
  it('runs package scripts with the package manager the lockfile names', () => {
    const packageJson = JSON.stringify({
      scripts: { start: 'node app.js', 'build:prod': 'tsc', 'bad name': 'x', odd: 3 },
    });
    expect([...runDefinitions({ ...none, packageJson }).entries()]).toEqual([
      [
        'npm-npm-run-start',
        { label: 'npm run start', command: 'npm run start', cwd: '', source: 'npm' },
      ],
      [
        'npm-npm-run-build-prod',
        { label: 'npm run build:prod', command: 'npm run build:prod', cwd: '', source: 'npm' },
      ],
    ]);
    const pnpm = runDefinitions({ ...none, packageJson, lockfiles: new Set(['pnpm-lock.yaml']) });
    expect(pnpm.get('npm-pnpm-run-start')?.command).toBe('pnpm run start');
    expect(runDefinitions({ ...none, packageJson: '{nope' }).size).toBe(0);
    expect(runDefinitions({ ...none, packageJson: '{"scripts":[]}' }).size).toBe(0);
  });

  it('reads shell and process tasks and skips what it cannot resolve', () => {
    const tasks = {
      tasks: [
        { label: 'serve', type: 'shell', command: 'python -m http.server', args: ['8000'] },
        {
          label: 'tool',
          type: 'process',
          command: '${workspaceFolder}/bin/my tool',
          args: [{ value: 'a b' }, '--x'],
          options: { cwd: '${workspaceFolder}/sub/./dir' },
        },
        { taskName: 'legacy', type: 'shell', command: 'make' },
        { label: 'npm task', type: 'npm', script: 'start' },
        { label: 'input', type: 'shell', command: 'echo ${input:name}' },
        { label: 'bad arg', type: 'shell', command: 'echo', args: [7] },
        { label: 'bad arg var', type: 'shell', command: 'echo', args: ['${file}'] },
        { label: 'outside', type: 'shell', command: 'ls', options: { cwd: '../up' } },
        { label: 'absolute', type: 'shell', command: 'ls', options: { cwd: '/etc' } },
        { label: 'cwd type', type: 'shell', command: 'ls', options: { cwd: 4 } },
        { type: 'shell', command: 'nolabel' },
        'junk',
      ],
    };
    expect([...runDefinitions({ ...none, tasks }).values()]).toEqual([
      { label: 'serve', command: 'python -m http.server 8000', cwd: '', source: 'task' },
      { label: 'tool', command: '"./bin/my tool" "a b" --x', cwd: 'sub/dir', source: 'task' },
      { label: 'legacy', command: 'make', cwd: '', source: 'task' },
    ]);
  });

  it('runs node launch configurations without debugging', () => {
    const launch = {
      configurations: [
        {
          name: 'Server',
          type: 'node',
          request: 'launch',
          program: '${workspaceFolder}/server.js',
          args: ['--port', '3000'],
          runtimeArgs: ['--enable-source-maps'],
          cwd: '${workspaceFolder}',
        },
        {
          name: 'Dev',
          type: 'pwa-node',
          request: 'launch',
          runtimeExecutable: 'npm',
          runtimeArgs: ['run', 'dev'],
        },
        { name: 'Attach', type: 'node', request: 'attach', port: 9229 },
        { name: 'Chrome', type: 'chrome', request: 'launch' },
        { name: 'Empty', type: 'node', request: 'launch' },
        { name: 'Var', type: 'node', request: 'launch', program: '${file}' },
        { name: 'Bad', type: 'node', request: 'launch', program: 'a.js', args: [1] },
      ],
    };
    expect([...runDefinitions({ ...none, launch }).values()]).toEqual([
      {
        label: 'Server',
        command: 'node --enable-source-maps ./server.js --port 3000',
        cwd: '',
        source: 'launch',
      },
      { label: 'Dev', command: 'npm run dev', cwd: '', source: 'launch' },
    ]);
  });

  it('adds commands from the setting first and keeps ids unique', () => {
    const extra = [
      { label: 'Start', command: 'npm start', cwd: 'web' },
      { label: 'Start', command: 'npm start' },
      { label: 'Start', command: 'yarn start' },
      { label: '', command: 'x' },
      { label: 'long', command: 'x'.repeat(3_000) },
      null,
    ];
    expect([...runDefinitions({ ...none, extra }).entries()]).toEqual([
      ['setting-start', { label: 'Start', command: 'npm start', cwd: 'web', source: 'setting' }],
      ['setting-start-2', { label: 'Start', command: 'npm start', cwd: '', source: 'setting' }],
      ['setting-start-3', { label: 'Start', command: 'yarn start', cwd: '', source: 'setting' }],
    ]);
  });

  it('caps the number of commands and the id length', () => {
    const extra = Array.from({ length: MAX_RUN_DEFINITIONS + 5 }, (_, index) => ({
      label: `${'L'.repeat(100)}${String(index)}`,
      command: 'true',
    }));
    const ids = [...runDefinitions({ ...none, extra }).keys()];
    expect(ids).toHaveLength(MAX_RUN_DEFINITIONS);
    expect(ids.every((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id))).toBe(true);
  });

  it('keeps working directories inside the shared folder', () => {
    expect(relativeCwd(undefined)).toBe('');
    expect(relativeCwd('./a\\b/')).toBe('a/b');
    expect(relativeCwd('C:\\x')).toBeNull();
    expect(relativeCwd('a/../../b')).toBeNull();
  });
});
