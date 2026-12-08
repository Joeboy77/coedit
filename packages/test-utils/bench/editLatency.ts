import { performance } from 'node:perf_hooks';
import { LOCAL_ORIGIN } from '@coedit/core';
import { generateRoomKey } from '@coedit/protocol';
import {
  connectPeer,
  percentile,
  report,
  run,
  signIn,
  startRelay,
  type BenchPeer,
} from './support.js';

const EDITS = Number(process.env['BENCH_EDITS'] ?? '300');
const MEDIAN_BUDGET_MS = 150;
const EDIT_TIMEOUT_MS = 5_000;

async function measureEdit(from: BenchPeer, to: BenchPeer, marker: string): Promise<number> {
  const started = performance.now();
  const arrived = new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Edit ${marker} did not arrive.`));
    }, EDIT_TIMEOUT_MS);
    const observe = (): void => {
      if (to.text.toJSON().endsWith(marker)) {
        clearTimeout(timer);
        to.text.unobserve(observe);
        resolve(performance.now() - started);
      }
    };
    to.text.observe(observe);
  });
  from.doc.transact(() => {
    from.text.insert(from.text.length, marker);
  }, LOCAL_ORIGIN);
  return arrived;
}

run(async () => {
  const relay = await startRelay();
  try {
    const hostSignIn = await signIn(relay, 'Bench Host', 0);
    const guestSignIn = await signIn(relay, 'Bench Guest', 1);
    const room = await hostSignIn.api.createRoom(hostSignIn.session.token);
    const key = generateRoomKey();
    const host = await connectPeer(
      relay,
      room.roomId,
      key,
      hostSignIn,
      { kind: 'host', hostToken: room.hostToken },
      { approveJoins: true },
    );
    const guest = await connectPeer(
      relay,
      room.roomId,
      key,
      guestSignIn,
      { kind: 'invite', inviteToken: room.invite.inviteToken },
      { waitForSync: true },
    );
    const samples: number[] = [];
    for (let index = 0; index < EDITS; index += 1) {
      const [from, to] = index % 2 === 0 ? [guest, host] : [host, guest];
      samples.push(await measureEdit(from, to, `<${String(index)}>`));
    }
    host.client.close();
    guest.client.close();
    const sorted = [...samples].sort((first, second) => first - second);
    const median = percentile(sorted, 0.5);
    report('edit_latency_local_relay', {
      edits: EDITS,
      medianMs: Number(median.toFixed(2)),
      p95Ms: Number(percentile(sorted, 0.95).toFixed(2)),
      maxMs: Number((sorted.at(-1) ?? Number.NaN).toFixed(2)),
    });
    if (!(median < MEDIAN_BUDGET_MS)) {
      throw new Error(
        `Median edit latency ${median.toFixed(1)} ms is over ${String(MEDIAN_BUDGET_MS)} ms.`,
      );
    }
  } finally {
    await relay.close();
  }
});
