import {
  AI_POLICY_QUERY,
  authAudience,
  fromBase64Url,
  idSchema,
  OPEN_AI_POLICY,
  relayPolicyInfoSchema,
  relayPolicyWithAiSchema,
  signChallenge,
  ssoFlowSchema,
  ssoFlowStatusSchema,
  toBase64Url,
  type AiPolicyInfo,
  type DeviceKeyPair,
  type RelayPolicyInfo,
  type RoomRestriction,
  type SsoFlow,
  type SsoFlowStatus,
} from '@coedit/protocol';
import { z } from 'zod';

export interface HttpResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export type HttpFetch = (url: string, request: HttpRequest) => Promise<HttpResponse>;

const challengeSchema = z.object({ challenge: z.string().min(1), expiresAt: z.number() });
const sessionSchema = z.object({
  token: z.string().min(1),
  userId: idSchema,
  expiresAt: z.number(),
});
const keepAliveSchema = z.object({ keepAlive: z.boolean() });
const inviteSchema = z.object({
  inviteId: idSchema,
  inviteToken: z.string().min(1),
  expiresAt: z.number().nullable(),
});
const roomSchema = z.object({
  roomId: idSchema,
  hostToken: z.string().min(1),
  invite: inviteSchema,
});
const errorSchema = z.object({ error: z.string() });
const restrictionResultSchema = z.object({});

export const OPEN_RELAY_POLICY: RelayPolicyInfo = {
  signIn: 'open',
  createRooms: 'anyone',
  sso: null,
  githubScopes: [],
};

export interface RelayCredentials {
  readonly githubToken?: string | undefined;
  readonly ssoToken?: string | undefined;
}

export type RelaySession = z.infer<typeof sessionSchema>;
export type RelayInvite = z.infer<typeof inviteSchema>;
export type CreatedRoom = z.infer<typeof roomSchema>;

export class RelayApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`The CoEdit server answered ${String(status)} ${code}.`);
    this.name = 'RelayApiError';
  }
}

export function httpBaseUrl(serverUrl: string): string {
  return serverUrl.replace(/\/+$/, '');
}

export class RelayApi {
  constructor(
    private readonly serverUrl: string,
    private readonly fetch: HttpFetch,
  ) {}

  async authenticate(
    keys: DeviceKeyPair,
    name: string,
    credentials: RelayCredentials = {},
  ): Promise<RelaySession> {
    const { githubToken, ssoToken } = credentials;
    const { challenge } = await this.call('POST', '/v1/auth/challenge', challengeSchema, null);
    return this.call('POST', '/v1/auth', sessionSchema, null, {
      publicKey: toBase64Url(keys.publicKey),
      challenge,
      signature: toBase64Url(
        signChallenge(keys.secretKey, authAudience(this.serverUrl), challenge),
      ),
      name,
      ...(githubToken === undefined ? {} : { githubToken }),
      ...(ssoToken === undefined ? {} : { ssoToken }),
    });
  }

  async policy(): Promise<RelayPolicyInfo> {
    try {
      return await this.call('GET', '/v1/policy', relayPolicyInfoSchema, null);
    } catch (error) {
      if (error instanceof RelayApiError && error.status === 404) {
        return OPEN_RELAY_POLICY;
      }
      throw error;
    }
  }

  async aiPolicy(): Promise<AiPolicyInfo> {
    try {
      const policy = await this.call(
        'GET',
        `/v1/policy?${AI_POLICY_QUERY}`,
        relayPolicyWithAiSchema,
        null,
      );
      return policy.ai ?? OPEN_AI_POLICY;
    } catch (error) {
      if (error instanceof RelayApiError && error.status === 404) {
        return OPEN_AI_POLICY;
      }
      throw error;
    }
  }

  beginSso(publicKey: Uint8Array): Promise<SsoFlow> {
    return this.call('POST', '/v1/sso/begin', ssoFlowSchema, null, {
      publicKey: toBase64Url(publicKey),
    });
  }

  ssoStatus(flowId: string): Promise<SsoFlowStatus> {
    return this.call(
      'GET',
      `/v1/sso/flows/${encodeURIComponent(flowId)}`,
      ssoFlowStatusSchema,
      null,
    );
  }

  async setRestriction(
    token: string,
    roomId: string,
    restriction: RoomRestriction | null,
  ): Promise<void> {
    await this.call('PATCH', `/v1/rooms/${roomId}`, restrictionResultSchema, token, {
      restriction,
    });
  }

  createRoom(token: string): Promise<CreatedRoom> {
    return this.call('POST', '/v1/rooms', roomSchema, token);
  }

  createInvite(token: string, roomId: string, ttlSeconds: number | null): Promise<RelayInvite> {
    return this.call('POST', `/v1/rooms/${roomId}/invites`, inviteSchema, token, { ttlSeconds });
  }

  async revokeInvite(token: string, roomId: string, inviteId: string): Promise<void> {
    await this.call('DELETE', `/v1/rooms/${roomId}/invites/${inviteId}`, null, token);
  }

  async setKeepAlive(token: string, roomId: string, keepAlive: boolean): Promise<boolean> {
    const result = await this.call('PATCH', `/v1/rooms/${roomId}`, keepAliveSchema, token, {
      keepAlive,
    });
    return result.keepAlive;
  }

  async deleteRoom(token: string, roomId: string): Promise<void> {
    await this.call('DELETE', `/v1/rooms/${roomId}`, null, token);
  }

  private async call<T>(
    method: HttpRequest['method'],
    path: string,
    schema: z.ZodType<T>,
    token: string | null,
    body?: unknown,
  ): Promise<T>;
  private async call(
    method: HttpRequest['method'],
    path: string,
    schema: null,
    token: string | null,
    body?: unknown,
  ): Promise<null>;
  private async call<T>(
    method: HttpRequest['method'],
    path: string,
    schema: z.ZodType<T> | null,
    token: string | null,
    body?: unknown,
  ): Promise<T | null> {
    const response = await this.fetch(`${httpBaseUrl(this.serverUrl)}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204 && schema === null) {
      return null;
    }
    const payload = await response.json().catch(() => null);
    if (response.status < 200 || response.status >= 300) {
      const parsed = errorSchema.safeParse(payload);
      throw new RelayApiError(response.status, parsed.success ? parsed.data.error : 'unknown');
    }
    if (schema === null) {
      return null;
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new RelayApiError(response.status, 'invalid_response');
    }
    return parsed.data;
  }
}

export function decodeDeviceKeyPair(value: {
  publicKey: string;
  secretKey: string;
}): DeviceKeyPair | null {
  const publicKey = fromBase64Url(value.publicKey);
  const secretKey = fromBase64Url(value.secretKey);
  return publicKey?.length === 32 && secretKey?.length === 64 ? { publicKey, secretKey } : null;
}
