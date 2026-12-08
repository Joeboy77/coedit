import { performance } from 'node:perf_hooks';
import { LOCAL_ORIGIN } from '@coedit/core';
import { generateRoomKey } from '@coedit/protocol';
import type * as Y from 'yjs';
import {
  connectPeer,
  percentile,
  report,
  run,
  signIn,
  startRelay,
  type BenchPeer,
} from './support.js';

const PARTICIPANTS = 25;
const TYPISTS = 10;
const EDITS_PER_TYPIST = Number(process.env['BENCH_SCALE_EDITS'] ?? '30');
const MEDIAN_BUDGET_MS = 150;
const P95_BUDGET_MS = 500;
const ARRIVAL_TIMEOUT_MS = 20_000;

interface Pending {
  readonly sentAt: number;
  readonly waiting: Set<number>;
}

run(async () => {
  const relay = await startRelay(PARTICIPANTS);
  const peers: BenchPeer[] = [];
  try {
    const key = generateRoomKey();
    const hostSignIn = await signIn(relay, 'Host', 0);
    const room = await hostSignIn.api.createRoom(hostSignIn.session.token);
    peers.push(
      await connectPeer(
        relay,
        room.roomId,
        key,
        hostSignIn,
        { kind: 'host', hostToken: room.hostToken },
        { approveJoins: true },
      ),
    );
    for (let index = 1; index < PARTICIPANTS; index += 1) {
      const guest = await signIn(relay, `Guest ${String(index)}`, index);
      peers.push(
        await connectPeer(
          relay,
          room.roomId,
          key,
          guest,
          { kind: 'invite', inviteToken: room.invite.inviteToken },
          { waitForSync: true },
        ),
      );
    }
    const pending = new Map<string, Pending>();
    const samples: number[] = [];
    let resolveAll: () => void = () => undefined;
    const allArrived = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });
    const total = TYPISTS * EDITS_PER_TYPIST;
    let completed = 0;
    peers.forEach((peer, receiver) => {
      peer.text.observe((event: Y.YTextEvent) => {
        const now = performance.now();
        for (const change of event.delta) {
          if (typeof change.insert !== 'string') {
            continue;
          }
          for (const match of change.insert.matchAll(/<(\d+):(\d+)>/g)) {
            const entry = pending.get(match[0]);
            if (entry?.waiting.delete(receiver) === true) {
              samples.push(now - entry.sentAt);
              if (entry.waiting.size === 0) {
                completed += 1;
                if (completed === total) {
                  resolveAll();
                }
              }
            }
          }
        }
      });
    });
    const typists = peers.slice(1, TYPISTS + 1);
    const started = performance.now();
    await Promise.all(
      typists.map(async (typist, typistIndex) => {
        const author = typistIndex + 1;
        for (let edit = 0; edit < EDITS_PER_TYPIST; edit += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 200));
          const marker = `<${String(author)}:${String(edit)}>`;
          pending.set(marker, {
            sentAt: performance.now(),
            waiting: new Set(peers.map((_, index) => index).filter((index) => index !== author)),
          });
          typist.doc.transact(() => {
            typist.text.insert(Math.floor(Math.random() * (typist.text.length + 1)), marker);
          }, LOCAL_ORIGIN);
        }
      }),
    );
    await Promise.race([
      allArrived,
      new Promise((_, reject) =>
        setTimeout(() => {
          reject(
            new Error(`Only ${String(completed)} of ${String(total)} edits reached everyone.`),
          );
        }, ARRIVAL_TIMEOUT_MS),
      ),
    ]);
    const texts = new Set(peers.map((peer) => peer.text.toJSON()));
    if (texts.size !== 1) {
      throw new Error('The participants did not converge.');
    }
    const sorted = [...samples].sort((first, second) => first - second);
    const median = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    report('room_scale_25_participants_10_typists', {
      participants: PARTICIPANTS,
      typists: TYPISTS,
      edits: total,
      deliveries: samples.length,
      medianMs: Number(median.toFixed(2)),
      p95Ms: Number(p95.toFixed(2)),
      seconds: Number(((performance.now() - started) / 1_000).toFixed(1)),
    });
    if (!(median < MEDIAN_BUDGET_MS) || !(p95 < P95_BUDGET_MS)) {
      throw new Error(
        `Edit latency with ${String(TYPISTS)} typists is ${median.toFixed(1)} ms median and ${p95.toFixed(1)} ms p95.`,
      );
    }
  } finally {
    for (const peer of peers) {
      peer.client.close();
    }
    await relay.close();
  }
});
