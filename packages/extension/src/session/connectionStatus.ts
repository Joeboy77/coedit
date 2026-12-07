import { Emitter, type RoomClient, type Unsubscribe } from '@coedit/core';

export type LinkState = 'connected' | 'reconnecting' | 'host_away';

export class ConnectionStatus {
  readonly onChange = new Emitter<LinkState>();
  private reconnecting = false;
  private hostAway = false;
  private rtt: number | null = null;

  get state(): LinkState {
    if (this.reconnecting) {
      return 'reconnecting';
    }
    return this.hostAway ? 'host_away' : 'connected';
  }

  get isHostAway(): boolean {
    return this.hostAway;
  }

  get rttMs(): number | null {
    return this.rtt;
  }

  setReconnecting(reconnecting: boolean): void {
    this.update(() => {
      this.reconnecting = reconnecting;
    });
  }

  setHostAway(hostAway: boolean): void {
    this.update(() => {
      this.hostAway = hostAway;
    });
  }

  setRtt(rttMs: number): void {
    const changed = this.rtt !== rttMs;
    this.rtt = rttMs;
    if (changed) {
      this.onChange.emit(this.state);
    }
  }

  follow(client: Pick<RoomClient, 'onConnectionChange' | 'onRtt'>): Unsubscribe {
    const stops = [
      client.onConnectionChange.on((state) => {
        this.setReconnecting(state === 'reconnecting');
      }),
      client.onRtt.on((rttMs) => {
        this.setRtt(rttMs);
      }),
    ];
    return () => {
      for (const stop of stops) {
        stop();
      }
    };
  }

  dispose(): void {
    this.onChange.clear();
  }

  private update(change: () => void): void {
    const before = this.state;
    change();
    if (this.state !== before) {
      this.onChange.emit(this.state);
    }
  }
}
