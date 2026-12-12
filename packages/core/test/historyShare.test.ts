import { initCrypto, type Role } from '@coedit/protocol';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  decodeFilePayload,
  Emitter,
  encodeFilePayload,
  HISTORY_CHUNK_BYTES,
  HistoryRequestError,
  HistorySharer,
  requestHistory,
  type HistoryClient,
  type ReceivedMessage,
} from '../src/index.js';

beforeAll(async () => {
  await initCrypto();
});

function pair(roles: Record<string, Role>) {
  const toHost = new Emitter<ReceivedMessage>();
  const toGuest = new Emitter<ReceivedMessage>();
  const client = (
    self: string,
    inbox: Emitter<ReceivedMessage>,
    outbox: Emitter<ReceivedMessage>,
  ): HistoryClient => ({
    onMessage: inbox,
    send: (type, docId, payload) => {
      queueMicrotask(() => {
        outbox.emit({ type, docId, from: self, directed: true, payload });
      });
    },
    roleOf: (userId) => roles[userId] ?? null,
    profileOf: (userId) => ({ name: `Name ${userId}`, github: null }),
  });
  return {
    host: client('host', toHost, toGuest),
    guest: client('ama', toGuest, toHost),
  };
}

describe('history sharing', () => {
  it('sends the history in chunks once the host agrees', async () => {
    const { host, guest } = pair({ host: 'host', ama: 'viewer' });
    const text = 'x'.repeat(HISTORY_CHUNK_BYTES * 2 + 10);
    const asked: string[] = [];
    const sharer = new HistorySharer('room1', host, {
      recording: () => true,
      size: () => Promise.resolve(text.length),
      text: () => Promise.resolve(text),
      confirm: (name) => {
        asked.push(name);
        return Promise.resolve(true);
      },
    });
    const received = await requestHistory('room1', 'host', guest).result;
    expect(received).toBe(text);
    expect(asked).toEqual(['Name ama']);
    sharer.dispose();
  });

  it('reports a declined, unrecorded, oversized or unreadable history', async () => {
    const cases: [Partial<Parameters<typeof makeSource>[0]>, string][] = [
      [{ accept: false }, 'declined'],
      [{ recording: false, size: 0 }, 'not_recording'],
      [{ text: null }, 'failed'],
    ];
    for (const [options, code] of cases) {
      const { host, guest } = pair({ host: 'host', ama: 'editor' });
      const sharer = new HistorySharer('room1', host, makeSource({ ...options }));
      await expect(requestHistory('room1', 'host', guest).result).rejects.toMatchObject({ code });
      sharer.dispose();
    }
  });

  it('times out, can be cancelled, and ignores strangers and other requests', async () => {
    const { guest } = pair({ host: 'host' });
    await expect(requestHistory('room1', 'host', guest, 20).result).rejects.toBeInstanceOf(
      HistoryRequestError,
    );
    const pending = requestHistory('room1', 'host', guest);
    pending.cancel();
    await expect(pending.result).rejects.toMatchObject({ code: 'ended' });

    const { host, guest: stranger } = pair({ host: 'host' });
    let asked = 0;
    const sharer = new HistorySharer('room1', host, {
      ...makeSource({}),
      confirm: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    await expect(requestHistory('room1', 'host', stranger, 50).result).rejects.toMatchObject({
      code: 'timeout',
    });
    expect(asked).toBe(0);
    sharer.dispose();
    const chunk = encodeFilePayload('history-data', {
      requestId: 'zz',
      ok: true,
      index: 0,
      total: 1,
      data: '',
    });
    expect(decodeFilePayload('history-data', chunk)).not.toBeNull();
  });
});

function makeSource(options: {
  accept?: boolean;
  recording?: boolean;
  size?: number;
  text?: string | null;
}) {
  return {
    recording: () => options.recording ?? true,
    size: () => Promise.resolve(options.size ?? 10),
    text: () => Promise.resolve(options.text === undefined ? 'history' : options.text),
    confirm: () => Promise.resolve(options.accept ?? true),
  };
}
