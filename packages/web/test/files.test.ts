import { decodeHistory, HistoryRequestError, HistoryReplay, lockPositions } from '@coedit/core';
import { generateDeviceKeyPair, type GuestRole } from '@coedit/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { imageType, sizeText } from '../src/binaryView.js';
import { browserFetch, browserSocket } from '../src/browserNet.js';
import { operationFor, parentOf } from '../src/fileActions.js';
import { WebGuest } from '../src/webGuest.js';
import {
  answerFiles,
  hostRoom,
  lockLines,
  shareHistory,
  startRelay,
  waitFor,
  type SharedFile,
  type TestHost,
  type TestRelay,
} from './support.js';

const SOURCE = 'one\ntwo\nthree\n';

let relay: TestRelay;
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  relay = await startRelay();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    cleanup();
  }
  await relay.close();
});

async function pair(
  files: readonly SharedFile[],
  role: GuestRole = 'editor',
): Promise<{ readonly room: TestHost; readonly wren: WebGuest }> {
  const room = await hostRoom(relay, files, role);
  cleanups.push(() => {
    room.close();
  });
  const wren = await WebGuest.join({
    invite: room.invite,
    name: 'Wren',
    keys: generateDeviceKeyPair(),
    fetch: browserFetch,
    connect: browserSocket,
    clientVersion: 'web-test',
  });
  cleanups.push(() => {
    wren.leave();
  });
  return { room, wren };
}

describe('files for browser guests', () => {
  it('creates, renames and deletes files through the host and reports refusals', async () => {
    const { room, wren } = await pair([{ path: 'a.txt', content: SOURCE }]);
    answerFiles(room, new Map());
    const paths = (): string[] => [...wren.files().values()].map((entry) => entry.path).sort();
    await wren.changeFiles({ op: 'create', path: 'b.txt', kind: 'file' });
    await waitFor(() => paths().includes('b.txt'), 'the new file');
    await expect(
      wren.changeFiles({ op: 'create', path: 'b.txt', kind: 'file' }),
    ).rejects.toMatchObject({ code: 'exists' });
    await wren.changeFiles({ op: 'rename', from: 'b.txt', to: 'c.txt' });
    await waitFor(() => paths().includes('c.txt'), 'the new name');
    await wren.changeFiles({ op: 'delete', path: 'c.txt' });
    await waitFor(() => paths().length === 1, 'the deletion');
    expect(paths()).toEqual(['a.txt']);
  });

  it('reads the bytes of a binary file', async () => {
    const bytes = new Uint8Array([0, 255, 10, 13]);
    const { room, wren } = await pair([{ path: 'logo.png', entry: { kind: 'binary' } }]);
    answerFiles(room, new Map([['logo.png', bytes]]));
    expect(await wren.readFile(room.fileIds.get('logo.png') ?? '')).toEqual(bytes);
    await expect(wren.readFile('missing')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('locks lines for an editor, releases them, and refuses a viewer', async () => {
    const { room, wren } = await pair([{ path: 'a.txt', content: SOURCE }]);
    const locks = lockLines(room);
    cleanups.push(() => {
      locks.dispose();
    });
    const fileId = room.fileIds.get('a.txt') ?? '';
    expect(wren.loadedText(fileId)).toBeNull();
    const text = await wren.openText(fileId);
    expect(wren.loadedText(fileId)).toBe(text);
    const added = await wren.lockService.request({
      kind: 'add',
      fileId,
      ...lockPositions(text, { from: 4, to: 7 }),
      minutes: 15,
    });
    expect(added.ok).toBe(true);
    await waitFor(() => wren.lockService.locks().size === 1, 'the lock');
    const [[lockId, lock] = ['', null]] = [...wren.lockService.locks()];
    expect(lock?.userId).toBe(wren.userId);
    expect(lock && wren.lockService.rangeOf(lock)).toEqual({ from: 4, to: 7 });
    expect((await wren.lockService.request({ kind: 'release', lockId })).ok).toBe(true);
    await waitFor(() => wren.lockService.locks().size === 0, 'the release');
  });

  it('refuses a lock from a viewer', async () => {
    const { room, wren } = await pair([{ path: 'a.txt', content: SOURCE }], 'viewer');
    const locks = lockLines(room);
    cleanups.push(() => {
      locks.dispose();
    });
    const fileId = room.fileIds.get('a.txt') ?? '';
    const text = await wren.openText(fileId);
    const outcome = await wren.lockService.request({
      kind: 'add',
      fileId,
      ...lockPositions(text, { from: 0, to: 3 }),
      minutes: 15,
    });
    expect(outcome.ok).toBe(false);
    expect(locks.locks().size).toBe(0);
  });

  it('gets the session history only when the host agrees', async () => {
    const { room, wren } = await pair([{ path: 'a.txt', content: SOURCE }]);
    let agreed = false;
    const sharer = shareHistory(room, 'a.txt', () => agreed);
    cleanups.push(() => {
      sharer.dispose();
    });
    await expect(wren.requestHistory().result).rejects.toThrow(HistoryRequestError);
    agreed = true;
    const replay = new HistoryReplay(decodeHistory(await wren.requestHistory().result));
    expect(replay.files().map((file) => file.path)).toEqual(['a.txt']);
  });

  it('turns typed paths into file operations', () => {
    const file = { path: 'src/app.ts', isFolder: false };
    expect(parentOf(null)).toBe('');
    expect(parentOf(file)).toBe('src/');
    expect(parentOf({ path: 'src', isFolder: true })).toBe('src/');
    expect(operationFor('file', ' /src/new.ts ', file)).toEqual({
      op: 'create',
      path: 'src/new.ts',
      kind: 'file',
    });
    expect(operationFor('dir', 'src/lib/', null)).toEqual({
      op: 'create',
      path: 'src/lib',
      kind: 'dir',
    });
    expect(operationFor('file', '  ', null)).toBeNull();
    expect(operationFor('rename', 'src/main.ts', file)).toEqual({
      op: 'rename',
      from: 'src/app.ts',
      to: 'src/main.ts',
    });
    expect(operationFor('rename', 'src/app.ts', file)).toBeNull();
    expect(operationFor('delete', '', file)).toEqual({ op: 'delete', path: 'src/app.ts' });
    expect(operationFor('delete', '', null)).toBeNull();
  });

  it('shows only raster images inline and gives readable sizes', () => {
    expect(imageType('img/Logo.PNG')).toBe('image/png');
    expect(imageType('drawing.svg')).toBeNull();
    expect(imageType('archive.zip')).toBeNull();
    expect(sizeText(12)).toBe('12 bytes');
    expect(sizeText(2_048)).toBe('2 KB');
    expect(sizeText(3 * 1_024 * 1_024)).toBe('3.0 MB');
  });
});
