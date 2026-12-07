import * as encoding from 'lib0/encoding';
import { describe, expect, it } from 'vitest';
import { decodeEnvelope, encodeEnvelope, NONCE_BYTES, type Envelope } from '../src/envelope.js';
import { SERVER_ID } from '../src/ids.js';
import { PROTOCOL_VERSION } from '../src/version.js';

const baseEnvelope: Envelope = {
  v: PROTOCOL_VERSION,
  type: 'doc-update',
  roomId: 'room_1',
  docId: 'doc-1',
  from: 'alice',
  seq: 7,
  nonce: new Uint8Array(NONCE_BYTES).fill(3),
  body: new Uint8Array([1, 2, 3]),
};

function rawEnvelope(fields: {
  v?: number;
  type?: string;
  roomId?: string;
  docId?: string;
  from?: string;
  to?: string;
  seq?: number;
  nonce?: Uint8Array;
  body?: Uint8Array;
}): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, fields.v ?? PROTOCOL_VERSION);
  encoding.writeVarString(encoder, fields.type ?? 'doc-update');
  encoding.writeVarString(encoder, fields.roomId ?? 'room_1');
  encoding.writeVarString(encoder, fields.docId ?? '');
  encoding.writeVarString(encoder, fields.from ?? 'alice');
  encoding.writeVarString(encoder, fields.to ?? '');
  encoding.writeVarUint(encoder, fields.seq ?? 0);
  encoding.writeVarUint8Array(encoder, fields.nonce ?? new Uint8Array(0));
  encoding.writeVarUint8Array(encoder, fields.body ?? new Uint8Array(0));
  return encoding.toUint8Array(encoder);
}

describe('envelope encoding', () => {
  it('round-trips every field', () => {
    const envelope = { ...baseEnvelope, to: 'bob' };

    expect(decodeEnvelope(encodeEnvelope(envelope))).toEqual({ ok: true, envelope });
  });

  it('omits optional fields that were not set', () => {
    const { docId: _docId, ...withoutDoc } = baseEnvelope;
    const result = decodeEnvelope(encodeEnvelope(withoutDoc));

    expect(result.ok && 'docId' in result.envelope).toBe(false);
    expect(result.ok && 'to' in result.envelope).toBe(false);
  });

  it('accepts the server as a sender', () => {
    const result = decodeEnvelope(rawEnvelope({ type: 'welcome', from: SERVER_ID }));

    expect(result.ok).toBe(true);
  });

  it('rejects truncated input as malformed', () => {
    const bytes = encodeEnvelope(baseEnvelope);

    expect(decodeEnvelope(bytes.subarray(0, bytes.length - 2))).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });

  it('rejects extra bytes after the body', () => {
    const bytes = encodeEnvelope(baseEnvelope);
    const padded = new Uint8Array([...bytes, 0]);

    expect(decodeEnvelope(padded)).toEqual({ ok: false, reason: 'trailing_bytes' });
  });

  it('rejects another protocol version', () => {
    expect(decodeEnvelope(rawEnvelope({ v: PROTOCOL_VERSION + 1 }))).toEqual({
      ok: false,
      reason: 'unsupported_version',
    });
  });

  it.each([
    ['an unknown message type', { type: 'git-push' }],
    ['a room id with path characters', { roomId: '../room' }],
    ['an empty room id', { roomId: '' }],
    ['a sender id that is too long', { from: 'a'.repeat(65) }],
    ['a recipient pretending to be the server', { to: SERVER_ID }],
    ['a doc id with spaces', { docId: 'my doc' }],
  ])('rejects %s', (_label, fields) => {
    expect(decodeEnvelope(rawEnvelope(fields))).toEqual({ ok: false, reason: 'invalid_header' });
  });

  it('rejects a nonce of the wrong length', () => {
    expect(decodeEnvelope(rawEnvelope({ nonce: new Uint8Array(12) }))).toEqual({
      ok: false,
      reason: 'invalid_nonce',
    });
  });

  it('accepts an empty nonce for cleartext control messages', () => {
    expect(decodeEnvelope(rawEnvelope({ type: 'hello' })).ok).toBe(true);
  });
});
