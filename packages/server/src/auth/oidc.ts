import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { domainOf, type SsoSettings } from '../policy.js';
import { secureUrlSchema } from './secureUrl.js';
import type { SsoIdentity } from './authService.js';

export const SSO_FLOW_TTL_MS = 10 * 60_000;
export const MAX_SSO_FLOWS = 1_000;
export const OIDC_TIMEOUT_MS = 10_000;

const discoverySchema = z
  .object({
    issuer: z.string(),
    authorization_endpoint: secureUrlSchema,
    token_endpoint: secureUrlSchema,
  })
  .loose();

const tokenResponseSchema = z.object({ id_token: z.string().min(1) }).loose();

const idTokenSchema = z
  .object({
    iss: z.string(),
    sub: z.string().min(1).max(512),
    aud: z.union([z.string(), z.array(z.string())]),
    exp: z.number(),
    nonce: z.string().optional(),
    email: z.string().optional(),
    email_verified: z.boolean().optional(),
  })
  .loose();

export type OidcFetch = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

interface Flow {
  readonly publicKey: string;
  readonly state: string;
  readonly nonce: string;
  readonly verifier: string;
  readonly expiresAt: number;
  result: { kind: 'done'; identity: SsoIdentity } | { kind: 'failed'; error: string } | null;
}

export type FlowStatus =
  | { readonly status: 'pending' }
  | { readonly status: 'done'; readonly identity: SsoIdentity; readonly publicKey: string }
  | { readonly status: 'failed'; readonly error: string };

export class OidcError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'OidcError';
  }
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function decodeIdToken(token: string): unknown {
  const payload = token.split('.')[1];
  if (payload === undefined) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export const defaultOidcFetch: OidcFetch = async (url, init) => {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    ...(init.body === undefined ? {} : { body: init.body }),
    signal: AbortSignal.timeout(OIDC_TIMEOUT_MS),
  });
  return { status: response.status, json: () => response.json() };
};

export class OidcClient {
  private readonly flows = new Map<string, Flow>();
  private discovery: Promise<z.infer<typeof discoverySchema>> | null = null;

  constructor(
    private readonly settings: SsoSettings,
    private readonly clientSecret: string | undefined,
    private readonly publicUrl: string,
    private readonly fetch: OidcFetch = defaultOidcFetch,
    private readonly now: () => number = Date.now,
  ) {}

  get redirectUri(): string {
    return `${this.publicUrl.replace(/\/+$/, '')}/v1/sso/callback`;
  }

  begin(publicKey: string): { flowId: string; url: string; expiresAt: number } {
    this.forgetExpired();
    if (this.flows.size >= MAX_SSO_FLOWS) {
      throw new OidcError('too_many_flows');
    }
    const flowId = base64url(randomBytes(18));
    const expiresAt = this.now() + SSO_FLOW_TTL_MS;
    this.flows.set(flowId, {
      publicKey,
      state: base64url(randomBytes(18)),
      nonce: base64url(randomBytes(18)),
      verifier: base64url(randomBytes(32)),
      expiresAt,
      result: null,
    });
    return {
      flowId,
      url: `${this.publicUrl.replace(/\/+$/, '')}/v1/sso/start/${flowId}`,
      expiresAt,
    };
  }

  async authorizationUrl(flowId: string): Promise<string> {
    const flow = this.liveFlow(flowId);
    const discovery = await this.discover();
    const url = new URL(discovery.authorization_endpoint);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('client_id', this.settings.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('scope', this.settings.scopes.join(' '));
    url.searchParams.set('state', `${flowId}.${flow.state}`);
    url.searchParams.set('nonce', flow.nonce);
    url.searchParams.set(
      'code_challenge',
      base64url(createHash('sha256').update(flow.verifier).digest()),
    );
    url.searchParams.set('code_challenge_method', 'S256');
    return url.toString();
  }

  async complete(state: string, code: string): Promise<void> {
    const [flowId = '', flowState = ''] = state.split('.');
    const flow = this.liveFlow(flowId);
    if (flow.state !== flowState || flow.result !== null) {
      throw new OidcError('invalid_state');
    }
    try {
      flow.result = { kind: 'done', identity: await this.exchange(flow, code) };
    } catch (error) {
      flow.result = { kind: 'failed', error: error instanceof OidcError ? error.code : 'failed' };
      throw error;
    }
  }

  fail(state: string, error: string): void {
    const flow = this.flows.get(state.split('.')[0] ?? '');
    if (flow?.result === null) {
      flow.result = { kind: 'failed', error: error.slice(0, 80) };
    }
  }

  status(flowId: string): FlowStatus | null {
    this.forgetExpired();
    const flow = this.flows.get(flowId);
    if (flow === undefined) {
      return null;
    }
    if (flow.result === null) {
      return { status: 'pending' };
    }
    this.flows.delete(flowId);
    return flow.result.kind === 'done'
      ? { status: 'done', identity: flow.result.identity, publicKey: flow.publicKey }
      : { status: 'failed', error: flow.result.error };
  }

  private liveFlow(flowId: string): Flow {
    this.forgetExpired();
    const flow = this.flows.get(flowId);
    if (flow === undefined) {
      throw new OidcError('unknown_flow');
    }
    return flow;
  }

  private async exchange(flow: Flow, code: string): Promise<SsoIdentity> {
    const discovery = await this.discover();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri,
      client_id: this.settings.clientId,
      code_verifier: flow.verifier,
    });
    if (this.clientSecret !== undefined) {
      body.set('client_secret', this.clientSecret);
    }
    const response = await this.fetch(discovery.token_endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });
    const tokens = tokenResponseSchema.safeParse(
      response.status === 200 ? await response.json() : null,
    );
    if (!tokens.success) {
      throw new OidcError('token_exchange_failed');
    }
    const claims = idTokenSchema.safeParse(decodeIdToken(tokens.data.id_token));
    if (!claims.success) {
      throw new OidcError('invalid_id_token');
    }
    const audiences = Array.isArray(claims.data.aud) ? claims.data.aud : [claims.data.aud];
    if (
      claims.data.iss !== discovery.issuer ||
      !audiences.includes(this.settings.clientId) ||
      claims.data.exp * 1_000 <= this.now() ||
      claims.data.nonce !== flow.nonce
    ) {
      throw new OidcError('invalid_id_token');
    }
    const email =
      claims.data.email !== undefined && claims.data.email_verified === true
        ? claims.data.email
        : null;
    return {
      issuer: claims.data.iss,
      subject: claims.data.sub,
      emailDomain: email === null ? null : domainOf(email),
    };
  }

  private discover(): Promise<z.infer<typeof discoverySchema>> {
    this.discovery ??= (async () => {
      const base = this.settings.issuer.replace(/\/+$/, '');
      const response = await this.fetch(`${base}/.well-known/openid-configuration`, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      const parsed = discoverySchema.safeParse(
        response.status === 200 ? await response.json() : null,
      );
      if (!parsed.success || parsed.data.issuer.replace(/\/+$/, '') !== base) {
        throw new OidcError('discovery_failed');
      }
      return parsed.data;
    })().catch((error: unknown) => {
      this.discovery = null;
      throw error;
    });
    return this.discovery;
  }

  private forgetExpired(): void {
    const now = this.now();
    for (const [flowId, flow] of this.flows) {
      if (flow.expiresAt <= now) {
        this.flows.delete(flowId);
      }
    }
  }
}
