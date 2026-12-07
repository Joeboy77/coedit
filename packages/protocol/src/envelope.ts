import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { z } from 'zod';
import { idSchema, senderSchema } from './ids.js';
import { MESSAGE_TYPES, type MessageType } from './messageTypes.js';
import { PROTOCOL_VERSION } from './version.js';

export const NONCE_BYTES = 24;

export interface EnvelopeHeader {
  readonly v: number;
  readonly type: MessageType;
  readonly roomId: string;
  readonly docId?: string;
  readonly from: string;
  readonly to?: string;
  readonly seq: number;
}

export interface Envelope extends EnvelopeHeader {
  readonly nonce: Uint8Array;
  readonly body: Uint8Array;
}

export type DecodeFailure =
  'malformed' | 'trailing_bytes' | 'unsupported_version' | 'invalid_header' | 'invalid_nonce';

export type DecodeResult =
  | { readonly ok: true; readonly envelope: Envelope }
  | { readonly ok: false; readonly reason: DecodeFailure };

const headerSchema = z.object({
  type: z.enum(MESSAGE_TYPES as [MessageType, ...MessageType[]]),
  roomId: idSchema,
  docId: idSchema.optional(),
  from: senderSchema,
  to: idSchema.optional(),
  seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

function writeHeader(encoder: encoding.Encoder, header: EnvelopeHeader): void {
  encoding.writeVarUint(encoder, header.v);
  encoding.writeVarString(encoder, header.type);
  encoding.writeVarString(encoder, header.roomId);
  encoding.writeVarString(encoder, header.docId ?? '');
  encoding.writeVarString(encoder, header.from);
  encoding.writeVarString(encoder, header.to ?? '');
  encoding.writeVarUint(encoder, header.seq);
}

export function encodeHeader(header: EnvelopeHeader): Uint8Array {
  const encoder = encoding.createEncoder();
  writeHeader(encoder, header);
  return encoding.toUint8Array(encoder);
}

export function encodeEnvelope(envelope: Envelope): Uint8Array {
  const encoder = encoding.createEncoder();
  writeHeader(encoder, envelope);
  encoding.writeVarUint8Array(encoder, envelope.nonce);
  encoding.writeVarUint8Array(encoder, envelope.body);
  return encoding.toUint8Array(encoder);
}

function emptyToUndefined(value: string): string | undefined {
  return value === '' ? undefined : value;
}

export function decodeEnvelope(bytes: Uint8Array): DecodeResult {
  let raw;
  const decoder = decoding.createDecoder(bytes);
  try {
    raw = {
      v: decoding.readVarUint(decoder),
      type: decoding.readVarString(decoder),
      roomId: decoding.readVarString(decoder),
      docId: emptyToUndefined(decoding.readVarString(decoder)),
      from: decoding.readVarString(decoder),
      to: emptyToUndefined(decoding.readVarString(decoder)),
      seq: decoding.readVarUint(decoder),
      nonce: decoding.readVarUint8Array(decoder),
      body: decoding.readVarUint8Array(decoder),
    };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (decoder.pos !== bytes.length) {
    return { ok: false, reason: 'trailing_bytes' };
  }
  if (raw.v !== PROTOCOL_VERSION) {
    return { ok: false, reason: 'unsupported_version' };
  }
  const header = headerSchema.safeParse(raw);
  if (!header.success) {
    return { ok: false, reason: 'invalid_header' };
  }
  if (raw.nonce.length !== 0 && raw.nonce.length !== NONCE_BYTES) {
    return { ok: false, reason: 'invalid_nonce' };
  }
  const { docId, to, ...required } = header.data;
  return {
    ok: true,
    envelope: {
      v: raw.v,
      ...required,
      ...(docId === undefined ? {} : { docId }),
      ...(to === undefined ? {} : { to }),
      nonce: raw.nonce,
      body: raw.body,
    },
  };
}
