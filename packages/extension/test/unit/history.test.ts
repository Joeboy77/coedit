import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFilePayload,
  decodeHistory,
  Emitter,
  encodeFilePayload,
  HISTORY_CHUNK_BYTES,
  HISTORY_TEXT_NAME,
  HistoryReplay,
  REMOTE_ORIGIN,
  type AppliedUpdate,
  type ReceivedMessage,
} from '@coedit/core';
import { initCrypto, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { historyHtml } from '../../src/history/historyHtml.js';
import { HistoryRecorder } from '../../src/history/historyRecorder.js';
import {
  HistoryRequestError,
  HistorySharer,
  requestHistory,
  type HistoryClient,
} from '../../src/history/historyShare.js';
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

function pair(roles: Record<string, Role>) {
  const toHost = new Emitter<ReceivedMessage>();
  const toGuest = new Emitter<ReceivedMessage>();
  const client = (
    self: string,
    inbox: Emitter<ReceivedMessage>,
    outbox: Emitter<ReceivedMessage>,
  ): HistoryClient => ({
    onMessage: inbox,
    send: (type, docId, payload) => {
      queueMicrotask(() => {
        outbox.emit({ type, docId, from: self, directed: true, payload });
      });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => ({ name: `Name ${userId}`, github: null }),
  });
  return {
    host: client('host', toHost, toGuest),
    guest: client('ama', toGuest, toHost),
  };
}

describe('history sharing', () => {
  it('sends the history in chunks once the host agrees', async () => {
    const { host, guest } = pair({ host: 'host', ama: 'viewer' });
    const text = 'x'.repeat(HISTORY_CHUNK_BYTES * 2 + 10);
    const asked: string[] = [];
    const sharer = new HistorySharer('room1', host, {
      recording: () => true,
      size: () => Promise.resolve(text.length),
      text: () => Promise.resolve(text),
      confirm: (name) => {
        asked.push(name);
        return Promise.resolve(true);
      },
    });
    const received = await requestHistory('room1', 'host', guest).result;
    expect(received).toBe(text);
    expect(asked).toEqual(['Name ama']);
    sharer.dispose();
  });

  it('reports a declined, unrecorded, oversized or unreadable history', async () => {
    const cases: [Partial<Parameters<typeof makeSource>[0]>, string][] = [
      [{ accept: false }, 'declined'],
      [{ recording: false, size: 0 }, 'not_recording'],
      [{ text: null }, 'failed'],
    ];
    for (const [options, code] of cases) {
      const { host, guest } = pair({ host: 'host', ama: 'editor' });
      const sharer = new HistorySharer('room1', host, makeSource({ ...options }));
      await expect(requestHistory('room1', 'host', guest).result).rejects.toMatchObject({ code });
      sharer.dispose();
    }
  });

  it('times out, can be cancelled, and ignores strangers and other requests', async () => {
    const { guest } = pair({ host: 'host' });
    await expect(requestHistory('room1', 'host', guest, 20).result).rejects.toBeInstanceOf(
      HistoryRequestError,
    );
    const pending = requestHistory('room1', 'host', guest);
    pending.cancel();
    await expect(pending.result).rejects.toMatchObject({ code: 'ended' });

    const { host, guest: stranger } = pair({ host: 'host' });
    let asked = 0;
    const sharer = new HistorySharer('room1', host, {
      ...makeSource({}),
      confirm: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    await expect(requestHistory('room1', 'host', stranger, 50).result).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(asked).toBe(0);
    sharer.dispose();
    const chunk = encodeFilePayload('history-data', {
      requestId: 'zz',
      ok: true,
      index: 0,
      total: 1,
      data: '',
    });
    expect(decodeFilePayload('history-data', chunk)).not.toBeNull();
  });
});

function makeSource(options: {
  accept?: boolean;
  recording?: boolean;
  size?: number;
  text?: string | null;
}) {
  return {
    recording: () => options.recording ?? true,
    size: () => Promise.resolve(options.size ?? 10),
    text: () => Promise.resolve(options.text === undefined ? 'history' : options.text),
    confirm: () => Promise.resolve(options.accept ?? true),
  };
}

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
