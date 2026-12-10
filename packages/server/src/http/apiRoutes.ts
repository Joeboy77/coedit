import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PROTOCOL_VERSION, roomRestrictionSchema } from '@coedit/protocol';
import { z } from 'zod';
import type { AuditLog, AuditSink } from '../audit.js';
import { authRequestSchema, type AuthService, type Identity } from '../auth/authService.js';
import type { VerifyGitHub } from '../auth/github.js';
import { OidcError, type OidcClient } from '../auth/oidc.js';
import {
  createRoomDenial,
  policyInfo,
  policyInfoWithAi,
  signInDenial,
  type RelayPolicy,
} from '../policy.js';
import type { RateLimiter } from '../rateLimiter.js';
import type { RoomDirectory } from '../rooms/roomDirectory.js';
import { sendLandingPage, type LandingPageOptions } from './landingPage.js';
import { HttpError, readJson, sendJson, type RequestContext, type Route } from './routing.js';
import { sendNdjson, sendRedirect, sendSsoPage } from './ssoPages.js';
import type { WebClient } from './webClient.js';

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
  readonly webClient: WebClient | null;
  readonly policy: RelayPolicy;
  readonly audit: AuditSink;
  readonly auditLog: AuditLog | null;
  readonly auditExportToken: string | null;
  readonly oidc: OidcClient | null;
}

const roomSettingsSchema = z
  .strictObject({
    keepAlive: z.boolean().optional(),
    restriction: roomRestrictionSchema.nullable().optional(),
  })
  .refine((settings) => settings.keepAlive !== undefined || settings.restriction !== undefined);

const ssoBeginSchema = z.strictObject({ publicKey: z.string().min(1).max(128) });

function sameSecret(expected: string, actual: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}

function timeParam(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const at = Date.parse(value);
  if (Number.isNaN(at)) {
    throw new HttpError(400, 'invalid_request');
  }
  return at;
}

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

  const requireOidc = (): OidcClient => {
    if (dependencies.oidc === null) {
      throw new HttpError(404, 'sso_unavailable');
    }
    return dependencies.oidc;
  };

  const requireWebClient = (): WebClient => {
    if (dependencies.webClient === null) {
      throw new HttpError(404, 'web_client_unavailable');
    }
    return dependencies.webClient;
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
        const denial = signInDenial(dependencies.policy, result.claims);
        if (denial !== null) {
          dependencies.audit.record({
            event: 'sign_in_denied',
            userId: result.userId,
            claims: result.claims,
            reason: denial,
          });
          throw new HttpError(403, denial);
        }
        sendJson(response, 200, {
          token: result.token,
          userId: result.userId,
          expiresAt: result.expiresAt,
        });
      },
    },
    {
      method: 'POST',
      path: '/v1/rooms',
      handle: (context) => {
        const identity = identify(context);
        limited(dependencies.roomLimiter, [`user:${identity.userId}`, `ip:${context.address}`]);
        const denial = createRoomDenial(dependencies.policy, identity.claims);
        if (denial !== null) {
          dependencies.audit.record({
            event: 'room_create_denied',
            userId: identity.userId,
            claims: identity.claims,
            reason: denial,
          });
          throw new HttpError(403, denial);
        }
        const room = directory.create(identity.userId);
        if (room === null) {
          throw new HttpError(503, 'server_full', { 'retry-after': '60' });
        }
        dependencies.audit.record({
          event: 'room_created',
          roomId: room.roomId,
          userId: identity.userId,
          claims: identity.claims,
        });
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
        dependencies.audit.record({ event: 'room_deleted', roomId });
        sendJson(context.response, 204, null);
      },
    },
    {
      method: 'PATCH',
      path: '/v1/rooms/:roomId',
      handle: async (context) => {
        const roomId = requireHost(context);
        const { keepAlive, restriction } = parse(
          roomSettingsSchema,
          await readJson(context.request),
        );
        if (keepAlive !== undefined) {
          if (
            (keepAlive && !dependencies.policy.keepAlive) ||
            !(await dependencies.setKeepAlive(roomId, keepAlive))
          ) {
            throw new HttpError(501, 'keep_alive_unavailable');
          }
        }
        if (restriction !== undefined) {
          directory.setRestriction(roomId, restriction);
          dependencies.audit.record({
            event: 'room_restricted',
            roomId,
            reason:
              restriction === null
                ? 'cleared'
                : `${String(restriction.githubLogins.length)} accounts, ${String(restriction.emailDomains.length)} domains`,
          });
        }
        sendJson(context.response, 200, {
          ...(keepAlive === undefined ? {} : { keepAlive }),
          ...(restriction === undefined ? {} : { restriction }),
        });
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
      path: '/v1/policy',
      handle: ({ response, query }) => {
        sendJson(
          response,
          200,
          query.get('ai') === '1'
            ? policyInfoWithAi(dependencies.policy)
            : policyInfo(dependencies.policy),
        );
      },
    },
    {
      method: 'POST',
      path: '/v1/sso/begin',
      handle: async ({ request, response, address }) => {
        const oidc = requireOidc();
        limited(dependencies.authLimiter, [`ip:${address}`]);
        const { publicKey } = parse(ssoBeginSchema, await readJson(request));
        try {
          sendJson(response, 201, oidc.begin(publicKey));
        } catch (error) {
          if (error instanceof OidcError) {
            throw new HttpError(503, error.code, { 'retry-after': '60' });
          }
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: '/v1/sso/start/:flowId',
      handle: async ({ response, params }) => {
        const oidc = requireOidc();
        try {
          sendRedirect(response, await oidc.authorizationUrl(params['flowId'] ?? ''));
        } catch (error) {
          if (error instanceof OidcError) {
            sendSsoPage(response, false, dependencies.policy.sso?.name ?? 'single sign-on');
            return;
          }
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: '/v1/sso/callback',
      handle: async ({ response, query }) => {
        const oidc = requireOidc();
        const name = dependencies.policy.sso?.name ?? 'single sign-on';
        const state = query.get('state') ?? '';
        const code = query.get('code');
        if (code === null) {
          oidc.fail(state, query.get('error') ?? 'denied');
          sendSsoPage(response, false, name);
          return;
        }
        try {
          await oidc.complete(state, code);
          sendSsoPage(response, true, name);
        } catch (error) {
          if (error instanceof OidcError) {
            sendSsoPage(response, false, name);
            return;
          }
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: '/v1/sso/flows/:flowId',
      handle: ({ response, params }) => {
        const status = requireOidc().status(params['flowId'] ?? '');
        if (status === null) {
          throw new HttpError(404, 'flow_not_found');
        }
        if (status.status === 'done') {
          sendJson(response, 200, {
            status: 'done',
            ...auth.issueSsoGrant(status.publicKey, status.identity),
          });
          return;
        }
        sendJson(response, 200, status);
      },
    },
    {
      method: 'GET',
      path: '/v1/audit',
      handle: async ({ request, response, query }) => {
        const log = dependencies.auditLog;
        const expected = dependencies.auditExportToken;
        if (log === null || expected === null) {
          throw new HttpError(404, 'not_found');
        }
        const token = bearerToken(request);
        if (token === null || !sameSecret(expected, token)) {
          throw new HttpError(401, 'unauthorized', { 'www-authenticate': 'Bearer' });
        }
        sendNdjson(
          response,
          await log.entries(timeParam(query.get('since')), timeParam(query.get('until'))),
        );
      },
    },
    {
      method: 'GET',
      path: '/w/:roomId',
      handle: ({ response }) => {
        requireWebClient().sendPage(response);
      },
    },
    {
      method: 'GET',
      path: '/w/assets/app.js',
      handle: ({ request, response }) => {
        requireWebClient().sendAsset(request, response, 'app.js');
      },
    },
    {
      method: 'GET',
      path: '/w/assets/app.css',
      handle: ({ request, response }) => {
        requireWebClient().sendAsset(request, response, 'app.css');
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
