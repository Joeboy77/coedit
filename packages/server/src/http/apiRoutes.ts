import type { IncomingMessage } from 'node:http';
import { PROTOCOL_VERSION } from '@coedit/protocol';
import { z } from 'zod';
import { authRequestSchema, type AuthService, type Identity } from '../auth/authService.js';
import type { VerifyGitHub } from '../auth/github.js';
import type { RateLimiter } from '../rateLimiter.js';
import type { RoomDirectory } from '../rooms/roomDirectory.js';
import { sendLandingPage, type LandingPageOptions } from './landingPage.js';
import { HttpError, readJson, sendJson, type RequestContext, type Route } from './routing.js';

export const MAX_INVITE_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface ApiDependencies {
  readonly auth: AuthService;
  readonly verifyGitHub: VerifyGitHub;
  readonly directory: RoomDirectory;
  readonly authLimiter: RateLimiter;
  readonly roomLimiter: RateLimiter;
  readonly onRoomDeleted: (roomId: string) => void;
  readonly setKeepAlive: (roomId: string, keepAlive: boolean) => Promise<boolean>;
  readonly landing: LandingPageOptions;
}

const roomSettingsSchema = z.strictObject({ keepAlive: z.boolean() });

const inviteRequestSchema = z.strictObject({
  ttlSeconds: z.number().int().positive().max(MAX_INVITE_TTL_SECONDS).nullable(),
});

function bearerToken(request: IncomingMessage): string | null {
  const match = /^Bearer ([A-Za-z0-9_.-]{1,2048})$/.exec(request.headers.authorization ?? '');
  return match?.[1] ?? null;
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, 'invalid_request');
  }
  return result.data;
}

function limited(limiter: RateLimiter, keys: readonly string[]): void {
  if (!limiter.takeAll(keys)) {
    throw new HttpError(429, 'rate_limited', { 'retry-after': '60' });
  }
}

export function apiRoutes(dependencies: ApiDependencies): Route[] {
  const { auth, directory } = dependencies;

  const identify = (context: RequestContext): Identity => {
    const token = bearerToken(context.request);
    const identity = token === null ? null : auth.identify(token);
    if (identity === null) {
      throw new HttpError(401, 'unauthorized', { 'www-authenticate': 'Bearer' });
    }
    return identity;
  };

  const requireHost = (context: RequestContext): string => {
    const identity = identify(context);
    const roomId = context.params['roomId'] ?? '';
    const check = directory.checkHost(roomId, identity.userId);
    if (check === 'not_found') {
      throw new HttpError(404, 'room_not_found');
    }
    if (check === 'forbidden') {
      throw new HttpError(403, 'forbidden');
    }
    return roomId;
  };

  return [
    {
      method: 'GET',
      path: '/v1/health',
      handle: ({ response }) => {
        sendJson(response, 200, { status: 'ok', protocolVersion: PROTOCOL_VERSION });
      },
    },
    {
      method: 'POST',
      path: '/v1/auth/challenge',
      handle: ({ response, address }) => {
        limited(dependencies.authLimiter, [`ip:${address}`]);
        sendJson(response, 200, auth.issueChallenge());
      },
    },
    {
      method: 'POST',
      path: '/v1/auth',
      handle: async ({ request, response, address }) => {
        limited(dependencies.authLimiter, [`ip:${address}`]);
        const body = parse(authRequestSchema, await readJson(request));
        let github = null;
        if (body.githubToken !== undefined) {
          github = await dependencies.verifyGitHub(body.githubToken);
          if (github === null) {
            throw new HttpError(401, 'invalid_github_token');
          }
        }
        const result = auth.authenticate(body, github);
        if (typeof result === 'string') {
          throw new HttpError(401, result);
        }
        sendJson(response, 200, result);
      },
    },
    {
      method: 'POST',
      path: '/v1/rooms',
      handle: (context) => {
        const identity = identify(context);
        limited(dependencies.roomLimiter, [`user:${identity.userId}`, `ip:${context.address}`]);
        const room = directory.create(identity.userId);
        if (room === null) {
          throw new HttpError(503, 'server_full', { 'retry-after': '60' });
        }
        sendJson(context.response, 201, room);
      },
    },
    {
      method: 'DELETE',
      path: '/v1/rooms/:roomId',
      handle: (context) => {
        const roomId = requireHost(context);
        dependencies.onRoomDeleted(roomId);
        directory.delete(roomId);
        sendJson(context.response, 204, null);
      },
    },
    {
      method: 'PATCH',
      path: '/v1/rooms/:roomId',
      handle: async (context) => {
        const roomId = requireHost(context);
        const { keepAlive } = parse(roomSettingsSchema, await readJson(context.request));
        if (!(await dependencies.setKeepAlive(roomId, keepAlive))) {
          throw new HttpError(501, 'keep_alive_unavailable');
        }
        sendJson(context.response, 200, { keepAlive });
      },
    },
    {
      method: 'POST',
      path: '/v1/rooms/:roomId/invites',
      handle: async (context) => {
        const roomId = requireHost(context);
        const { ttlSeconds } = parse(inviteRequestSchema, await readJson(context.request));
        const invite = directory.createInvite(
          roomId,
          ttlSeconds === null ? null : ttlSeconds * 1_000,
        );
        if (invite === null) {
          throw new HttpError(409, 'too_many_invites');
        }
        sendJson(context.response, 201, invite);
      },
    },
    {
      method: 'DELETE',
      path: '/v1/rooms/:roomId/invites/:inviteId',
      handle: (context) => {
        const roomId = requireHost(context);
        if (!directory.revokeInvite(roomId, context.params['inviteId'] ?? '')) {
          throw new HttpError(404, 'invite_not_found');
        }
        sendJson(context.response, 204, null);
      },
    },
    {
      method: 'GET',
      path: '/j/:roomId',
      handle: ({ response }) => {
        sendLandingPage(response, dependencies.landing);
      },
    },
  ];
}
