import { SecretMasker, type AiMessage, type AiState } from '@coedit/core';
import { describe, expect, it } from 'vitest';
import {
  AI_INSTRUCTIONS,
  buildPrompt,
  commentQuestion,
  locateEdit,
  MAX_CONTEXT_CHARS,
  MAX_HISTORY_ENTRY,
  MAX_HISTORY_MESSAGES,
  mentionedPaths,
  parseReply,
  recentHistory,
  replyWithNotes,
} from '../../src/ai/aiPrompt.js';
import {
  aiBanner,
  aiErrorText,
  aiJoinedText,
  chatEntries,
  chatHtml,
  chatNote,
  inviteWarning,
} from '../../src/ai/aiText.js';
import { AI_ERRORS, MAX_AI_FILE_CONTENT } from '@coedit/core';

const SECRET = 'sk_live_prompt_secret_77';
const masker = new SecretMasker([{ name: 'API_KEY', value: SECRET }]);

const state: AiState = {
  aiId: 'ai1',
  name: 'GPT (AI)',
  model: 'GPT',
  direct: false,
  askers: 'editors',
  busy: false,
  presence: null,
  joinedAt: 0,
};

describe('ai prompt', () => {
  it('builds a prompt from shared files only, masking secrets everywhere', () => {
    const prompt = buildPrompt(
      {
        asker: 'Ama',
        request: `use ${SECRET} in app.ts`,
        paths: ['src/app.ts', 'src/util.ts'],
        files: [
          { path: 'src/app.ts', text: `const key = '${SECRET}';\nconst a = 1;\nconst b = 2;` },
        ],
        focus: { path: 'src/app.ts', lines: { start: 2, end: 2 } },
        thread: [`Kofi: the key is ${SECRET}`],
        history: [
          { name: 'Kofi', text: 'rename the helper' },
          { name: 'GPT (AI)', text: `done, and the key ${SECRET} stays` },
        ],
        direct: false,
      },
      (text) => masker.mask(text),
    );
    expect(prompt.startsWith(AI_INSTRUCTIONS)).toBe(true);
    expect(prompt).not.toContain(SECRET);
    expect(prompt).toContain('src/util.ts');
    expect(prompt).toContain('2: const a = 1;');
    expect(prompt).toContain('as suggestions');
    expect(prompt).toContain('Earlier comments in this thread');
    expect(prompt).toContain('Conversation so far, oldest first:\nKofi: rename the helper');
    expect(prompt).toContain('Request from Ama');
  });

  it('masks a secret that the conversation limit would cut in half', () => {
    const prompt = buildPrompt(
      {
        asker: 'Ama',
        request: 'go on',
        paths: [],
        files: [],
        focus: null,
        thread: [],
        history: [{ name: 'Kofi', text: `${'x'.repeat(MAX_HISTORY_ENTRY - 12)}${SECRET} more` }],
        direct: false,
      },
      (text) => masker.mask(text),
    );
    expect(prompt).not.toContain(SECRET.slice(0, 8));
  });

  it('keeps the context within budget and handles focus without lines', () => {
    const big = 'x'.repeat(MAX_CONTEXT_CHARS + 100);
    const prompt = buildPrompt(
      {
        asker: 'Ama',
        request: 'hi',
        paths: Array.from({ length: 400 }, (_, index) => `f${String(index)}.ts`),
        files: [
          { path: 'a.ts', text: big },
          { path: 'b.ts', text: 'more' },
        ],
        focus: { path: 'a.ts', lines: null },
        thread: [],
        history: [],
        direct: true,
      },
      (text) => text,
    );
    expect(prompt).toContain('[cut short]');
    expect(prompt).toContain('(first 300)');
    expect(prompt).toContain('applied to the shared files directly');
    expect(prompt).toContain('Ama is looking at a.ts.');
    expect(prompt.length).toBeLessThan(MAX_CONTEXT_CHARS * 2);
  });

  it('reads search and replace blocks and keeps the explanation', () => {
    const reply = [
      'I renamed the variable.',
      '',
      '```',
      'FILE: ./src/app.ts',
      '<<<<<<< SEARCH',
      'const a = 1;',
      '=======',
      'const alpha = 1;',
      '>>>>>>> REPLACE',
      '```',
      '',
      'FILE: `src/util.ts`',
      '<<<<<<< SEARCH',
      'old',
      '=======',
      '>>>>>>> REPLACE',
      'FILE: empty.ts',
      '<<<<<<< SEARCH',
      '=======',
      'new',
      '>>>>>>> REPLACE',
    ].join('\r\n');
    const parsed = parseReply(reply);
    expect(parsed.text).toBe('I renamed the variable.');
    expect(parsed.edits).toEqual([
      { path: 'src/app.ts', search: 'const a = 1;', replace: 'const alpha = 1;' },
      { path: 'src/util.ts', search: 'old', replace: '' },
    ]);
  });

  it('reads file creations, deletions and renames', () => {
    const reply = [
      'I split the helpers out.',
      '```ts',
      'CREATE FILE: ./src/helpers.ts',
      '<<<<<<< CONTENT',
      'export const one = 1;',
      '>>>>>>> END',
      '```',
      'CREATE FILE: src/empty.ts',
      '<<<<<<< CONTENT',
      '>>>>>>> END',
      'CREATE FILE: src/huge.ts',
      '<<<<<<< CONTENT',
      'x'.repeat(MAX_AI_FILE_CONTENT + 1),
      '>>>>>>> END',
      'RENAME FILE: `src/old.ts` -> src/new.ts',
      'DELETE FILE: src/unused.ts',
    ].join('\n');
    const parsed = parseReply(reply);
    expect(parsed.text).toBe('I split the helpers out.');
    expect(parsed.edits).toEqual([]);
    expect(parsed.fileOps).toEqual([
      { kind: 'create', path: 'src/helpers.ts', content: 'export const one = 1;' },
      { kind: 'create', path: 'src/empty.ts', content: '' },
      { kind: 'rename', path: 'src/old.ts', to: 'src/new.ts' },
      { kind: 'delete', path: 'src/unused.ts' },
    ]);
    expect(replyWithNotes('Ok.', [], 0, ['a.ts', 'b.ts -> c.ts'])).toContain(
      'could not propose 2 file changes (a.ts, b.ts -> c.ts)',
    );
    expect(replyWithNotes('Ok.', [], 0, ['a.ts'])).toContain('1 file change (a.ts)');
  });

  it('remembers recent conversation within limits', () => {
    const many = Array.from({ length: MAX_HISTORY_MESSAGES + 5 }, (_, index) => ({
      name: 'Ama',
      text: `m${String(index)}`,
    }));
    const kept = recentHistory(many);
    expect(kept).toHaveLength(MAX_HISTORY_MESSAGES);
    expect(kept[0]?.text).toBe('m5');
    const long = recentHistory([
      { name: 'Ama', text: 'old' },
      ...Array.from({ length: 6 }, () => ({ name: 'AI', text: 'y'.repeat(MAX_HISTORY_ENTRY * 2) })),
    ]);
    expect(long.length).toBeLessThan(7);
    expect(long.every((entry) => entry.text.endsWith('[cut short]'))).toBe(true);
  });

  it('places an edit only where its text appears exactly once', () => {
    expect(locateEdit('a\nb\nc', { search: 'b', replace: 'B' })).toEqual({
      from: 2,
      to: 3,
      insert: 'B',
    });
    expect(locateEdit('b b', { search: 'b', replace: 'B' })).toBeNull();
    expect(locateEdit('abc', { search: 'z', replace: 'B' })).toBeNull();
    expect(locateEdit('one\r\ntwo\r\n', { search: 'one\ntwo', replace: '1\n2' })).toEqual({
      from: 0,
      to: 8,
      insert: '1\r\n2',
    });
  });

  it('finds named files, reads @AI comments and notes failed changes', () => {
    expect(
      mentionedPaths('fix util.ts and src/app.ts', ['src/app.ts', 'src/util.ts', 'README']),
    ).toEqual(['src/app.ts', 'src/util.ts']);
    expect(commentQuestion('@AI add tests')).toBe('add tests');
    expect(commentQuestion('  @ai: why?')).toBe('why?');
    expect(commentQuestion('@ai')).toBe('Please take a look at this.');
    expect(commentQuestion('@aiden hello')).toBeNull();
    expect(commentQuestion('looks good')).toBeNull();
    expect(replyWithNotes('', [], 2)).toBe('Here are my changes.');
    expect(replyWithNotes('Done.', ['a.ts', 'a.ts'], 1)).toBe(
      'Done.\n\nI could not apply 2 changes (a.ts): the code to replace was not found exactly once, or the file is not shared.',
    );
    expect(replyWithNotes('', ['b.ts'], 0)).toContain('1 change (b.ts)');
    expect(replyWithNotes('Done.', [], 0, [], ['a.ts'])).toBe(
      'Done.\n\nI left out 1 change (a.ts): someone locked those lines.',
    );
  });
});

describe('ai text', () => {
  it('explains errors and what the AI can see', () => {
    for (const error of AI_ERRORS) {
      expect(aiErrorText(error).length).toBeGreaterThan(10);
    }
    expect(inviteWarning('GPT', 'OpenAI, with your key')).toContain(
      'Requests go to OpenAI, with your key',
    );
    expect(aiBanner(state)).toContain('as suggestions');
    expect(aiBanner({ ...state, direct: true })).toContain('directly');
    expect(aiJoinedText(state, true)).toContain('@AI');
    expect(aiJoinedText(state, false)).toContain('The host invited GPT (AI)');
  });

  it('builds chat entries and notes for each situation', () => {
    const message: AiMessage = {
      kind: 'reply',
      authorId: 'ai1',
      name: 'GPT (AI)',
      text: 'done',
      at: 5,
      askId: 'a1',
      fileId: null,
      suggestionIds: ['s1', 's2'],
    };
    expect(chatEntries([['m1', message]], 'ama', (at) => `t${String(at)}`)).toEqual([
      {
        id: 'm1',
        kind: 'reply',
        name: 'GPT (AI)',
        text: 'done',
        time: 't5',
        suggestions: 2,
        mine: false,
      },
    ]);
    const base = { isHost: false, ai: state, canAsk: true, messages: [] };
    expect(chatNote({ ...base, ai: null })).toContain('has not invited');
    expect(chatNote({ ...base, ai: null, isHost: true })).toContain('Invite an AI');
    expect(chatNote({ ...base, ai: { ...state, busy: true } })).toContain('working');
    expect(chatNote(base)).toBe('');
    expect(chatNote({ ...base, canAsk: false })).toContain('not allowed');
    const html = chatHtml('nonce123', 'vscode-resource:');
    expect(html).toContain("script-src 'nonce-nonce123'");
    expect(html).toContain('textContent');
    expect(html).not.toContain('innerHTML');
  });
});
