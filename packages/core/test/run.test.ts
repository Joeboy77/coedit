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
  MAX_HELD_LENGTH,
  MAX_SECRETS,
  SecretMasker,
  secretValues,
  StreamRedactor,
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

describe('secretValues', () => {
  it('reads values from dotenv files', () => {
    const env = [
      '# comment',
      'API_KEY=sk_live_abcdef123',
      'export DB_PASSWORD="p@ss word#1"',
      "SINGLE='quoted-value'",
      'WITH_COMMENT=plainvalue # note',
      'PORT=3000',
      'DEBUG=true',
      'EMPTY=',
      'LONG_PIN=12345678',
    ].join('\n');
    expect(secretValues('.env', env).sort()).toEqual(
      ['12345678', 'p@ss word#1', 'plainvalue', 'quoted-value', 'sk_live_abcdef123'].sort(),
    );
  });

  it('reads every string from JSON and lines from keys', () => {
    const json = JSON.stringify({ token: 'tok-123456', nested: { list: ['alpha-key', 7] } });
    expect(secretValues('config/secrets.json', json)).toEqual(
      expect.arrayContaining(['tok-123456', 'alpha-key']),
    );
    const pem = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'BKcwggSjAgEAAoIBAQC7',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    expect(secretValues('id_rsa', pem)).toEqual([
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'BKcwggSjAgEAAoIBAQC7',
    ]);
    expect(secretValues('broken.json', '{not json\nkey: valuevalue')).toEqual(['valuevalue']);
  });
});

describe('SecretMasker', () => {
  it('masks every occurrence, overlapping secrets and URL-encoded forms', () => {
    const masker = new SecretMasker(['p@ss word', 'abcdef', 'cdefgh', 'no']);
    expect(masker.mask('x abcdefgh y')).toBe(`x ${MASK} y`);
    expect(masker.mask('pw=p%40ss%20word and p@ss word')).toBe(`pw=${MASK} and ${MASK}`);
    expect(masker.mask('nothing here')).toBe('nothing here');
    expect(masker.size).toBe(4);
    expect(new SecretMasker([]).mask('plain')).toBe('plain');
  });

  it('keeps at most the allowed number of secrets', () => {
    const many = Array.from({ length: MAX_SECRETS + 10 }, (_, index) => `secret-${String(index)}`);
    expect(new SecretMasker(many).size).toBe(MAX_SECRETS);
  });
});

describe('StreamRedactor', () => {
  const secrets = ['sk_live_abcdef123', 'hunter2!', 'abcdef', 'defghi'];

  it('masks a secret split across chunks and holds back only what it must', () => {
    const redactor = new StreamRedactor(new SecretMasker(secrets));
    let output = redactor.push('key is sk_live_');
    expect(output).not.toContain('sk_live');
    output += redactor.push('abcdef123 and hunt');
    output += redactor.push('er2! done\n');
    output += redactor.flush();
    expect(output).toBe(`key is ${MASK} and ${MASK} done\n`);
    expect(new StreamRedactor(new SecretMasker([])).push('raw')).toBe('raw');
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
        fc.array(fc.nat(40), { maxLength: 10 }),
        (parts, cuts) => {
          const text = parts.join('');
          const points = [...new Set(cuts.map((cut) => Math.min(cut, text.length)))].sort(
            (a, b) => a - b,
          );
          const redactor = new StreamRedactor(masker);
          let output = '';
          let last = 0;
          for (const point of [...points, text.length]) {
            output += redactor.push(text.slice(last, point));
            last = point;
          }
          output += redactor.flush();
          expect(output).toBe(masker.mask(text));
          for (const secret of secrets) {
            expect(output.includes(secret)).toBe(false);
          }
        },
      ),
    );
  });

  it('holds back a match that a later secret could still extend', () => {
    const redactor = new StreamRedactor(new SecretMasker(secrets));
    const output = redactor.push('xx abcdef') + redactor.push('ghi yy') + redactor.flush();
    expect(output).toBe(`xx ${MASK} yy`);
  });

  it('stops holding back once a chain of overlapping secrets grows too long', () => {
    const redactor = new StreamRedactor(new SecretMasker(['abab', 'baba']));
    const chain = 'ab'.repeat(MAX_HELD_LENGTH);
    const output = redactor.push(chain);
    expect(output).toBe(MASK);
    expect(output + redactor.flush()).not.toContain('abab');
  });

  it('keeps streams independent when their chunks interleave', () => {
    const masker = new SecretMasker(secrets);
    const stdout = new StreamRedactor(masker);
    const stderr = new StreamRedactor(masker);
    const out = [stdout.push('out hunt'), stderr.push('err sk_live'), stdout.push('er2!\n')];
    out.push(stderr.push('_abcdef123\n'), stdout.flush(), stderr.flush());
    const joined = out.join('');
    expect(joined).not.toContain('hunter2!');
    expect(joined).not.toContain('sk_live_abcdef123');
    expect(joined.split(MASK)).toHaveLength(3);
  });
});
