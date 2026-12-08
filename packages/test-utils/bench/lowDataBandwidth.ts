import { LOCAL_ORIGIN, Presence, relativePositionSchema } from '@coedit/core';
import { generateRoomKey } from '@coedit/protocol';
import * as Y from 'yjs';
import { connectPeer, report, run, signIn, startRelay } from './support.js';

const TYPING_SECONDS = Number(process.env['BENCH_TYPING_SECONDS'] ?? '20');
const KEYSTROKE_MS = 150;
const LOW_DATA_BATCH_MS = 300;
const LOW_DATA_PRESENCE_MS = 1_000;
const BUDGET_BYTES_PER_SECOND = 5 * 1024;

async function typingRate(
  batchDelayMs: number,
  presenceMs: number,
  index: number,
): Promise<number> {
  const relay = await startRelay();
  try {
    const key = generateRoomKey();
    const hostSignIn = await signIn(relay, 'Host', index * 2);
    const room = await hostSignIn.api.createRoom(hostSignIn.session.token);
    const host = await connectPeer(
      relay,
      room.roomId,
      key,
      hostSignIn,
      { kind: 'host', hostToken: room.hostToken },
      { approveJoins: true },
    );
    host.text.insert(0, 'export function main() {\n}\n'.repeat(40));
    const typistSignIn = await signIn(relay, 'Typist', index * 2 + 1);
    const typist = await connectPeer(
      relay,
      room.roomId,
      key,
      typistSignIn,
      { kind: 'invite', inviteToken: room.invite.inviteToken },
      { waitForSync: true, batchDelayMs },
    );
    const roomDoc = new Y.Doc();
    const anchor = (offset: number) =>
      relativePositionSchema.parse(
        Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(typist.text, offset)),
      );
    const presence = new Presence(
      roomDoc,
      typistSignIn.session.userId,
      {
        user: { id: typistSignIn.session.userId, name: 'Typist' },
        fileId: 'bench-file',
        selections: [],
        visible: null,
        following: null,
        typingAt: null,
        rttMs: 40,
      },
      {
        send: (payload, to) => {
          typist.client.send('awareness', room.roomId, payload, to);
        },
      },
      { throttleMs: presenceMs },
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const before = typist.sentBytes();
    const started = Date.now();
    let position = 25;
    while (Date.now() - started < TYPING_SECONDS * 1_000) {
      typist.doc.transact(() => {
        typist.text.insert(position, 'x');
      }, LOCAL_ORIGIN);
      position += 1;
      presence.update({
        selections: [{ anchor: anchor(position), head: anchor(position) }],
        typingAt: Date.now(),
      });
      await new Promise((resolve) => setTimeout(resolve, KEYSTROKE_MS));
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(batchDelayMs, presenceMs) + 200));
    const seconds = (Date.now() - started) / 1_000;
    const rate = (typist.sentBytes() - before) / seconds;
    presence.dispose();
    typist.client.close();
    host.client.close();
    return rate;
  } finally {
    await relay.close();
  }
}

run(async () => {
  const normal = await typingRate(40, 80, 0);
  const lowData = await typingRate(LOW_DATA_BATCH_MS, LOW_DATA_PRESENCE_MS, 1);
  report('typing_bandwidth_per_editor', {
    keystrokesPerSecond: Number((1_000 / KEYSTROKE_MS).toFixed(1)),
    normalBytesPerSecond: Math.round(normal),
    lowDataBytesPerSecond: Math.round(lowData),
  });
  if (!(lowData < BUDGET_BYTES_PER_SECOND)) {
    throw new Error(`Low-data typing uses ${String(Math.round(lowData))} bytes per second.`);
  }
});
