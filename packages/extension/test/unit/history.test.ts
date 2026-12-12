import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeHistory,
  Emitter,
  HISTORY_TEXT_NAME,
  HistoryReplay,
  REMOTE_ORIGIN,
  type AppliedUpdate,
} from '@coedit/core';
import { initCrypto } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { historyHtml } from '../../src/history/historyHtml.js';
import { HistoryRecorder } from '../../src/history/historyRecorder.js';
import { fileHistoryStore, type HistoryStore } from '../../src/history/historyStore.js';

beforeAll(async () => {
  await initCrypto();
});

function memoryStore(): HistoryStore & { readonly files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    append: (roomId, lines) => {
      files.set(roomId, (files.get(roomId) ?? '') + lines.map((line) => `${line}\n`).join(''));
      return Promise.resolve();
    },
    read: (roomId) => Promise.resolve(files.get(roomId) ?? null),
    size: (roomId) => Promise.resolve(files.get(roomId)?.length ?? 0),
    remove: (roomId) => {
      files.delete(roomId);
      return Promise.resolve();
    },
    list: () => Promise.resolve([]),
  };
}

function recorderWith(enabled: boolean) {
  const store = memoryStore();
  const applied = new Emitter<AppliedUpdate>();
  let now = 0;
  const recorder = new HistoryRecorder({
    roomId: 'room1',
    label: 'demo',
    hostUserId: 'host',
    store,
    applied,
    enabled,
    now: () => (now += 1_000),
    flushMs: 60_000,
    nameOf: (userId) => (userId === 'host' ? 'Host' : userId === 'ama' ? 'Ama' : null),
  });
  return { store, applied, recorder };
}

describe('HistoryRecorder', () => {
  it('records the starting point, host edits and remote edits with their authors', async () => {
    const { store, applied, recorder } = recorderWith(true);
    const doc = new Y.Doc();
    const text = doc.getText(HISTORY_TEXT_NAME);
    text.insert(0, 'start\n');
    recorder.notePath('file1', 'src/app.ts');
    recorder.notePath('file1', 'src/app.ts');
    recorder.addDoc('file1', doc);
    text.insert(0, 'host ');
    const ama = new Y.Doc();
    Y.applyUpdate(ama, Y.encodeStateAsUpdate(doc));
    const updates: Uint8Array[] = [];
    ama.on('update', (update: Uint8Array) => updates.push(update));
    ama.getText(HISTORY_TEXT_NAME).insert(0, 'ama ');
    for (const update of updates) {
      Y.applyUpdate(doc, update, REMOTE_ORIGIN);
      applied.emit({ docId: 'file1', from: 'ama', update });
    }
    applied.emit({ docId: 'other', from: 'ama', update: new Uint8Array() });
    await recorder.flush();
    const records = decodeHistory(store.files.get('room1') ?? '');
    expect(records.map((record) => record.kind)).toEqual([
      'room',
      'file',
      'base',
      'person',
      'edit',
      'person',
      'edit',
    ]);
    const replay = new HistoryReplay(records);
    expect(replay.frame('file1', 2).runs).toEqual([
      { text: 'ama ', userId: 'ama' },
      { text: 'host ', userId: 'host' },
      { text: 'start\n', userId: null },
    ]);
    expect(replay.contributions().map((person) => person.name)).toEqual(['Ama', 'Host']);
    await recorder.dispose();
    await recorder.dispose();
    text.insert(0, 'after');
    await recorder.flush();
    expect(decodeHistory(store.files.get('room1') ?? '')).toHaveLength(7);
  });

  it('records nothing while off and starts from the current state when turned on', async () => {
    const { store, recorder } = recorderWith(false);
    const doc = new Y.Doc();
    recorder.notePath('file1', 'a.ts');
    recorder.notePerson('ama', 'Ama');
    recorder.addDoc('file1', doc);
    doc.getText(HISTORY_TEXT_NAME).insert(0, 'unrecorded');
    await recorder.flush();
    expect(store.files.size).toBe(0);
    recorder.setEnabled(true);
    recorder.setEnabled(true);
    expect(recorder.enabled).toBe(true);
    doc.getText(HISTORY_TEXT_NAME).insert(0, '!');
    await recorder.flush();
    const records = decodeHistory(store.files.get('room1') ?? '');
    expect(records.map((record) => record.kind)).toEqual([
      'room',
      'person',
      'file',
      'base',
      'person',
      'edit',
    ]);
    expect(new HistoryReplay(records).frame('file1', 1).text).toBe('!unrecorded');
    recorder.setEnabled(false);
    doc.getText(HISTORY_TEXT_NAME).insert(0, '?');
    recorder.removeDoc('file1');
    await recorder.flush();
    expect(decodeHistory(store.files.get('room1') ?? '')).toHaveLength(6);
  });

  it('starts a fresh log after the history is deleted', async () => {
    const { store, recorder } = recorderWith(true);
    const doc = new Y.Doc();
    recorder.addDoc('file1', doc);
    await recorder.flush();
    await store.remove('room1');
    recorder.forget();
    await recorder.flush();
    expect(decodeHistory(store.files.get('room1') ?? '').map((record) => record.kind)).toEqual([
      'room',
      'base',
    ]);
  });

  it('reports write failures without stopping', async () => {
    const errors: unknown[] = [];
    const recorder = new HistoryRecorder({
      roomId: 'room1',
      label: 'x',
      hostUserId: 'host',
      store: { ...memoryStore(), append: () => Promise.reject(new Error('disk full')) },
      applied: new Emitter<AppliedUpdate>(),
      enabled: true,
      flushMs: 5,
      onError: (error) => errors.push(error),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(errors).toHaveLength(1);
    await recorder.dispose();
  });
});

describe('fileHistoryStore', () => {
  it('appends, lists, reads, sizes and removes room histories', async () => {
    const directory = join(mkdtempSync(join(tmpdir(), 'coedit-history-')), 'nested');
    const store = fileHistoryStore(directory);
    expect(await store.list()).toEqual([]);
    expect(await store.read('room1')).toBeNull();
    expect(await store.size('room1')).toBe(0);
    await store.append('room1', []);
    await store.append('room1', [
      JSON.stringify({ k: 'room', ts: 5, roomId: 'room1', label: 'demo' }),
    ]);
    await store.append('room2', ['{not a room}']);
    writeFileSync(join(directory, 'notes.txt'), 'x');
    writeFileSync(join(directory, 'bad id!.jsonl'), 'x');
    expect(await store.list()).toEqual([
      { roomId: 'room1', label: 'demo', startedAt: 5, bytes: expect.any(Number) as number },
    ]);
    expect(await store.read('room1')).toContain('"demo"');
    expect(await store.size('room1')).toBeGreaterThan(0);
    await store.remove('room1');
    await store.remove('room1');
    expect(await store.read('room1')).toBeNull();
    await expect(store.append('../escape', ['x'])).rejects.toThrow('Invalid room id');
  });
});

describe('historyHtml', () => {
  it('locks the page down and cannot be broken out of by file names', () => {
    const html = historyHtml(
      {
        title: 'Session History',
        files: [{ docId: 'd', path: '</script><script>alert(1)</script>', steps: [] }],
        people: [],
        contributions: [],
      },
      'NONCE123',
      'vscode-resource:',
    );
    expect(html).toContain("script-src 'nonce-NONCE123'");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html.match(/<script/g)).toHaveLength(1);
  });
});
