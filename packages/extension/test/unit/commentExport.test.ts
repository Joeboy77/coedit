import type { CommentThread } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  commentsMarkdown,
  escapeInline,
  lineLabel,
  openThreads,
  type ExportedThread,
} from '../../src/comments/commentExport.js';
import { toRelativePosition } from '../../src/presence/positions.js';

function textOf(content: string): Y.Text {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  text.insert(0, content);
  return text;
}

const comment = (name: string, body: string, createdAt = 0) => ({
  id: `c${name}`,
  userId: `u${name}`,
  name,
  body,
  createdAt,
});

describe('comment export', () => {
  it('list open threads with their lines, sorted by file and line', async () => {
    const app = textOf('one\ntwo\nthree\nfour\n');
    const other = textOf('x\n');
    const thread = (
      fileId: string,
      text: Y.Text,
      start: number,
      end: number,
      resolved = false,
    ): CommentThread => ({
      fileId,
      start: toRelativePosition(text, start),
      end: toRelativePosition(text, end),
      resolved,
      comments: [comment('Ama', 'Looks off')],
    });
    const threads = new Map<string, CommentThread>([
      ['t1', thread('fapp', app, 8, 17)],
      ['t2', thread('fapp', app, 4, 5)],
      ['t3', thread('fapp', app, 0, 1, true)],
      ['t4', thread('fother', other, 0, 0)],
      ['t5', thread('fgone', other, 0, 0)],
      ['t6', thread('fbinary', other, 0, 0)],
    ]);
    const exported = await openThreads(threads, (fileId) =>
      Promise.resolve(
        fileId === 'fapp'
          ? { path: 'src/app.ts', text: app }
          : fileId === 'fother'
            ? { path: 'README.md', text: other }
            : fileId === 'fbinary'
              ? { path: 'a.bin', text: null }
              : null,
      ),
    );
    expect(
      exported.map((entry) => [entry.threadId, entry.path, entry.startLine, entry.endLine]),
    ).toEqual([
      ['t6', 'a.bin', null, null],
      ['t4', 'README.md', 1, 1],
      ['t2', 'src/app.ts', 2, 2],
      ['t1', 'src/app.ts', 3, 4],
    ]);
  });

  it('describe lines', () => {
    const base = { threadId: 't', path: 'a', comments: [] };
    expect(lineLabel({ ...base, startLine: null, endLine: null })).toBe('line unknown');
    expect(lineLabel({ ...base, startLine: 3, endLine: 3 })).toBe('line 3');
    expect(lineLabel({ ...base, startLine: 3, endLine: null })).toBe('line 3');
    expect(lineLabel({ ...base, startLine: 3, endLine: 5 })).toBe('lines 3–5');
  });

  it('write Markdown with quoted bodies and escaped names', () => {
    const first: ExportedThread = {
      threadId: 't1',
      path: 'src/a`b.ts',
      startLine: 2,
      endLine: 2,
      comments: [comment('*Ama*', 'First line\n\nSecond line', 5), comment('Kofi', 'Agreed', 6)],
    };
    const threads = [first];
    const markdown = commentsMarkdown('Review', threads, (at) => `t${String(at)}`);
    expect(markdown).toBe(
      [
        '# Review',
        '',
        '1 open thread.',
        '',
        '## ``src/a`b.ts``, line 2',
        '',
        '**\\*Ama\\***, t5',
        '',
        '> First line\n>\n> Second line',
        '',
        '**Kofi**, t6',
        '',
        '> Agreed',
        '',
      ].join('\n'),
    );
    expect(commentsMarkdown('Review', [], String)).toContain('There are no open comment threads.');
    expect(
      commentsMarkdown(
        'R',
        [
          { ...first, comments: [] },
          { ...first, comments: [] },
        ],
        String,
      ),
    ).toContain('2 open threads.');
    expect(commentsMarkdown('R', [{ ...first, path: '`x`' }], String)).toContain('`` `x` ``');
    expect(escapeInline('a_b [c]')).toBe('a\\_b \\[c\\]');
  });
});
