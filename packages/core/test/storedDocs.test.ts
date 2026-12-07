import {
  fromBase64Url,
  generateRoomKey,
  initCrypto,
  sealEnvelope,
  toBase64Url,
  type ControlBody,
} from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { Emitter } from '../src/emitter.js';
import { RoomClient } from '../src/roomClient.js';
import {
  applyStored,
  Compactor,
  StoredDocs,
  StoreReadError,
  type StoreClient,
} from '../src/storedDocs.js';
import { StepScheduler } from './support.js';

const ROOM = 'room-1';
const ME = 'alice';

let key: Uint8Array;

beforeAll(async () => {
  await initCrypto();
  key = generateRoomKey();
});

interface Sent {
  readonly type: string;
  readonly body: unknown;
}

class FakeStoreClient implements StoreClient {
  readonly onStoredDoc = new Emitter<ControlBody<'store-doc'>>();
  readonly sent: Sent[] = [];
  isOpen = true;
  private readonly sealer: RoomClient;

  constructor() {
    this.sealer = new RoomClient({
      url: 'ws://unused',
      roomId: ROOM,
      userId: ME,
      key,
      clientVersion: 'test',
      token: 't',
      credential: { kind: 'invite', inviteToken: 'i' },
      connect: () => ({ send: () => undefined, close: () => undefined }),
    });
  }

  sendControl: StoreClient['sendControl'] = (type, body) => {
    this.sent.push({ type, body });
  };

  sealStored: StoreClient['sealStored'] = (docId, payload) =>
    this.sealer.sealStored(docId, payload);

  openStored: StoreClient['openStored'] = (bytes, docId) => this.sealer.openStored(bytes, docId);
}

function envelope(
  docId: string,
  payload: Uint8Array,
  from = 'bob',
  type: 'doc-update' | 'awareness' = 'doc-update',
  roomKey = key,
): string {
  return toBase64Url(sealEnvelope(roomKey, { type, roomId: ROOM, docId, from, seq: 1, payload }));
}

function textUpdate(text: string): { doc: Y.Doc; update: Uint8Array } {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  return { doc, update: Y.encodeStateAsUpdate(doc) };
}

function reply(
  docId: string,
  fields: Partial<ControlBody<'store-doc'>> = {},
): ControlBody<'store-doc'> {
  return {
    docId,
    available: true,
    snapshotSeq: 0,
    snapshot: null,
    updates: [],
    done: true,
    ...fields,
  };
}

describe('StoredDocs', () => {
  it('asks the relay and assembles chunked replies into one state', async () => {
    const client = new FakeStoreClient();
    const stored = new StoredDocs(client, { scheduler: new StepScheduler() });
    const first = textUpdate('hello');
    const second = textUpdate(' world');
    const reading = stored.read('doc');
    expect(client.sent).toEqual([{ type: 'store-read', body: { docId: 'doc' } }]);
    client.onStoredDoc.emit(reply('other'));
    client.onStoredDoc.emit(
      reply('doc', {
        snapshotSeq: 4,
        snapshot: envelope('doc', first.update),
        updates: [{ seq: 5, envelope: envelope('doc', second.update) }],
        done: false,
      }),
    );
    client.onStoredDoc.emit(
      reply('doc', {
        snapshotSeq: 4,
        updates: [
          { seq: 6, envelope: envelope('elsewhere', second.update) },
          {
            seq: 7,
            envelope: envelope('doc', second.update, 'bob', 'doc-update', generateRoomKey()),
          },
          { seq: 8, envelope: envelope('doc', second.update, 'bob', 'awareness') },
          { seq: 9, envelope: 'not base64!' },
        ],
      }),
    );
    const state = await reading;
    expect(state.available).toBe(true);
    expect(state.updates).toEqual([first.update, second.update]);
    expect(state.coversSeq).toBe(9);
    expect(state.unreadable).toBe(4);
    expect(state.loggedUpdates).toBe(1);
    expect(state.senders).toEqual(['bob']);
  });

  it('loads stored updates into a document without duplicating text it already has', async () => {
    const client = new FakeStoreClient();
    const stored = new StoredDocs(client, { scheduler: new StepScheduler() });
    const source = textUpdate('shared text');
    const target = new Y.Doc();
    Y.applyUpdate(target, source.update);
    const loading = stored.load('doc', target);
    client.onStoredDoc.emit(
      reply('doc', { updates: [{ seq: 1, envelope: envelope('doc', source.update) }] }),
    );
    await loading;
    expect(target.getText('content').toJSON()).toBe('shared text');
  });

  it('compacts by merging stored state with its own and covering what it read', async () => {
    const client = new FakeStoreClient();
    const stored = new StoredDocs(client, { scheduler: new StepScheduler() });
    const remote = textUpdate('remote ');
    const local = new Y.Doc();
    local.getText('content').insert(0, 'local');
    const compacting = stored.compact('doc', local);
    client.onStoredDoc.emit(
      reply('doc', { updates: [{ seq: 12, envelope: envelope('doc', remote.update) }] }),
    );
    expect(await compacting).toBe(true);

    const snapshot = client.sent.find((message) => message.type === 'store-snapshot')?.body as
      ControlBody<'store-snapshot'> | undefined;
    expect(snapshot?.docId).toBe('doc');
    expect(snapshot?.coversSeq).toBe(12);
    const reader = new FakeStoreClient();
    const bytes = fromBase64Url(snapshot?.envelope ?? '') ?? new Uint8Array();
    const payload = reader.openStored(bytes, 'doc')?.payload;
    const check = new Y.Doc();
    Y.applyUpdate(check, payload ?? new Uint8Array());
    expect(check.getText('content').toJSON()).toBe(local.getText('content').toJSON());
    expect(check.getText('content').toJSON()).toContain('remote ');
  });

  it('does not compact rooms that are not kept alive', async () => {
    const client = new FakeStoreClient();
    const stored = new StoredDocs(client, { scheduler: new StepScheduler() });
    const compacting = stored.compact('doc', new Y.Doc());
    client.onStoredDoc.emit(reply('doc', { available: false }));
    expect(await compacting).toBe(false);
    expect(client.sent.map((message) => message.type)).toEqual(['store-read']);
  });

  it('fails reads that time out, happen offline, or are still open when disposed', async () => {
    const client = new FakeStoreClient();
    const scheduler = new StepScheduler();
    const stored = new StoredDocs(client, { scheduler });
    const timedOut = stored.read('slow');
    scheduler.runAll();
    await expect(timedOut).rejects.toBeInstanceOf(StoreReadError);

    const open = stored.read('pending');
    stored.dispose();
    await expect(open).rejects.toBeInstanceOf(StoreReadError);
    client.onStoredDoc.emit(reply('pending'));

    client.isOpen = false;
    await expect(new StoredDocs(client).read('x')).rejects.toBeInstanceOf(StoreReadError);
  });

  it('answers queued reads for the same document in order', async () => {
    const client = new FakeStoreClient();
    const stored = new StoredDocs(client, { scheduler: new StepScheduler() });
    const one = stored.read('doc');
    const two = stored.read('doc');
    client.onStoredDoc.emit(reply('doc', { snapshotSeq: 1 }));
    client.onStoredDoc.emit(reply('doc', { snapshotSeq: 2 }));
    expect((await one).coversSeq).toBe(1);
    expect((await two).coversSeq).toBe(2);
  });
});

describe('applyStored', () => {
  it('skips updates that cannot be merged and keeps the rest', () => {
    const good = textUpdate('kept');
    const doc = new Y.Doc();
    applyStored(doc, {
      available: true,
      updates: [good.update, new Uint8Array([255, 255, 255])],
      coversSeq: 2,
      unreadable: 0,
      loggedUpdates: 0,
      senders: [],
    });
    expect(doc.getText('content').toJSON()).toBe('kept');
    applyStored(doc, {
      available: true,
      updates: [],
      coversSeq: 0,
      unreadable: 0,
      loggedUpdates: 0,
      senders: [],
    });
    expect(doc.getText('content').toJSON()).toBe('kept');
  });
});

describe('Compactor', () => {
  function setup(afterUpdates = 3) {
    const compacted: string[] = [];
    let fail = false;
    const scheduler = new StepScheduler();
    const compactor = new Compactor(
      {
        compact: (docId) => {
          compacted.push(docId);
          return fail ? Promise.reject(new Error('down')) : Promise.resolve(true);
        },
      },
      { afterUpdates, intervalMs: 1_000, scheduler },
    );
    return {
      compactor,
      compacted,
      scheduler,
      failNext: () => {
        fail = true;
      },
    };
  }

  it('compacts a document after enough updates, only while enabled', async () => {
    const { compactor, compacted } = setup();
    const doc = new Y.Doc();
    compactor.track('doc', doc);
    for (let index = 0; index < 3; index += 1) {
      doc.getText('content').insert(0, 'x');
    }
    await Promise.resolve();
    expect(compacted).toEqual([]);
    compactor.setEnabled(true);
    for (let index = 0; index < 3; index += 1) {
      doc.getText('content').insert(0, 'y');
    }
    await Promise.resolve();
    expect(compacted).toEqual(['doc']);
    expect(compactor.isEnabled).toBe(true);
  });

  it('compacts changed documents on a timer and everything on request', async () => {
    const { compactor, compacted, scheduler } = setup(100);
    const changed = new Y.Doc();
    const quiet = new Y.Doc();
    compactor.track('changed', changed);
    compactor.track('quiet', quiet);
    compactor.setEnabled(true);
    compactor.setEnabled(true);
    changed.getText('content').insert(0, 'x');
    scheduler.runAll();
    await Promise.resolve();
    expect(compacted).toEqual(['changed']);
    await compactor.compactAll();
    expect([...compacted].sort()).toEqual(['changed', 'changed', 'quiet']);
  });

  it('reports failures and stops following untracked documents', async () => {
    const { compactor, compacted, failNext } = setup(1);
    const errors: string[] = [];
    compactor.onError.on((docId) => errors.push(docId));
    const doc = new Y.Doc();
    compactor.track('doc', doc);
    compactor.setEnabled(true);
    failNext();
    doc.getText('content').insert(0, 'x');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errors).toEqual(['doc']);
    compactor.untrack('doc');
    doc.getText('content').insert(0, 'y');
    expect(compacted).toEqual(['doc']);
    await compactor.compact('missing');
    compactor.setEnabled(false);
    compactor.dispose();
  });
});
