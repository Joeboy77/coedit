import { copyText } from '@coedit/core';
import * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { DocumentBindings } from '../binding/documentBindings.js';

export const COPY_SCHEME = 'coedit-copy';

interface OpenCopy {
  readonly doc: Y.Doc;
  readonly uri: vscode.Uri;
}

export function copyUri(copyId: string, label: string, path: string): vscode.Uri {
  const clean = (part: string): string =>
    part
      .replace(/[\\/:*?"<>|#%]+/g, '-')
      .trim()
      .slice(0, 60) || 'copy';
  const segments = path.split('/').filter((segment) => segment.length > 0 && segment !== '..');
  return vscode.Uri.from({
    scheme: COPY_SCHEME,
    path: `/${copyId}/${clean(label)}/${segments.join('/')}`,
  });
}

export function copyIdOf(uri: vscode.Uri): string | null {
  if (uri.scheme !== COPY_SCHEME) {
    return null;
  }
  const first = uri.path.split('/')[1] ?? '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(first) ? first : null;
}

export class CopyFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;
  private readonly copies = new Map<string, OpenCopy>();

  constructor(private readonly bindings: DocumentBindings) {}

  open(copyId: string, doc: Y.Doc, uri: vscode.Uri): vscode.Uri {
    const existing = this.copies.get(copyId);
    if (existing?.doc === doc) {
      return existing.uri;
    }
    if (existing !== undefined) {
      this.bindings.untrack(existing.uri);
    }
    this.copies.set(copyId, { doc, uri });
    this.bindings.track(uri, copyText(doc), { guarded: false });
    return uri;
  }

  close(copyId: string): void {
    const copy = this.copies.get(copyId);
    if (copy !== undefined) {
      this.bindings.untrack(copy.uri);
      this.copies.delete(copyId);
      this.changes.fire([{ type: vscode.FileChangeType.Deleted, uri: copy.uri }]);
    }
  }

  closeAll(): void {
    for (const copyId of [...this.copies.keys()]) {
      this.close(copyId);
    }
  }

  openCopies(): string[] {
    return [...this.copies.keys()];
  }

  uriOf(copyId: string): vscode.Uri | null {
    return this.copies.get(copyId)?.uri ?? null;
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const copy = this.lookup(uri);
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: Date.now(),
      size: new TextEncoder().encode(copyText(copy.doc).toJSON()).byteLength,
    };
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions('Copies have no folders.');
  }

  readFile(uri: vscode.Uri): Uint8Array {
    return new TextEncoder().encode(copyText(this.lookup(uri).doc).toJSON());
  }

  writeFile(uri: vscode.Uri, content: Uint8Array): void {
    const copy = this.lookup(uri);
    const text = copyText(copy.doc);
    const next = new TextDecoder().decode(content);
    if (text.toJSON() !== next) {
      copy.doc.transact(() => {
        text.delete(0, text.length);
        text.insert(0, next);
      });
    }
  }

  delete(): void {
    throw vscode.FileSystemError.NoPermissions('Copies cannot be deleted.');
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions('Copies cannot be renamed.');
  }

  dispose(): void {
    this.closeAll();
    this.changes.dispose();
  }

  private lookup(uri: vscode.Uri): OpenCopy {
    const copyId = copyIdOf(uri);
    const copy = copyId === null ? undefined : this.copies.get(copyId);
    if (copy === undefined) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return copy;
  }
}
