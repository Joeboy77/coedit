import { encodeRoomKey, generateRoomKey, CLOSE_CODES, initCrypto } from '@coedit/protocol';
import { toRelativePosition, type ManifestEntry } from '@coedit/core';
import { beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { closeMessage } from '../src/closeText.js';
import { DEVICE_KEY_ITEM, loadDeviceKeys } from '../src/deviceKeys.js';
import { buildTree, notebookNotice, openability } from '../src/fileTree.js';
import { languageOf, languageSupport } from '../src/languages.js';
import {
  aiBannerText,
  aiErrorText,
  aiFileViews,
  clockTime,
  commentErrorText,
  lineAt,
  lockBands,
  remoteMarks,
  threadsForFile,
} from '../src/viewModel.js';
import { parseWebInvite, relaySocketUrl } from '../src/webInvite.js';

beforeAll(initCrypto);

function entry(path: string, overrides: Partial<ManifestEntry> = {}): ManifestEntry {
  return { path, kind: 'text', size: 1, readOnly: false, protected: false, ...overrides };
}

function textOf(content: string): Y.Text {
  const text = new Y.Doc().getText('content');
  text.insert(0, content);
  return text;
}

describe('web invite links', () => {
  it('reads the room, invite and key from the page address', () => {
    const key = generateRoomKey();
    const location = {
      origin: 'https://relay.example.com',
      pathname: '/w/room_1',
      search: '?i=invite-token',
      hash: `#k=${encodeRoomKey(key)}`,
    };
    expect(parseWebInvite(location)).toEqual({
      serverUrl: 'https://relay.example.com',
      roomId: 'room_1',
      inviteToken: 'invite-token',
      key,
    });
    expect(parseWebInvite({ ...location, hash: '' })).toBeNull();
    expect(parseWebInvite({ ...location, search: '?i=bad token' })).toBeNull();
    expect(parseWebInvite({ ...location, pathname: '/j/room_1' })).toBeNull();
    expect(parseWebInvite({ ...location, search: '' })).toBeNull();
  });

  it('turns the server address into the relay socket address', () => {
    expect(relaySocketUrl('https://relay.example.com/')).toBe('wss://relay.example.com/v1/ws');
    expect(relaySocketUrl('http://127.0.0.1:8080')).toBe('ws://127.0.0.1:8080/v1/ws');
  });
});

describe('device keys in the browser', () => {
  it('creates a key once and reuses it, replacing anything unreadable', () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => {
        items.set(key, value);
      },
    };
    const first = loadDeviceKeys(storage);
    expect(loadDeviceKeys(storage)).toEqual(first);
    items.set(DEVICE_KEY_ITEM, 'not json');
    expect(loadDeviceKeys(storage)).not.toEqual(first);
    items.set(DEVICE_KEY_ITEM, '{"publicKey":1}');
    expect(loadDeviceKeys(storage).publicKey).toHaveLength(32);
  });
});

describe('file tree', () => {
  it('nests files under folders, folders first, and says what can be opened', () => {
    const manifest = new Map([
      ['a', entry('src/b.ts')],
      ['b', entry('src/a.ts', { readOnly: true })],
      ['c', entry('README.md')],
      ['d', entry('.env', { protected: true })],
      ['e', entry('docs', { kind: 'dir' })],
      ['f', entry('src/lib/image.png', { kind: 'binary' })],
    ]);
    const tree = buildTree(manifest);
    expect(tree.map((node) => node.name)).toEqual(['docs', 'src', '.env', 'README.md']);
    expect(tree[1]?.children.map((node) => node.name)).toEqual(['lib', 'a.ts', 'b.ts']);
    expect(tree[1]?.children[0]?.children[0]?.fileId).toBe('f');

    expect(openability(entry('x'), true)).toBe('editable');
    expect(openability(entry('x'), false)).toBe('read_only');
    expect(openability(entry('x', { readOnly: true }), true)).toBe('read_only');
    expect(openability(entry('x', { protected: true }), true)).toBe('protected');
    expect(openability(entry('x', { kind: 'binary' }), true)).toBe('binary');
    expect(openability(entry('x.ipynb', { kind: 'notebook' }), true)).toBe('notebook');
    expect(notebookNotice('a.ipynb')).toContain('join from VS Code');
  });
});

describe('languages', () => {
  it('picks a highlighter from the file name', () => {
    expect(languageOf('src/App.TSX')).toBe('tsx');
    expect(languageOf('main.py')).toBe('python');
    expect(languageOf('Makefile')).toBeNull();
    expect(languageOf('.gitignore')).toBeNull();
    for (const name of [
      'a.js',
      'a.ts',
      'a.jsx',
      'a.tsx',
      'a.json',
      'a.md',
      'a.py',
      'a.css',
      'a.html',
      'a.java',
      'a.rs',
      'a.cpp',
      'a.go',
      'a.php',
      'a.sql',
      'a.xml',
      'a.yaml',
      'a.txt',
    ]) {
      expect(languageSupport(languageOf(name))).toBeDefined();
    }
  });
});

describe('close messages', () => {
  it('explains why the session closed', () => {
    expect(closeMessage(CLOSE_CODES.declined)).toBe('The host declined your request to join.');
    expect(closeMessage(CLOSE_CODES.notAllowed)).toMatch(/only lets certain people/);
    expect(closeMessage(1006)).toMatch(/code 1006/);
  });
});

describe('view model', () => {
  it('places other people’s cursors and skips your own', () => {
    const text = textOf('hello world');
    const state = (fileId: string) => ({
      user: { id: 'ama', name: 'Ama' },
      fileId,
      selections: [{ anchor: toRelativePosition(text, 0), head: toRelativePosition(text, 5) }],
      visible: null,
      following: null,
      typingAt: null,
    });
    const marks = remoteMarks(
      [
        { userId: 'ama', name: 'Ama', color: 3, isYou: false, state: state('f') },
        { userId: 'me', name: 'Me', color: 1, isYou: true, state: state('f') },
        { userId: 'kofi', name: 'Kofi', color: 2, isYou: false, state: state('other') },
        { userId: 'abe', name: 'Abe', color: 4, isYou: false, state: null },
      ],
      'f',
      text,
    );
    expect(marks).toEqual([{ from: 0, to: 5, head: 5, color: 3, name: 'Ama' }]);
  });

  it('bands other people’s locks with their name and end time', () => {
    const text = textOf('line one\nline two\n');
    const expiresAt = new Date(2026, 0, 1, 9, 5).getTime();
    const lock = (userId: string) => ({
      userId,
      name: userId === 'ama' ? 'Ama' : 'Me',
      fileId: 'f',
      start: toRelativePosition(text, 0),
      end: toRelativePosition(text, 8, -1),
      createdAt: 0,
      expiresAt,
    });
    expect(lockBands([lock('ama'), lock('me')], 'me', text, () => 6)).toEqual([
      { from: 0, to: 8, color: 6, label: 'Locked by Ama until 09:05' },
    ]);
    expect(clockTime(expiresAt)).toBe('09:05');
  });

  it('lists a file’s comment threads, open ones first, by line', () => {
    const text = textOf('a\nb\nc\n');
    const thread = (fileId: string, at: number, resolved: boolean) => ({
      fileId,
      start: toRelativePosition(text, at),
      end: toRelativePosition(text, at + 1),
      resolved,
      comments: [{ id: 'c', userId: 'u', name: 'U', body: 'x', createdAt: 0 }],
    });
    const views = threadsForFile(
      new Map([
        ['t1', thread('f', 4, false)],
        ['t2', thread('f', 0, true)],
        ['t3', thread('f', 2, false)],
        ['t4', thread('g', 0, false)],
      ]),
      'f',
      text,
    );
    expect(views.map((view) => [view.threadId, view.line])).toEqual([
      ['t3', 2],
      ['t1', 3],
      ['t2', 1],
    ]);
    expect(lineAt('a\nb', 0)).toBe(1);
    expect(lineAt('a\nb', 2)).toBe(2);
    expect(commentErrorText('forbidden')).toMatch(/cannot/);
  });
});

describe('ai panel', () => {
  it('describes the AI, its errors and the files it proposes', () => {
    const state = {
      aiId: 'ai1',
      name: 'Helper (AI)',
      model: 'Helper',
      direct: false,
      askers: 'editors' as const,
      busy: false,
      presence: null,
      joinedAt: 0,
    };
    expect(aiBannerText(state)).toContain('arrive as suggestions');
    expect(aiBannerText({ ...state, direct: true })).toContain('applied directly');
    expect(aiErrorText('not_found')).toMatch(/already accepted/);
    const views = aiFileViews(
      new Map([
        ['b', { kind: 'delete', path: 'old.ts', to: null, content: null, askId: 'a', at: 2 }],
        [
          'a',
          { kind: 'create', path: 'new.ts', to: null, content: 'x'.repeat(20), askId: 'a', at: 1 },
        ],
      ]),
      10,
    );
    expect(views).toEqual([
      { id: 'a', label: 'Create new.ts', preview: `${'x'.repeat(10)}\n…` },
      { id: 'b', label: 'Delete old.ts', preview: '' },
    ]);
  });
});
