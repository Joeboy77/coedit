import { runCommandSchema, type RunCommand, type RunSource } from '@coedit/core';

export const MAX_RUN_DEFINITIONS = 200;
const MAX_ID_LENGTH = 64;

export type RunDefinition = Omit<RunCommand, 'state' | 'startedBy'>;

export interface RunInputs {
  readonly packageJson: string | null;
  readonly lockfiles: ReadonlySet<string>;
  readonly tasks: unknown;
  readonly launch: unknown;
  readonly extra: unknown;
}

export const LOCKFILES = {
  'pnpm-lock.yaml': 'pnpm',
  'yarn.lock': 'yarn',
  'bun.lock': 'bun',
  'bun.lockb': 'bun',
  'package-lock.json': 'npm',
} as const;

const SAFE_SCRIPT = /^[A-Za-z0-9:._@/-]+$/;
const WORKSPACE_VARIABLE = /\$\{(?:workspaceFolder|workspaceRoot)\}/g;
const ANY_VARIABLE = /\$\{[^}]*\}/;
const SAFE_ARGUMENT = /^[A-Za-z0-9_@%+=:,./-]+$/;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function field(value: unknown, key: string): unknown {
  return record(value)?.[key];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function items(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function substitute(value: string): string | null {
  const replaced = value.replace(WORKSPACE_VARIABLE, '.');
  return ANY_VARIABLE.test(replaced) ? null : replaced;
}

function quote(argument: string): string {
  return SAFE_ARGUMENT.test(argument) ? argument : `"${argument.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function relativeCwd(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return '';
  }
  if (typeof raw !== 'string') {
    return null;
  }
  const substituted = substitute(raw);
  if (substituted === null || /^([A-Za-z]:|[\\/])/.test(substituted)) {
    return null;
  }
  const parts: string[] = [];
  for (const part of substituted.split(/[\\/]+/)) {
    if (part === '..') {
      return null;
    }
    if (part !== '' && part !== '.') {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function argumentsOf(value: unknown): string[] | null {
  const result: string[] = [];
  for (const item of items(value)) {
    const raw = typeof item === 'string' ? item : field(item, 'value');
    if (typeof raw !== 'string') {
      return null;
    }
    const substituted = substitute(raw);
    if (substituted === null) {
      return null;
    }
    result.push(quote(substituted));
  }
  return result;
}

function packageManager(lockfiles: ReadonlySet<string>): string {
  for (const [file, manager] of Object.entries(LOCKFILES)) {
    if (lockfiles.has(file)) {
      return manager;
    }
  }
  return 'npm';
}

function scriptDefinitions(inputs: RunInputs): RunDefinition[] {
  if (inputs.packageJson === null) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(inputs.packageJson);
  } catch {
    return [];
  }
  const scripts = record(field(parsed, 'scripts'));
  if (scripts === null) {
    return [];
  }
  const manager = packageManager(inputs.lockfiles);
  return Object.keys(scripts)
    .filter((name) => SAFE_SCRIPT.test(name) && typeof scripts[name] === 'string')
    .map((name) => ({
      label: `${manager} run ${name}`,
      command: `${manager} run ${name}`,
      cwd: '',
      source: 'npm' as const,
    }));
}

function taskDefinition(value: unknown): RunDefinition | null {
  const task = record(value);
  const type = field(task, 'type');
  if (task === null || (type !== 'shell' && type !== 'process')) {
    return null;
  }
  const label = text(field(task, 'label')) ?? text(field(task, 'taskName'));
  const command = text(field(task, 'command'));
  const args = argumentsOf(field(task, 'args'));
  const cwd = relativeCwd(field(field(task, 'options'), 'cwd'));
  const program = command === null ? null : substitute(command);
  if (label === null || program === null || args === null || cwd === null) {
    return null;
  }
  const head = type === 'process' ? quote(program) : program;
  return { label, command: [head, ...args].join(' '), cwd, source: 'task' };
}

function launchDefinition(value: unknown): RunDefinition | null {
  const config = record(value);
  if (
    config === null ||
    (field(config, 'type') !== 'node' && field(config, 'type') !== 'pwa-node') ||
    field(config, 'request') !== 'launch'
  ) {
    return null;
  }
  const label = text(field(config, 'name'));
  const cwd = relativeCwd(field(config, 'cwd'));
  const runtime = text(field(config, 'runtimeExecutable'));
  const program = text(field(config, 'program'));
  const runtimeArgs = argumentsOf(field(config, 'runtimeArgs'));
  const args = argumentsOf(field(config, 'args'));
  if (label === null || cwd === null || runtimeArgs === null || args === null) {
    return null;
  }
  const head =
    runtime === null ? (program === null ? null : substitute(program)) : substitute(runtime);
  if (head === null) {
    return null;
  }
  const parts =
    runtime === null
      ? ['node', ...runtimeArgs, quote(head), ...args]
      : [quote(head), ...runtimeArgs, ...args];
  return { label, command: parts.join(' '), cwd, source: 'launch' };
}

function settingDefinition(value: unknown): RunDefinition | null {
  const entry = record(value);
  const label = text(field(entry, 'label'));
  const command = text(field(entry, 'command'));
  const cwd = relativeCwd(field(entry, 'cwd'));
  if (label === null || command === null || cwd === null) {
    return null;
  }
  return { label, command, cwd, source: 'setting' };
}

function slug(source: RunSource, label: string): string {
  const base = `${source}-${label}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/-$/, '');
  return base.slice(0, MAX_ID_LENGTH - 4);
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base;
  }
  let index = 2;
  while (taken.has(`${base}-${String(index)}`)) {
    index += 1;
  }
  return `${base}-${String(index)}`;
}

export function runDefinitions(inputs: RunInputs): Map<string, RunDefinition> {
  const candidates = [
    ...items(inputs.extra).map(settingDefinition),
    ...scriptDefinitions(inputs),
    ...items(field(inputs.tasks, 'tasks') ?? inputs.tasks).map(taskDefinition),
    ...items(field(inputs.launch, 'configurations') ?? inputs.launch).map(launchDefinition),
  ];
  const result = new Map<string, RunDefinition>();
  for (const candidate of candidates) {
    if (candidate === null || result.size >= MAX_RUN_DEFINITIONS) {
      continue;
    }
    const parsed = runCommandSchema.safeParse({ ...candidate, state: 'idle', startedBy: null });
    if (parsed.success) {
      const { label, command, cwd, source } = parsed.data;
      result.set(uniqueId(slug(source, label), new Set(result.keys())), {
        label,
        command,
        cwd,
        source,
      });
    }
  }
  return result;
}
