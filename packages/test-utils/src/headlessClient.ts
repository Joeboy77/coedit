import { DocRegistry, LOCAL_ORIGIN, RoomClient, type Scheduler } from '@coedit/core';
import type { Credential, GuestRole } from '@coedit/protocol';
import * as Y from 'yjs';
import type { Identity, InMemoryNetwork, NetworkLink } from './inMemoryNetwork.js';
import { seededRandom, type Random } from './random.js';

export interface HeadlessClientOptions {
  readonly roomId: string;
  readonly identity: Identity;
  readonly credential: Credential;
  readonly key: Uint8Array;
  readonly approveAs?: GuestRole;
  readonly scheduler: Scheduler;
  readonly random?: Random;
}

interface Connected {
  readonly client: RoomClient;
  readonly registry: DocRegistry;
  readonly link: NetworkLink;
}

export class HeadlessClient {
  readonly docs = new Map<string, Y.Doc>();
  private connected: Connected | null = null;

  private constructor(
    private readonly network: InMemoryNetwork,
    private readonly options: HeadlessClientOptions,
  ) {}

  static async join(
    network: InMemoryNetwork,
    options: HeadlessClientOptions,
  ): Promise<HeadlessClient> {
    const headless = new HeadlessClient(network, options);
    await headless.connect();
    return headless;
  }

  get userId(): string {
    return this.options.identity.userId;
  }

  get client(): RoomClient | null {
    return this.connected?.client ?? null;
  }

  get isConnected(): boolean {
    return this.connected?.client.isOpen ?? false;
  }

  get registry(): DocRegistry | null {
    return this.connected?.registry ?? null;
  }

  addDoc(docId: string, doc: Y.Doc = new Y.Doc({ guid: docId })): Y.Doc {
    this.docs.set(docId, doc);
    this.connected?.registry.register(docId, doc);
    return doc;
  }

  text(docId: string): string {
    return this.requireDoc(docId).getText('content').toJSON();
  }

  edit(docId: string, index: number, deleteCount: number, insert: string): void {
    const doc = this.requireDoc(docId);
    const text = doc.getText('content');
    doc.transact(() => {
      if (deleteCount > 0) {
        text.delete(index, deleteCount);
      }
      if (insert.length > 0) {
        text.insert(index, insert);
      }
    }, LOCAL_ORIGIN);
  }

  flush(): void {
    this.connected?.registry.flush();
  }

  disconnect(): void {
    if (this.connected !== null) {
      this.network.sever(this.connected.link);
    }
  }

  async reconnect(): Promise<void> {
    this.connected?.client.close();
    this.connected?.registry.dispose();
    this.connected = null;
    await this.connect();
  }

  private async connect(): Promise<void> {
    const random = this.options.random ?? seededRandom(1);
    const client = new RoomClient({
      url: 'memory://relay',
      roomId: this.options.roomId,
      userId: this.options.identity.userId,
      key: this.options.key,
      clientVersion: 'headless',
      token: this.options.identity.token,
      credential: this.options.credential,
      connect: this.network.connect,
      scheduler: this.options.scheduler,
    });
    const registry = new DocRegistry(
      {
        send: (type, docId, payload, to) => {
          client.send(type, docId, payload, to);
        },
      },
      { scheduler: this.options.scheduler },
    );
    client.onMessage.on((message) => {
      registry.handleMessage(message);
    });
    const { approveAs } = this.options;
    if (approveAs !== undefined) {
      client.onJoinRequest.on((request) => {
        client.sendControl('join-decision', {
          userId: request.userId,
          accept: true,
          role: approveAs,
        });
      });
    }
    const pending = client.connect();
    const link = this.network.latestLink;
    if (link === undefined) {
      throw new Error('The network did not create a link.');
    }
    this.network.deliverAll(random);
    await pending;
    this.connected = { client, registry, link };
    for (const [docId, doc] of this.docs) {
      registry.register(docId, doc);
    }
  }

  private requireDoc(docId: string): Y.Doc {
    const doc = this.docs.get(docId);
    if (doc === undefined) {
      throw new Error(`Unknown document ${docId}.`);
    }
    return doc;
  }
}
