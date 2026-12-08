import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  decodeHistory,
  decodeFilePayload,
  encodeFilePayload,
  encodeHistoryRecord,
  HISTORY_TEXT_NAME,
  HistoryReplay,
  readRoomMeta,
  writeRoomMeta,
  type HistoryRecord,
} from '../src/index.js';

const LOCAL = Symbol('local');

class Recorder {
  readonly records: HistoryRecord[] = [];
  readonly snapshots: string[] = [];
  private ts = 0;

  constructor(
    private readonly host: Y.Doc,
    private readonly docId: string,
    hostId: string,
  ) {
    this.records.push({
      kind: 'base',
      ts: this.tick(),
      docId,
      update: Y.encodeStateAsUpdate(host),
    });
    this.snapshots.push(this.text());
    host.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === LOCAL) {
        this.push(hostId, update);
      }
    });
  }

  receive(from: string, update: Uint8Array): void {
    Y.applyUpdate(this.host, update, 'remote');
    this.push(from, update);
  }

  private push(userId: string, update: Uint8Array): void {
    this.records.push({ kind: 'edit', ts: this.tick(), docId: this.docId, userId, update });
    this.snapshots.push(this.text());
  }

  private text(): string {
    return this.host.getText(HISTORY_TEXT_NAME).toJSON();
  }

  private tick(): number {
    this.ts += 20_000;
    return this.ts;
  }
}

function roundTrip(records: readonly HistoryRecord[]): HistoryRecord[] {
  return decodeHistory(records.map(encodeHistoryRecord).join('\n'));
}

describe('history replay', () => {
  it('reproduces every intermediate state exactly, whatever order updates arrive in', () => {
    const operation = fc.record({
      peer: fc.constantFrom('host', 'ama', 'kofi'),
      insert: fc.boolean(),
      at: fc.nat(),
      length: fc.integer({ min: 1, max: 4 }),
      text: fc.string({ minLength: 1, maxLength: 5 }),
      deliver: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(operation, { maxLength: 40 }), (operations) => {
        const host = new Y.Doc();
        host.getText(HISTORY_TEXT_NAME).insert(0, 'start\n');
        const peers = new Map<string, Y.Doc>();
        const outbox = new Map<string, Uint8Array[]>();
        for (const name of ['ama', 'kofi']) {
          const doc = new Y.Doc();
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(host));
          doc.on('update', (update: Uint8Array) => {
            outbox.get(name)?.push(update);
          });
          peers.set(name, doc);
          outbox.set(name, []);
        }
        const recorder = new Recorder(host, 'file1', 'host');
        for (const step of operations) {
          const doc = step.peer === 'host' ? host : peers.get(step.peer);
          if (doc === undefined) {
            continue;
          }
          const text = doc.getText(HISTORY_TEXT_NAME);
          const at = text.length === 0 ? 0 : step.at % (text.length + 1);
          doc.transact(() => {
            if (step.insert || text.length === 0) {
              text.insert(at, step.text);
            } else {
              text.delete(
                Math.min(at, text.length - 1),
                Math.min(step.length, text.length - Math.min(at, text.length - 1)),
              );
            }
          }, LOCAL);
          if (step.deliver) {
            for (const [name, pending] of outbox) {
              const shuffled = pending.splice(0).reverse();
              for (const update of shuffled) {
                recorder.receive(name, update);
              }
            }
          }
        }
        for (const [name, pending] of outbox) {
          for (const update of pending.splice(0)) {
            recorder.receive(name, update);
          }
        }
        const replay = new HistoryReplay(roundTrip(recorder.records));
        const [file] = replay.files();
        expect(file?.steps).toHaveLength(recorder.snapshots.length);
        recorder.snapshots.forEach((snapshot, index) => {
          const frame = replay.frame('file1', index);
          expect(frame.text).toBe(snapshot);
          expect(frame.runs.map((run) => run.text).join('')).toBe(snapshot);
        });
      }),
      { numRuns: 150 },
    );
  });

  it('colours text by author and names files and people', () => {
    const host = new Y.Doc();
    const text = host.getText(HISTORY_TEXT_NAME);
    text.insert(0, 'base\n');
    const recorder = new Recorder(host, 'file1', 'host');
    const ama = new Y.Doc();
    Y.applyUpdate(ama, Y.encodeStateAsUpdate(host));
    const updates: Uint8Array[] = [];
    ama.on('update', (update: Uint8Array) => updates.push(update));
    ama.getText(HISTORY_TEXT_NAME).insert(5, 'from ama\n');
    for (const update of updates) {
      recorder.receive('ama', update);
    }
    host.transact(() => {
      text.insert(0, '// host\n');
    }, LOCAL);
    host.transact(() => {
      text.insert(text.length, 'tail\n');
    }, LOCAL);
    const replay = new HistoryReplay([
      { kind: 'room', ts: 0, roomId: 'room1', label: 'demo' },
      { kind: 'person', userId: 'ama', name: 'Ama' },
      { kind: 'file', ts: 0, fileId: 'file1', path: 'src/app.ts' },
      ...recorder.records,
    ]);
    expect(replay.files().map((file) => file.path)).toEqual(['src/app.ts']);
    expect(replay.frame('file1', 2).runs).toEqual([
      { text: '// host\n', userId: 'host' },
      { text: 'base\n', userId: null },
      { text: 'from ama\n', userId: 'ama' },
    ]);
    expect(replay.frame('file1', 3).runs).toEqual([
      { text: '// host\n', userId: 'host' },
      { text: 'base\n', userId: null },
      { text: 'from ama\n', userId: 'ama' },
      { text: 'tail\n', userId: 'host' },
    ]);
    const merged = new Y.Doc();
    const own = merged.getText(HISTORY_TEXT_NAME);
    own.insert(0, 'first');
    const mergedRecorder = new Recorder(merged, 'file2', 'host');
    merged.transact(() => {
      own.insert(own.length, ' second');
    }, LOCAL);
    expect(new HistoryReplay(mergedRecorder.records).frame('file2', 1).runs).toEqual([
      { text: 'first', userId: null },
      { text: ' second', userId: 'host' },
    ]);
    expect(replay.frame('file1', 0).text).toBe('base\n');
    expect(replay.frame('missing', 3)).toEqual({ text: '', runs: [] });
    expect(replay.nameOf('ama')).toBe('Ama');
    expect(replay.nameOf('nobody')).toBe('Someone');
  });

  it('summarises what each person added, removed, touched and when', () => {
    const host = new Y.Doc();
    const text = host.getText(HISTORY_TEXT_NAME);
    text.insert(0, 'one\ntwo\nthree\n');
    const recorder = new Recorder(host, 'file1', 'host');
    host.transact(() => {
      text.delete(0, 4);
    }, LOCAL);
    host.transact(() => {
      text.insert(0, 'a\nb\n');
    }, LOCAL);
    host.transact(() => {
      text.format(0, 1, { bold: true });
    }, LOCAL);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(host));
    const updates: Uint8Array[] = [];
    other.on('update', (update: Uint8Array) => updates.push(update));
    other.getText(HISTORY_TEXT_NAME).insert(0, 'xyz');
    for (const update of updates) {
      recorder.receive('ama', update);
    }
    const replay = new HistoryReplay([
      { kind: 'person', userId: 'host', name: 'Host' },
      { kind: 'person', userId: 'ama', name: 'Ama' },
      ...recorder.records,
    ]);
    expect(replay.contributions()).toEqual([
      {
        userId: 'ama',
        name: 'Ama',
        charactersAdded: 3,
        charactersRemoved: 0,
        linesAdded: 0,
        linesRemoved: 0,
        files: ['file1'],
        activeMinutes: 1,
      },
      {
        userId: 'host',
        name: 'Host',
        charactersAdded: 4,
        charactersRemoved: 4,
        linesAdded: 2,
        linesRemoved: 1,
        files: ['file1'],
        activeMinutes: 2,
      },
    ]);
  });
});

describe('history log and messages', () => {
  it('skips damaged lines and keeps the rest', () => {
    const update = Y.encodeStateAsUpdate(new Y.Doc());
    const lines = [
      encodeHistoryRecord({ kind: 'edit', ts: 1, docId: 'd', userId: 'u', update }),
      '{not json',
      JSON.stringify({ k: 'edit', ts: 1, docId: 'd', userId: 'u', update: '!!' }),
      JSON.stringify({ k: 'base', ts: 1, docId: 'd', update: 'abcde' }),
      JSON.stringify({ k: 'mystery' }),
      '',
      encodeHistoryRecord({ kind: 'room', ts: 2, roomId: 'r', label: 'x' }),
      encodeHistoryRecord({ kind: 'file', ts: 3, fileId: 'f', path: 'a.ts' }),
      encodeHistoryRecord({ kind: 'person', userId: 'u', name: 'U' }),
      encodeHistoryRecord({ kind: 'base', ts: 4, docId: 'd', update }),
    ];
    expect(decodeHistory(lines.join('\n')).map((record) => record.kind)).toEqual([
      'edit',
      'room',
      'file',
      'person',
      'base',
    ]);
    const broken = new HistoryReplay([
      { kind: 'edit', ts: 1, docId: 'd', userId: 'u', update: new Uint8Array([255, 1, 2]) },
    ]);
    expect(broken.frame('d', 0).text).toBe('');
    expect(broken.contributions()).toEqual([]);
  });

  it('validates history messages and keeps the recording flag in the room meta', () => {
    const chunk = { requestId: 'r1', ok: true as const, index: 0, total: 2, data: 'AAEC' };
    expect(decodeFilePayload('history-data', encodeFilePayload('history-data', chunk))).toEqual(
      chunk,
    );
    expect(
      decodeFilePayload(
        'history-request',
        encodeFilePayload('history-request', { requestId: 'r1' }),
      ),
    ).toEqual({ requestId: 'r1' });
    expect(
      decodeFilePayload(
        'history-data',
        new TextEncoder().encode(JSON.stringify({ ...chunk, total: 1_000 })),
      ),
    ).toBeNull();
    const doc = new Y.Doc();
    const meta = {
      protocolVersion: 1,
      hostUserId: 'h',
      createdAt: 0,
      keepAlive: false,
      scopeKind: 'folder' as const,
    };
    writeRoomMeta(doc, meta);
    expect(readRoomMeta(doc)?.recording).toBeUndefined();
    writeRoomMeta(doc, { ...meta, recording: true });
    expect(readRoomMeta(doc)?.recording).toBe(true);
  });
});
