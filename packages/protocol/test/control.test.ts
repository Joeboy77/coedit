import { describe, expect, it } from 'vitest';
import { decodeControlBody, encodeControlBody, type ControlBody } from '../src/control.js';

const text = new TextEncoder();

const hello = {
  protocolVersion: 1,
  clientVersion: '0.1.0',
  token: 'token',
  credential: { kind: 'invite', inviteToken: 'invite' },
} as const;

describe('control bodies', () => {
  it('round-trips a hello with either credential', () => {
    expect(decodeControlBody('hello', encodeControlBody('hello', hello))).toEqual(hello);
    const asHost = { ...hello, credential: { kind: 'host', hostToken: 'host' } } as const;
    expect(decodeControlBody('hello', encodeControlBody('hello', asHost))).toEqual(asHost);
  });

  it('round-trips a welcome', () => {
    const body: ControlBody<'welcome'> = {
      role: 'viewer',
      participants: [
        { userId: 'alice', role: 'host' },
        { userId: 'bob', role: 'editor' },
      ],
    };

    expect(decodeControlBody('welcome', encodeControlBody('welcome', body))).toEqual(body);
  });

  it('round-trips a join request with a profile', () => {
    const body = {
      userId: 'guest',
      profile: { name: 'Ada', avatarUrl: 'https://avatars.example.com/u/1', verified: true },
    };

    expect(decodeControlBody('join-request', encodeControlBody('join-request', body))).toEqual(
      body,
    );
  });

  it('refuses to encode an invalid body', () => {
    expect(() =>
      encodeControlBody('participant-joined', { userId: 'not valid!', role: 'editor' }),
    ).toThrow();
  });

  it.each([
    ['a host role', '{"userId":"guest","accept":true,"role":"host"}'],
    ['a missing role', '{"userId":"guest","accept":true}'],
  ])('rejects a join decision with %s', (_label, json) => {
    expect(decodeControlBody('join-decision', text.encode(json))).toBeNull();
  });

  it.each([
    ['an http avatar', 'http://avatars.example.com/u/1'],
    ['a javascript avatar', 'javascript:alert(1)'],
  ])('rejects a profile with %s', (_label, avatarUrl) => {
    const body = JSON.stringify({
      userId: 'g',
      profile: { name: 'A', avatarUrl, verified: false },
    });
    expect(decodeControlBody('join-request', text.encode(body))).toBeNull();
  });

  it.each([
    ['invalid JSON', text.encode('{')],
    ['a missing field', text.encode('{"protocolVersion":1}')],
    ['an unexpected field', text.encode(JSON.stringify({ ...hello, admin: true }))],
    ['a wrong field type', text.encode(JSON.stringify({ ...hello, protocolVersion: '1' }))],
    ['an unknown credential', text.encode(JSON.stringify({ ...hello, credential: { kind: 'x' } }))],
    ['invalid UTF-8', new Uint8Array([0xff, 0xfe])],
  ])('rejects %s', (_label, bytes) => {
    expect(decodeControlBody('hello', bytes)).toBeNull();
  });
});
