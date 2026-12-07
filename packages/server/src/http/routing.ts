import type { IncomingMessage, ServerResponse } from 'node:http';

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export const MAX_BODY_BYTES = 16_384;

export interface RequestContext {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly address: string;
}

export interface Route {
  readonly method: HttpMethod;
  readonly path: string;
  readonly handle: (context: RequestContext) => Promise<void> | void;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly headers: Readonly<Record<string, string>> = {},
  ) {
    super(code);
    this.name = 'HttpError';
  }
}

const jsonHeaders = {
  'cache-control': 'no-store',
  'content-type': 'application/json; charset=utf-8',
  'x-content-type-options': 'nosniff',
};

export function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  response.writeHead(status, { ...jsonHeaders, ...headers });
  response.end(status === 204 ? undefined : JSON.stringify(body));
}

export function readJson(request: IncomingMessage): Promise<unknown> {
  const contentType = request.headers['content-type'] ?? '';
  if (!/^application\/json\b/i.test(contentType)) {
    return Promise.reject(new HttpError(415, 'unsupported_media_type'));
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflowed = false;
    request.on('data', (chunk: Buffer) => {
      if (overflowed) {
        return;
      }
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        overflowed = true;
        chunks.length = 0;
        reject(new HttpError(413, 'payload_too_large', { connection: 'close' }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (overflowed) {
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid_json'));
      }
    });
    request.on('error', () => {
      reject(new HttpError(400, 'invalid_body'));
    });
  });
}

function matchPath(pattern: string, path: string): Record<string, string> | null {
  const patternParts = pattern.split('/');
  const pathParts = path.split('/');
  if (patternParts.length !== pathParts.length) {
    return null;
  }
  const params: Record<string, string> = {};
  for (const [index, part] of patternParts.entries()) {
    const actual = pathParts[index] ?? '';
    if (part.startsWith(':')) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(actual)) {
        return null;
      }
      params[part.slice(1)] = actual;
    } else if (part !== actual) {
      return null;
    }
  }
  return params;
}

export type AddressOf = (request: IncomingMessage) => string;

export function createDispatcher(
  routes: readonly Route[],
  addressOf: AddressOf,
  onError: (error: unknown) => void,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    const url = new URL(request.url ?? '/', 'http://relay.invalid');
    const matches = routes
      .map((route) => ({ route, params: matchPath(route.path, url.pathname) }))
      .filter(
        (match): match is { route: Route; params: Record<string, string> } => match.params !== null,
      );
    if (matches.length === 0) {
      sendJson(response, 404, { error: 'not_found' });
      return;
    }
    const match = matches.find((candidate) => candidate.route.method === request.method);
    if (match === undefined) {
      const allowed = matches.map((candidate) => candidate.route.method).join(', ');
      sendJson(response, 405, { error: 'method_not_allowed' }, { allow: allowed });
      return;
    }
    const context: RequestContext = {
      request,
      response,
      params: match.params,
      query: url.searchParams,
      address: addressOf(request),
    };
    Promise.resolve()
      .then(() => match.route.handle(context))
      .catch((error: unknown) => {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        if (error instanceof HttpError) {
          if (error.headers['connection'] === 'close') {
            response.once('finish', () => {
              request.destroy();
            });
          }
          sendJson(response, error.status, { error: error.code }, error.headers);
          return;
        }
        onError(error);
        sendJson(response, 500, { error: 'internal_error' });
      });
  };
}
