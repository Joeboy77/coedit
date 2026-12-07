import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { LOCAL_ORIGIN, REMOTE_ORIGIN } from '../src/origins.js';
import { UNDO_CAPTURE_MS, UserUndo } from '../src/undo/userUndo.js';

interface Typist {
  readonly doc: Y.Doc;
  readonly text: Y.Text;
  readonly undo: UserUndo;
}

function connected(count: number, captureTimeout = 0): Typist[] {
  const typists = Array.from({ length: count }, () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    return { doc, text, undo: new UserUndo(text, captureTimeout) };
  });
  for (const from of typists) {
    from.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE_ORIGIN) {
        return;
      }
      for (const to of typists) {
        if (to !== from) {
          Y.applyUpdate(to.doc, update, REMOTE_ORIGIN);
        }
      }
    });
  }
  return typists;
}

function type(typist: Typist, index: number, content: string): void {
  typist.doc.transact(() => {
    typist.text.insert(index, content);
  }, LOCAL_ORIGIN);
}

function erase(typist: Typist, index: number, length: number): void {
  typist.doc.transact(() => {
    typist.text.delete(index, length);
  }, LOCAL_ORIGIN);
}

describe('UserUndo', () => {
  it('undoes and redoes only the presser’s own typing', () => {
    const [ama, kofi] = connected(2) as [Typist, Typist];
    type(ama, 0, 'hello ');
    type(kofi, 6, 'world');
    type(ama, 11, '!');
    expect(kofi.text.toJSON()).toBe('hello world!');

    expect(ama.undo.undo()).toBe(true);
    expect(kofi.text.toJSON()).toBe('hello world');
    expect(ama.undo.undo()).toBe(true);
    expect(kofi.text.toJSON()).toBe('world');
    expect(ama.undo.canUndo).toBe(false);
    expect(ama.undo.undo()).toBe(false);

    expect(kofi.undo.undo()).toBe(true);
    expect(ama.text.toJSON()).toBe('');
    expect(kofi.undo.redo()).toBe(true);
    expect(ama.undo.redo()).toBe(true);
    expect(ama.text.toJSON()).toBe('hello world');
    expect(ama.undo.canRedo).toBe(true);
    expect(ama.undo.redo()).toBe(true);
    expect(kofi.text.toJSON()).toBe('hello world!');
    expect(ama.undo.redo()).toBe(false);
  });

  it('puts back text the presser deleted, even inside someone else’s words', () => {
    const [ama, kofi] = connected(2) as [Typist, Typist];
    type(kofi, 0, 'const answer = 42;');
    erase(ama, 6, 6);
    type(kofi, 0, '// note\n');
    expect(ama.text.toJSON()).toBe('// note\nconst  = 42;');
    ama.undo.undo();
    expect(kofi.text.toJSON()).toBe('// note\nconst answer = 42;');
    expect(kofi.undo.canUndo).toBe(true);
  });

  it('groups typing within the capture window into one step', () => {
    const [ama] = connected(1, UNDO_CAPTURE_MS) as [Typist];
    type(ama, 0, 'a');
    type(ama, 1, 'b');
    ama.undo.stopCapturing();
    type(ama, 2, 'c');
    ama.undo.undo();
    expect(ama.text.toJSON()).toBe('ab');
    ama.undo.undo();
    expect(ama.text.toJSON()).toBe('');
  });

  it('marks its own changes so they are applied like remote edits', () => {
    const [ama] = connected(1) as [Typist];
    const origins: unknown[] = [];
    ama.doc.on('afterTransaction', (transaction: Y.Transaction) => {
      origins.push(transaction.origin);
    });
    type(ama, 0, 'x');
    ama.undo.undo();
    expect(ama.undo.isOwnChange(origins[0])).toBe(false);
    expect(ama.undo.isOwnChange(origins[1])).toBe(true);
    ama.undo.dispose();
  });

  it('removes exactly one person’s inserts when they undo everything', () => {
    const operation = fc.record({
      who: fc.integer({ min: 0, max: 1 }),
      at: fc.nat(),
      length: fc.integer({ min: 1, max: 3 }),
      undo: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(operation, { maxLength: 40 }), (operations) => {
        const typists = connected(2) as [Typist, Typist];
        for (const { who, at, length, undo } of operations) {
          const first = who === 0;
          const typist = typists[first ? 0 : 1];
          if (undo) {
            typist.undo.undo();
          } else {
            type(typist, at % (typist.text.length + 1), (first ? 'a' : 'b').repeat(length));
          }
        }
        const before = typists[1].text.toJSON();
        while (typists[0].undo.undo()) {
          continue;
        }
        expect(typists[1].text.toJSON()).toBe(before.replace(/a/g, ''));
        expect(typists[0].text.toJSON()).toBe(typists[1].text.toJSON());
      }),
    );
  });
});
