import {
  ERROR_MIME,
  STDERR_MIME,
  STDOUT_MIME,
  TEXT_MIME,
  type OutputItem,
  type SharedPort,
  type TestFailure,
} from '@coedit/core';
import type { HostFailure } from '../webGuest.js';

export const MAX_PANEL_TEXT = 256 * 1024;

const ANSI = new RegExp(
  [
    String.raw`\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)`,
    String.raw`\u001b\[[0-?]*[ -/]*[@-~]`,
    String.raw`\u001b[@-Z\\-_]`,
  ].join('|'),
  'g',
);

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '').replace(/\r(?!\n)/g, '');
}

export function appendCapped(current: string, more: string, limit = MAX_PANEL_TEXT): string {
  const joined = current + more;
  if (joined.length <= limit) {
    return joined;
  }
  const cut = joined.slice(joined.length - limit);
  const newline = cut.indexOf('\n');
  return newline === -1 || newline > 4_096 ? cut : cut.slice(newline + 1);
}

const CELL_RUN_TEXT: Readonly<Record<HostFailure, string>> = {
  forbidden:
    'The host has not allowed you to run code. Ask them to choose Allow Running Commands for you.',
  host_away: 'The host is away, so cells cannot run until they are back.',
  not_found: 'These cells are not in the host’s notebook yet. Try again in a moment.',
  timeout: 'The host did not answer. Try again in a moment.',
  exists: 'The host could not run these cells. They may need to choose a kernel first.',
  failed: 'The host could not run these cells. They may need to choose a kernel first.',
  invalid_path: 'The host could not run these cells. They may need to choose a kernel first.',
  protected: 'This notebook is protected, so its cells cannot run from here.',
  too_large: 'The host could not run these cells. They may need to choose a kernel first.',
};

const FILE_TEXT: Readonly<Record<HostFailure, string>> = {
  forbidden: 'The host does not allow that change.',
  host_away: 'The host is away, so files cannot change until they are back.',
  not_found: 'That file or its folder is no longer shared.',
  timeout: 'The host did not answer. Try again in a moment.',
  exists: 'There is already a file or folder with that name.',
  failed: 'The host could not do that.',
  invalid_path: 'That is not a valid path in the shared folder.',
  protected: 'That path is protected on the host’s computer.',
  too_large: 'That file is too large to send through CoEdit.',
};

export function fileErrorText(code: HostFailure): string {
  return FILE_TEXT[code];
}

export function cellRunErrorText(code: HostFailure): string {
  return CELL_RUN_TEXT[code];
}

export function portLabel(port: SharedPort): string {
  return port.label.length > 0
    ? `${port.label} (${String(port.port)})`
    : `Port ${String(port.port)}`;
}

export function portPageUrl(portsOrigin: string, port: number, windowId: string): string {
  return `${portsOrigin}/coedit-ports.html?port=${String(port)}&window=${windowId}`;
}

export function failureLine(failure: TestFailure, path: string | null): string {
  if (path === null) {
    return 'Not in a shared file';
  }
  return failure.line === null ? path : `${path}:${String(failure.line + 1)}`;
}

export function terminalNotice(canType: boolean, paused: boolean): string {
  if (paused) {
    return 'The host has paused typing in the shared terminal.';
  }
  return canType
    ? 'Lines you type run in the host’s shell.'
    : 'You can watch. Ask the host if you need to type.';
}

export type OutputView =
  | { readonly kind: 'stdout' | 'stderr' | 'text' | 'error'; readonly text: string }
  | { readonly kind: 'unsupported'; readonly text: string };

function errorText(text: string): string {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === 'object' && value !== null) {
      const record = value as Record<string, unknown>;
      const parts = [record['name'], record['message']].filter(
        (part): part is string => typeof part === 'string' && part.length > 0,
      );
      const stack = typeof record['stack'] === 'string' ? `\n${record['stack']}` : '';
      return stripAnsi(`${parts.join(': ')}${stack}`);
    }
  } catch {
    return stripAnsi(text);
  }
  return stripAnsi(text);
}

export function outputView(item: OutputItem): OutputView {
  const text = item.text ?? null;
  switch (item.mime) {
    case STDOUT_MIME:
      return { kind: 'stdout', text: stripAnsi(text ?? '') };
    case STDERR_MIME:
      return { kind: 'stderr', text: stripAnsi(text ?? '') };
    case ERROR_MIME:
      return { kind: 'error', text: errorText(text ?? '') };
    default:
      return text !== null &&
        (item.mime.startsWith('text/') ||
          item.mime.endsWith('+json') ||
          item.mime === 'application/json')
        ? { kind: 'text', text: stripAnsi(text) }
        : { kind: 'unsupported', text: `This ${item.mime} output is shown only in VS Code.` };
  }
}

export function bestItem(items: readonly OutputItem[]): OutputItem | null {
  const preferred = [ERROR_MIME, STDOUT_MIME, STDERR_MIME, 'text/markdown', TEXT_MIME];
  for (const mime of preferred) {
    const found = items.find((item) => item.mime === mime);
    if (found !== undefined) {
      return found;
    }
  }
  return items.find((item) => item.text !== undefined) ?? items[0] ?? null;
}
