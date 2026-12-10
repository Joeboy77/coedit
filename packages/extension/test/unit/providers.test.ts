import { describe, expect, it } from 'vitest';
import { PROVIDERS, type ProviderId } from '../../src/ai/providerDefaults.js';
import {
  checkBaseUrl,
  listModels,
  ProviderError,
  sseData,
  streamChat,
  type ProviderConnection,
  type ProviderFetch,
  type ProviderRequest,
} from '../../src/ai/providers.js';

const KEY = 'sk-test-key-123456';

interface Seen {
  readonly url: string;
  readonly request: ProviderRequest;
}

function bytes(parts: readonly string[]): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  return {
    [Symbol.asyncIterator]: async function* () {
      for (const part of parts) {
        await Promise.resolve();
        yield encoder.encode(part);
      }
    },
  };
}

function fakeFetch(status: number, body: string | readonly string[], seen: Seen[] = []) {
  const fetcher: ProviderFetch = (url, request) => {
    seen.push({ url, request });
    const parts = typeof body === 'string' ? [body] : body;
    return Promise.resolve({
      status,
      text: () => Promise.resolve(parts.join('')),
      chunks: () => bytes(parts),
    });
  };
  return { fetcher, seen };
}

function connection(provider: ProviderId, key: string | null = KEY): ProviderConnection {
  return { provider, key, baseUrl: PROVIDERS[provider].baseUrl };
}

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const piece of stream) {
    out.push(piece);
  }
  return out;
}

function sse(events: readonly unknown[]): string[] {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
}

describe('AI providers', () => {
  it('reads server-sent events split across chunks', async () => {
    const events = await collect(
      sseData(
        bytes([
          'event: x\nda',
          'ta: one\r\n\r\ndata: two\ndata: three\n',
          '\n: note\n',
          'data:four',
        ]),
      ),
    );
    expect(events).toEqual(['one', 'two\nthree', 'four']);
  });

  it('lists models from each provider with its own headers', async () => {
    const anthropic = fakeFetch(
      200,
      JSON.stringify({ data: [{ id: 'claude-x', display_name: 'Claude X' }, { id: 'claude-y' }] }),
    );
    expect(await listModels(anthropic.fetcher, connection('anthropic'))).toEqual([
      { id: 'claude-x', name: 'Claude X' },
      { id: 'claude-y', name: 'claude-y' },
    ]);
    expect(anthropic.seen[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=100');
    expect(anthropic.seen[0]?.request.headers['x-api-key']).toBe(KEY);
    expect(anthropic.seen[0]?.request.headers['anthropic-version']).toBeDefined();

    const openai = fakeFetch(
      200,
      JSON.stringify({ data: [{ id: 'gpt-b' }, { id: 'text-embedding-3' }, { id: 'gpt-a' }] }),
    );
    expect(await listModels(openai.fetcher, connection('openai'))).toEqual([
      { id: 'gpt-a', name: 'gpt-a' },
      { id: 'gpt-b', name: 'gpt-b' },
    ]);
    expect(openai.seen[0]?.request.headers['authorization']).toBe(`Bearer ${KEY}`);

    const google = fakeFetch(
      200,
      JSON.stringify({
        models: [
          {
            name: 'models/gemini-pro',
            displayName: 'Gemini Pro',
            supportedGenerationMethods: ['generateContent'],
          },
          { name: 'models/embedder', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/plain' },
        ],
      }),
    );
    expect(await listModels(google.fetcher, connection('google'))).toEqual([
      { id: 'gemini-pro', name: 'Gemini Pro' },
      { id: 'plain', name: 'plain' },
    ]);
    expect(google.seen[0]?.request.headers['x-goog-api-key']).toBe(KEY);
    expect(google.seen[0]?.url.includes(KEY)).toBe(false);

    const local = fakeFetch(200, JSON.stringify({ data: [{ id: 'llama-embed' }] }));
    expect(await listModels(local.fetcher, connection('local', null))).toEqual([
      { id: 'llama-embed', name: 'llama-embed' },
    ]);
    expect(local.seen[0]?.request.headers['authorization']).toBeUndefined();
    expect(await listModels(fakeFetch(200, '{}').fetcher, connection('google'))).toEqual([]);
  });

  it('streams replies from each provider', async () => {
    const anthropic = fakeFetch(
      200,
      sse([
        { type: 'message_start', message: {} },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } },
        { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{' } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } },
        { type: 'message_stop' },
      ]),
    );
    expect(
      await collect(streamChat(anthropic.fetcher, connection('anthropic'), 'claude-x', 'hi')),
    ).toEqual(['Hel', 'lo']);
    const sent = JSON.parse(anthropic.seen[0]?.request.body ?? '{}') as Record<string, unknown>;
    expect(sent).toMatchObject({
      model: 'claude-x',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(anthropic.seen[0]?.url).toBe('https://api.anthropic.com/v1/messages');

    const openai = fakeFetch(200, [
      ...sse([
        { choices: [{ delta: { role: 'assistant' } }] },
        { choices: [{ delta: { content: 'A' } }] },
        { choices: [{ delta: { content: 'B' } }] },
      ]),
      'data: [DONE]\n\n',
      ...sse([{ choices: [{ delta: { content: 'never' } }] }]),
    ]);
    expect(await collect(streamChat(openai.fetcher, connection('openai'), 'gpt-a', 'hi'))).toEqual([
      'A',
      'B',
    ]);
    expect(openai.seen[0]?.url).toBe('https://api.openai.com/v1/chat/completions');

    const google = fakeFetch(
      200,
      sse([
        { candidates: [{ content: { parts: [{ text: 'G1' }, { text: 'G2' }] } }] },
        'not an object',
        { candidates: [] },
      ]).concat('data: {broken\n\n'),
    );
    expect(
      await collect(streamChat(google.fetcher, connection('google'), 'gemini-pro', 'hi')),
    ).toEqual(['G1G2']);
    expect(google.seen[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-pro:streamGenerateContent?alt=sse',
    );
  });

  it('explains failures without ever repeating the key', async () => {
    const rejected = fakeFetch(401, JSON.stringify({ error: { message: `bad key ${KEY}` } }));
    const error = await listModels(rejected.fetcher, connection('openai')).catch(
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(ProviderError);
    expect(String(error)).toContain('The key was not accepted.');
    expect(String(error)).not.toContain(KEY);
    await expect(
      listModels(fakeFetch(429, 'plain text').fetcher, connection('anthropic')),
    ).rejects.toThrow('Too many requests');
    await expect(
      listModels(fakeFetch(500, JSON.stringify({ error: 'boom' })).fetcher, connection('google')),
    ).rejects.toThrow('Google: It answered 500. boom');
    await expect(listModels(fakeFetch(200, 'nope').fetcher, connection('openai'))).rejects.toThrow(
      'not JSON',
    );
    await expect(
      listModels(fakeFetch(200, '{"data": 1}').fetcher, connection('openai')),
    ).rejects.toThrow('does not understand');
    const offline: ProviderFetch = () => Promise.reject(new Error(`refused ${KEY}`));
    const unreachable = await listModels(offline, connection('local', KEY)).catch(
      (failure: unknown) => String(failure),
    );
    expect(unreachable).toContain('Could not reach your local model server');
    expect(unreachable).not.toContain(KEY);
    const controller = new AbortController();
    controller.abort();
    await expect(listModels(offline, connection('openai'), controller.signal)).rejects.toThrow(
      'cancelled',
    );
    for (const [provider, event] of [
      ['anthropic', { type: 'error', error: { message: `overloaded ${KEY}` } }],
      ['openai', { error: { message: 'quota' } }],
      ['google', { error: { message: 'blocked' } }],
    ] as const) {
      const stream = streamChat(
        fakeFetch(200, sse([event])).fetcher,
        connection(provider),
        'm',
        'hi',
      );
      const failure = await collect(stream).catch((thrown: unknown) => String(thrown));
      expect(failure).toContain(PROVIDERS[provider].company);
      expect(failure).not.toContain(KEY);
    }
  });

  it('accepts https addresses and http only on this computer', () => {
    expect(checkBaseUrl(' http://localhost:1234/v1/ ')).toBe('http://localhost:1234/v1');
    expect(checkBaseUrl('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1');
    expect(checkBaseUrl('https://models.example.com/v1')).toBe('https://models.example.com/v1');
    expect(() => checkBaseUrl('http://192.168.1.5/v1')).toThrow('https');
    expect(() => checkBaseUrl('not a url')).toThrow('valid address');
    expect(() => checkBaseUrl('https://user:pass@example.com')).toThrow('sign-in details');
    expect(() => checkBaseUrl('ftp://localhost')).toThrow('https');
  });
});
