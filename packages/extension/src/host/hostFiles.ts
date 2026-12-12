import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  isWithin,
  MAX_BLOB_BYTES,
  normaliseSharedPath,
  ProtectionRules,
  readManifest,
  REMOTE_ORIGIN,
  AcceptedSuggestion,
  LOCAL_ORIGIN,
  ROOM_MAPS,
  toBase64,
  writeManifestEntry,
  type FileError,
  type FileMessageType,
  type FilePayload,
  type FsOperation,
  type ManifestEntry,
  type ReceivedMessage,
  type Unsubscribe,
} from '@coedit/core';
import { canEdit, randomId } from '@coedit/protocol';
import type { HostNotebooks } from '../notebooks/hostNotebooks.js';
import * as vscode from 'vscode';
import * as Y from 'yjs';
import { replaceText } from '../binding/replaceText.js';
import type { SharedTexts } from '../files/sharedTexts.js';
import type { Logger } from '../log/redactingLog.js';
import type { RoomConnection } from '../session/roomConnection.js';
import type { LeftFile } from './returnMerge.js';
import { isSamePath, pathBelow } from './rootPaths.js';
import { isInScope, type ScopePaths } from './scopePaths.js';
import {
  directoryEntry,
  fileEntry,
  protectedEntry,
  scanScope,
  textLimitFromKilobytes,
  type DirectoryListing,
  type ScanResult,
  type ScanSource,
} from './scopeScanner.js';

export const IGNORE_PATH_CASE = process.platform === 'win32';

export const AUTOSAVE_DELAY_MS = 1_500;
export const RESCAN_DELAY_MS = 250;
export const RULE_FILES: ReadonlySet<string> = new Set(['.gitignore', '.coeditignore']);

export interface HostScope extends ScopePaths {
  readonly root: vscode.Uri;
}

export interface HostFilesOptions {
  readonly scope: HostScope;
  readonly roomId: string;
  readonly roomDoc: Y.Doc;
  readonly connection: RoomConnection;
  readonly texts: SharedTexts;
  readonly log: Logger;
  readonly confirmRuleChange: (path: string) => Promise<boolean>;
  readonly autoSave: boolean;
  readonly autoSaveDelayMs?: number;
  readonly rootAliases?: readonly vscode.Uri[];
  readonly preloaded?: ReadonlyMap<string, Y.Doc>;
  readonly docs?: DocTracker;
  readonly onSaved?: () => void;
  readonly onPerformed?: (userId: string, operation: FsOperation) => void;
  readonly diskPollMs?: number;
  readonly notebooks?: HostNotebooks;
}

export const DISK_POLL_MS = 2_000;

export interface DocTracker {
  added(fileId: string, doc: Y.Doc): void;
  removed(fileId: string): void;
}

interface LoadedFile {
  readonly fileId: string;
  uri: vscode.Uri;
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly stopObserving: () => void;
  saveTimer: ReturnType<typeof setTimeout> | null;
  disk: string;
  stamp: string | null;
}

export function maxTextBytes(): number {
  return textLimitFromKilobytes(settings().get<number>('maxEditableFileSizeKB'));
}

export function isRuleFile(path: string): boolean {
  return RULE_FILES.has(path.split('/').pop() ?? '');
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('coedit');
}

export class FileServiceError extends Error {
  constructor(readonly code: FileError) {
    super(code);
    this.name = 'FileServiceError';
  }
}

export class HostFiles implements vscode.Disposable {
  private readonly loaded = new Map<string, LoadedFile>();
  private readonly diskWork = new Set<Promise<unknown>>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly unsubscribes: Unsubscribe[] = [];
  private readonly acceptedRules = new Map<string, string | null>();
  private readonly ruleOverrides = new Map<string, string | null>();
  private readonly remoteRuleEdits = new Set<string>();
  private readonly declinedRules = new Map<string, string | null>();
  private readonly ruleDecisions = new Map<string, Promise<void>>();
  private rules: ProtectionRules;
  private withheldPaths: readonly string[];
  private currentScope: HostScope;
  private rescanTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pollTimer: ReturnType<typeof setInterval>;
  private polling = false;
  private disposed = false;

  private constructor(private readonly options: HostFilesOptions) {
    this.rules = ProtectionRules.defaults();
    this.withheldPaths = [];
    this.currentScope = options.scope;
    this.pollTimer = setInterval(() => {
      void this.pollDisk();
    }, options.diskPollMs ?? DISK_POLL_MS);
    options.texts.setLoader({
      locate: (fileId) => {
        const entry = this.entryOf(fileId);
        return entry === null ? null : this.uriOf(entry.path);
      },
      pathOf: (fileId) => this.entryOf(fileId)?.path ?? null,
      fileIdAt: (uri) => {
        const path = this.relativePath(uri);
        return path === null ? null : this.fileIdOf(path);
      },
      load: (fileId) => this.open(fileId),
    });
    this.unsubscribes.push(
      options.connection.client.onMessage.on((message) => {
        void this.receive(message);
      }),
    );
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(options.scope.root, '**/*'),
    );
    this.disposables.push(
      watcher,
      watcher.onDidCreate((uri) => {
        void this.onDiskCreate(uri);
      }),
      watcher.onDidDelete((uri) => {
        this.onDiskDelete(uri);
      }),
      watcher.onDidChange((uri) => {
        void this.tracked(this.onDiskChange(uri));
      }),
    );
  }

  static async start(options: HostFilesOptions): Promise<HostFiles> {
    const files = new HostFiles(options);
    try {
      await files.rescan();
    } catch (error) {
      files.dispose();
      throw error;
    }
    return files;
  }

  static async scan(
    scope: HostScope,
    source: ScanSource = diskSource(scope.root),
  ): Promise<ScanResult> {
    const config = settings();
    return scanScope(source, {
      coeditignore: await source.readText('.coeditignore'),
      patterns: config.get<string[]>('protectedPatterns', []),
      protectGitignored: config.get<boolean>('protectGitignored', true),
      maxTextBytes: maxTextBytes(),
      ...(scope.onlyPaths === undefined ? {} : { onlyPaths: scope.onlyPaths }),
      ...(scope.excluded === undefined ? {} : { excluded: scope.excluded }),
    });
  }

  get withheld(): readonly string[] {
    return this.withheldPaths;
  }

  get scope(): HostScope {
    return this.currentScope;
  }

  async setScope(paths: ScopePaths): Promise<void> {
    this.currentScope = {
      root: this.currentScope.root,
      ...(paths.onlyPaths === undefined ? {} : { onlyPaths: new Set(paths.onlyPaths) }),
      ...(paths.excluded === undefined ? {} : { excluded: new Set(paths.excluded) }),
    };
    await this.rescan();
  }

  get isFileScope(): boolean {
    return this.currentScope.onlyPaths !== undefined;
  }

  fileIdOf(path: string): string | null {
    for (const [fileId, entry] of this.manifest()) {
      if (entry.path === path) {
        return fileId;
      }
    }
    return null;
  }

  sharedPaths(): string[] {
    return [...this.manifest().values()]
      .filter((entry) => !entry.protected)
      .map((entry) => entry.path)
      .sort((left, right) => left.localeCompare(right));
  }

  reviewable(path: string, exists: boolean): 'text' | 'binary' | null {
    if (!isInScope(this.currentScope, path)) {
      return null;
    }
    const entry = this.entryAt(path);
    if (entry !== null) {
      if (entry.protected || entry.kind === 'dir') {
        return null;
      }
      return entry.kind === 'binary' ? 'binary' : 'text';
    }
    return !exists && this.rules.isShared(path) ? 'text' : null;
  }

  sharedTextFiles(): { fileId: string; path: string }[] {
    return [...this.manifest()]
      .filter(([, entry]) => entry.kind === 'text' && !entry.protected)
      .map(([fileId, entry]) => ({ fileId, path: entry.path }))
      .sort((left, right) => left.path.localeCompare(right.path));
  }

  protectedFilePaths(): string[] {
    return [...this.manifest().values()]
      .filter((entry) => entry.protected && entry.kind !== 'dir')
      .map((entry) => entry.path);
  }

  placeOf(uri: vscode.Uri): { readonly fileId: string } | 'hidden' | 'outside' {
    const path = this.relativePath(uri);
    if (path === null) {
      return 'outside';
    }
    const fileId = this.fileIdOf(path);
    const entry = fileId === null ? null : this.entryOf(fileId);
    return fileId !== null && entry?.kind === 'text' && !entry.protected ? { fileId } : 'hidden';
  }

  uriOfFile(fileId: string): vscode.Uri | null {
    const entry = this.entryOf(fileId);
    return entry?.kind === 'text' && !entry.protected ? this.uriOf(entry.path) : null;
  }

  uriOf(path: string): vscode.Uri {
    return vscode.Uri.joinPath(this.currentScope.root, ...path.split('/'));
  }

  async open(fileId: string): Promise<void> {
    const pending = this.loading.get(fileId);
    if (pending !== undefined) {
      return pending;
    }
    if (this.loaded.has(fileId)) {
      return;
    }
    const loading = this.load(fileId).finally(() => {
      this.loading.delete(fileId);
    });
    this.loading.set(fileId, loading);
    return loading;
  }

  async openAll(fileIds: Iterable<string>): Promise<void> {
    await Promise.all([...fileIds].map((fileId) => this.open(fileId)));
  }

  async leaveState(): Promise<LeftFile[]> {
    const captured: { fileId: string; path: string; state: Uint8Array; file: LoadedFile }[] = [];
    for (const [fileId, file] of this.loaded) {
      const path = this.entryOf(fileId)?.path;
      if (path !== undefined) {
        captured.push({ fileId, path, state: Y.encodeStateAsUpdate(file.doc), file });
      }
    }
    await Promise.allSettled([...this.diskWork]);
    return captured.map(({ fileId, path, state, file }) => ({
      fileId,
      path,
      state,
      disk: file.disk,
    }));
  }

  private async tracked<T>(work: Promise<T>): Promise<T> {
    this.diskWork.add(work);
    try {
      return await work;
    } finally {
      this.diskWork.delete(work);
    }
  }

  async save(fileId: string): Promise<void> {
    await this.tracked(this.saveNow(fileId));
  }

  private async saveNow(fileId: string): Promise<void> {
    if (this.options.notebooks?.has(fileId) === true) {
      await this.options.notebooks.save(fileId);
      this.options.onSaved?.();
      return;
    }
    const file = this.loaded.get(fileId);
    if (file === undefined) {
      return;
    }
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
      file.saveTimer = null;
    }
    const key = file.uri.toString();
    const document = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === key && !candidate.isClosed,
    );
    if (document !== undefined) {
      await this.options.texts.whenIdle(file.uri);
      if (await document.save()) {
        this.savedDisk(file, document.getText());
        await this.checkSavedRules(fileId);
      }
      return;
    }
    const content = file.text.toJSON();
    await vscode.workspace.fs.writeFile(file.uri, encoder.encode(content));
    this.savedDisk(file, content);
    await this.checkSavedRules(fileId);
  }

  private async checkSavedRules(fileId: string): Promise<void> {
    const path = this.entryOf(fileId)?.path;
    if (path !== undefined && isRuleFile(path) && this.remoteRuleEdits.has(path)) {
      await this.onRuleFileChanged(path);
    }
  }

  private savedDisk(file: LoadedFile, content: string): void {
    file.disk = content;
    this.options.onSaved?.();
  }

  async rescan(): Promise<void> {
    const scan = await HostFiles.scan(this.currentScope, this.ruleAwareSource());
    if (this.disposed) {
      return;
    }
    this.rules = scan.rules;
    this.withheldPaths = scan.withheld;
    this.reconcile(scan.entries);
  }

  async apply(from: string, operation: FsOperation): Promise<void> {
    const role = this.options.connection.client.roleOf(from);
    if (role === null || !canEdit(role)) {
      throw new FileServiceError('forbidden');
    }
    await this.perform(operation);
    this.options.onPerformed?.(from, operation);
  }

  canCreate(path: string): boolean {
    return (
      !this.isFileScope &&
      normaliseSharedPath(path) === path &&
      this.reviewable(path, false) === 'text' &&
      this.fileIdOf(path) === null
    );
  }

  async createWithFolders(path: string, content: string): Promise<void> {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      const folder = parts.slice(0, index).join('/');
      if (this.entryAt(folder) === null) {
        await this.perform({ op: 'create', path: folder, kind: 'dir' });
      }
    }
    await this.perform({ op: 'create', path, kind: 'file', content });
  }

  async perform(operation: FsOperation): Promise<void> {
    if (this.isFileScope) {
      throw new FileServiceError('forbidden');
    }
    const touched = operation.op === 'rename' ? [operation.from, operation.to] : [operation.path];
    if (touched.some((path) => this.affectsRules(path))) {
      const accepted = await this.options.confirmRuleChange(touched.join(' → '));
      if (!accepted) {
        throw new FileServiceError('forbidden');
      }
    }
    switch (operation.op) {
      case 'create':
        await this.create(operation.path, operation.kind, operation.content);
        return;
      case 'rename':
        await this.rename(operation.from, operation.to);
        return;
      case 'delete':
        await this.remove(operation.path);
        return;
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    clearInterval(this.pollTimer);
    if (this.rescanTimer !== null) {
      clearTimeout(this.rescanTimer);
      this.rescanTimer = null;
    }
    for (const unsubscribe of this.unsubscribes) {
      unsubscribe();
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    for (const fileId of [...this.loaded.keys()]) {
      this.unload(fileId);
    }
    this.options.texts.setLoader(null);
  }

  private affectsRules(rawPath: string): boolean {
    const path = normaliseSharedPath(rawPath);
    if (path === null) {
      return false;
    }
    return (
      isRuleFile(path) ||
      [...this.manifest().values()].some(
        (entry) => isRuleFile(entry.path) && isWithin(entry.path, path),
      )
    );
  }

  private ruleAwareSource(): ScanSource {
    const disk = diskSource(this.currentScope.root);
    return {
      list: disk.list,
      readText: async (path) => {
        if (this.ruleOverrides.has(path)) {
          return this.ruleOverrides.get(path) ?? null;
        }
        const content = await disk.readText(path);
        this.acceptedRules.set(path, content);
        return content;
      },
    };
  }

  private holdRules(path: string): void {
    if (!this.ruleOverrides.has(path)) {
      this.ruleOverrides.set(path, this.acceptedRules.get(path) ?? null);
    }
  }

  private async onRuleFileChanged(path: string): Promise<void> {
    await this.ruleDecisions.get(path);
    if (this.remoteRuleEdits.delete(path)) {
      const decision = this.decideRuleChange(path).finally(() => {
        this.ruleDecisions.delete(path);
      });
      this.ruleDecisions.set(path, decision);
      await decision;
      return;
    }
    if (this.declinedRules.has(path)) {
      const onDisk = await diskSource(this.currentScope.root).readText(path);
      if (onDisk === this.declinedRules.get(path)) {
        return;
      }
    }
    this.declinedRules.delete(path);
    this.ruleOverrides.delete(path);
    await this.rescan();
  }

  private async decideRuleChange(path: string): Promise<void> {
    this.holdRules(path);
    const accepted = await this.options.confirmRuleChange(path);
    if (!accepted) {
      this.declinedRules.set(path, await diskSource(this.currentScope.root).readText(path));
      return;
    }
    this.declinedRules.delete(path);
    this.ruleOverrides.delete(path);
    await this.rescan();
  }

  private isActive(): boolean {
    return !this.disposed;
  }

  private manifest(): Map<string, ManifestEntry> {
    return readManifest(this.options.roomDoc);
  }

  private entryOf(fileId: string): ManifestEntry | null {
    return this.manifest().get(fileId) ?? null;
  }

  private async receive(message: ReceivedMessage): Promise<void> {
    if (message.docId !== this.options.roomId || this.disposed) {
      return;
    }
    switch (message.type) {
      case 'doc-open': {
        const payload = decodeFilePayload('doc-open', message.payload);
        if (payload !== null) {
          await this.open(payload.fileId).catch(() => {
            this.options.log.warn('Could not open a shared file for a guest.');
          });
        }
        return;
      }
      case 'blob-read': {
        const payload = decodeFilePayload('blob-read', message.payload);
        if (payload !== null) {
          this.reply(
            message.from,
            'blob-data',
            await this.readBlob(payload.requestId, payload.fileId),
          );
        }
        return;
      }
      case 'save': {
        const payload = decodeFilePayload('save', message.payload);
        if (
          payload !== null &&
          canEdit(this.options.connection.client.roleOf(message.from) ?? 'viewer')
        ) {
          await this.save(payload.fileId).catch(() => {
            this.options.log.warn('Could not save a shared file.');
          });
        }
        return;
      }
      case 'fs-op': {
        const payload = decodeFilePayload('fs-op', message.payload);
        if (payload === null) {
          return;
        }
        try {
          await this.apply(message.from, payload.operation);
          this.reply(message.from, 'fs-result', { requestId: payload.requestId, ok: true });
        } catch (error) {
          const code = error instanceof FileServiceError ? error.code : 'failed';
          this.reply(message.from, 'fs-result', {
            requestId: payload.requestId,
            ok: false,
            error: code,
          });
        }
        return;
      }
      case 'sync-step1':
      case 'sync-step2':
      case 'doc-update':
      case 'awareness':
      case 'blob-data':
      case 'fs-result':
      case 'run-start':
      case 'run-stop':
      case 'run-output':
      case 'run-state':
      case 'follow-me':
      case 'comment-op':
      case 'comment-result':
      case 'history-request':
      case 'history-data':
      case 'changes-request':
      case 'changes-data':
      case 'lock-op':
      case 'lock-result':
      case 'suggest-op':
      case 'suggest-result':
      case 'terminal-input':
      case 'terminal-output':
      case 'debug-op':
      case 'debug-result':
      case 'debug-output':
      case 'ai-ask':
      case 'ai-file':
      case 'hand':
      case 'copy-sync':
      case 'copy-update':
      case 'cell-run':
      case 'ai-result':
      case 'port-open':
      case 'port-data':
      case 'port-close':
        return;
    }
  }

  private reply<T extends FileMessageType>(to: string, type: T, payload: FilePayload<T>): void {
    this.options.connection.registry.flush();
    this.options.connection.client.send(
      type,
      this.options.roomId,
      encodeFilePayload(type, payload),
      to,
    );
  }

  private async readBlob(requestId: string, fileId: string): Promise<FilePayload<'blob-data'>> {
    const entry = this.entryOf(fileId);
    if (entry === null || entry.kind === 'dir') {
      return { requestId, ok: false, error: 'not_found' };
    }
    if (entry.protected || !this.rules.isShared(entry.path)) {
      return { requestId, ok: false, error: 'protected' };
    }
    try {
      const uri = this.uriOf(entry.path);
      if (!(await isPlainFile(uri))) {
        return { requestId, ok: false, error: 'forbidden' };
      }
      const bytes = await vscode.workspace.fs.readFile(uri);
      if (bytes.byteLength > MAX_BLOB_BYTES) {
        return { requestId, ok: false, error: 'too_large' };
      }
      return { requestId, ok: true, data: toBase64(bytes) };
    } catch {
      return { requestId, ok: false, error: 'failed' };
    }
  }

  private async load(fileId: string): Promise<void> {
    const entry = this.entryOf(fileId);
    const { notebooks } = this.options;
    if (
      entry?.kind === 'notebook' &&
      notebooks !== undefined &&
      !entry.protected &&
      this.rules.isShared(entry.path)
    ) {
      const uri = this.uriOf(entry.path);
      if (await isPlainFile(uri)) {
        await notebooks.open(fileId, uri);
      }
      return;
    }
    if (
      entry === null ||
      entry.protected ||
      entry.kind !== 'text' ||
      !this.rules.isShared(entry.path)
    ) {
      return;
    }
    const uri = this.uriOf(entry.path);
    if (!(await isPlainFile(uri))) {
      return;
    }
    const document = await vscode.workspace.openTextDocument(uri);
    const content = document.getText();
    if (content.includes('\u0000') || encoder.encode(content).byteLength > maxTextBytes()) {
      writeManifestEntry(this.options.roomDoc, fileId, {
        ...entry,
        kind: 'binary',
        readOnly: true,
      });
      return;
    }
    if (this.disposed || this.loaded.has(fileId)) {
      return;
    }
    const preloaded = this.options.preloaded?.get(fileId);
    const doc = preloaded ?? new Y.Doc({ guid: fileId });
    const text = doc.getText('content');
    if (preloaded === undefined) {
      text.insert(0, content);
    } else {
      replaceText(text, content, LOCAL_ORIGIN);
    }
    const observer = (_event: Y.YTextEvent, transaction: Y.Transaction): void => {
      if (
        transaction.origin === REMOTE_ORIGIN ||
        transaction.origin instanceof AcceptedSuggestion
      ) {
        const current = this.entryOf(fileId)?.path;
        if (current !== undefined && isRuleFile(current)) {
          this.remoteRuleEdits.add(current);
          this.holdRules(current);
        }
        this.scheduleSave(fileId);
      }
    };
    text.observe(observer);
    const file: LoadedFile = {
      fileId,
      uri,
      doc,
      text,
      saveTimer: null,
      disk: content,
      stamp: null,
      stopObserving: () => {
        text.unobserve(observer);
      },
    };
    this.loaded.set(fileId, file);
    this.options.connection.registry.register(fileId, doc);
    this.options.texts.add(fileId, uri, text);
    this.options.docs?.added(fileId, doc);
  }

  private scheduleSave(fileId: string): void {
    const file = this.loaded.get(fileId);
    if (file === undefined || !this.options.autoSave) {
      return;
    }
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
    }
    file.saveTimer = setTimeout(() => {
      file.saveTimer = null;
      void this.save(fileId).catch(() => {
        this.options.log.warn('Could not save a shared file automatically.');
      });
    }, this.options.autoSaveDelayMs ?? AUTOSAVE_DELAY_MS);
  }

  private unload(fileId: string): void {
    this.options.notebooks?.close(fileId);
    const file = this.loaded.get(fileId);
    if (file === undefined) {
      return;
    }
    if (file.saveTimer !== null) {
      clearTimeout(file.saveTimer);
    }
    file.stopObserving();
    this.options.texts.remove(fileId);
    this.options.connection.registry.unregister(fileId);
    this.loaded.delete(fileId);
    this.options.docs?.removed(fileId);
  }

  private reconcile(entries: ReadonlyMap<string, ManifestEntry>): void {
    const { roomDoc } = this.options;
    const current = this.manifest();
    const idsByPath = new Map([...current].map(([fileId, entry]) => [entry.path, fileId]));
    roomDoc.transact(() => {
      const map = roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
      for (const [fileId, entry] of current) {
        const next = entries.get(entry.path);
        if (next === undefined) {
          this.unload(fileId);
          map.delete(fileId);
        } else if (JSON.stringify(next) !== JSON.stringify(entry)) {
          if (next.protected || next.kind !== entry.kind || next.kind === 'binary') {
            this.unload(fileId);
          }
          writeManifestEntry(roomDoc, fileId, next);
        }
      }
      for (const [path, entry] of entries) {
        if (!idsByPath.has(path)) {
          writeManifestEntry(roomDoc, randomId(), entry);
        }
      }
    });
  }

  private requireCreatable(path: string, isDirectory: boolean): void {
    const visibility = this.rules.classify(path, isDirectory);
    if (visibility === 'protected') {
      throw new FileServiceError('protected');
    }
    if (visibility === 'hidden') {
      throw new FileServiceError('forbidden');
    }
    if (!isInScope(this.currentScope, path)) {
      throw new FileServiceError('forbidden');
    }
    if (this.fileIdOf(path) !== null) {
      throw new FileServiceError('exists');
    }
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
    if (parent !== null && this.entryAt(parent)?.kind !== 'dir') {
      throw new FileServiceError('not_found');
    }
  }

  private entryAt(path: string): ManifestEntry | null {
    for (const entry of this.manifest().values()) {
      if (entry.path === path) {
        return entry;
      }
    }
    return null;
  }

  private requireExisting(path: string): ManifestEntry {
    const entry = this.entryAt(path);
    if (entry === null) {
      throw new FileServiceError('not_found');
    }
    if (entry.protected || this.rules.classify(path, entry.kind === 'dir') !== 'shared') {
      throw new FileServiceError('protected');
    }
    const protectedInside = [...this.manifest().values()].some(
      (other) => other.protected && other.path !== path && isWithin(other.path, path),
    );
    if (protectedInside) {
      throw new FileServiceError('protected');
    }
    return entry;
  }

  private async create(rawPath: string, kind: 'file' | 'dir', content?: string): Promise<void> {
    const path = normaliseSharedPath(rawPath);
    if (path === null) {
      throw new FileServiceError('invalid_path');
    }
    this.requireCreatable(path, kind === 'dir');
    const uri = this.uriOf(path);
    if (await exists(uri)) {
      throw new FileServiceError('exists');
    }
    if (kind === 'dir') {
      await vscode.workspace.fs.createDirectory(uri);
      writeManifestEntry(this.options.roomDoc, randomId(), directoryEntry(path));
      return;
    }
    const bytes = content === undefined ? new Uint8Array() : fromBase64(content);
    if (bytes.byteLength > MAX_BLOB_BYTES) {
      throw new FileServiceError('too_large');
    }
    await vscode.workspace.fs.writeFile(uri, bytes);
    writeManifestEntry(
      this.options.roomDoc,
      randomId(),
      fileEntry(path, bytes.byteLength, maxTextBytes()),
    );
  }

  private async rename(rawFrom: string, rawTo: string): Promise<void> {
    const from = normaliseSharedPath(rawFrom);
    const to = normaliseSharedPath(rawTo);
    if (from === null || to === null || isWithin(to, from)) {
      throw new FileServiceError('invalid_path');
    }
    const entry = this.requireExisting(from);
    this.requireCreatable(to, entry.kind === 'dir');
    await vscode.workspace.fs.rename(this.uriOf(from), this.uriOf(to), { overwrite: false });
    const { roomDoc } = this.options;
    roomDoc.transact(() => {
      for (const [fileId, other] of this.manifest()) {
        if (!isWithin(other.path, from)) {
          continue;
        }
        const path = `${to}${other.path.slice(from.length)}`;
        writeManifestEntry(roomDoc, fileId, { ...other, path });
        const file = this.loaded.get(fileId);
        if (file !== undefined) {
          file.uri = this.uriOf(path);
          this.options.texts.move(fileId, file.uri);
        }
        this.options.notebooks?.move(fileId, this.uriOf(path));
      }
    });
  }

  private async remove(rawPath: string): Promise<void> {
    const path = normaliseSharedPath(rawPath);
    if (path === null) {
      throw new FileServiceError('invalid_path');
    }
    this.requireExisting(path);
    await vscode.workspace.fs.delete(this.uriOf(path), { recursive: true, useTrash: true });
    this.forget(path);
  }

  private forget(path: string): void {
    const { roomDoc } = this.options;
    roomDoc.transact(() => {
      const map = roomDoc.getMap<unknown>(ROOM_MAPS.manifest);
      for (const [fileId, entry] of this.manifest()) {
        if (isWithin(entry.path, path)) {
          this.unload(fileId);
          map.delete(fileId);
        }
      }
    });
  }

  private scheduleRescan(): void {
    if (this.disposed) {
      return;
    }
    if (this.rescanTimer !== null) {
      clearTimeout(this.rescanTimer);
    }
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null;
      void this.rescan().catch(() => {
        this.options.log.warn('Could not rescan the shared folder.');
      });
    }, RESCAN_DELAY_MS);
  }

  private roots(): vscode.Uri[] {
    return [this.currentScope.root, ...(this.options.rootAliases ?? [])];
  }

  private isRoot(uri: vscode.Uri): boolean {
    return this.roots().some(
      (root) => uri.scheme === root.scheme && isSamePath(uri.path, root.path, IGNORE_PATH_CASE),
    );
  }

  private relativePath(uri: vscode.Uri): string | null {
    for (const root of this.roots()) {
      const below =
        uri.scheme === root.scheme ? pathBelow(root.path, uri.path, IGNORE_PATH_CASE) : null;
      if (below !== null) {
        return normaliseSharedPath(below);
      }
    }
    return null;
  }

  private async onDiskCreate(uri: vscode.Uri): Promise<void> {
    if (this.isRoot(uri)) {
      this.scheduleRescan();
      return;
    }
    const path = this.relativePath(uri);
    if (path === null || this.disposed) {
      return;
    }
    if (isRuleFile(path)) {
      await this.onRuleFileChanged(path);
      return;
    }
    const known = this.entryAt(path);
    if (known !== null) {
      if (known.kind === 'dir' && !known.protected) {
        this.scheduleRescan();
      }
      return;
    }
    if (!isInScope(this.currentScope, path)) {
      return;
    }
    const stat = await vscode.workspace.fs.stat(uri).then(
      (value) => value,
      () => null,
    );
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
    if (
      stat === null ||
      (stat.type & vscode.FileType.SymbolicLink) !== 0 ||
      (parent !== null && this.entryAt(parent)?.kind !== 'dir')
    ) {
      return;
    }
    const isDirectory = (stat.type & vscode.FileType.Directory) !== 0;
    const visibility = this.rules.classify(path, isDirectory);
    if (visibility === 'hidden' || this.entryAt(path) !== null) {
      return;
    }
    const entry =
      visibility === 'protected'
        ? protectedEntry(path, isDirectory ? 'dir' : 'file')
        : isDirectory
          ? directoryEntry(path)
          : fileEntry(path, stat.size, maxTextBytes());
    writeManifestEntry(this.options.roomDoc, randomId(), entry);
    if (isDirectory && visibility === 'shared') {
      await this.rescan();
    }
  }

  private onDiskDelete(uri: vscode.Uri): void {
    const path = this.relativePath(uri);
    if (path === null || this.disposed) {
      return;
    }
    if (isRuleFile(path)) {
      void this.onRuleFileChanged(path);
    }
    if (this.entryAt(path) !== null) {
      this.forget(path);
    }
  }

  private async onDiskChange(uri: vscode.Uri): Promise<void> {
    if (this.isRoot(uri)) {
      this.scheduleRescan();
      return;
    }
    const path = this.relativePath(uri);
    if (path === null || this.disposed) {
      return;
    }
    if (isRuleFile(path)) {
      await this.onRuleFileChanged(path);
    }
    const fileId = this.fileIdOf(path);
    const file = fileId === null ? undefined : this.loaded.get(fileId);
    if (file === undefined) {
      return;
    }
    const bytes = await vscode.workspace.fs.readFile(file.uri).then(
      (value) => value,
      () => null,
    );
    if (bytes === null || !this.isActive()) {
      return;
    }
    const content = decoder.decode(bytes);
    if (content === file.disk) {
      return;
    }
    const key = file.uri.toString();
    const open = vscode.workspace.textDocuments.some(
      (document) => document.uri.toString() === key && !document.isClosed,
    );
    if (!open) {
      replaceText(file.text, content, LOCAL_ORIGIN);
    }
    this.savedDisk(file, content);
  }

  private async pollDisk(): Promise<void> {
    if (this.polling || this.disposed) {
      return;
    }
    this.polling = true;
    try {
      for (const file of [...this.loaded.values()]) {
        const stat = await vscode.workspace.fs.stat(file.uri).then(
          (value) => value,
          () => null,
        );
        if (stat === null || !this.isActive()) {
          continue;
        }
        const stamp = `${String(stat.mtime)}:${String(stat.size)}`;
        const previous = file.stamp;
        file.stamp = stamp;
        if (previous !== null && previous !== stamp && file.saveTimer === null) {
          await this.tracked(this.onDiskChange(file.uri));
        }
      }
    } finally {
      this.polling = false;
    }
  }
}

async function isPlainFile(uri: vscode.Uri): Promise<boolean> {
  return vscode.workspace.fs.stat(uri).then(
    (stat) =>
      (stat.type & vscode.FileType.File) !== 0 && (stat.type & vscode.FileType.SymbolicLink) === 0,
    () => false,
  );
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  return vscode.workspace.fs.stat(uri).then(
    () => true,
    () => false,
  );
}

export function diskSource(root: vscode.Uri): ScanSource {
  const uriOf = (path: string): vscode.Uri =>
    path === '' ? root : vscode.Uri.joinPath(root, ...path.split('/'));
  return {
    list: async (path) => {
      const items = await vscode.workspace.fs.readDirectory(uriOf(path)).then(
        (value) => value,
        () => [] as [string, vscode.FileType][],
      );
      const listings: DirectoryListing[] = [];
      for (const [name, type] of items) {
        if ((type & vscode.FileType.SymbolicLink) !== 0) {
          continue;
        }
        if ((type & vscode.FileType.Directory) !== 0) {
          listings.push({ name, kind: 'dir', size: 0 });
        } else if ((type & vscode.FileType.File) !== 0) {
          const stat = await vscode.workspace.fs
            .stat(uriOf(path === '' ? name : `${path}/${name}`))
            .then(
              (value) => value.size,
              () => 0,
            );
          listings.push({ name, kind: 'file', size: stat });
        }
      }
      return listings;
    },
    readText: async (path) =>
      vscode.workspace.fs.readFile(uriOf(path)).then(
        (bytes) => decoder.decode(bytes),
        () => null,
      ),
  };
}
