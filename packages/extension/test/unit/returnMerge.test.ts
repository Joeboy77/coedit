import type { StoredState } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  decodeLeaveState,
  encodeLeaveState,
  mergeOnReturn,
  summarizeReturn,
  type LeftFile,
} from '../../src/host/returnMerge.js';

function sharedDoc(content: string): Y.Doc {
  const doc = new Y.Doc({ guid: 'file' });
  doc.getText('content').insert(0, content);
  return doc;
}

function fork(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc({ guid: 'file' });
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

function stored(...docs: Y.Doc[]): StoredState {
  return {
    available: true,
    updates: docs.map((doc) => Y.encodeStateAsUpdate(doc)),
    coversSeq: docs.length,
    unreadable: 0,
    loggedUpdates: docs.length,
    senders: ['guest'],
  };
}

function leftFrom(doc: Y.Doc, disk = doc.getText('content').toJSON()): LeftFile {
  return { fileId: 'file', path: 'src/a.ts', state: Y.encodeStateAsUpdate(doc), disk };
}

describe('mergeOnReturn', () => {
  it('takes the guest edits when the disk did not change', () => {
    const host = sharedDoc('const a = 1;\n');
    const left = leftFrom(host);
    const guest = fork(host);
    guest.getText('content').insert(13, 'const b = 2;\n');
    const result = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left,
      stored: stored(guest),
      disk: 'const a = 1;\n',
    });
    expect(result.merged).toBe('const a = 1;\nconst b = 2;\n');
    expect(result.change).toBe('guests');
  });

  it('merges guest edits with host disk edits without duplicating text', () => {
    const host = sharedDoc('alpha\nbeta\ngamma\n');
    const left = leftFrom(host);
    const guest = fork(host);
    guest.getText('content').insert(0, '// guest\n');
    const result = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left,
      stored: stored(host, guest),
      disk: 'alpha\nbeta\ngamma\n// host\n',
    });
    expect(result.merged).toBe('// guest\nalpha\nbeta\ngamma\n// host\n');
    expect(result.change).toBe('both');
    expect(result.disk).toBe('alpha\nbeta\ngamma\n// host\n');
  });

  it('keeps a host-only change and reports it as such', () => {
    const host = sharedDoc('one\n');
    const result = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left: leftFrom(host),
      stored: stored(host),
      disk: 'one\ntwo\n',
    });
    expect(result.merged).toBe('one\ntwo\n');
    expect(result.change).toBe('host');
  });

  it('reports nothing when neither side changed', () => {
    const host = sharedDoc('same\n');
    const result = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left: leftFrom(host),
      stored: stored(host),
      disk: 'same\n',
    });
    expect(result.change).toBe('unchanged');
    expect(result.merged).toBe('same\n');
  });

  it('rebases host disk edits onto text the host had not saved when leaving', () => {
    const host = sharedDoc('start\nend\n');
    host.getText('content').insert(6, 'typed\n');
    const left = leftFrom(host, 'start\nend\n');
    const guest = fork(host);
    guest.getText('content').insert(0, 'guest\n');
    const result = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left,
      stored: stored(guest),
      disk: 'start\nend\nlater\n',
    });
    expect(result.merged).toBe('guest\nstart\ntyped\nend\nlater\n');
    expect(result.change).toBe('both');
  });

  it('uses the stored text when no leave state was kept', () => {
    const guest = sharedDoc('from guests\n');
    const changed = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left: null,
      stored: stored(guest),
      disk: 'old\n',
    });
    expect(changed.merged).toBe('from guests\n');
    expect(changed.change).toBe('guests');
    const same = mergeOnReturn({
      fileId: 'file',
      path: 'src/a.ts',
      left: null,
      stored: stored(guest),
      disk: 'from guests\n',
    });
    expect(same.change).toBe('unchanged');
  });
});

describe('summarizeReturn', () => {
  it('counts files the guests changed', () => {
    const host = sharedDoc('x');
    const guest = fork(host);
    guest.getText('content').insert(1, 'y');
    const base = { fileId: 'file', path: 'a', left: leftFrom(host), disk: 'x' };
    const files = [
      mergeOnReturn({ ...base, stored: stored(guest) }),
      mergeOnReturn({ ...base, stored: stored(guest), disk: 'xz' }),
      mergeOnReturn({ ...base, stored: stored(host), disk: 'xz' }),
      mergeOnReturn({ ...base, stored: stored(host) }),
    ];
    expect(files.map((file) => file.change)).toEqual(['guests', 'both', 'host', 'unchanged']);
    expect(summarizeReturn(files, 7)).toEqual({
      changedFiles: 2,
      guestFiles: 1,
      bothFiles: 1,
      changes: 7,
    });
  });
});

describe('leave state', () => {
  it('round-trips the files a host left with', () => {
    const doc = sharedDoc('content');
    const bytes = encodeLeaveState('room', [leftFrom(doc)], 5);
    const files = decodeLeaveState('room', bytes);
    expect([...files.keys()]).toEqual(['file']);
    const restored = new Y.Doc();
    const file = files.get('file');
    expect(file?.disk).toBe('content');
    Y.applyUpdate(restored, file?.state ?? new Uint8Array());
    expect(restored.getText('content').toJSON()).toBe('content');
  });

  it('ignores state for another room or that cannot be read', () => {
    const bytes = encodeLeaveState('room', [leftFrom(sharedDoc('x'))], 5);
    expect(decodeLeaveState('other', bytes).size).toBe(0);
    expect(decodeLeaveState('room', new TextEncoder().encode('{not json')).size).toBe(0);
    expect(decodeLeaveState('room', new TextEncoder().encode('{"version":2}')).size).toBe(0);
    const badState = new TextEncoder().encode(
      JSON.stringify({
        version: 1,
        roomId: 'room',
        savedAt: 1,
        files: [{ fileId: 'f', path: 'p', state: '!!', disk: '' }],
      }),
    );
    expect(decodeLeaveState('room', badState).size).toBe(0);
  });
});
