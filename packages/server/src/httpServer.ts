import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createDispatcher, type Route } from './http/routing.js';

export interface AddressPolicy {
  readonly trustProxy: boolean;
  readonly clientIpHeader?: string;
  readonly proxyHops?: number;
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(',') : value;
}

export function remoteAddress(request: IncomingMessage, policy: AddressPolicy): string {
  if (policy.trustProxy) {
    if (policy.clientIpHeader !== undefined) {
      const named = headerValue(request, policy.clientIpHeader)?.split(',')[0]?.trim();
      if (named !== undefined && named !== '') {
        return named;
      }
    }
    const entries = (headerValue(request, 'x-forwarded-for') ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    const hops = Math.max(1, policy.proxyHops ?? 1);
    const appended = entries.at(-hops);
    if (appended !== undefined && entries.length >= hops) {
      return appended;
    }
  }
  return request.socket.remoteAddress ?? 'unknown';
}

export function createHttpServer(
  routes: readonly Route[],
  addressPolicy: AddressPolicy,
  onError: (error: unknown) => void,
): Server {
  return createServer(
    createDispatcher(routes, (request) => remoteAddress(request, addressPolicy), onError),
  );
}
