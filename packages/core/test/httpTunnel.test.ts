import { initCrypto } from '@coedit/protocol';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  encodeHttpRequest,
  exchangeHttp,
  fromBase64,
  MAX_TUNNEL_RESPONSE_BYTES,
  parseHttpResponse,
  PortStreams,
  splitBytes,
  toBase64,
  tunnelFailureText,
  tunnelRequestSchema,
  writeSharedPorts,
  type ReceivedMessage,
  type TunnelRequest,
} from '../src/index.js';

beforeAll(async () => {
  await initCrypto();
});

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

function get(path = '/'): TunnelRequest {
  return { method: 'GET', path, headers: [], body: null };
}

type Reply = (request: string) => { chunks: string[]; close: boolean; reason?: 'refused' };

function tunnel(reply: Reply) {
  const roomDoc = new Y.Doc();
  writeSharedPorts(roomDoc, new Map([[3000, { port: 3000, label: 'Web' }]]));
  const toGuest = new Emitter<ReceivedMessage>();
  const sent: { type: string; payload: Uint8Array }[] = [];
  const requests = new Map<string, string>();
  const deliver = (type: ReceivedMessage['type'], payload: Uint8Array): void => {
    setTimeout(() => {
      toGuest.emit({ type, docId: 'room', from: 'host', directed: true, payload });
    }, 0);
  };
  const streams = new PortStreams({
    roomId: 'room',
    roomDoc,
    hostUserId: 'host',
    client: {
      onMessage: toGuest,
      send: (type, _docId, payload) => {
        sent.push({ type, payload });
        if (type === 'port-open') {
          const open = decodeFilePayload('port-open', payload);
          if (open !== null) {
            requests.set(open.streamId, '');
          }
        } else if (type === 'port-data') {
          const data = decodeFilePayload('port-data', payload);
          if (data === null) {
            return;
          }
          const text = (requests.get(data.streamId) ?? '') + decoder.decode(fromBase64(data.data));
          requests.set(data.streamId, text);
          if (!text.includes('\r\n\r\n')) {
            return;
          }
          const answer = reply(text);
          for (const chunk of answer.chunks) {
            deliver(
              'port-data',
              encodeFilePayload('port-data', {
                streamId: data.streamId,
                data: toBase64(encoder.encode(chunk)),
              }),
            );
          }
          if (answer.close) {
            deliver(
              'port-close',
              encodeFilePayload('port-close', {
                streamId: data.streamId,
                reason: answer.reason ?? 'done',
              }),
            );
          }
        }
      },
    },
  });
  cleanups.push(() => {
    streams.dispose();
  });
  return { streams, sent, requests, roomDoc };
}

describe('the HTTP tunnel', () => {
  it('sends a request with a fixed host and reads a response with a length', async () => {
    const { streams, requests } = tunnel(() => ({
      chunks: ['HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 5\r\n\r\nhel', 'lo'],
      close: false,
    }));
    const response = await exchangeHttp(streams.open(3000), {
      method: 'GET',
      path: '/index.html?x=1',
      headers: [
        ['Accept', 'text/html'],
        ['Host', 'evil.example'],
        ['Cookie', 'a=b'],
      ],
      body: null,
    });
    expect(response.status).toBe(200);
    expect(decoder.decode(response.body)).toBe('hello');
    expect(response.headers).toEqual([['Content-Type', 'text/html']]);
    const request = [...requests.values()][0] ?? '';
    expect(request.startsWith('GET /index.html?x=1 HTTP/1.1\r\nHost: localhost:3000\r\n')).toBe(
      true,
    );
    expect(request).toContain('Accept: text/html');
    expect(request).toContain('Connection: close');
    expect(request).not.toContain('evil.example');
    expect(request).not.toContain('Cookie');
  });

  it('reads chunked bodies, skips interim responses and reads to the close', async () => {
    const chunked = tunnel(() => ({
      chunks: [
        'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n',
        '3\r\nabc\r\n2;ext=1\r\nde\r\n0\r\n\r\n',
      ],
      close: false,
    }));
    const created = await exchangeHttp(chunked.streams.open(3000), {
      method: 'POST',
      path: '/items',
      headers: [],
      body: encoder.encode('{}'),
    });
    expect(created.status).toBe(201);
    expect(created.statusText).toBe('Created');
    expect(decoder.decode(created.body)).toBe('abcde');
    expect([...chunked.requests.values()][0]).toContain('Content-Length: 2\r\n\r\n{}');

    const untilClose = tunnel(() => ({
      chunks: ['HTTP/1.0 200 OK\r\n\r\nall of it'],
      close: true,
    }));
    const response = await exchangeHttp(untilClose.streams.open(3000), get());
    expect(decoder.decode(response.body)).toBe('all of it');
  });

  it('explains failures', async () => {
    const refused = tunnel(() => ({ chunks: [], close: true, reason: 'refused' }));
    await expect(exchangeHttp(refused.streams.open(3000), get())).rejects.toThrow(
      tunnelFailureText('refused'),
    );
    const early = tunnel(() => ({
      chunks: ['HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nshort'],
      close: true,
    }));
    await expect(exchangeHttp(early.streams.open(3000), get())).rejects.toThrow(
      tunnelFailureText('incomplete'),
    );
    const garbage = tunnel(() => ({ chunks: ['nonsense\r\n\r\n'], close: false }));
    await expect(exchangeHttp(garbage.streams.open(3000), get())).rejects.toThrow(
      tunnelFailureText('malformed'),
    );
    const silent = tunnel(() => ({ chunks: [], close: false }));
    await expect(exchangeHttp(silent.streams.open(3000), get(), 20)).rejects.toThrow(
      tunnelFailureText('timeout'),
    );
    expect(() => silent.streams.open(4000)).toThrow('not sharing port 4000');
    expect(tunnelFailureText('unknown')).toBe(tunnelFailureText('failed'));
  });

  it('closes streams when the host stops sharing the port or the guest leaves', async () => {
    const { streams, roomDoc, sent } = tunnel(() => ({ chunks: [], close: false }));
    const stream = streams.open(3000);
    const ended: string[] = [];
    stream.onClose.on((reason) => {
      ended.push(reason);
    });
    writeSharedPorts(roomDoc, new Map());
    expect(ended).toEqual(['not_shared']);
    expect(sent.at(-1)?.type).toBe('port-close');
    const pending = exchangeHttp(
      (() => {
        writeSharedPorts(roomDoc, new Map([[3000, { port: 3000, label: 'Web' }]]));
        return streams.open(3000);
      })(),
      get(),
    );
    streams.dispose();
    await expect(pending).rejects.toThrow(tunnelFailureText('ended'));
    expect(() => streams.open(3000)).toThrow('The session ended.');
  });
});

describe('HTTP parsing', () => {
  it('handles bodiless answers and limits', () => {
    const head = parseHttpResponse(
      encoder.encode('HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\n'),
      'HEAD',
      false,
    );
    expect(head.state).toBe('done');
    const notModified = parseHttpResponse(encoder.encode('HTTP/1.1 304 \r\n\r\n'), 'GET', false);
    expect(notModified.state === 'done' && notModified.response.status).toBe(304);
    expect(
      parseHttpResponse(
        encoder.encode(
          `HTTP/1.1 200 OK\r\nContent-Length: ${String(MAX_TUNNEL_RESPONSE_BYTES + 1)}\r\n\r\n`,
        ),
        'GET',
        false,
      ),
    ).toEqual({ state: 'invalid', reason: 'too_large' });
    expect(
      parseHttpResponse(
        encoder.encode('HTTP/1.1 200 OK\r\nContent-Length: x\r\n\r\n'),
        'GET',
        false,
      ),
    ).toEqual({ state: 'invalid', reason: 'malformed' });
    expect(
      parseHttpResponse(encoder.encode('HTTP/1.1 200 OK\r\nBad header\r\n\r\n'), 'GET', false),
    ).toEqual({ state: 'invalid', reason: 'malformed' });
    expect(
      parseHttpResponse(
        encoder.encode('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n'),
        'GET',
        false,
      ),
    ).toEqual({ state: 'invalid', reason: 'malformed' });
    expect(
      parseHttpResponse(
        encoder.encode('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nab'),
        'GET',
        true,
      ),
    ).toEqual({ state: 'invalid', reason: 'incomplete' });
    expect(parseHttpResponse(encoder.encode('HTTP/1.1 200'), 'GET', false)).toEqual({
      state: 'partial',
    });
    expect(parseHttpResponse(new Uint8Array(70 * 1024).fill(65), 'GET', false)).toEqual({
      state: 'invalid',
      reason: 'malformed',
    });
  });

  it('validates requests and drops headers the host should not see', () => {
    expect(tunnelRequestSchema.safeParse(get('/a b')).success).toBe(false);
    expect(tunnelRequestSchema.safeParse({ ...get(), method: 'CONNECT' }).success).toBe(false);
    expect(
      tunnelRequestSchema.safeParse({ ...get(), headers: [['X-A', 'one\r\nInjected: yes']] })
        .success,
    ).toBe(false);
    expect(tunnelRequestSchema.safeParse(get('/ok?q=1')).success).toBe(true);
    const text = decoder.decode(
      encodeHttpRequest(
        { method: 'DELETE', path: '/x', headers: [['Origin', 'o']], body: null },
        8,
      ),
    );
    expect(text).toContain('Content-Length: 0');
    expect(text).not.toContain('Origin');
    expect(splitBytes(new Uint8Array(5), 2).map((chunk) => chunk.length)).toEqual([2, 2, 1]);
  });
});
