import { z } from 'zod';
import type { SsoRequest } from '../net/relaySessions.js';
import { SignInRefusedError } from '../net/signInText.js';
import type { SecretStore } from './deviceKeys.js';

export const SSO_POLL_MS = 2_000;
export const SSO_REUSE_MARGIN_MS = 5 * 60_000;
export const SSO_SECRET_PREFIX = 'coedit.sso.';

const storedSchema = z.object({ ssoToken: z.string().min(1), expiresAt: z.number() });

export interface SsoPrompt {
  open(url: string): Promise<boolean>;
  wait<T>(provider: string, work: (cancelled: () => boolean) => Promise<T>): Promise<T>;
}

export function ssoSecretKey(serverUrl: string): string {
  return `${SSO_SECRET_PREFIX}${serverUrl.replace(/\/+$/, '')}`;
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class SsoSignIn {
  constructor(
    private readonly secrets: SecretStore,
    private readonly prompt: SsoPrompt,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = delay,
  ) {}

  async token(request: SsoRequest): Promise<string | undefined> {
    const stored = await this.stored(request.serverUrl);
    if (stored !== null || !request.interactive) {
      return stored ?? undefined;
    }
    const flow = await request.api.beginSso(request.publicKey);
    return this.prompt.wait(request.provider, async (cancelled) => {
      if (!(await this.prompt.open(flow.url))) {
        throw this.unfinished(request.provider);
      }
      while (!cancelled() && this.now() < flow.expiresAt) {
        await this.sleep(SSO_POLL_MS);
        const status = await request.api.ssoStatus(flow.flowId);
        if (status.status === 'done') {
          await this.secrets.store(
            ssoSecretKey(request.serverUrl),
            JSON.stringify({ ssoToken: status.ssoToken, expiresAt: status.expiresAt }),
          );
          return status.ssoToken;
        }
        if (status.status === 'failed') {
          throw this.unfinished(request.provider);
        }
      }
      throw this.unfinished(request.provider);
    });
  }

  async forget(serverUrl: string): Promise<void> {
    await this.secrets.delete(ssoSecretKey(serverUrl));
  }

  private async stored(serverUrl: string): Promise<string | null> {
    const raw = await this.secrets.get(ssoSecretKey(serverUrl));
    if (raw === undefined) {
      return null;
    }
    const parsed = storedSchema.safeParse(parseJson(raw));
    if (!parsed.success || parsed.data.expiresAt - SSO_REUSE_MARGIN_MS <= this.now()) {
      await this.forget(serverUrl);
      return null;
    }
    return parsed.data.ssoToken;
  }

  private unfinished(provider: string): SignInRefusedError {
    return new SignInRefusedError(
      'sso_unfinished',
      `Signing in with ${provider} did not finish, so CoEdit could not connect. Try again.`,
    );
  }
}
