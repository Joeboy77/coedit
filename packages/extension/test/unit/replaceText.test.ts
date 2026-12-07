import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { replaceText } from '../../src/binding/replaceText.js';

const origin = Symbol('test');

describe('replaceText', () => {
  it('returns false and leaves the text alone when nothing changed', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'same');
    let updates = 0;
    doc.on('update', () => {
      updates += 1;
    });
    expect(replaceText(text, 'same', origin)).toBe(false);
    expect(updates).toBe(0);
  });

  it('applies the change in one transaction with the given origin', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'hello world');
    const origins: unknown[] = [];
    doc.on('afterTransaction', (transaction: Y.Transaction) => {
      origins.push(transaction.origin);
    });
    expect(replaceText(text, 'help the world!', origin)).toBe(true);
    expect(text.toJSON()).toBe('help the world!');
    expect(origins).toEqual([origin]);
  });

  it('converges on any target text', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), fc.string({ maxLength: 40 }), (start, next) => {
        const doc = new Y.Doc();
        const text = doc.getText('content');
        text.insert(0, start);
        replaceText(text, next, origin);
        expect(text.toJSON()).toBe(next);
      }),
    );
  });

  it('keeps concurrent remote edits outside the changed range', () => {
    const local = new Y.Doc();
    const remote = new Y.Doc();
    local.getText('content').insert(0, 'alpha beta gamma');
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    replaceText(local.getText('content'), 'alpha BETA gamma', origin);
    remote.getText('content').insert(16, '!');
    Y.applyUpdate(local, Y.encodeStateAsUpdate(remote));
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
    expect(local.getText('content').toJSON()).toBe('alpha BETA gamma!');
    expect(remote.getText('content').toJSON()).toBe('alpha BETA gamma!');
  });
});
