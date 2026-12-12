import { randomId } from '@coedit/protocol';
import type { Unsubscribe } from '../emitter.js';
import {
  decodeFilePayload,
  encodeFilePayload,
  fromBase64,
  toBase64,
  type FilePayload,
} from '../files/fileMessages.js';
import type { ReceivedMessage, RoomClient } from '../roomClient.js';
import { joinChunks, splitChunks } from './chunks.js';
import {
  CHANGES_CHUNK_BYTES,
  decodeReviewChanges,
  encodeReviewChanges,
  MAX_SHARED_CHANGES_BYTES,
  type ChangesError,
  type ReviewChanges,
} from './reviewChanges.js';

export const CHANGES_REQUEST_TIMEOUT_MS = 120_000;

export type ChangesClient = Pick<RoomClient, 'send' | 'onMessage' | 'roleOf' | 'profileOf'>;

export interface ChangesSource {
  readonly collect: () => Promise<ReviewChanges | null>;
  readonly confirm: (name: string) => Promise<boolean>;
}

type ChangesFailure = ChangesError | 'timeout' | 'ended';

const CHANGES_ERROR_TEXT: Readonly<Record<ChangesFailure, string>> = {
  declined: 'The host chose not to show their changes.',
  no_repository: 'The shared files are not in a Git repository on the host.',
  too_large: 'The host has too many changes to show.',
  failed: 'The host could not read their changes.',
  timeout: 'The host did not answer.',
  ended: 'The session ended before the changes arrived.',
};

export class ChangesRequestError extends Error {
  constructor(readonly code: ChangesFailure) {
    super(CHANGES_ERROR_TEXT[code]);
    this.name = 'ChangesRequestError';
  }
}

export class ChangesSharer {
  private readonly stop: Unsubscribe;
  private readonly asking = new Set<string>();

  constructor(
    private readonly roomId: string,
    private readonly client: ChangesClient,
    private readonly source: ChangesSource,
  ) {
    this.stop = client.onMessage.on((message) => {
      if (message.type === 'changes-request' && message.docId === roomId) {
        void this.answer(message);
      }
    });
  }

  dispose(): void {
    this.stop();
  }

  private async answer(message: ReceivedMessage): Promise<void> {
    const payload = decodeFilePayload('changes-request', message.payload);
    if (
      payload === null ||
      this.client.roleOf(message.from) === null ||
      this.asking.has(message.from)
    ) {
      return;
    }
    const fail = (error: ChangesError): void => {
      this.send(message.from, { requestId: payload.requestId, ok: false, error });
    };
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
    let changes: ReviewChanges | null;
    try {
      changes = await this.source.collect();
    } catch {
      fail('failed');
      return;
    }
    if (changes === null) {
      fail('no_repository');
      return;
    }
    const bytes = encodeReviewChanges(changes);
    if (bytes.length > MAX_SHARED_CHANGES_BYTES) {
      fail('too_large');
      return;
    }
    const chunks = splitChunks(bytes, CHANGES_CHUNK_BYTES);
    for (const [index, chunk] of chunks.entries()) {
      this.send(message.from, {
        requestId: payload.requestId,
        ok: true,
        index,
        total: chunks.length,
        data: toBase64(chunk),
      });
    }
  }

  private send(to: string, payload: FilePayload<'changes-data'>): void {
    this.client.send('changes-data', this.roomId, encodeFilePayload('changes-data', payload), to);
  }
}

export function requestChanges(
  roomId: string,
  hostUserId: string,
  client: ChangesClient,
  timeoutMs = CHANGES_REQUEST_TIMEOUT_MS,
): { readonly result: Promise<ReviewChanges>; readonly cancel: () => void } {
  const requestId = randomId();
  const chunks = new Map<number, Uint8Array>();
  let stop: Unsubscribe = () => undefined;
  let cancel: () => void = () => undefined;
  const result = new Promise<ReviewChanges>((resolve, reject) => {
    let timer = setTimeout(() => {
      finish(new ChangesRequestError('timeout'));
    }, timeoutMs);
    const finish = (outcome: ReviewChanges | ChangesRequestError): void => {
      clearTimeout(timer);
      stop();
      if (outcome instanceof ChangesRequestError) {
        reject(outcome);
      } else {
        resolve(outcome);
      }
    };
    cancel = () => {
      finish(new ChangesRequestError('ended'));
    };
    stop = client.onMessage.on((message) => {
      if (
        message.type !== 'changes-data' ||
        message.docId !== roomId ||
        message.from !== hostUserId
      ) {
        return;
      }
      const payload = decodeFilePayload('changes-data', message.payload);
      if (payload?.requestId !== requestId) {
        return;
      }
      if (!payload.ok) {
        finish(new ChangesRequestError(payload.error));
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish(new ChangesRequestError('timeout'));
      }, timeoutMs);
      chunks.set(payload.index, fromBase64(payload.data));
      if (chunks.size === payload.total) {
        const bytes = joinChunks(chunks, payload.total);
        const changes = bytes === null ? null : decodeReviewChanges(bytes);
        finish(changes ?? new ChangesRequestError('failed'));
      }
    });
    client.send(
      'changes-request',
      roomId,
      encodeFilePayload('changes-request', { requestId }),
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
