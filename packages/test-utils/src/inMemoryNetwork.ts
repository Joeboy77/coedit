import type { ConnectRelaySocket, RelaySocket } from '@coedit/core';
import { createLogger } from '@coedit/server/logger';
import { RoomRouter, type Connection } from '@coedit/server/roomRouter';
import { pickIndex, type Random } from './random.js';

export interface NetworkLink {
  readonly id: number;
  readonly toServer: Uint8Array[];
  readonly toClient: (() => void)[];
  open: boolean;
}

interface InternalLink extends NetworkLink {
  connection: Connection | null;
  onClose: (code: number, reason: string) => void;
}

export interface InMemoryNetworkOptions {
  readonly maxParticipants?: number;
}

export class InMemoryNetwork {
  readonly router: RoomRouter;
  readonly frames: Uint8Array[] = [];
  private readonly links: InternalLink[] = [];
  private nextId = 0;

  constructor(options: InMemoryNetworkOptions = {}) {
    this.router = new RoomRouter(
      { maxParticipants: options.maxParticipants ?? 25 },
      createLogger(() => undefined),
    );
  }

  get latestLink(): NetworkLink | undefined {
    return this.links.at(-1);
  }

  get pendingCount(): number {
    return this.links.reduce((sum, link) => sum + link.toServer.length + link.toClient.length, 0);
  }

  readonly connect: ConnectRelaySocket = (_url, handlers): RelaySocket => {
    const link: InternalLink = {
      id: this.nextId,
      toServer: [],
      toClient: [],
      open: true,
      connection: null,
      onClose: (code, reason) => {
        handlers.onClose(code, reason);
      },
    };
    this.nextId += 1;
    link.connection = this.router.connect({
      send: (bytes) => {
        if (link.open) {
          link.toClient.push(() => {
            handlers.onMessage(bytes);
          });
        }
      },
      close: (code, reason) => {
        this.sever(link, code, reason);
      },
    });
    link.toClient.push(() => {
      handlers.onOpen();
    });
    this.links.push(link);
    return {
      send: (bytes) => {
        if (link.open) {
          this.frames.push(bytes);
          link.toServer.push(bytes);
        }
      },
      close: () => {
        this.sever(link, 1000, 'client_closed');
      },
    };
  };

  sever(target: NetworkLink, code = 1006, reason = 'network_lost'): void {
    const link = this.links.find((candidate) => candidate.id === target.id);
    if (!link?.open) {
      return;
    }
    link.open = false;
    link.toServer.length = 0;
    link.toClient.length = 0;
    link.connection?.disconnect();
    link.toClient.push(() => {
      link.onClose(code, reason);
    });
  }

  step(random: Random): boolean {
    const busy = this.links.filter((link) => link.toServer.length + link.toClient.length > 0);
    if (busy.length === 0) {
      return false;
    }
    const link = busy[pickIndex(random, busy.length)];
    if (link === undefined) {
      return false;
    }
    const towardServer = link.toServer.length > 0 && (link.toClient.length === 0 || random() < 0.5);
    if (towardServer) {
      const bytes = link.toServer.shift();
      if (bytes !== undefined && link.open) {
        link.connection?.receive(bytes);
      }
    } else {
      link.toClient.shift()?.();
    }
    return true;
  }

  deliver(steps: number, random: Random): void {
    for (let index = 0; index < steps && this.step(random); index += 1) {
      continue;
    }
  }

  deliverAll(random: Random = Math.random, limit = 1_000_000): void {
    for (let delivered = 0; this.step(random); delivered += 1) {
      if (delivered >= limit) {
        throw new Error('Network did not quiesce.');
      }
    }
  }
}
