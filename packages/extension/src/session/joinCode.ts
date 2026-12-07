import { decodeRoomKey, encodeRoomKey } from '@coedit/protocol';

export interface JoinCode {
  readonly roomId: string;
  readonly key: Uint8Array;
}

const JOIN_CODE_PATTERN = /^([A-Za-z0-9_-]{1,64})#k=([A-Za-z0-9_-]+)$/;

export function formatJoinCode(code: JoinCode): string {
  return `${code.roomId}#k=${encodeRoomKey(code.key)}`;
}

export function parseJoinCode(text: string): JoinCode | null {
  const match = JOIN_CODE_PATTERN.exec(text.trim());
  const roomId = match?.[1];
  const encodedKey = match?.[2];
  if (roomId === undefined || encodedKey === undefined) {
    return null;
  }
  const key = decodeRoomKey(encodedKey);
  return key === null ? null : { roomId, key };
}
