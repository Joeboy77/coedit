import {
  encodeControlEnvelope,
  encodeEnvelope,
  NONCE_BYTES,
  PROTOCOL_VERSION,
  type ClientControlType,
  type ControlBody,
  type Credential,
  type EncryptedType,
} from '@coedit/protocol';

export const SECRET_MARKER = 'SECRET-MARKER-7f3a';

export interface HelloFields {
  readonly roomId: string;
  readonly userId: string;
  readonly token: string;
  readonly credential: Credential;
  readonly protocolVersion?: number;
}

export function helloFrame(fields: HelloFields): Uint8Array {
  return encodeControlEnvelope({
    type: 'hello',
    roomId: fields.roomId,
    from: fields.userId,
    seq: 0,
    body: {
      protocolVersion: fields.protocolVersion ?? PROTOCOL_VERSION,
      clientVersion: 'test',
      token: fields.token,
      credential: fields.credential,
    },
  });
}

export function controlFrame<T extends ClientControlType>(
  roomId: string,
  from: string,
  type: T,
  body: ControlBody<T>,
): Uint8Array {
  return encodeControlEnvelope({ type, roomId, from, seq: 1, body });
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
