import { performance } from 'node:perf_hooks';
import { writeManifestEntry, writeRoomMeta } from '@coedit/core';
import { initCrypto, randomId } from '@coedit/protocol';
import * as Y from 'yjs';
import { report, run } from './support.js';

const FILES = 20_000;
const MESSAGE_LIMIT_BYTES = 4_194_304;
const ENVELOPE_ALLOWANCE_BYTES = 64 * 1024;
const BUILD_BUDGET_MS = 3_000;

function pathFor(index: number): string {
  return `packages/module-${String(index % 40)}/src/feature-${String(index % 300)}/component-${String(index)}.tsx`;
}

run(async () => {
  await initCrypto();
  const roomDoc = new Y.Doc();
  writeRoomMeta(roomDoc, {
    protocolVersion: 1,
    hostUserId: 'host',
    createdAt: Date.now(),
    keepAlive: false,
    scopeKind: 'folder',
  });
  const started = performance.now();
  roomDoc.transact(() => {
    for (let index = 0; index < FILES; index += 1) {
      writeManifestEntry(roomDoc, randomId(), {
        path: pathFor(index),
        kind: 'text',
        size: 2_048,
        readOnly: false,
        protected: false,
      });
    }
  });
  const buildMs = performance.now() - started;
  const update = Y.encodeStateAsUpdate(roomDoc);
  const applyStarted = performance.now();
  Y.applyUpdate(new Y.Doc(), update);
  const applyMs = performance.now() - applyStarted;
  report('manifest_20000_files', {
    files: FILES,
    syncBytes: update.length,
    buildMs: Math.round(buildMs),
    applyMs: Math.round(applyMs),
  });
  if (update.length > MESSAGE_LIMIT_BYTES - ENVELOPE_ALLOWANCE_BYTES) {
    throw new Error(`A 20,000-file manifest is ${String(update.length)} bytes, over one message.`);
  }
  if (!(buildMs < BUILD_BUDGET_MS) || !(applyMs < BUILD_BUDGET_MS)) {
    throw new Error(`Building or applying a 20,000-file manifest is too slow.`);
  }
});
