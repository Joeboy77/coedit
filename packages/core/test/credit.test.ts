import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  AttributionLedger,
  MAX_KNOWN_CLIENTS,
  UpdateAuthors,
  type Contributor,
} from '../src/credit/attribution.js';
import {
  applyCoAuthors,
  lookupGitHubUser,
  noreplyEmail,
  resolveCreditEmail,
  trailerFor,
  type TrailerState,
} from '../src/credit/coAuthors.js';
import { isCreditEmail, readCredits, writeCredit } from '../src/credit/credits.js';
import { ROOM_MAPS } from '../src/roomDocument.js';
import type { HttpFetch } from '../src/relayApi.js';

const kofi: Contributor = {
  userId: 'kofi',
  name: 'Kofi',
  email: 'kofi@example.com',
  githubLogin: null,
};
const ama: Contributor = { userId: 'ama', name: 'Ama', email: null, githubLogin: 'ama-dev' };

function edit(doc: Y.Doc, change: (text: Y.Text) => void): Uint8Array {
  let captured: Uint8Array = new Uint8Array();
  const capture = (update: Uint8Array): void => {
    captured = update;
  };
  doc.on('update', capture);
  change(doc.getText('content'));
  doc.off('update', capture);
  return captured;
}

const empty: TrailerState = { managed: new Set(), dismissed: new Set() };

describe('room credits', () => {
  it('stores and reads valid credits and skips the rest', () => {
    const roomDoc = new Y.Doc();
    writeCredit(roomDoc, 'kofi', { name: 'Kofi', email: 'kofi@example.com' });
    writeCredit(roomDoc, 'ama', { name: 'Ama', email: null });
    roomDoc.getMap(ROOM_MAPS.users).set('bad', { name: '', email: 'x' });
    expect([...readCredits(roomDoc)]).toEqual([
      ['kofi', { name: 'Kofi', email: 'kofi@example.com' }],
      ['ama', { name: 'Ama', email: null }],
    ]);
    expect(() => {
      writeCredit(roomDoc, 'x', { name: 'X', email: 'not an email' });
    }).toThrow();
  });

  it('accepts ordinary and noreply addresses only', () => {
    expect(isCreditEmail('a.b+c@mail.example.org')).toBe(true);
    expect(isCreditEmail('12+kofi@users.noreply.github.com')).toBe(true);
    for (const bad of ['kofi', 'kofi@localhost', 'a b@example.com', 'a@b.c>', '<a@b.co>']) {
      expect(isCreditEmail(bad)).toBe(false);
    }
  });
});

describe('UpdateAuthors', () => {
  it('credits the sender of a live update and remembers their Yjs client', () => {
    const authors = new UpdateAuthors('host');
    const guestDoc = new Y.Doc();
    const insert = edit(guestDoc, (text) => {
      text.insert(0, 'hello');
    });
    expect(authors.authorsOf('file', 'doc-update', 'kofi', insert)).toEqual(['kofi']);
    const remove = edit(guestDoc, (text) => {
      text.delete(0, 2);
    });
    expect(authors.authorsOf('file', 'doc-update', 'kofi', remove)).toEqual(['kofi']);
    const relayed = Y.encodeStateAsUpdate(guestDoc);
    expect(authors.authorsOf('file', 'sync-step2', 'ama', relayed)).toEqual(['kofi']);
    expect(authors.authorsOf('other', 'sync-step2', 'ama', relayed)).toEqual([]);
  });

  it('ignores the host, empty updates and bytes that are not updates', () => {
    const authors = new UpdateAuthors('host');
    const hostDoc = new Y.Doc();
    const update = edit(hostDoc, (text) => {
      text.insert(0, 'x');
    });
    expect(authors.authorsOf('file', 'doc-update', 'host', update)).toEqual([]);
    expect(authors.authorsOf('file', 'sync-step2', 'kofi', update)).toEqual([]);
    expect(
      authors.authorsOf('file', 'doc-update', 'kofi', Y.encodeStateAsUpdate(new Y.Doc())),
    ).toEqual([]);
    expect(authors.authorsOf('file', 'doc-update', 'kofi', new Uint8Array([9, 9, 9]))).toEqual([]);
  });

  it('forgets learned clients once it knows too many', () => {
    const authors = new UpdateAuthors('host', 10);
    const first = new Y.Doc();
    const firstUpdate = edit(first, (text) => {
      text.insert(0, 'a');
    });
    authors.authorsOf('file', 'doc-update', 'kofi', firstUpdate);
    expect(MAX_KNOWN_CLIENTS).toBeGreaterThan(10);
    for (let index = 0; index < 10; index += 1) {
      const doc = new Y.Doc();
      doc.clientID = index + 10;
      authors.authorsOf(
        `doc${String(index)}`,
        'doc-update',
        'ama',
        edit(doc, (text) => {
          text.insert(0, 'b');
        }),
      );
    }
    expect(authors.authorsOf('file', 'sync-step2', 'ama', Y.encodeStateAsUpdate(first))).toEqual(
      [],
    );
  });
});

describe('AttributionLedger', () => {
  it('records known contributors per file and lists them by name', () => {
    const ledger = new AttributionLedger();
    let changes = 0;
    ledger.onChange.on(() => {
      changes += 1;
    });
    ledger.record('a.ts', ['kofi']);
    expect(ledger.isEmpty).toBe(true);
    ledger.remember(kofi);
    ledger.remember(kofi);
    ledger.remember(ama);
    ledger.record('a.ts', ['kofi', 'stranger']);
    ledger.record('a.ts', ['kofi']);
    ledger.record('b.ts', ['ama', 'kofi']);
    expect(ledger.contributorsOf(['a.ts']).map((person) => person.name)).toEqual(['Kofi']);
    expect(ledger.contributorsOf(['a.ts', 'b.ts', 'c.ts']).map((person) => person.name)).toEqual([
      'Ama',
      'Kofi',
    ]);
    expect(changes).toBe(4);
    ledger.remember({ ...kofi, email: 'new@example.com' });
    expect(ledger.contributorsOf(['a.ts'])[0]?.email).toBe('new@example.com');
  });

  it('clears committed files and drops people nobody needs', () => {
    const ledger = new AttributionLedger();
    ledger.remember(kofi);
    ledger.remember(ama);
    ledger.record('a.ts', ['kofi']);
    ledger.record('b.ts', ['ama']);
    ledger.clear(['missing.ts']);
    ledger.clear(['a.ts']);
    expect(ledger.contributorsOf(['a.ts', 'b.ts']).map((person) => person.userId)).toEqual(['ama']);
    expect(JSON.parse(ledger.serialize())).toEqual({
      version: 1,
      files: { 'b.ts': ['ama'] },
      people: [ama],
    });
    ledger.record('a.ts', ['kofi']);
    expect(ledger.contributorsOf(['a.ts'])).toEqual([]);
  });

  it('round-trips through its saved form and ignores damaged data', () => {
    const ledger = new AttributionLedger();
    ledger.remember(kofi);
    ledger.record('a.ts', ['kofi']);
    const restored = AttributionLedger.parse(ledger.serialize());
    expect(restored.contributorsOf(['a.ts'])).toEqual([kofi]);
    expect(AttributionLedger.parse('{nope').isEmpty).toBe(true);
    expect(AttributionLedger.parse('{"version":2}').isEmpty).toBe(true);
    const orphan = JSON.stringify({ version: 1, files: { 'a.ts': ['ghost'] }, people: [] });
    expect(AttributionLedger.parse(orphan).isEmpty).toBe(true);
  });
});

describe('credit emails', () => {
  it('prefers the CoEdit email, then the public GitHub email, then noreply', () => {
    const github = { id: 42, login: 'ama-dev', email: null };
    expect(resolveCreditEmail(kofi, null)).toBe('kofi@example.com');
    expect(resolveCreditEmail(ama, null)).toBeNull();
    expect(resolveCreditEmail(ama, { ...github, email: 'ama@example.com' })).toBe(
      'ama@example.com',
    );
    expect(resolveCreditEmail(ama, github)).toBe('42+ama-dev@users.noreply.github.com');
    expect(resolveCreditEmail(ama, { ...github, login: 'someone-else' })).toBeNull();
    expect(resolveCreditEmail({ ...ama, email: 'broken' }, { ...github, email: 'nope' })).toBe(
      noreplyEmail(github),
    );
  });

  it('looks up a GitHub user and treats every failure as unknown', async () => {
    const calls: string[] = [];
    const answer =
      (status: number, body: unknown): HttpFetch =>
      (url, request) => {
        calls.push(`${request.method} ${url} ${request.headers['user-agent'] ?? ''}`);
        return Promise.resolve({ status, json: () => Promise.resolve(body) });
      };
    expect(
      await lookupGitHubUser(answer(200, { id: 7, login: 'ama-dev', email: 'a@b.co' }), 'ama-dev'),
    ).toEqual({ id: 7, login: 'ama-dev', email: 'a@b.co' });
    expect(calls).toEqual(['GET https://api.github.com/users/ama-dev CoEdit']);
    expect(await lookupGitHubUser(answer(200, { id: 7, login: 'ama-dev' }), 'ama-dev')).toEqual({
      id: 7,
      login: 'ama-dev',
      email: null,
    });
    expect(await lookupGitHubUser(answer(404, {}), 'ama-dev')).toBeNull();
    expect(await lookupGitHubUser(answer(200, { id: 'x' }), 'ama-dev')).toBeNull();
    expect(await lookupGitHubUser(answer(200, {}), '../admin')).toBeNull();
    expect(
      await lookupGitHubUser(() => Promise.reject(new Error('offline')), 'ama-dev'),
    ).toBeNull();
  });
});

describe('co-author trailers', () => {
  const kofiAuthor = { name: 'Kofi', email: 'kofi@example.com' };
  const amaAuthor = { name: 'Ama <A>\nMensah', email: 'ama@example.com' };

  it('formats trailers with a clean name', () => {
    expect(trailerFor(amaAuthor)).toBe('Co-authored-by: Ama A Mensah <ama@example.com>');
    expect(trailerFor({ name: '<>', email: 'x@y.co' })).toBe(
      'Co-authored-by: Collaborator <x@y.co>',
    );
  });

  it('adds trailers after a blank line and leaves room for the subject', () => {
    const fromEmpty = applyCoAuthors('', [kofiAuthor], empty);
    expect(fromEmpty.message).toBe('\n\nCo-authored-by: Kofi <kofi@example.com>');
    const subject = applyCoAuthors('fix: parser\n', [kofiAuthor, kofiAuthor], empty);
    expect(subject.message).toBe('fix: parser\n\nCo-authored-by: Kofi <kofi@example.com>');
    const withTrailers = applyCoAuthors(
      'Fix parser\n\nSigned-off-by: Host <host@example.com>',
      [kofiAuthor],
      empty,
    );
    expect(withTrailers.message).toBe(
      'Fix parser\n\nSigned-off-by: Host <host@example.com>\nCo-authored-by: Kofi <kofi@example.com>',
    );
  });

  it('never duplicates a co-author the message already names', () => {
    const message = 'Fix\n\nco-authored-by: K <KOFI@example.com>';
    const result = applyCoAuthors(message, [kofiAuthor], empty);
    expect(result.message).toBe(message);
    expect([...result.managed]).toEqual([]);
  });

  it('updates its own trailers as staging changes and respects removals', () => {
    const first = applyCoAuthors('Fix', [kofiAuthor, amaAuthor], empty);
    expect(first.message).toBe(
      'Fix\n\nCo-authored-by: Kofi <kofi@example.com>\nCo-authored-by: Ama A Mensah <ama@example.com>',
    );
    const narrowed = applyCoAuthors(first.message, [kofiAuthor], first);
    expect(narrowed.message).toBe('Fix\n\nCo-authored-by: Kofi <kofi@example.com>');
    const edited = narrowed.message.replace('\n\nCo-authored-by: Kofi <kofi@example.com>', '');
    const afterRemoval = applyCoAuthors(edited, [kofiAuthor, amaAuthor], narrowed);
    expect(afterRemoval.message).toBe('Fix\n\nCo-authored-by: Ama A Mensah <ama@example.com>');
    expect([...afterRemoval.dismissed]).toEqual(['kofi@example.com']);
    const unchanged = applyCoAuthors('Typing\n\n', [], afterRemoval);
    expect(unchanged.message).toBe('Typing\n\n');
    const cleared = applyCoAuthors(afterRemoval.message, [], afterRemoval);
    expect(cleared.message).toBe('Fix');
    expect([...cleared.managed]).toEqual([]);
  });
});
