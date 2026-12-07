import { pack, unpack } from './compression.js';
import { encodeControlBody, type ControlBody } from './control.js';
import { open, seal } from './crypto.js';
import { encodeEnvelope, encodeHeader, type Envelope, type EnvelopeHeader } from './envelope.js';
import type { ControlType, EncryptedType } from './messageTypes.js';
import { PROTOCOL_VERSION } from './version.js';

export const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export interface EncryptedMessage {
  readonly type: EncryptedType;
  readonly roomId: string;
  readonly docId: string;
  readonly from: string;
  readonly to?: string;
  readonly seq: number;
  readonly payload: Uint8Array;
}

export interface SealOptions {
  readonly alwaysCompress?: boolean;
}

export function sealEnvelope(
  key: Uint8Array,
  message: EncryptedMessage,
  options: SealOptions = {},
): Uint8Array {
  const { payload, ...fields } = message;
  const header: EnvelopeHeader = { v: PROTOCOL_VERSION, ...fields };
  const { nonce, ciphertext } = seal(
    key,
    encodeHeader(header),
    pack(payload, options.alwaysCompress),
  );
  return encodeEnvelope({ ...header, nonce, body: ciphertext });
}

export function openEnvelope(
  key: Uint8Array,
  envelope: Envelope,
  maxPayloadBytes = MAX_PAYLOAD_BYTES,
): Uint8Array | null {
  const { nonce, body, ...header } = envelope;
  const plaintext = open(key, encodeHeader(header), nonce, body);
  return plaintext === null ? null : unpack(plaintext, maxPayloadBytes);
}

export interface ControlMessage<T extends ControlType> {
  readonly type: T;
  readonly roomId: string;
  readonly from: string;
  readonly to?: string;
  readonly seq: number;
  readonly body: ControlBody<T>;
}

export function encodeControlEnvelope<T extends ControlType>(
  message: ControlMessage<T>,
): Uint8Array {
  const { body, ...fields } = message;
  return encodeEnvelope({
    v: PROTOCOL_VERSION,
    ...fields,
    nonce: new Uint8Array(0),
    body: encodeControlBody(message.type, body),
  });
}
