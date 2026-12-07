import { realpath } from 'node:fs/promises';
import type * as vscode from 'vscode';

const IGNORE_CASE = process.platform === 'win32';

export function keyOfPath(path: string): string {
  return IGNORE_CASE ? path.toLowerCase() : path;
}

export async function fileKey(uri: vscode.Uri): Promise<string> {
  if (uri.scheme !== 'file') {
    return keyOfPath(uri.toString());
  }
  const resolved = await realpath(uri.fsPath).catch(() => uri.fsPath);
  return keyOfPath(resolved);
}
