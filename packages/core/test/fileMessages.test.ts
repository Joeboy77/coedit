import { describe, expect, it } from 'vitest';
import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  isFileMessageType,
  MAX_BLOB_BYTES,
  toBase64,
} from '../src/files/fileMessages.js';

const text = new TextEncoder();

describe('file messages', () => {
  it('round-trip every kind of fs operation', () => {
    for (const operation of [
      { op: 'create', path: 'a.txt', kind: 'file', content: toBase64(text.encode('hi')) },
      { op: 'create', path: 'dir', kind: 'dir' },
      { op: 'rename', from: 'a.txt', to: 'b.txt' },
      { op: 'delete', path: 'b.txt' },
    ] as const) {
      const payload = { requestId: 'r1', operation };
      expect(decodeFilePayload('fs-op', encodeFilePayload('fs-op', payload))).toEqual(payload);
    }
  });

  it('round-trip results and blob answers', () => {
    const failure = { requestId: 'r1', ok: false, error: 'protected' } as const;
    const blob = {
      requestId: 'r2',
      ok: true,
      data: toBase64(new Uint8Array([0, 1, 255])),
    } as const;

    expect(decodeFilePayload('fs-result', encodeFilePayload('fs-result', failure))).toEqual(
      failure,
    );
    expect(decodeFilePayload('blob-data', encodeFilePayload('blob-data', blob))).toEqual(blob);
  });

  it.each([
    ['invalid JSON', 'fs-op', '{'],
    ['an unknown operation', 'fs-op', '{"requestId":"r","operation":{"op":"chmod","path":"a"}}'],
    ['an extra field', 'doc-open', '{"fileId":"f","path":"../x"}'],
    ['a free text error', 'fs-result', '{"requestId":"r","ok":false,"error":"/home/me/.env"}'],
    ['a bad request id', 'save', '{"fileId":"a b"}'],
    ['non base64 data', 'blob-data', '{"requestId":"r","ok":true,"data":"%%"}'],
  ] as const)('reject %s', (_label, type, json) => {
    expect(decodeFilePayload(type, text.encode(json))).toBeNull();
  });

  it('reject blobs over the size limit', () => {
    const data = 'A'.repeat(Math.ceil(MAX_BLOB_BYTES / 3) * 4 + 4);

    expect(
      decodeFilePayload(
        'blob-data',
        text.encode(JSON.stringify({ requestId: 'r', ok: true, data })),
      ),
    ).toBeNull();
  });

  it('recognise file message types', () => {
    expect(isFileMessageType('fs-op')).toBe(true);
    expect(isFileMessageType('doc-update')).toBe(false);
  });

  it('round-trip large binary through base64', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, index) => index % 256);

    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });
});
