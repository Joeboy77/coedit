import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { PROTOCOL_VERSION } from '@coedit/protocol';

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

interface Route {
  readonly method: HttpMethod;
  readonly path: string;
  readonly handle: (request: IncomingMessage, response: ServerResponse) => void;
}

const baseHeaders = {
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, { ...baseHeaders, ...headers });
  response.end(JSON.stringify(body));
}

const routes: readonly Route[] = [
  {
    method: 'GET',
    path: '/v1/health',
    handle: (_request, response) => {
      sendJson(response, 200, { status: 'ok', protocolVersion: PROTOCOL_VERSION });
    },
  },
];

function pathOf(request: IncomingMessage): string {
  return new URL(request.url ?? '/', 'http://relay.invalid').pathname;
}

function dispatch(request: IncomingMessage, response: ServerResponse): void {
  const path = pathOf(request);
  const candidates = routes.filter((route) => route.path === path);
  if (candidates.length === 0) {
    sendJson(response, 404, { error: 'not_found' });
    return;
  }
  const route = candidates.find((candidate) => candidate.method === request.method);
  if (route === undefined) {
    const allowed = candidates.map((candidate) => candidate.method).join(', ');
    sendJson(response, 405, { error: 'method_not_allowed' }, { allow: allowed });
    return;
  }
  route.handle(request, response);
}

export function createHttpServer(): Server {
  return createServer(dispatch);
}
