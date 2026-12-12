import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { decodeFilePayload, encodeFilePayload } from '../src/files/fileMessages.js';
import { ROOM_MAPS } from '../src/roomDocument.js';
import {
  readRunCommands,
  readRunners,
  writeRunCommands,
  writeRunners,
  type RunCommand,
} from '../src/run/runRoom.js';
import {
  MASK,
  maskFor,
  MAX_HELD_LENGTH,
  MAX_PATTERNS,
  MAX_SECRETS,
  readSecrets,
  HIDE_ALL,
  SecretMasker,
  StreamRedactor,
  type Secret,
} from '../src/run/secretMasker.js';

const start: RunCommand = {
  label: 'npm start',
  command: 'npm run start',
  cwd: '',
  source: 'npm',
  state: 'idle',
  startedBy: null,
};

describe('run messages', () => {
  it('carry only a command id from guests', () => {
    const bytes = encodeFilePayload('run-start', { requestId: 'r1', commandId: 'npm-start' });
    expect(decodeFilePayload('run-start', bytes)).toEqual({
      requestId: 'r1',
      commandId: 'npm-start',
    });
    const forged = new TextEncoder().encode(
      JSON.stringify({ requestId: 'r1', commandId: 'npm-start', command: 'rm -rf /' }),
    );
    expect(decodeFilePayload('run-start', forged)).toBeNull();
    const shell = new TextEncoder().encode(JSON.stringify({ requestId: 'r1', commandId: 'a b' }));
    expect(decodeFilePayload('run-start', shell)).toBeNull();
  });

  it('validate output and state from the host', () => {
    const output = {
      commandId: 'npm-start',
      runId: 'run1',
      seq: 3,
      stream: 'stderr' as const,
      chunk: 'listening',
    };
    expect(decodeFilePayload('run-output', encodeFilePayload('run-output', output))).toEqual(
      output,
    );
    const state = {
      commandId: 'npm-start',
      runId: null,
      requestId: 'r1',
      state: 'denied' as const,
      exitCode: null,
      startedBy: null,
    };
    expect(decodeFilePayload('run-state', encodeFilePayload('run-state', state))).toEqual(state);
    expect(() =>
      encodeFilePayload('run-output', { ...output, chunk: 'x'.repeat(40_000) }),
    ).toThrow();
  });
});

describe('run room maps', () => {
  it('replaces the published commands and keeps unchanged ones', () => {
    const roomDoc = new Y.Doc();
    writeRunCommands(
      roomDoc,
      new Map([
        ['a', start],
        ['b', { ...start, label: 'test' }],
      ]),
    );
    let updates = 0;
    roomDoc.on('update', () => {
      updates += 1;
    });
    writeRunCommands(roomDoc, new Map([['a', start]]));
    expect([...readRunCommands(roomDoc).keys()]).toEqual(['a']);
    writeRunCommands(roomDoc, new Map([['a', start]]));
    expect(updates).toBe(1);
    roomDoc.getMap(ROOM_MAPS.run).set('bad', { label: '' });
    expect([...readRunCommands(roomDoc).keys()]).toEqual(['a']);
    expect(() => {
      writeRunCommands(roomDoc, new Map([['c', { ...start, source: 'shell' as 'npm' }]]));
    }).toThrow();
  });

  it('publishes who may run commands', () => {
    const roomDoc = new Y.Doc();
    writeRunners(roomDoc, new Set(['kofi', 'ama']));
    writeRunners(roomDoc, new Set(['ama']));
    roomDoc.getMap(ROOM_MAPS.runners).set('forged', 'yes');
    expect([...readRunners(roomDoc)]).toEqual(['ama']);
  });
});

function named(...values: string[]): Secret[] {
  return values.map((value, index) => ({ name: `S${String(index)}`, value }));
}

function streamed(
  masker: SecretMasker,
  text: string,
  cuts: readonly number[],
  pauses: readonly boolean[] = [],
): string {
  const points = [...new Set(cuts.map((cut) => Math.min(cut, text.length)))].sort((a, b) => a - b);
  const redactor = new StreamRedactor(masker);
  let output = '';
  let last = 0;
  for (const [index, point] of [...points, text.length].entries()) {
    output += redactor.push(text.slice(last, point));
    if (pauses[index] === true) {
      output += redactor.idle();
    }
    last = point;
  }
  return output + redactor.flush();
}

describe('readSecrets', () => {
  it('reads named values from dotenv files', () => {
    const env = [
      '# comment',
      'API_KEY=sk_live_abcdef123',
      'export DB_PASSWORD="p@ss word#1"',
      "SINGLE='quoted-value'",
      'WITH_COMMENT=plainvalue # note',
      'PORT=3000',
      'DEBUG=true',
      'EMPTY=',
      'SHORT=abcde',
      'LONG_PIN=12345678',
    ].join('\n');
    expect(readSecrets('app/.env', env)).toEqual([
      { name: 'API_KEY', value: 'sk_live_abcdef123' },
      { name: 'DB_PASSWORD', value: 'p@ss word#1' },
      { name: 'SINGLE', value: 'quoted-value' },
      { name: 'WITH_COMMENT', value: 'plainvalue' },
      { name: 'LONG_PIN', value: '12345678' },
    ]);
  });

  it('separates a token from the key in front of it', () => {
    const npmrc = '//registry.npmjs.org/:_authToken=npm_AbCdEfGhIjKlMnOpQrSt1234';
    expect(readSecrets('.npmrc', npmrc)).toEqual([
      { name: '.npmrc', value: 'npm_AbCdEfGhIjKlMnOpQrSt1234' },
    ]);
    expect(readSecrets('key.txt', 'c2VjcmV0LXNlY3JldC1zZWNyZXQ=')).toEqual([
      { name: 'key.txt', value: 'c2VjcmV0LXNlY3JldC1zZWNyZXQ=' },
    ]);
  });

  it('names JSON strings by their key and bare lines by their file', () => {
    const json = JSON.stringify({ token: 'tok-123456', nested: { list: ['alpha-key', 7] } });
    expect(readSecrets('config/secrets.json', json)).toEqual(
      expect.arrayContaining([
        { name: 'token', value: 'tok-123456' },
        { name: 'list', value: 'alpha-key' },
      ]),
    );
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'BKcwggSjAgEAAoIBAQC7',
      'AAAAAAAAAAAAAAAAAAAAAA==',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    expect(readSecrets('keys/id_rsa', pem)).toEqual([
      { name: 'id_rsa', value: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC' },
      { name: 'id_rsa', value: 'BKcwggSjAgEAAoIBAQC7' },
      { name: 'id_rsa', value: 'AAAAAAAAAAAAAAAAAAAAAA==' },
    ]);
    expect(readSecrets('broken.json', '{not json\nkey: valuevalue')).toEqual([
      { name: 'key', value: 'valuevalue' },
    ]);
    expect(readSecrets('odd.json', JSON.stringify({ 'we ird!': 'value-123' }))).toEqual([
      { name: 'weird', value: 'value-123' },
    ]);
  });
});

describe('SecretMasker', () => {
  it('masks every occurrence with its name, overlaps and URL-encoded forms', () => {
    const masker = new SecretMasker([
      { name: 'PASS', value: 'p@ss word' },
      { name: 'A', value: 'abcdef' },
      { name: 'B', value: 'cdefgh' },
      { name: 'TINY', value: 'abc' },
    ]);
    expect(masker.mask('x abcdefgh y')).toBe(`x ${maskFor('A')} y`);
    expect(masker.mask('pw=p%40ss%20word and p@ss word')).toBe(
      `pw=${maskFor('PASS')} and ${maskFor('PASS')}`,
    );
    expect(masker.mask('nothing here')).toBe('nothing here');
    expect(masker.size).toBe(4);
    expect(new SecretMasker([]).mask('plain')).toBe('plain');
    expect(maskFor(null)).toBe(MASK);
    expect(maskFor('')).toBe(MASK);
  });

  it('masks each line of a multi-line secret and its JSON-escaped form', () => {
    const pem = '-----BEGIN KEY-----\nabcDEF123456\nghiJKL789012\n-----END KEY-----';
    const masker = new SecretMasker([{ name: 'PEM', value: pem }]);
    const shown = masker.mask(
      `1: abcDEF123456\n2: ghiJKL789012\n${JSON.stringify({ key: pem })}\n${pem}`,
    );
    expect(shown).not.toContain('abcDEF123456');
    expect(shown).not.toContain('ghiJKL789012');
    expect(shown).toContain(`1: ${maskFor('PEM')}\n2: ${maskFor('PEM')}`);
    expect(HIDE_ALL()).toBe(MASK);
  });

  it('masks pattern matches without a name and ignores empty matches', () => {
    const masker = new SecretMasker([], [/ghp_[A-Za-z0-9]{8}/, /x*/g]);
    expect(masker.hasPatterns).toBe(true);
    expect(masker.mask('token ghp_abcd1234 used')).toBe(`token ${MASK} used`);
  });

  it('keeps at most the allowed number of secrets and patterns', () => {
    const many = Array.from({ length: MAX_SECRETS + 10 }, (_, index) => `secret-${String(index)}`);
    expect(new SecretMasker(named(...many)).size).toBe(MAX_SECRETS);
    const patterns = Array.from(
      { length: MAX_PATTERNS + 1 },
      (_, index) => new RegExp(`z${String(index)}z`),
    );
    expect(new SecretMasker([], patterns).mask(`z${String(MAX_PATTERNS)}z`)).toBe(
      `z${String(MAX_PATTERNS)}z`,
    );
  });
});

describe('StreamRedactor', () => {
  const secrets: Secret[] = [
    { name: 'API_KEY', value: 'sk_live_abcdef123' },
    { name: 'PASS', value: 'hunter2!' },
    { name: 'A', value: 'abcdef' },
    { name: 'B', value: 'defghi' },
  ];
  const leaks = (output: string): boolean =>
    secrets.some((secret) => output.includes(secret.value));

  it('masks a secret split across chunks and holds back only what it must', () => {
    const redactor = new StreamRedactor(new SecretMasker(secrets));
    let output = redactor.push('key is sk_live_');
    expect(output).not.toContain('sk_live');
    expect(redactor.pending).toBe(true);
    output += redactor.push('abcdef123 and hunt');
    output += redactor.push('er2! done\n');
    output += redactor.flush();
    expect(redactor.pending).toBe(false);
    expect(output).toBe(`key is ${maskFor('API_KEY')} and ${maskFor('PASS')} done\n`);
    expect(new StreamRedactor(new SecretMasker([])).push('raw')).toBe('raw');
  });

  it('holds back a match that a later secret could still extend', () => {
    const redactor = new StreamRedactor(new SecretMasker(secrets));
    const output = redactor.push('xx abcdef') + redactor.push('ghi yy') + redactor.flush();
    expect(output).toBe(`xx ${maskFor('A')} yy`);
  });

  it('stops holding back once a chain of overlapping secrets grows too long', () => {
    const redactor = new StreamRedactor(new SecretMasker(named('ababab', 'bababa')));
    const output = redactor.push('ab'.repeat(MAX_HELD_LENGTH));
    expect(output).toBe(maskFor('S0'));
    expect(output + redactor.flush()).not.toContain('ababab');
  });

  it('holds partial lines while patterns are set, up to a limit', () => {
    const redactor = new StreamRedactor(new SecretMasker([], [/ghp_[a-z0-9]{8}/]));
    expect(redactor.push('one\ntoken ghp_abcd')).toBe('one\n');
    expect(redactor.push('1234 ok\n')).toBe(`token ${MASK} ok\n`);
    const long = 'y'.repeat(MAX_HELD_LENGTH + 1);
    expect(redactor.push(long)).toBe(long);
  });

  it('shows everything on a pause except what could still become a secret', () => {
    const redactor = new StreamRedactor(new SecretMasker(secrets));
    expect(redactor.push('key=sk_live_')).toBe('');
    expect(redactor.idle()).toBe('key=');
    expect(redactor.push('abcdef123')).toBe('');
    expect(redactor.idle()).toBe(maskFor('API_KEY'));
    expect(redactor.push('Password: ')).toBe('');
    expect(redactor.idle()).toBe('Password: ');
    expect(redactor.push('xx abcdef')).toBe('');
    expect(redactor.idle()).toBe('xx ');
    expect(redactor.flush()).toBe(maskFor('A'));
    expect(new StreamRedactor(new SecretMasker([])).idle()).toBe('');
  });

  it('gives the same result as masking the whole text, however it is split', () => {
    const masker = new SecretMasker(secrets);
    const pieces = fc.constantFrom(
      'sk_live_abcdef123',
      'hunter2!',
      'abcdef',
      'defghi',
      'abc',
      'def',
      'ghi',
      'x',
      ' ',
      '\n',
      'sk_',
    );
    fc.assert(
      fc.property(
        fc.array(pieces, { maxLength: 30 }),
        fc.array(fc.nat(60), { maxLength: 10 }),
        fc.array(fc.boolean(), { maxLength: 11 }),
        (parts, cuts, pauses) => {
          const text = parts.join('');
          const output = streamed(masker, text, cuts, pauses);
          expect(output).toBe(masker.mask(text));
          expect(leaks(output)).toBe(false);
        },
      ),
    );
  });

  it('gives the same result with patterns, however it is split', () => {
    const masker = new SecretMasker(secrets.slice(0, 2), [/tok-[0-9]+/]);
    const pieces = fc.constantFrom('tok-', '12', '3', 'hunter2!', 'hunt', 'er2!', ' ', '\n', 'x');
    fc.assert(
      fc.property(
        fc.array(pieces, { maxLength: 30 }),
        fc.array(fc.nat(60), { maxLength: 10 }),
        (parts, cuts) => {
          const text = parts.join('');
          expect(streamed(masker, text, cuts)).toBe(masker.mask(text));
        },
      ),
    );
  });

  it('keeps streams independent when their chunks interleave', () => {
    const masker = new SecretMasker(secrets);
    const stdout = new StreamRedactor(masker);
    const stderr = new StreamRedactor(masker);
    const out = [stdout.push('out hunt'), stderr.push('err sk_live'), stdout.push('er2!\n')];
    out.push(stderr.push('_abcdef123\n'), stdout.flush(), stderr.flush());
    const joined = out.join('');
    expect(leaks(joined)).toBe(false);
    expect(joined).toContain(maskFor('PASS'));
    expect(joined).toContain(maskFor('API_KEY'));
  });
});
