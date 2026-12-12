import {
  AcceptedSuggestion,
  Emitter,
  LOCAL_ORIGIN,
  NO_OUTPUTS,
  cellSource,
  REMOTE_ORIGIN,
  ROOM_MAPS,
  writeManifestEntry,
  writeNotebook,
  writeOutputs,
  type AppliedUpdate,
  type ManifestEntry,
} from '@coedit/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { countLines } from '../../src/summary/lineCount.js';
import { SessionTracker } from '../../src/summary/sessionTracker.js';
import {
  durationText,
  isEmptySummary,
  listNames,
  maskSummary,
  summaryMarkdown,
  type SessionSummary,
} from '../../src/summary/summaryText.js';

const NAMES: Readonly<Record<string, string>> = {
  host: 'Hana',
  ama: 'Ama',
  kofi: 'Kofi',
  ai: 'Claude (AI)',
};

function setup(files: Readonly<Record<string, Partial<ManifestEntry>>> = {}) {
  const roomDoc = new Y.Doc();
  const applied = new Emitter<AppliedUpdate>();
  const write = (fileId: string, entry: Partial<ManifestEntry>): void => {
    writeManifestEntry(roomDoc, fileId, {
      path: fileId,
      kind: 'text',
      size: 0,
      readOnly: false,
      protected: false,
      ...entry,
    });
  };
  for (const [fileId, entry] of Object.entries(files)) {
    write(fileId, entry);
  }
  const tracker = new SessionTracker({
    roomDoc,
    hostUserId: 'host',
    applied,
    nameOf: (userId) => NAMES[userId] ?? null,
  });
  tracker.start();
  const open = (fileId: string, content: string): Y.Text => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, content);
    tracker.addDoc(fileId, doc);
    return text;
  };
  const guestEdits = (fileId: string, text: Y.Text, from: string, insert: string): void => {
    text.doc?.transact(() => {
      text.insert(0, insert);
    }, REMOTE_ORIGIN);
    applied.emit({ docId: fileId, from, update: new Uint8Array() });
  };
  const remove = (fileId: string): void => {
    tracker.removeDoc(fileId);
    roomDoc.getMap(ROOM_MAPS.manifest).delete(fileId);
  };
  return { roomDoc, tracker, applied, write, open, guestEdits, remove };
}

describe('SessionTracker', () => {
  it('lists edited files with their line counts and everyone who edited them', () => {
    const { tracker, open, guestEdits } = setup({ 'a.ts': {}, 'b.ts': {}, 'c.ts': {} });
    const a = open('a.ts', 'one\ntwo\n');
    open('b.ts', 'same\n');
    guestEdits('a.ts', a, 'ama', 'zero\n');
    a.doc?.transact(() => {
      a.delete(a.length - 4, 4);
    }, LOCAL_ORIGIN);
    a.doc?.transact(() => {
      a.insert(0, 'top\n');
    }, new AcceptedSuggestion('kofi'));
    expect(tracker.summary()).toEqual([
      {
        path: 'a.ts',
        from: null,
        status: 'edited',
        lines: { added: 2, removed: 1 },
        people: ['Ama', 'Hana', 'Kofi'],
      },
    ]);
  });

  it('leaves out files whose changes were undone and people whose edits a lock put back', () => {
    const { tracker, open, guestEdits } = setup({ 'a.ts': {}, 'b.ts': {} });
    const a = open('a.ts', 'one\n');
    guestEdits('a.ts', a, 'ama', 'x');
    a.doc?.transact(() => {
      a.delete(0, 1);
    }, REMOTE_ORIGIN);
    const b = open('b.ts', 'one\n');
    guestEdits('b.ts', b, 'ama', 'x');
    b.doc?.transact(() => {
      b.delete(0, 1);
    }, LOCAL_ORIGIN);
    tracker.undone('b.ts', 'ama');
    guestEdits('b.ts', b, 'kofi', 'new\n');
    expect(tracker.summary().map((file) => [file.path, file.people])).toEqual([['b.ts', ['Kofi']]]);
  });

  it('tells created, renamed and deleted files apart and who did it', () => {
    const { tracker, write, open, guestEdits, remove } = setup({
      old: { path: 'old.ts' },
      gone: { path: 'gone.ts' },
      secret: { path: '.env', protected: true },
    });
    write('fresh', { path: 'fresh.ts' });
    tracker.performed('ama', { op: 'create', path: 'fresh.ts', kind: 'file' });
    const fresh = open('fresh', '');
    guestEdits('fresh', fresh, 'kofi', 'hello\n');
    write('old', { path: 'new.ts' });
    tracker.performed('ama', { op: 'rename', from: 'old.ts', to: 'new.ts' });
    open('gone', 'a\nb\n');
    remove('gone');
    tracker.performed('ai', { op: 'delete', path: 'gone.ts' });
    write('temporary', { path: 'temporary.ts' });
    remove('temporary');
    write('token', { path: 'token.pem', protected: true });
    write('folder', { path: 'folder', kind: 'dir' });
    write('logo', { path: 'logo.png', kind: 'binary' });
    expect(tracker.summary()).toEqual([
      {
        path: 'fresh.ts',
        from: null,
        status: 'created',
        lines: { added: 1, removed: 0 },
        people: ['Ama', 'Kofi'],
      },
      {
        path: 'gone.ts',
        from: null,
        status: 'deleted',
        lines: { added: 0, removed: 2 },
        people: ['Claude (AI)'],
      },
      { path: 'logo.png', from: null, status: 'created', lines: null, people: ['Hana'] },
      { path: 'new.ts', from: 'old.ts', status: 'renamed', lines: null, people: ['Ama'] },
    ]);
  });

  it('does not count files that were only added to or removed from the shared files', async () => {
    const { tracker, write, open, remove, guestEdits } = setup({ 'a.ts': {}, 'b.ts': {} });
    await tracker.withoutFollowing(() => {
      remove('a.ts');
      write('later.ts', {});
      return Promise.resolve();
    });
    expect(tracker.summary()).toEqual([]);
    const later = open('later.ts', 'one\n');
    guestEdits('later.ts', later, 'ama', 'two\n');
    expect(tracker.summary().map((file) => [file.path, file.status])).toEqual([
      ['later.ts', 'edited'],
    ]);
  });

  it('keeps counting a file that was closed and opened again', () => {
    const { tracker, open, guestEdits } = setup({ 'a.ts': {} });
    const first = open('a.ts', 'one\n');
    guestEdits('a.ts', first, 'ama', 'two\n');
    tracker.removeDoc('a.ts');
    expect(tracker.summary()[0]?.lines).toEqual({ added: 1, removed: 0 });
    const again = open('a.ts', 'two\none\n');
    guestEdits('a.ts', again, 'kofi', 'three\n');
    expect(tracker.summary()[0]).toMatchObject({
      lines: { added: 2, removed: 0 },
      people: ['Ama', 'Kofi'],
    });
  });

  it('treats a file replaced on disk as the same file', () => {
    const { tracker, write, open, remove } = setup({ old: { path: 'a.ts' } });
    open('old', 'one\n');
    remove('old');
    write('replaced', { path: 'a.ts' });
    open('replaced', 'one\ntwo\n');
    expect(tracker.summary()).toEqual([
      {
        path: 'a.ts',
        from: null,
        status: 'edited',
        lines: { added: 1, removed: 0 },
        people: ['Hana'],
      },
    ]);
  });

  it('includes what guests changed while the host was away', () => {
    const { tracker, open } = setup({ 'a.ts': {} });
    open('a.ts', 'one\ntwo\n');
    tracker.returned('a.ts', 'one\n', ['ama']);
    expect(tracker.summary()[0]).toMatchObject({
      lines: { added: 1, removed: 0 },
      people: ['Ama'],
    });
    tracker.dispose();
    expect(tracker.summary()).toEqual([]);
  });

  it('counts notebook sources but not their outputs', () => {
    const { tracker } = setup({ 'a.ipynb': { kind: 'notebook' } });
    const doc = new Y.Doc();
    writeNotebook(
      doc,
      {
        info: {},
        cells: [
          {
            id: 'cell',
            kind: 'code',
            language: 'python',
            source: 'print(1)',
            metadata: {},
            outputs: NO_OUTPUTS,
          },
        ],
      },
      () => 'cell',
    );
    tracker.addDoc('a.ipynb', doc);
    writeOutputs(doc, 'cell', { outputs: [], executionOrder: 1, success: true });
    expect(tracker.summary()).toEqual([]);
    doc.transact(() => {
      cellSource(doc, 'cell')?.insert(8, '\nprint(2)');
    }, new AcceptedSuggestion('ama'));
    expect(tracker.summary()[0]).toMatchObject({
      lines: { added: 1, removed: 0 },
      people: ['Ama'],
    });
  });
});

describe('countLines', () => {
  it('counts added and removed lines like a diff', () => {
    expect(countLines('', '')).toEqual({ added: 0, removed: 0 });
    expect(countLines('', 'a\nb\n')).toEqual({ added: 2, removed: 0 });
    expect(countLines('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual({ added: 2, removed: 1 });
    expect(countLines('a\r\nb\r\n', 'a\nb\n')).toEqual({ added: 0, removed: 0 });
    expect(countLines('a\nb', 'b\na')).toEqual({ added: 1, removed: 1 });
  });

  it('handles more different lines than fit below the surrogate range', () => {
    const many = Array.from({ length: 58_000 }, (_, index) => `line ${String(index)}`);
    expect(countLines('', many.join('\n'))).toEqual({ added: 58_000, removed: 0 });
    const more = Array.from({ length: 70_000 }, (_, index) => `line ${String(index)}`);
    expect(countLines('old', more.join('\n'))).toEqual({ added: 70_000, removed: 1 });
  });
});

describe('summaryMarkdown', () => {
  const summary: SessionSummary = {
    label: 'demo_app',
    startedAt: 0,
    endedAt: 65 * 60_000,
    people: ['Hana', 'Ama', 'Kofi'],
    files: [
      {
        path: 'src/app.ts',
        from: null,
        status: 'edited',
        lines: { added: 3, removed: 1 },
        people: ['Ama', 'Hana'],
      },
      { path: 'b.ts', from: 'a.ts', status: 'renamed', lines: null, people: ['Kofi'] },
    ],
    comments: [
      {
        threadId: 't',
        path: 'src/app.ts',
        startLine: 4,
        endLine: 4,
        comments: [
          { id: '1', userId: 'kofi', name: 'Kofi', body: 'Why *two*?\nReally', createdAt: 1 },
          { id: '2', userId: 'host', name: 'Hana', body: 'Because', createdAt: 2 },
        ],
      },
    ],
    accepted: [
      {
        path: 'src/app.ts',
        author: 'Kofi',
        acceptedBy: 'Hana',
        original: 'const a',
        insert: 'let a',
      },
      { path: 'b.ts', author: 'Ama', acceptedBy: 'Ama', original: '', insert: 'x`y' },
      { path: 'b.ts', author: 'Ama', acceptedBy: 'Hana', original: 'gone', insert: '\n' },
    ],
    asked: [{ name: 'Ama', text: 'Use key sk_live_1', path: 'src/app.ts' }],
  };

  it('reads as a pull request description', () => {
    expect(summaryMarkdown(summary, () => '12 December 2026')).toBe(
      [
        '# CoEdit session: demo\\_app',
        '',
        'Hana, Ama and Kofi worked together for 1 hour 5 minutes on 12 December 2026.',
        '',
        '## Files changed',
        '',
        '- `src/app.ts`, +3 −1 lines, by Ama and Hana',
        '- `a.ts` → `b.ts` (renamed), by Kofi',
        '',
        '## Open comments',
        '',
        '- `src/app.ts`, line 4: **Kofi**: Why \\*two\\*? Really (1 reply)',
        '',
        '## Accepted suggestions',
        '',
        '- `src/app.ts`: `const a` → `let a`, by Kofi, accepted by Hana',
        '- `b.ts`: added ``x`y``, by Ama',
        '- `b.ts`: removed `gone`, by Ama, accepted by Hana',
        '',
        '## AI requests',
        '',
        '- **Ama** about `src/app.ts`: Use key sk\\_live\\_1',
        '',
      ].join('\n'),
    );
  });

  it('masks secrets, leaves out empty sections and knows when nothing happened', () => {
    const masked = maskSummary(summary, (text) => text.replace('sk_live_1', '•••'));
    expect(masked.asked[0]?.text).toBe('Use key •••');
    const empty = { ...summary, files: [], comments: [], accepted: [], asked: [] };
    expect(isEmptySummary(summary)).toBe(false);
    expect(isEmptySummary(empty)).toBe(true);
    const text = summaryMarkdown(empty, () => 'today');
    expect(text).toContain('No shared files changed.');
    expect(text).not.toContain('## AI requests');
    expect(listNames([])).toBe('nobody');
    expect(listNames(['Hana'])).toBe('Hana');
    expect(durationText(10)).toBe('1 minute');
    expect(durationText(2 * 60 * 60_000)).toBe('2 hours');
  });
});
