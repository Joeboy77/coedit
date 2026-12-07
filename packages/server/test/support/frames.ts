import {
  encodeControlEnvelope,
  encodeEnvelope,
  NONCE_BYTES,
  PROTOCOL_VERSION,
  type EncryptedType,
} from '@coedit/protocol';

export const SECRET_MARKER = 'SECRET-MARKER-7f3a';

export function helloFrame(
  roomId: string,
  userId: string,
  protocolVersion = PROTOCOL_VERSION,
): Uint8Array {
  return encodeControlEnvelope({
    type: 'hello',
    roomId,
    from: userId,
    seq: 0,
    body: { protocolVersion, clientVersion: 'test' },
  });
}

export interface DataFrameFields {
  readonly roomId: string;
  readonly from: string;
  readonly to?: string;
  readonly docId?: string;
  readonly type?: EncryptedType;
  readonly nonceBytes?: number;
}

export function dataFrame(fields: DataFrameFields): Uint8Array {
  return encodeEnvelope({
    v: PROTOCOL_VERSION,
    type: fields.type ?? 'doc-update',
    roomId: fields.roomId,
    from: fields.from,
    ...(fields.to === undefined ? {} : { to: fields.to }),
    ...(fields.docId === undefined ? {} : { docId: fields.docId }),
    seq: 1,
    nonce: new Uint8Array(fields.nonceBytes ?? NONCE_BYTES),
    body: new TextEncoder().encode(SECRET_MARKER),
  });
}
