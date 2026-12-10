import { Emitter } from '@coedit/core';
import type * as vscode from 'vscode';
import type * as Y from 'yjs';
import type { DocumentBindings } from '../binding/documentBindings.js';

export interface SharedText {
  readonly fileId: string;
  readonly uri: vscode.Uri;
  readonly text: Y.Text;
}

export interface InsertedRange {
  readonly index: number;
  readonly length: number;
}

export interface SharedTextChange {
  readonly fileId: string;
  readonly origin: unknown;
  readonly inserted: readonly InsertedRange[];
}

export function insertedRanges(delta: Y.YTextEvent['delta']): InsertedRange[] {
  const inserted: InsertedRange[] = [];
  let index = 0;
  for (const change of delta) {
    if (change.retain !== undefined) {
      index += change.retain;
    } else if (typeof change.insert === 'string') {
      inserted.push({ index, length: change.insert.length });
      index += change.insert.length;
    }
  }
  return inserted;
}

export interface SharedTextLoader {
  readonly locate: (fileId: string) => vscode.Uri | null;
  readonly pathOf: (fileId: string) => string | null;
  readonly fileIdAt: (uri: vscode.Uri) => string | null;
  readonly load: (fileId: string) => Promise<void>;
}

export interface TextRedirect {
  readonly textFor: (fileId: string, live: Y.Text) => Y.Text;
  readonly toLive: (fileId: string, offset: number) => number;
  readonly toEditor: (fileId: string, offset: number) => number;
}

interface Tracked {
  readonly fileId: string;
  uri: vscode.Uri;
  readonly text: Y.Text;
  readonly stop: () => void;
}

export class SharedTexts {
  readonly onDidChangeText = new Emitter<SharedTextChange>();
  readonly onDidChangeSet = new Emitter<undefined>();

  private readonly byId = new Map<string, Tracked>();
  private loader: SharedTextLoader | null = null;
  private redirect: TextRedirect | null = null;

  constructor(private readonly bindings: DocumentBindings) {}

  setLoader(loader: SharedTextLoader | null): void {
    this.loader = loader;
  }

  add(fileId: string, uri: vscode.Uri, text: Y.Text): void {
    this.remove(fileId);
    const observer = (event: Y.YTextEvent, transaction: Y.Transaction): void => {
      this.onDidChangeText.emit({
        fileId,
        origin: transaction.origin,
        inserted: insertedRanges(event.delta),
      });
    };
    text.observe(observer);
    this.byId.set(fileId, {
      fileId,
      uri,
      text,
      stop: () => {
        text.unobserve(observer);
      },
    });
    this.trackBinding(fileId, uri, text);
    this.onDidChangeSet.emit(undefined);
  }

  setRedirect(redirect: TextRedirect | null): void {
    this.redirect = redirect;
    for (const tracked of this.byId.values()) {
      this.bindings.untrack(tracked.uri);
      this.trackBinding(tracked.fileId, tracked.uri, tracked.text);
    }
  }

  toLive(fileId: string, offset: number): number {
    return this.redirect?.toLive(fileId, offset) ?? offset;
  }

  toEditor(fileId: string, offset: number): number {
    return this.redirect?.toEditor(fileId, offset) ?? offset;
  }

  private trackBinding(fileId: string, uri: vscode.Uri, text: Y.Text): void {
    const { redirect } = this;
    if (redirect === null) {
      this.bindings.track(uri, text);
    } else {
      this.bindings.track(uri, redirect.textFor(fileId, text), { guarded: false });
    }
  }

  move(fileId: string, uri: vscode.Uri): void {
    const tracked = this.byId.get(fileId);
    if (tracked === undefined || tracked.uri.toString() === uri.toString()) {
      return;
    }
    this.bindings.untrack(tracked.uri);
    tracked.uri = uri;
    this.trackBinding(fileId, uri, tracked.text);
    this.onDidChangeSet.emit(undefined);
  }

  remove(fileId: string): void {
    const tracked = this.byId.get(fileId);
    if (tracked === undefined) {
      return;
    }
    tracked.stop();
    this.bindings.untrack(tracked.uri);
    this.byId.delete(fileId);
    this.onDidChangeSet.emit(undefined);
  }

  get(fileId: string): SharedText | null {
    return this.byId.get(fileId) ?? null;
  }

  at(uri: vscode.Uri): SharedText | null {
    const key = uri.toString();
    for (const tracked of this.byId.values()) {
      if (tracked.uri.toString() === key) {
        return tracked;
      }
    }
    return null;
  }

  all(): SharedText[] {
    return [...this.byId.values()];
  }

  pathOf(fileId: string): string | null {
    return this.loader?.pathOf(fileId) ?? null;
  }

  fileIdAt(uri: vscode.Uri): string | null {
    return this.at(uri)?.fileId ?? this.loader?.fileIdAt(uri) ?? null;
  }

  isShared(uri: vscode.Uri): boolean {
    return this.at(uri) !== null || (this.loader?.fileIdAt(uri) ?? null) !== null;
  }

  async whenIdle(uri: vscode.Uri): Promise<void> {
    await this.bindings.bindingFor(uri)?.whenIdle();
  }

  async request(uri: vscode.Uri): Promise<SharedText | null> {
    const existing = this.at(uri);
    if (existing !== null) {
      return existing;
    }
    const fileId = this.loader?.fileIdAt(uri) ?? null;
    return fileId === null ? null : this.ensure(fileId);
  }

  async ensure(fileId: string): Promise<SharedText | null> {
    const existing = this.get(fileId);
    if (existing !== null || this.loader === null) {
      return existing;
    }
    await this.loader.load(fileId);
    return this.get(fileId);
  }

  locate(fileId: string): vscode.Uri | null {
    return this.get(fileId)?.uri ?? this.loader?.locate(fileId) ?? null;
  }

  dispose(): void {
    for (const fileId of [...this.byId.keys()]) {
      this.remove(fileId);
    }
    this.loader = null;
    this.redirect = null;
    this.onDidChangeText.clear();
    this.onDidChangeSet.clear();
  }
}
