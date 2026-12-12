import { z } from 'zod';
import {
  ANTHROPIC_VERSION,
  LOOPBACK_HOSTS,
  MAX_ERROR_CHARS,
  MAX_LISTED_MODELS,
  MAX_OUTPUT_TOKENS,
  OPENAI_NON_CHAT,
  PROVIDERS,
  type ProviderId,
} from './providerDefaults.js';

export interface ProviderRequest {
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly body?: string;
  readonly signal?: AbortSignal;
}

export interface ProviderResponse {
  readonly status: number;
  text(): Promise<string>;
  chunks(): AsyncIterable<Uint8Array>;
}

export type ProviderFetch = (url: string, request: ProviderRequest) => Promise<ProviderResponse>;

export interface ProviderConnection {
  readonly provider: ProviderId;
  readonly key: string | null;
  readonly baseUrl: string;
}

export interface ProviderModel {
  readonly id: string;
  readonly name: string;
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

export const nodeProviderFetch: ProviderFetch = async (url, request) => {
  const response = await fetch(url, {
    method: request.method,
    headers: request.headers,
    redirect: 'error',
    ...(request.body === undefined ? {} : { body: request.body }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  return {
    status: response.status,
    text: () => response.text(),
    chunks: async function* () {
      if (response.body === null) {
        return;
      }
      for await (const chunk of response.body) {
        yield chunk;
      }
    },
  };
};

export function checkBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ProviderError('That is not a valid address.');
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new ProviderError('Use an https address, or http only on this computer (localhost).');
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new ProviderError('Leave sign-in details and query strings out of the address.');
  }
  return url.toString().replace(/\/+$/, '');
}

function headersFor(connection: ProviderConnection): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const key = connection.key;
  if (key === null || key.length === 0) {
    return headers;
  }
  switch (connection.provider) {
    case 'anthropic':
      return { ...headers, 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION };
    case 'google':
      return { ...headers, 'x-goog-api-key': key };
    case 'openai':
    case 'local':
      return { ...headers, authorization: `Bearer ${key}` };
  }
}

const errorBodySchema = z.object({
  error: z.union([z.object({ message: z.string() }), z.string()]),
});

function scrub(text: string, key: string | null): string {
  const clean = key === null || key.length === 0 ? text : text.split(key).join('••••');
  return clean.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_CHARS);
}

async function failure(connection: ProviderConnection, response: ProviderResponse): Promise<never> {
  const company = PROVIDERS[connection.provider].company;
  const raw = await response.text().catch(() => '');
  let detail = '';
  try {
    const parsed = errorBodySchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      detail =
        typeof parsed.data.error === 'string' ? parsed.data.error : parsed.data.error.message;
    }
  } catch {
    detail = '';
  }
  const why =
    response.status === 401 || response.status === 403
      ? 'The key was not accepted.'
      : response.status === 429
        ? 'Too many requests or no credit left.'
        : `It answered ${String(response.status)}.`;
  const extra = scrub(detail, connection.key);
  throw new ProviderError(`${company}: ${why}${extra.length > 0 ? ` ${extra}` : ''}`);
}

async function call(
  fetcher: ProviderFetch,
  connection: ProviderConnection,
  url: string,
  request: Omit<ProviderRequest, 'headers'>,
): Promise<ProviderResponse> {
  let response: ProviderResponse;
  try {
    response = await fetcher(url, { ...request, headers: headersFor(connection) });
  } catch (error) {
    if (request.signal?.aborted === true) {
      throw new ProviderError('The request was cancelled.');
    }
    const company = PROVIDERS[connection.provider].company;
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProviderError(`Could not reach ${company}: ${scrub(reason, connection.key)}`);
  }
  if (response.status < 200 || response.status >= 300) {
    return failure(connection, response);
  }
  return response;
}

async function json(response: ProviderResponse): Promise<unknown> {
  try {
    return JSON.parse(await response.text());
  } catch {
    throw new ProviderError('The provider sent an answer that is not JSON.');
  }
}

const anthropicModelsSchema = z.object({
  data: z.array(z.object({ id: z.string().min(1), display_name: z.string().optional() })),
});
const openAiModelsSchema = z.object({ data: z.array(z.object({ id: z.string().min(1) })) });
const googleModelsSchema = z.object({
  models: z
    .array(
      z.object({
        name: z.string().min(1),
        displayName: z.string().optional(),
        supportedGenerationMethods: z.array(z.string()).optional(),
      }),
    )
    .default([]),
});

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new ProviderError('The provider sent an answer CoEdit does not understand.');
  }
  return result.data;
}

export async function listModels(
  fetcher: ProviderFetch,
  connection: ProviderConnection,
  signal?: AbortSignal,
): Promise<ProviderModel[]> {
  const base = connection.baseUrl;
  const options = { method: 'GET' as const, ...(signal === undefined ? {} : { signal }) };
  let models: ProviderModel[];
  switch (connection.provider) {
    case 'anthropic': {
      const body = parsed(
        anthropicModelsSchema,
        await json(await call(fetcher, connection, `${base}/models?limit=100`, options)),
      );
      models = body.data.map((model) => ({ id: model.id, name: model.display_name ?? model.id }));
      break;
    }
    case 'google': {
      const body = parsed(
        googleModelsSchema,
        await json(await call(fetcher, connection, `${base}/models?pageSize=200`, options)),
      );
      models = body.models
        .filter(
          (model) =>
            model.supportedGenerationMethods === undefined ||
            model.supportedGenerationMethods.includes('generateContent'),
        )
        .map((model) => {
          const id = model.name.replace(/^models\//, '');
          return { id, name: model.displayName ?? id };
        });
      break;
    }
    case 'openai':
    case 'local': {
      const body = parsed(
        openAiModelsSchema,
        await json(await call(fetcher, connection, `${base}/models`, options)),
      );
      models = body.data
        .filter((model) => connection.provider === 'local' || !OPENAI_NON_CHAT.test(model.id))
        .map((model) => ({ id: model.id, name: model.id }))
        .sort((left, right) => left.id.localeCompare(right.id));
      break;
    }
  }
  return models.slice(0, MAX_LISTED_MODELS);
}

export async function* sseData(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  let data: string[] = [];
  const take = (line: string): string | null => {
    if (line.length === 0) {
      const event = data.length > 0 ? data.join('\n') : null;
      data = [];
      return event;
    }
    if (line.startsWith('data:')) {
      data.push(line.slice(line.startsWith('data: ') ? 6 : 5));
    }
    return null;
  };
  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const event = take(line);
      if (event !== null) {
        yield event;
      }
    }
  }
  buffer += decoder.decode();
  for (const line of [...buffer.split(/\r?\n/), '']) {
    const event = take(line);
    if (event !== null) {
      yield event;
    }
  }
}

const anthropicEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('content_block_delta'),
    delta: z.object({ type: z.string(), text: z.string().optional() }),
  }),
  z.object({ type: z.literal('error'), error: z.object({ message: z.string() }) }),
  z.object({ type: z.literal('message_stop') }),
]);
const openAiEventSchema = z.object({
  choices: z
    .array(z.object({ delta: z.object({ content: z.string().nullish() }).optional() }))
    .default([]),
  error: z.object({ message: z.string() }).optional(),
});
const googleEventSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional() })).default([]) })
          .optional(),
      }),
    )
    .default([]),
  error: z.object({ message: z.string() }).optional(),
});

function eventText(provider: ProviderId, data: string, key: string | null): string | null {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  switch (provider) {
    case 'anthropic': {
      const event = anthropicEventSchema.safeParse(value);
      if (!event.success || event.data.type === 'message_stop') {
        return null;
      }
      if (event.data.type === 'error') {
        throw new ProviderError(`Anthropic: ${scrub(event.data.error.message, key)}`);
      }
      return event.data.delta.type === 'text_delta' ? (event.data.delta.text ?? null) : null;
    }
    case 'google': {
      const event = googleEventSchema.safeParse(value);
      if (!event.success) {
        return null;
      }
      if (event.data.error !== undefined) {
        throw new ProviderError(`Google: ${scrub(event.data.error.message, key)}`);
      }
      return event.data.candidates
        .flatMap((candidate) => candidate.content?.parts ?? [])
        .map((part) => part.text ?? '')
        .join('');
    }
    case 'openai':
    case 'local': {
      const event = openAiEventSchema.safeParse(value);
      if (!event.success) {
        return null;
      }
      if (event.data.error !== undefined) {
        throw new ProviderError(
          `${PROVIDERS[provider].company}: ${scrub(event.data.error.message, key)}`,
        );
      }
      return event.data.choices.map((choice) => choice.delta?.content ?? '').join('');
    }
  }
}

function chatRequest(
  connection: ProviderConnection,
  model: string,
  prompt: string,
): { url: string; body: unknown } {
  const base = connection.baseUrl;
  switch (connection.provider) {
    case 'anthropic':
      return {
        url: `${base}/messages`,
        body: {
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: true,
          messages: [{ role: 'user', content: prompt }],
        },
      };
    case 'google':
      return {
        url: `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
        body: {
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
        },
      };
    case 'openai':
    case 'local':
      return {
        url: `${base}/chat/completions`,
        body: { model, stream: true, messages: [{ role: 'user', content: prompt }] },
      };
  }
}

export async function* streamChat(
  fetcher: ProviderFetch,
  connection: ProviderConnection,
  model: string,
  prompt: string,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const request = chatRequest(connection, model, prompt);
  const response = await call(fetcher, connection, request.url, {
    method: 'POST',
    body: JSON.stringify(request.body),
    ...(signal === undefined ? {} : { signal }),
  });
  for await (const data of sseData(response.chunks())) {
    if (data.trim() === '[DONE]') {
      return;
    }
    const text = eventText(connection.provider, data, connection.key);
    if (text !== null && text.length > 0) {
      yield text;
    }
  }
}
