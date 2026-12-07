import { beforeAll, describe, expect, it } from 'vitest';
import { decodeControlBody } from '../src/control.js';
import { generateRoomKey, initCrypto } from '../src/crypto.js';
import { decodeEnvelope, encodeEnvelope, type Envelope } from '../src/envelope.js';
import { SERVER_ID } from '../src/ids.js';
import {
  encodeControlEnvelope,
  openEnvelope,
  sealEnvelope,
  type EncryptedMessage,
} from '../src/secureEnvelope.js';

const message: EncryptedMessage = {
  type: 'doc-update',
  roomId: 'room',
  docId: 'file',
  from: 'alice',
  seq: 1,
  payload: new TextEncoder().encode('let x = 1;'),
};

function decoded(bytes: Uint8Array): Envelope {
  const result = decodeEnvelope(bytes);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.envelope;
}

beforeAll(async () => {
  await initCrypto();
});

const ALICE = { name: 'Alice', github: null };

describe('secure envelopes', () => {
  it('delivers the payload to a holder of the room key', () => {
    const key = generateRoomKey();

    expect(openEnvelope(key, decoded(sealEnvelope(key, message)))).toEqual(message.payload);
  });

  it('never exposes the payload in the wire bytes', () => {
    const wire = new TextDecoder().decode(sealEnvelope(generateRoomKey(), message));

    expect(wire).not.toContain('let x = 1;');
  });

  it('round-trips large compressible payloads', () => {
    const key = generateRoomKey();
    const payload = new TextEncoder().encode('function f() {}\n'.repeat(5_000));
    const wire = sealEnvelope(key, { ...message, payload });

    expect(wire.length).toBeLessThan(payload.length / 4);
    expect(openEnvelope(key, decoded(wire))).toEqual(payload);
  });

  it('rejects a payload that inflates past the limit', () => {
    const key = generateRoomKey();
    const wire = sealEnvelope(key, { ...message, payload: new Uint8Array(100_000) });

    expect(openEnvelope(key, decoded(wire), 1_000)).toBeNull();
  });

  it.each([
    ['the document id', { docId: 'other-file' }],
    ['the sender', { from: 'mallory' }],
    ['the recipient', { to: 'bob' }],
    ['the message type', { type: 'sync-step2' as const }],
    ['the sequence number', { seq: 2 }],
    ['the room', { roomId: 'other-room' }],
  ])('rejects an envelope whose header was altered in %s', (_label, change) => {
    const key = generateRoomKey();
    const envelope = decoded(sealEnvelope(key, message));
    const altered = decoded(encodeEnvelope({ ...envelope, ...change }));

    expect(openEnvelope(key, altered)).toBeNull();
  });

  it('encodes cleartext control messages that decode and validate', () => {
    const envelope = decoded(
      encodeControlEnvelope({
        type: 'welcome',
        roomId: 'room',
        from: SERVER_ID,
        seq: 0,
        body: {
          role: 'editor',
          participants: [{ userId: 'alice', role: 'host', profile: ALICE }],
        },
      }),
    );

    expect(envelope.nonce).toHaveLength(0);
    expect(decodeControlBody('welcome', envelope.body)).toEqual({
      role: 'editor',
      participants: [{ userId: 'alice', role: 'host', profile: ALICE }],
    });
  });
});
