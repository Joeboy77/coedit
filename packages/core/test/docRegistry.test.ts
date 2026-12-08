import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { DocRegistry, type SyncMessageType } from '../src/docRegistry.js';
import { LOCAL_ORIGIN, REMOTE_ORIGIN } from '../src/origins.js';
import { StepScheduler } from './support.js';

interface Sent {
  type: SyncMessageType;
  docId: string;
  payload: Uint8Array;
  to?: string;
}

function setup() {
  const sent: Sent[] = [];
  const scheduler = new StepScheduler();
  const registry = new DocRegistry(
    {
      send: (type, docId, payload, to) => {
        sent.push({ type, docId, payload, ...(to === undefined ? {} : { to }) });
      },
    },
    { scheduler, batchDelayMs: 40 },
  );
  return { sent, scheduler, registry };
}

function docWith(text: string): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  return doc;
}

describe('DocRegistry', () => {
  it('announces a registered document with its state vector', () => {
    const { sent, registry } = setup();
    const doc = docWith('abc');
    registry.register('file', doc);

    expect(sent).toEqual([
      { type: 'sync-step1', docId: 'file', payload: Y.encodeStateVector(doc) },
    ]);
  });

  it('refuses to register the same document twice', () => {
    const { registry } = setup();
    registry.register('file', new Y.Doc());

    expect(() => {
      registry.register('file', new Y.Doc());
    }).toThrow('already registered');
  });

  it('answers a state vector with exactly the missing updates', () => {
    const { sent, registry } = setup();
    registry.register('file', docWith('shared text'));
    const replica = new Y.Doc();
    sent.length = 0;
    registry.handleMessage({
      type: 'sync-step1',
      docId: 'file',
      from: 'bob',
      directed: true,
      payload: Y.encodeStateVector(replica),
    });

    expect(sent).toHaveLength(1);
    const answer = sent[0];
    expect(answer?.type).toBe('sync-step2');
    expect(answer?.to).toBe('bob');
    Y.applyUpdate(replica, answer?.payload ?? new Uint8Array());
    expect(replica.getText('content').toJSON()).toBe('shared text');
  });

  it('applies a sync answer and reports the document as synced once', async () => {
    const { registry } = setup();
    const doc = new Y.Doc();
    registry.register('file', doc);
    const synced: string[] = [];
    const applied: string[] = [];
    registry.onSynced.on((docId) => synced.push(docId));
    registry.onApplied.on((event) => applied.push(`${event.docId}:${event.from}`));
    const waiting = registry.whenSynced('file');
    const update = Y.encodeStateAsUpdate(docWith('hello'));
    registry.handleMessage({
      type: 'sync-step2',
      docId: 'file',
      from: 'bob',
      directed: false,
      payload: update,
    });
    registry.handleMessage({
      type: 'sync-step2',
      docId: 'file',
      from: 'carol',
      directed: false,
      payload: update,
    });

    await waiting;
    expect(doc.getText('content').toJSON()).toBe('hello');
    expect(synced).toEqual(['file']);
    expect(applied).toEqual(['file:bob', 'file:carol']);
    expect(registry.isSynced('file')).toBe(true);
    await registry.whenSynced('file');
  });

  it('batches local edits into one merged update', () => {
    const { sent, scheduler, registry } = setup();
    const doc = new Y.Doc();
    registry.register('file', doc);
    sent.length = 0;
    doc.transact(() => {
      doc.getText('content').insert(0, 'a');
    }, LOCAL_ORIGIN);
    doc.transact(() => {
      doc.getText('content').insert(1, 'b');
    }, LOCAL_ORIGIN);

    expect(sent).toEqual([]);
    expect(scheduler.pending).toBe(1);
    scheduler.runAll();
    expect(sent.map((message) => message.type)).toEqual(['doc-update']);
    const replica = new Y.Doc();
    Y.applyUpdate(replica, sent[0]?.payload ?? new Uint8Array());
    expect(replica.getText('content').toJSON()).toBe('ab');
  });

  it('does not echo updates that came from the network', () => {
    const { sent, scheduler, registry } = setup();
    registry.register('file', new Y.Doc());
    sent.length = 0;
    registry.handleMessage({
      type: 'doc-update',
      docId: 'file',
      from: 'bob',
      directed: false,
      payload: Y.encodeStateAsUpdate(docWith('remote')),
    });
    scheduler.runAll();

    expect(sent).toEqual([]);
  });

  it('reports who sent each update it applied', () => {
    const { registry } = setup();
    registry.register('file', new Y.Doc());
    const applied: { docId: string; from: string; size: number }[] = [];
    registry.onApplied.on((event) =>
      applied.push({ docId: event.docId, from: event.from, size: event.update.length }),
    );
    const update = Y.encodeStateAsUpdate(docWith('remote'));
    registry.handleMessage({
      type: 'doc-update',
      docId: 'file',
      from: 'bob',
      directed: false,
      payload: update,
    });
    expect(applied).toEqual([{ docId: 'file', from: 'bob', size: update.length }]);
  });

  it('answers a broadcast state vector and asks the sender for its state in return', () => {
    const { sent, registry } = setup();
    const doc = docWith('mine');
    registry.register('file', doc);
    sent.length = 0;
    registry.handleMessage({
      type: 'sync-step1',
      docId: 'file',
      from: 'carol',
      directed: false,
      payload: Y.encodeStateVector(new Y.Doc()),
    });

    expect(sent.map(({ type, to }) => ({ type, to }))).toEqual([
      { type: 'sync-step2', to: 'carol' },
      { type: 'sync-step1', to: 'carol' },
    ]);
    expect(sent[1]?.payload).toEqual(Y.encodeStateVector(doc));
  });

  it('ignores messages for documents it does not hold', () => {
    const { sent, registry } = setup();
    registry.handleMessage({
      type: 'sync-step1',
      docId: 'nope',
      from: 'bob',
      directed: false,
      payload: new Uint8Array(),
    });

    expect(sent).toEqual([]);
    expect(registry.get('nope')).toBeUndefined();
  });

  it('counts malformed updates and state vectors without throwing', () => {
    const { registry } = setup();
    registry.register('file', new Y.Doc());
    const applied: string[] = [];
    registry.onApplied.on((event) => applied.push(event.from));
    registry.handleMessage({
      type: 'doc-update',
      docId: 'file',
      from: 'bob',
      directed: false,
      payload: new Uint8Array([255, 255, 255]),
    });
    registry.handleMessage({
      type: 'sync-step2',
      docId: 'file',
      from: 'bob',
      directed: false,
      payload: new Uint8Array([255, 255, 255]),
    });
    registry.handleMessage({
      type: 'sync-step1',
      docId: 'file',
      from: 'bob',
      directed: false,
      payload: new Uint8Array([255, 255, 255]),
    });

    expect(registry.invalidMessages).toBe(3);
    expect(applied).toEqual([]);
    expect(registry.isSynced('file')).toBe(false);
  });

  it('flushes pending edits when a document is unregistered, then stops listening', () => {
    const { sent, scheduler, registry } = setup();
    const doc = new Y.Doc();
    registry.register('file', doc);
    sent.length = 0;
    doc.transact(() => {
      doc.getText('content').insert(0, 'x');
    }, LOCAL_ORIGIN);
    registry.unregister('file');
    doc.transact(() => {
      doc.getText('content').insert(0, 'y');
    }, LOCAL_ORIGIN);
    scheduler.runAll();

    expect(sent.map((message) => message.type)).toEqual(['doc-update']);
    registry.unregister('file');
  });

  it('stops sending after disposal', () => {
    const { sent, scheduler, registry } = setup();
    const doc = new Y.Doc();
    registry.register('file', doc);
    sent.length = 0;
    doc.transact(() => {
      doc.getText('content').insert(0, 'x');
    }, LOCAL_ORIGIN);
    registry.dispose();
    scheduler.runAll();
    doc.transact(() => {
      doc.getText('content').insert(0, 'y');
    }, REMOTE_ORIGIN);

    expect(sent).toEqual([]);
  });
});
