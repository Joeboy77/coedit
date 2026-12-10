import type * as vscode from 'vscode';
import { z } from 'zod';
import type { AiModel, AiModels } from './hostAi.js';
import { PROVIDER_IDS, PROVIDERS, type ProviderId } from './providerDefaults.js';
import {
  checkBaseUrl,
  listModels,
  streamChat,
  type ProviderConnection,
  type ProviderFetch,
} from './providers.js';

const SECRET_PREFIX = 'coedit.ai.provider.';

const storedSchema = z.strictObject({
  key: z.string().min(1).max(512).nullable(),
  baseUrl: z.string().min(1).max(2_048),
});

export class ProviderKeys {
  constructor(private readonly secrets: vscode.SecretStorage) {}

  async get(provider: ProviderId): Promise<ProviderConnection | null> {
    const raw = await this.secrets.get(`${SECRET_PREFIX}${provider}`);
    if (raw === undefined) {
      return null;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
    const parsed = storedSchema.safeParse(value);
    if (!parsed.success) {
      return null;
    }
    try {
      return { provider, key: parsed.data.key, baseUrl: checkBaseUrl(parsed.data.baseUrl) };
    } catch {
      return null;
    }
  }

  async connected(): Promise<ProviderConnection[]> {
    const all = await Promise.all(PROVIDER_IDS.map((provider) => this.get(provider)));
    return all.filter((item): item is ProviderConnection => item !== null);
  }

  async set(connection: ProviderConnection): Promise<void> {
    await this.secrets.store(
      `${SECRET_PREFIX}${connection.provider}`,
      JSON.stringify({ key: connection.key, baseUrl: connection.baseUrl }),
    );
  }

  async remove(provider: ProviderId): Promise<void> {
    await this.secrets.delete(`${SECRET_PREFIX}${provider}`);
  }
}

export function providerModel(
  fetcher: ProviderFetch,
  connection: ProviderConnection,
  model: { readonly id: string; readonly name: string },
): AiModel {
  const info = PROVIDERS[connection.provider];
  return {
    provider: connection.provider,
    id: `${connection.provider}:${model.id}`,
    name: model.name,
    vendor: `${info.company}, with your key`,
    send: async function* (prompt, token) {
      const controller = new AbortController();
      const listener = token.onCancellationRequested(() => {
        controller.abort();
      });
      try {
        yield* streamChat(fetcher, connection, model.id, prompt, controller.signal);
      } finally {
        listener.dispose();
      }
    },
  };
}

export function providerModels(
  keys: ProviderKeys,
  fetcher: ProviderFetch,
  allowed: () => readonly ProviderId[],
  onError: (error: unknown) => void,
): AiModels {
  return {
    list: async () => {
      const permitted = allowed();
      const connections = (await keys.connected()).filter((item) =>
        permitted.includes(item.provider),
      );
      const lists = await Promise.all(
        connections.map(async (connection) => {
          try {
            const models = await listModels(fetcher, connection);
            return models.map((model) => providerModel(fetcher, connection, model));
          } catch (error) {
            onError(error);
            return [];
          }
        }),
      );
      return lists.flat();
    },
  };
}

export function combinedModels(sources: readonly AiModels[]): AiModels {
  return {
    list: async () => {
      const lists = await Promise.all(
        sources.map((source) => source.list().catch((): AiModel[] => [])),
      );
      return lists.flat();
    },
  };
}
