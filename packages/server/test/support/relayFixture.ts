import type { AddressInfo } from 'node:net';
import { createLogger } from '../../src/logger.js';
import {
  createRelayServer,
  type RelayServer,
  type RelayServerConfig,
  type RelayTimeouts,
} from '../../src/relayServer.js';
import { RELAY_PATH } from '../../src/relay/webSocketRelay.js';
import { signIn, type TestUser } from './identity.js';

export interface RunningRelay {
  readonly relay: RelayServer;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly logLines: string[];
  user(name: string): TestUser;
}

export const TEST_CONFIG: RelayServerConfig = {
  maxParticipants: 25,
  maxMessageBytes: 4_096,
  publicUrl: 'https://relay.example.com',
  trustProxy: false,
  extensionId: 'coedit.coedit',
  maxRooms: 100,
};

const running: RelayServer[] = [];

export async function startRelay(
  config: Partial<RelayServerConfig> = {},
  timeouts: RelayTimeouts = {},
): Promise<RunningRelay> {
  const logLines: string[] = [];
  const relay = await createRelayServer(
    { ...TEST_CONFIG, ...config },
    createLogger((line) => logLines.push(line)),
    timeouts,
  );
  running.push(relay);
  await new Promise<void>((resolve) => relay.http.listen(0, '127.0.0.1', resolve));
  const { port } = relay.http.address() as AddressInfo;
  return {
    relay,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    wsUrl: `ws://127.0.0.1:${String(port)}${RELAY_PATH}`,
    logLines,
    user: (name) => signIn(relay.auth, name),
  };
}

export async function stopRelays(): Promise<void> {
  for (const relay of running.splice(0)) {
    await relay.close();
  }
}
