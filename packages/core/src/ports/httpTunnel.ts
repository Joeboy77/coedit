import { z } from 'zod';
import type { PortStream } from './portStreams.js';

export const MAX_TUNNEL_REQUEST_BYTES = 8 * 1024 * 1024;
export const MAX_TUNNEL_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_TUNNEL_HEADER_BYTES = 64 * 1024;
export const MAX_TUNNEL_HEADERS = 100;
export const TUNNEL_TIMEOUT_MS = 60_000;
export const TUNNEL_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;

const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'host',
  'content-length',
  'accept-encoding',
  'origin',
  'referer',
  'cookie',
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'set-cookie',
  'upgrade',
  'trailer',
  'strict-transport-security',
]);

const headerNameSchema = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/);
const headerValueSchema = z
  .string()
  .max(8_192)
  .regex(/^[^\r\n\0]*$/);

export const tunnelRequestSchema = z.strictObject({
  method: z.enum(TUNNEL_METHODS),
  path: z
    .string()
    .min(1)
    .max(8_192)
    .regex(/^\/[^\s\0]*$/),
  headers: z.array(z.tuple([headerNameSchema, headerValueSchema])).max(MAX_TUNNEL_HEADERS),
  body: z
    .instanceof(Uint8Array)
    .refine((bytes) => bytes.length <= MAX_TUNNEL_REQUEST_BYTES)
    .nullable(),
});

export type TunnelRequest = z.infer<typeof tunnelRequestSchema>;

export interface TunnelResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
}

export class TunnelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TunnelError';
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function join(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function headerEnd(bytes: Uint8Array, from = 0): number {
  for (let index = from; index + 3 < bytes.length; index += 1) {
    if (
      bytes[index] === 13 &&
      bytes[index + 1] === 10 &&
      bytes[index + 2] === 13 &&
      bytes[index + 3] === 10
    ) {
      return index;
    }
  }
  return -1;
}

function lineEnd(bytes: Uint8Array, from: number): number {
  for (let index = from; index + 1 < bytes.length; index += 1) {
    if (bytes[index] === 13 && bytes[index + 1] === 10) {
      return index;
    }
  }
  return -1;
}

export function encodeHttpRequest(request: TunnelRequest, port: number): Uint8Array {
  const lines = [`${request.method} ${request.path} HTTP/1.1`, `Host: localhost:${String(port)}`];
  for (const [name, value] of request.headers) {
    if (!HOP_HEADERS.has(name.toLowerCase())) {
      lines.push(`${name}: ${value}`);
    }
  }
  lines.push('Accept-Encoding: identity', 'Connection: close');
  const body = request.body ?? new Uint8Array();
  if (request.body !== null || !['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    lines.push(`Content-Length: ${String(body.length)}`);
  }
  return join([encoder.encode(`${lines.join('\r\n')}\r\n\r\n`), body]);
}

type Parsed =
  | { readonly state: 'partial' }
  | { readonly state: 'invalid'; readonly reason: string }
  | { readonly state: 'done'; readonly response: TunnelResponse };

interface Head {
  readonly status: number;
  readonly statusText: string;
  readonly headers: [string, string][];
  readonly bodyStart: number;
}

function parseHead(bytes: Uint8Array, from: number): Head | 'partial' | 'invalid' {
  const end = headerEnd(bytes, from);
  if (end === -1) {
    return bytes.length - from > MAX_TUNNEL_HEADER_BYTES ? 'invalid' : 'partial';
  }
  if (end - from > MAX_TUNNEL_HEADER_BYTES) {
    return 'invalid';
  }
  const [statusLine = '', ...headerLines] = decoder.decode(bytes.subarray(from, end)).split('\r\n');
  const match = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/.exec(statusLine);
  if (match === null || headerLines.length > MAX_TUNNEL_HEADERS) {
    return 'invalid';
  }
  const headers: [string, string][] = [];
  for (const line of headerLines) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      return 'invalid';
    }
    headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return {
    status: Number(match[1]),
    statusText: match[2] ?? '',
    headers,
    bodyStart: end + 4,
  };
}

function headerValue(headers: readonly (readonly [string, string])[], name: string): string | null {
  return headers.find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
}

function dechunk(bytes: Uint8Array): Uint8Array | 'partial' | 'invalid' {
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (;;) {
    const end = lineEnd(bytes, offset);
    if (end === -1) {
      return 'partial';
    }
    const sizeText = decoder.decode(bytes.subarray(offset, end)).split(';')[0]?.trim() ?? '';
    if (!/^[0-9a-fA-F]{1,8}$/.test(sizeText)) {
      return 'invalid';
    }
    const size = Number.parseInt(sizeText, 16);
    const start = end + 2;
    if (size === 0) {
      return join(parts);
    }
    if (bytes.length < start + size + 2) {
      return 'partial';
    }
    parts.push(bytes.subarray(start, start + size));
    offset = start + size + 2;
  }
}

function cleanHeaders(headers: readonly [string, string][]): [string, string][] {
  return headers.filter(([name]) => !DROPPED_RESPONSE_HEADERS.has(name.toLowerCase()));
}

export function parseHttpResponse(bytes: Uint8Array, method: string, closed: boolean): Parsed {
  let from = 0;
  for (;;) {
    const head = parseHead(bytes, from);
    if (head === 'partial') {
      return closed ? { state: 'invalid', reason: 'incomplete' } : { state: 'partial' };
    }
    if (head === 'invalid') {
      return { state: 'invalid', reason: 'malformed' };
    }
    if (head.status >= 100 && head.status < 200) {
      from = head.bodyStart;
      continue;
    }
    const done = (body: Uint8Array): Parsed => ({
      state: 'done',
      response: {
        status: head.status,
        statusText: head.statusText,
        headers: cleanHeaders(head.headers),
        body,
      },
    });
    const rest = bytes.subarray(head.bodyStart);
    if (method === 'HEAD' || head.status === 204 || head.status === 304) {
      return done(new Uint8Array());
    }
    const encoding = headerValue(head.headers, 'transfer-encoding');
    if (encoding?.toLowerCase().includes('chunked') === true) {
      const body = dechunk(rest);
      if (body === 'invalid') {
        return { state: 'invalid', reason: 'malformed' };
      }
      if (body === 'partial') {
        return closed ? { state: 'invalid', reason: 'incomplete' } : { state: 'partial' };
      }
      return done(body);
    }
    const lengthText = headerValue(head.headers, 'content-length');
    if (lengthText !== null) {
      if (!/^\d{1,12}$/.test(lengthText)) {
        return { state: 'invalid', reason: 'malformed' };
      }
      const length = Number(lengthText);
      if (length > MAX_TUNNEL_RESPONSE_BYTES) {
        return { state: 'invalid', reason: 'too_large' };
      }
      if (rest.length >= length) {
        return done(rest.slice(0, length));
      }
      return closed ? { state: 'invalid', reason: 'incomplete' } : { state: 'partial' };
    }
    return closed ? done(rest.slice()) : { state: 'partial' };
  }
}

const FAILURE_TEXT: Readonly<Record<string, string>> = {
  incomplete: 'The host’s server closed the connection early.',
  malformed: 'The host’s server sent a response CoEdit could not read.',
  too_large: 'The response from the host’s server is too large to open in the browser.',
  timeout: 'The host’s server did not answer in time.',
  refused: 'Nothing is listening on that port on the host’s computer.',
  not_shared: 'The host stopped sharing that port.',
  too_many: 'Too many connections are open to the host’s port. Try again in a moment.',
  ended: 'The session ended.',
  failed: 'The host could not reach that port.',
};

export function tunnelFailureText(reason: string): string {
  return FAILURE_TEXT[reason] ?? FAILURE_TEXT['failed'] ?? '';
}

export function exchangeHttp(
  stream: PortStream,
  request: TunnelRequest,
  timeoutMs = TUNNEL_TIMEOUT_MS,
): Promise<TunnelResponse> {
  return new Promise<TunnelResponse>((resolve, reject) => {
    const parts: Uint8Array[] = [];
    let size = 0;
    let settled = false;
    const settle = (outcome: TunnelResponse | TunnelError): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stream.end();
      if (outcome instanceof TunnelError) {
        reject(outcome);
      } else {
        resolve(outcome);
      }
    };
    const check = (closed: boolean): void => {
      const parsed = parseHttpResponse(join(parts), request.method, closed);
      if (parsed.state === 'done') {
        settle(parsed.response);
      } else if (parsed.state === 'invalid') {
        settle(new TunnelError(tunnelFailureText(parsed.reason)));
      }
    };
    const timer = setTimeout(() => {
      settle(new TunnelError(tunnelFailureText('timeout')));
    }, timeoutMs);
    stream.onData.on((chunk) => {
      size += chunk.length;
      if (size > MAX_TUNNEL_RESPONSE_BYTES + MAX_TUNNEL_HEADER_BYTES) {
        settle(new TunnelError(tunnelFailureText('too_large')));
        return;
      }
      parts.push(chunk);
      check(false);
    });
    stream.onClose.on((reason) => {
      if (reason === 'done') {
        check(true);
      }
      settle(new TunnelError(tunnelFailureText(reason)));
    });
    stream.write(encodeHttpRequest(request, stream.port));
  });
}
