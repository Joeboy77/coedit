import { createServer, type IncomingMessage, type Server } from 'node:http';
import { createDispatcher, type Route } from './http/routing.js';

export function remoteAddress(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = request.headers['x-forwarded-for'];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
    if (first !== undefined && first !== '') {
      return first;
    }
  }
  return request.socket.remoteAddress ?? 'unknown';
}

export function createHttpServer(
  routes: readonly Route[],
  trustProxy: boolean,
  onError: (error: unknown) => void,
): Server {
  return createServer(
    createDispatcher(routes, (request) => remoteAddress(request, trustProxy), onError),
  );
}
