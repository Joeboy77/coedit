import { describe, expect, it } from 'vitest';
import { decodeControlBody, encodeControlBody } from '../src/control.js';

const text = new TextEncoder();

describe('control bodies', () => {
  it('round-trips a hello', () => {
    const body = { protocolVersion: 1, clientVersion: '0.1.0' };

    expect(decodeControlBody('hello', encodeControlBody('hello', body))).toEqual(body);
  });

  it('round-trips a welcome', () => {
    const body = { participants: ['alice', 'bob'] };

    expect(decodeControlBody('welcome', encodeControlBody('welcome', body))).toEqual(body);
  });

  it('refuses to encode an invalid body', () => {
    expect(() => encodeControlBody('participant-joined', { userId: 'not valid!' })).toThrow();
  });

  it.each([
    ['invalid JSON', text.encode('{')],
    ['a missing field', text.encode('{"protocolVersion":1}')],
    ['an unexpected field', text.encode('{"protocolVersion":1,"clientVersion":"x","admin":true}')],
    ['a wrong field type', text.encode('{"protocolVersion":"1","clientVersion":"x"}')],
    ['invalid UTF-8', new Uint8Array([0xff, 0xfe])],
  ])('rejects %s', (_label, bytes) => {
    expect(decodeControlBody('hello', bytes)).toBeNull();
  });
});
