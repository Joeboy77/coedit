import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  HISTORY_CHUNK_BYTES,
  MAX_SHARED_HISTORY_BYTES,
  toBase64,
  type FilePayload,
  type HistoryError,
  type ReceivedMessage,
  type RoomClient,
  type Unsubscribe,
} from '@coedit/core';
import { randomId } from '@coedit/protocol';

export const HISTORY_REQUEST_TIMEOUT_MS = 120_000;

export type HistoryClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'profileOf'>;

export interface HistorySource {
  readonly recording: () => boolean;
  readonly size: () => Promise<number>;
  readonly text: () => Promise<string | null>;
  readonly confirm: (name: string) => Promise<boolean>;
}

export class HistoryRequestError extends Error {
  constructor(readonly code: HistoryError | 'timeout' | 'ended') {
    super(HISTORY_ERROR_TEXT[code]);
    this.name = 'HistoryRequestError';
  }
}

const HISTORY_ERROR_TEXT: Readonly<Record<HistoryError | 'timeout' | 'ended', string>> = {
  declined: 'The host chose not to share the session history.',
  not_recording: 'The host is not recording this session.',
  too_large: 'The session history is too large to share.',
  failed: 'The host could not read the session history.',
  timeout: 'The host did not answer.',
  ended: 'The session ended before the history arrived.',
};

export class HistorySharer {
  private readonly stop: Unsubscribe;
  private readonly asking = new Set<string>();

  constructor(
    private readonly roomId: string,
    private readonly client: HistoryClient,
    private readonly source: HistorySource,
  ) {
    this.stop = client.onMessage.on((message) => {
      if (message.type === 'history-request' && message.docId === roomId) {
        void this.answer(message);
      }
    });
  }

  dispose(): void {
    this.stop();
  }

  private async answer(message: ReceivedMessage): Promise<void> {
    const payload = decodeFilePayload('history-request', message.payload);
    if (
      payload === null ||
      this.client.roleOf(message.from) === null ||
      this.asking.has(message.from)
    ) {
      return;
    }
    const fail = (error: HistoryError): void => {
      this.send(message.from, { requestId: payload.requestId, ok: false, error });
    };
    if (!this.source.recording() && (await this.source.size()) === 0) {
      fail('not_recording');
      return;
    }
    this.asking.add(message.from);
    let accepted: boolean;
    try {
      accepted = await this.source.confirm(
        this.client.profileOf(message.from)?.name ?? 'A participant',
      );
    } finally {
      this.asking.delete(message.from);
    }
    if (!accepted) {
      fail('declined');
      return;
    }
    const text = await this.source.text().catch(() => null);
    if (text === null) {
      fail('failed');
      return;
    }
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > MAX_SHARED_HISTORY_BYTES) {
      fail('too_large');
      return;
    }
    const total = Math.max(1, Math.ceil(bytes.length / HISTORY_CHUNK_BYTES));
    for (let index = 0; index < total; index += 1) {
      const chunk = bytes.subarray(index * HISTORY_CHUNK_BYTES, (index + 1) * HISTORY_CHUNK_BYTES);
      this.send(message.from, {
        requestId: payload.requestId,
        ok: true,
        index,
        total,
        data: toBase64(chunk),
      });
    }
  }

  private send(to: string, payload: FilePayload<'history-data'>): void {
    this.client.send('history-data', this.roomId, encodeFilePayload('history-data', payload), to);
  }
}

export function requestHistory(
  roomId: string,
  hostUserId: string,
  client: HistoryClient,
  timeoutMs = HISTORY_REQUEST_TIMEOUT_MS,
): { readonly result: Promise<string>; readonly cancel: () => void } {
  const requestId = randomId();
  const chunks = new Map<number, Uint8Array>();
  let stop: Unsubscribe = () => undefined;
  let cancel: () => void = () => undefined;
  const result = new Promise<string>((resolve, reject) => {
    let timer = setTimeout(() => {
      finish(new HistoryRequestError('timeout'));
    }, timeoutMs);
    const finish = (outcome: string | Error): void => {
      clearTimeout(timer);
      stop();
      if (typeof outcome === 'string') {
        resolve(outcome);
      } else {
        reject(outcome);
      }
    };
    cancel = () => {
      finish(new HistoryRequestError('ended'));
    };
    stop = client.onMessage.on((message) => {
      if (
        message.type !== 'history-data' ||
        message.docId !== roomId ||
        message.from !== hostUserId
      ) {
        return;
      }
      const payload = decodeFilePayload('history-data', message.payload);
      if (payload?.requestId !== requestId) {
        return;
      }
      if (!payload.ok) {
        finish(new HistoryRequestError(payload.error));
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish(new HistoryRequestError('timeout'));
      }, timeoutMs);
      chunks.set(payload.index, fromBase64(payload.data));
      if (chunks.size === payload.total) {
        const parts = Array.from({ length: payload.total }, (_, index) => chunks.get(index));
        if (parts.some((part) => part === undefined)) {
          finish(new HistoryRequestError('failed'));
          return;
        }
        const size = parts.reduce((total, part) => total + (part?.length ?? 0), 0);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) {
          if (part !== undefined) {
            bytes.set(part, offset);
            offset += part.length;
          }
        }
        finish(new TextDecoder().decode(bytes));
      }
    });
    client.send(
      'history-request',
      roomId,
      encodeFilePayload('history-request', { requestId }),
      hostUserId,
    );
  });
  return {
    result,
    cancel: () => {
      cancel();
    },
  };
}
