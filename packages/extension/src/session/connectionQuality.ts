export const LOW_DATA_BATCH_MS = 300;
export const LOW_DATA_PRESENCE_MS = 1_000;
export const RTT_CHANGE_MS = 20;
export const RTT_CHANGE_RATIO = 0.2;
export const FAIR_RTT_MS = 150;
export const POOR_RTT_MS = 400;

export type ConnectionQuality = 'good' | 'fair' | 'poor';

export function qualityOf(rttMs: number): ConnectionQuality {
  if (rttMs >= POOR_RTT_MS) {
    return 'poor';
  }
  return rttMs >= FAIR_RTT_MS ? 'fair' : 'good';
}

export function rttWorthSharing(previous: number | null, next: number | null): boolean {
  if (previous === null || next === null) {
    return previous !== next;
  }
  const change = Math.abs(next - previous);
  return change >= RTT_CHANGE_MS && change >= previous * RTT_CHANGE_RATIO;
}
