import * as vscode from 'vscode';
import { LOCKFILES, runDefinitions, type RunDefinition } from './runDefinitions.js';
import {
  compilePatterns,
  MAX_SECRET_FILE_BYTES,
  MAX_SECRET_FILES,
  maskerFor,
  type SecretFile,
} from './secretSources.js';
import type { SecretMasker } from '@coedit/core';

export const RUN_INPUT_DELAY_MS = 300;
const decoder = new TextDecoder();

async function readText(uri: vscode.Uri): Promise<string | null> {
  return vscode.workspace.fs.readFile(uri).then(
    (bytes) => decoder.decode(bytes),
    () => null,
  );
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  return vscode.workspace.fs.stat(uri).then(
    () => true,
    () => false,
  );
}

function isWorkspaceRoot(root: vscode.Uri): boolean {
  return vscode.workspace.getWorkspaceFolder(root)?.uri.toString() === root.toString();
}

export async function readRunDefinitions(root: vscode.Uri): Promise<Map<string, RunDefinition>> {
  const lockfiles = new Set<string>();
  await Promise.all(
    Object.keys(LOCKFILES).map(async (name) => {
      if (await exists(vscode.Uri.joinPath(root, name))) {
        lockfiles.add(name);
      }
    }),
  );
  const ownFolder = isWorkspaceRoot(root);
  return runDefinitions({
    packageJson: await readText(vscode.Uri.joinPath(root, 'package.json')),
    lockfiles,
    tasks: ownFolder ? vscode.workspace.getConfiguration('tasks', root).get('tasks') : undefined,
    launch: ownFolder
      ? vscode.workspace.getConfiguration('launch', root).get('configurations')
      : undefined,
    extra: vscode.workspace.getConfiguration('coedit', root).get('runCommands'),
  });
}

export async function readMasker(
  root: vscode.Uri,
  protectedPaths: readonly string[],
  onInvalidPattern: (pattern: string) => void,
): Promise<SecretMasker> {
  const files: SecretFile[] = [];
  for (const path of protectedPaths.slice(0, MAX_SECRET_FILES)) {
    const uri = vscode.Uri.joinPath(root, ...path.split('/'));
    const size = await vscode.workspace.fs.stat(uri).then(
      (stat) => ((stat.type & vscode.FileType.File) === 0 ? null : stat.size),
      () => null,
    );
    if (size === null || size > MAX_SECRET_FILE_BYTES) {
      continue;
    }
    const content = await readText(uri);
    if (content !== null) {
      files.push({ path, content });
    }
  }
  const patterns = compilePatterns(
    vscode.workspace.getConfiguration('coedit', root).get('redactPatterns'),
    onInvalidPattern,
  );
  return maskerFor(files, process.env, patterns);
}

export function watchRunInputs(root: vscode.Uri, onChange: () => void): vscode.Disposable {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const changed = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = null;
      onChange();
    }, RUN_INPUT_DELAY_MS);
  };
  const names = ['package.json', ...Object.keys(LOCKFILES)].join(',');
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(root, `{${names}}`),
  );
  const subscriptions = [
    watcher,
    watcher.onDidCreate(changed),
    watcher.onDidChange(changed),
    watcher.onDidDelete(changed),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration('tasks', root) ||
        event.affectsConfiguration('launch', root) ||
        event.affectsConfiguration('coedit.runCommands', root)
      ) {
        changed();
      }
    }),
  ];
  return new vscode.Disposable(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
    for (const subscription of subscriptions) {
      subscription.dispose();
    }
  });
}
