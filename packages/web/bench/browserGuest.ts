import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { generateDeviceKeyPair } from '@coedit/protocol';
import { browserFetch, browserSocket } from '../src/browserNet.js';
import { WebGuest } from '../src/webGuest.js';
import { hostRoom, startRelay, waitFor } from '../test/support.js';

const EDITS = 200;

function percentile(sorted: readonly number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
}

function summary(samples: number[]): { medianMs: number; p95Ms: number } {
  const sorted = [...samples].sort((first, second) => first - second);
  const round = (value: number): number => Math.round(value * 100) / 100;
  return { medianMs: round(percentile(sorted, 0.5)), p95Ms: round(percentile(sorted, 0.95)) };
}

const relay = await startRelay();
const room = await hostRoom(relay, [{ path: 'bench.txt', content: '' }]);
const guest = await WebGuest.join({
  invite: room.invite,
  name: 'Bench',
  keys: generateDeviceKeyPair(),
  fetch: browserFetch,
  connect: browserSocket,
  clientVersion: 'web-bench',
});
const fileId = room.fileIds.get('bench.txt') ?? '';
const browserText = await guest.openText(fileId);
const hostText = room.text('bench.txt');

const toBrowser: number[] = [];
const toHost: number[] = [];
for (let edit = 0; edit < EDITS; edit += 1) {
  const started = performance.now();
  hostText.insert(hostText.length, 'h');
  const expected = hostText.length;
  await waitFor(() => browserText.length === expected, 'the host edit', 5_000);
  toBrowser.push(performance.now() - started);

  const back = performance.now();
  browserText.insert(browserText.length, 'b');
  const target = browserText.length;
  await waitFor(() => hostText.length === target, 'the browser edit', 5_000);
  toHost.push(performance.now() - back);
}
guest.leave();
room.close();
await relay.close();

process.stdout.write(
  `${JSON.stringify({
    benchmark: 'browser_guest_edit_latency_local_relay',
    edits: EDITS,
    hostToBrowser: summary(toBrowser),
    browserToHost: summary(toHost),
  })}\n`,
);

const script = readFileSync(new URL('../dist/assets/app.js', import.meta.url));
const css = readFileSync(new URL('../dist/assets/app.css', import.meta.url));
process.stdout.write(
  `${JSON.stringify({
    benchmark: 'browser_page_transfer',
    scriptBytes: script.length,
    scriptGzipBytes: gzipSync(script, { level: 9 }).length,
    styleGzipBytes: gzipSync(css, { level: 9 }).length,
  })}\n`,
);
