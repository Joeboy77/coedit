import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  readManifest,
  readRoomMeta,
  ROOM_MAPS,
  writeManifestEntry,
  writeRoomMeta,
  type ManifestEntry,
} from '../src/roomDocument.js';

const entry: ManifestEntry = {
  path: 'src/app.ts',
  kind: 'text',
  size: 120,
  readOnly: false,
  protected: false,
};

describe('room document', () => {
  it('round-trips room metadata', () => {
    const doc = new Y.Doc();
    const meta = {
      protocolVersion: 1,
      hostUserId: 'alice',
      createdAt: 1_700_000_000_000,
      keepAlive: false,
      scopeKind: 'file' as const,
    };
    writeRoomMeta(doc, meta);

    expect(readRoomMeta(doc)).toEqual(meta);
  });

  it('reports missing or invalid metadata as null', () => {
    const doc = new Y.Doc();
    expect(readRoomMeta(doc)).toBeNull();
    doc.getMap(ROOM_MAPS.meta).set('scopeKind', 'everything');
    expect(readRoomMeta(doc)).toBeNull();
  });

  it('round-trips manifest entries', () => {
    const doc = new Y.Doc();
    writeManifestEntry(doc, 'f1', entry);

    expect(readManifest(doc)).toEqual(new Map([['f1', entry]]));
  });

  it.each(['../secret', 'a/../b', '/etc/passwd', 'a//b', './a', ''])(
    'refuses to write the path %j',
    (path) => {
      expect(() => {
        writeManifestEntry(new Y.Doc(), 'f1', { ...entry, path });
      }).toThrow();
    },
  );

  it('skips manifest entries that fail validation', () => {
    const doc = new Y.Doc();
    writeManifestEntry(doc, 'good', entry);
    doc.getMap(ROOM_MAPS.manifest).set('bad', { ...entry, path: '../x' });
    doc.getMap(ROOM_MAPS.manifest).set('worse', 42);

    expect([...readManifest(doc).keys()]).toEqual(['good']);
  });
});
