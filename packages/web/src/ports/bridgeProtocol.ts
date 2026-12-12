import { z } from 'zod';

export const PORTS_READY = 'coedit-ports-ready';
export const PORTS_CHANNEL = 'coedit-ports-channel';
export const PORTS_CLOSED = 'coedit-ports-closed';
export const PORTS_FETCH = 'coedit-ports-fetch';
export const PORTS_PAGE = '/coedit-ports.html';
export const PORTS_SCRIPT = '/coedit-ports.js';
export const PORTS_WORKER = '/coedit-ports-sw.js';
export const PORTS_STYLE = '/coedit-ports.css';
export const PORT_PREFIX = '/p/';
export const MAX_BRIDGE_IN_FLIGHT = 16;
export const BRIDGE_TIMEOUT_MS = 70_000;
export const MAX_BRIDGE_BODY_BYTES = 32 * 1024 * 1024;

const portSchema = z.number().int().min(1).max(65_535);
const headersSchema = z.array(z.tuple([z.string().max(256), z.string().max(8_192)])).max(100);
const bodySchema = z
  .instanceof(ArrayBuffer)
  .refine((body) => body.byteLength <= MAX_BRIDGE_BODY_BYTES)
  .nullable();

export const readySchema = z.strictObject({ type: z.literal(PORTS_READY), port: portSchema });

export const channelSchema = z.strictObject({ type: z.literal(PORTS_CHANNEL), port: portSchema });

export const closedSchema = z.strictObject({ type: z.literal(PORTS_CLOSED) });

export const bridgeRequestSchema = z.strictObject({
  type: z.literal(PORTS_FETCH),
  id: z.number().int().nonnegative(),
  port: portSchema,
  method: z.string().max(16),
  path: z.string().max(8_192),
  headers: headersSchema,
  body: bodySchema,
});

export const bridgeAnswerSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    id: z.number().int().nonnegative(),
    ok: z.literal(true),
    status: z.number().int().min(200).max(599),
    statusText: z.string().max(256),
    headers: headersSchema,
    body: bodySchema,
  }),
  z.strictObject({
    id: z.number().int().nonnegative(),
    ok: z.literal(false),
    error: z.string().max(500),
  }),
]);

export type BridgeRequest = z.infer<typeof bridgeRequestSchema>;
export type BridgeAnswer = z.infer<typeof bridgeAnswerSchema>;

export function windowFromPath(pathname: string): string | null {
  return /^\/p\/([A-Za-z0-9_-]{16,64})(?:\/|$)/.exec(pathname)?.[1] ?? null;
}

export function tunnelPath(pathname: string, search: string): string {
  const windowId = windowFromPath(pathname);
  const rest = windowId === null ? pathname : pathname.slice(PORT_PREFIX.length + windowId.length);
  return `${rest.startsWith('/') ? rest : `/${rest}`}${search}`;
}

export function prefixedPath(windowId: string, pathname: string, search: string): string {
  return `${PORT_PREFIX}${windowId}${pathname}${search}`;
}

export function isPortsFile(pathname: string): boolean {
  return [PORTS_PAGE, PORTS_SCRIPT, PORTS_WORKER, PORTS_STYLE].includes(pathname);
}

export function portParameter(search: string): number | null {
  const value = new URLSearchParams(search).get('port');
  if (value === null || !/^\d{1,5}$/.test(value)) {
    return null;
  }
  const port = Number(value);
  return port >= 1 && port <= 65_535 ? port : null;
}

export function windowParameter(search: string): string | null {
  const value = new URLSearchParams(search).get('window');
  return value !== null && /^[A-Za-z0-9_-]{16,64}$/.test(value) ? value : null;
}

export function portsOriginFrom(content: string | null | undefined): string | null {
  if (content === null || content === undefined || content.length === 0) {
    return null;
  }
  try {
    const url = new URL(content);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}
