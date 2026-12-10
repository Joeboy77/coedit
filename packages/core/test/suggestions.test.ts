import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyHunks,
  applySuggestionSet,
  canRejectSuggestion,
  canReviewSuggestions,
  decodeFilePayload,
  deltaEdits,
  draftToLive,
  editHunks,
  encodeFilePayload,
  FileDraft,
  liveToDraft,
  LOCAL_ORIGIN,
  MAX_SUGGESTIONS,
  readSuggesters,
  readSuggestions,
  ROOM_MAPS,
  toAbsoluteIndex,
  writeSuggester,
  writeSuggestions,
  type DraftSuggestion,
  type Hunk,
  type Suggestion,
  type SuggestionActor,
} from '../src/index.js';

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

function counter(prefix = 's'): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}${String(next)}`;
  };
}

function sample(next: () => number, length: number): string {
  const alphabet = 'ab\ncd';
  let text = '';
  for (let index = 0; index < length; index += 1) {
    text += alphabet.charAt(Math.floor(next() * alphabet.length));
  }
  return text;
}

describe('draft hunks', () => {
  it('turns typing into one suggestion that keeps its id', () => {
    const newId = counter();
    let hunks: Hunk[] = [];
    hunks = editHunks('hello world', hunks, { offset: 5, deleteLength: 0, insertText: ',' }, newId);
    hunks = editHunks('hello world', hunks, { offset: 6, deleteLength: 0, insertText: '!' }, newId);
    expect(hunks).toEqual([{ id: 's1', from: 5, to: 5, insert: ',!' }]);
    expect(applyHunks('hello world', hunks)).toBe('hello,! world');
  });

  it('keeps separate edits as separate suggestions', () => {
    const newId = counter();
    let hunks: Hunk[] = [];
    hunks = editHunks(
      'one two three',
      hunks,
      { offset: 0, deleteLength: 3, insertText: '1' },
      newId,
    );
    hunks = editHunks(
      'one two three',
      hunks,
      { offset: 6, deleteLength: 5, insertText: '3' },
      newId,
    );
    expect(hunks.map((hunk) => [hunk.from, hunk.to, hunk.insert])).toEqual([
      [0, 3, '1'],
      [8, 13, '3'],
    ]);
  });

  it('drops a suggestion that is typed back to the original', () => {
    const newId = counter();
    let hunks = editHunks('abc', [], { offset: 1, deleteLength: 1, insertText: 'X' }, newId);
    hunks = editHunks('abc', hunks, { offset: 1, deleteLength: 1, insertText: 'b' }, newId);
    expect(hunks).toEqual([]);
  });

  it('merges edits that join two suggestions', () => {
    const newId = counter();
    let hunks = editHunks('abcdef', [], { offset: 1, deleteLength: 0, insertText: 'X' }, newId);
    hunks = editHunks('abcdef', hunks, { offset: 5, deleteLength: 0, insertText: 'Y' }, newId);
    hunks = editHunks('abcdef', hunks, { offset: 1, deleteLength: 5, insertText: '' }, newId);
    expect(hunks).toHaveLength(1);
    expect(applyHunks('abcdef', hunks)).toBe('aef');
  });

  it('always shows the shared text with the suggestions applied', () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed);
      const newId = counter();
      const live = sample(next, Math.floor(next() * 30));
      let draft = live;
      let hunks: Hunk[] = [];
      for (let step = 0; step < 25; step += 1) {
        const offset = Math.floor(next() * (draft.length + 1));
        const deleteLength = Math.floor(next() * Math.min(4, draft.length - offset + 1));
        const insertText = next() < 0.4 ? '' : sample(next, 1 + Math.floor(next() * 3));
        hunks = editHunks(live, hunks, { offset, deleteLength, insertText }, newId);
        draft = draft.slice(0, offset) + insertText + draft.slice(offset + deleteLength);
        expect(applyHunks(live, hunks)).toBe(draft);
        for (const [index, hunk] of hunks.entries()) {
          expect(hunk.from === hunk.to && hunk.insert === '').toBe(false);
          expect(live.slice(hunk.from, hunk.to)).not.toBe(hunk.insert);
          const following = hunks[index + 1];
          if (following !== undefined) {
            expect(hunk.to).toBeLessThanOrEqual(following.from);
          }
        }
      }
    }
  });

  it('reads edits from a text delta in the old coordinates', () => {
    expect(deltaEdits([{ retain: 2 }, { delete: 3 }, { insert: 'xy' }, { retain: 1 }])).toEqual([
      { offset: 2, deleteLength: 3, insertText: 'xy' },
    ]);
    expect(deltaEdits([{ insert: 'a' }, { retain: 4 }, { delete: 1 }])).toEqual([
      { offset: 0, deleteLength: 0, insertText: 'a' },
      { offset: 4, deleteLength: 1, insertText: '' },
    ]);
  });

  it('maps offsets between the draft and the shared text', () => {
    const hunks: Hunk[] = [{ id: 'a', from: 2, to: 4, insert: 'XYZ' }];
    expect(draftToLive('abcdef', hunks, 1)).toBe(1);
    expect(draftToLive('abcdef', hunks, 6)).toBe(5);
    expect(liveToDraft('abcdef', hunks, 5)).toBe(6);
    expect(liveToDraft('abcdef', hunks, 1)).toBe(1);
  });
});

function liveDoc(content: string): Y.Text {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  text.insert(0, content);
  return text;
}

function type(text: Y.Text, offset: number, deleteLength: number, insert: string): void {
  text.doc?.transact(() => {
    if (deleteLength > 0) {
      text.delete(offset, deleteLength);
    }
    if (insert.length > 0) {
      text.insert(offset, insert);
    }
  }, LOCAL_ORIGIN);
}

describe('file drafts', () => {
  it('keeps the suggester typing out of the shared text', () => {
    const live = liveDoc('const a = 1;\n');
    const draft = new FileDraft('file', live, counter());
    type(draft.draft, 10, 1, '2');
    expect(live.toJSON()).toBe('const a = 1;\n');
    expect(draft.draft.toJSON()).toBe('const a = 2;\n');
    expect(draft.list()).toMatchObject([{ insert: '2', original: '1' }]);
    draft.dispose();
  });

  it('shows other people edits around the suggestion', () => {
    const live = liveDoc('alpha\nbeta\n');
    const draft = new FileDraft('file', live, counter());
    type(draft.draft, 6, 4, 'BETA');
    live.insert(0, '// top\n');
    live.insert(live.length, 'gamma\n');
    expect(draft.draft.toJSON()).toBe('// top\nalpha\nBETA\ngamma\n');
    expect(draft.resolved()[0]).toMatchObject({ insert: 'BETA', original: 'beta', stale: false });
    draft.dispose();
  });

  it('marks a suggestion stale when someone changes the text it replaces', () => {
    const live = liveDoc('one two three');
    const draft = new FileDraft('file', live, counter());
    type(draft.draft, 4, 3, 'TWO');
    live.delete(5, 1);
    expect(draft.resolved()[0]?.stale).toBe(true);
    draft.dispose();
  });

  it('returns to the shared text when suggestions are accepted or removed', () => {
    const live = liveDoc('let x = 1;');
    const draft = new FileDraft('file', live, counter());
    type(draft.draft, 8, 1, '42');
    const [suggestion] = draft.resolved();
    if (suggestion === undefined) {
      throw new Error('missing suggestion');
    }
    draft.remove(new Set([suggestion.id]));
    expect(draft.draft.toJSON()).toBe('let x = 1;');
    type(draft.draft, 8, 1, '7');
    const [second] = draft.resolved();
    if (second === undefined) {
      throw new Error('missing suggestion');
    }
    draft.remove(new Set([second.id]));
    live.delete(second.from, second.to - second.from);
    live.insert(second.from, second.insert);
    expect(draft.draft.toJSON()).toBe('let x = 7;');
    expect(draft.list()).toEqual([]);
    draft.dispose();
  });

  it('anchors suggestions so they follow their code', () => {
    const live = liveDoc('abc');
    const draft = new FileDraft('file', live, counter());
    type(draft.draft, 1, 1, 'B');
    live.insert(0, 'zz');
    const [stored] = draft.list();
    if (stored === undefined) {
      throw new Error('missing suggestion');
    }
    expect(toAbsoluteIndex(live, stored.start)).toBe(3);
    expect(toAbsoluteIndex(live, stored.end)).toBe(4);
    draft.dispose();
  });
});

const suggester: SuggestionActor = {
  userId: 'ama',
  name: 'Ama',
  role: 'viewer',
  suggesting: true,
};
const editor: SuggestionActor = { userId: 'kofi', name: 'Kofi', role: 'editor', suggesting: false };
const viewer: SuggestionActor = { userId: 'yaw', name: 'Yaw', role: 'viewer', suggesting: false };

function position(index: number) {
  return { item: { client: 1, clock: index }, assoc: 0 };
}

function draftSuggestion(id: string, insert = 'x'): DraftSuggestion {
  return { id, start: position(1), end: position(2), insert, original: 'o' };
}

describe('suggestion room', () => {
  it('replaces a suggester own suggestions in a file', () => {
    const first = applySuggestionSet(
      new Map(),
      { kind: 'set', fileId: 'f1', suggestions: [draftSuggestion('a'), draftSuggestion('b')] },
      suggester,
      new Set(),
      10,
    );
    expect(first.outcome).toEqual({ ok: true, ids: ['a', 'b'] });
    const second = applySuggestionSet(
      first.suggestions,
      { kind: 'set', fileId: 'f1', suggestions: [draftSuggestion('b', 'y')] },
      suggester,
      new Set(),
      20,
    );
    expect([...second.suggestions.keys()]).toEqual(['b']);
    expect(second.suggestions.get('b')).toMatchObject({
      insert: 'y',
      createdAt: 10,
      updatedAt: 20,
    });
  });

  it('refuses people who are not suggesting and ids owned by someone else', () => {
    const set = { kind: 'set' as const, fileId: 'f1', suggestions: [draftSuggestion('a')] };
    expect(applySuggestionSet(new Map(), set, editor, new Set(), 1).outcome).toEqual({
      ok: false,
      error: 'forbidden',
    });
    const owned = applySuggestionSet(new Map(), set, suggester, new Set(), 1).suggestions;
    const other = { ...suggester, userId: 'esi', name: 'Esi' };
    expect(applySuggestionSet(owned, set, other, new Set(), 2).outcome).toEqual({
      ok: false,
      error: 'forbidden',
    });
  });

  it('never brings back a closed suggestion', () => {
    const result = applySuggestionSet(
      new Map(),
      { kind: 'set', fileId: 'f1', suggestions: [draftSuggestion('a'), draftSuggestion('b')] },
      suggester,
      new Set(['a']),
      1,
    );
    expect([...result.suggestions.keys()]).toEqual(['b']);
  });

  it('limits how many suggestions a room holds', () => {
    const full = new Map<string, Suggestion>();
    for (let index = 0; index < MAX_SUGGESTIONS; index += 1) {
      full.set(`x${String(index)}`, {
        authorId: 'esi',
        name: 'Esi',
        fileId: 'f2',
        start: position(1),
        end: position(1),
        insert: 'x',
        original: '',
        createdAt: 1,
        updatedAt: 1,
      });
    }
    const result = applySuggestionSet(
      full,
      { kind: 'set', fileId: 'f1', suggestions: [draftSuggestion('a')] },
      suggester,
      new Set(),
      1,
    );
    expect(result.outcome).toEqual({ ok: false, error: 'too_many' });
  });

  it('lets the host and editors review and authors withdraw', () => {
    const suggestion = applySuggestionSet(
      new Map(),
      { kind: 'set', fileId: 'f1', suggestions: [draftSuggestion('a')] },
      suggester,
      new Set(),
      1,
    ).suggestions.get('a');
    if (suggestion === undefined) {
      throw new Error('missing suggestion');
    }
    expect(canReviewSuggestions({ role: 'host', suggesting: false })).toBe(true);
    expect(canReviewSuggestions(editor)).toBe(true);
    expect(canReviewSuggestions(suggester)).toBe(false);
    expect(canRejectSuggestion(suggester, suggestion)).toBe(true);
    expect(canRejectSuggestion(viewer, suggestion)).toBe(false);
  });

  it('round-trips suggestions and suggesters through the room document', () => {
    const roomDoc = new Y.Doc();
    const { suggestions } = applySuggestionSet(
      new Map(),
      { kind: 'set', fileId: 'f1', suggestions: [draftSuggestion('a')] },
      suggester,
      new Set(),
      1,
    );
    writeSuggestions(roomDoc, suggestions);
    roomDoc.getMap(ROOM_MAPS.suggestions).set('bad', { nope: true });
    expect([...readSuggestions(roomDoc).keys()]).toEqual(['a']);
    writeSuggester(roomDoc, 'ama', { byRoom: true });
    writeSuggester(roomDoc, 'kofi', { byRoom: false });
    writeSuggester(roomDoc, 'kofi', null);
    expect([...readSuggesters(roomDoc)]).toEqual([['ama', { byRoom: true }]]);
  });

  it('validates suggestion messages', () => {
    const bytes = encodeFilePayload('suggest-op', {
      requestId: 'r1',
      operation: { kind: 'accept', ids: ['a'] },
    });
    expect(decodeFilePayload('suggest-op', bytes)).toEqual({
      requestId: 'r1',
      operation: { kind: 'accept', ids: ['a'] },
    });
    expect(
      decodeFilePayload(
        'suggest-op',
        new TextEncoder().encode(
          JSON.stringify({ requestId: 'r1', operation: { kind: 'accept', ids: [] } }),
        ),
      ),
    ).toBeNull();
  });
});
