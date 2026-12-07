export const PARTICIPANT_COLORS = [
  '#E73B3B',
  '#C56118',
  '#9A7813',
  '#458D11',
  '#12903C',
  '#118C78',
  '#1488A0',
  '#1C7EDF',
  '#6570EC',
  '#985CEB',
  '#C834E6',
  '#E425A4',
] as const;

export function preferredColorIndex(userId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < userId.length; index += 1) {
    hash ^= userId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % PARTICIPANT_COLORS.length;
}

export function assignColors(userIds: Iterable<string>): Map<string, number> {
  const assigned = new Map<string, number>();
  const taken = new Set<number>();
  for (const userId of [...new Set(userIds)].sort()) {
    let index = preferredColorIndex(userId);
    for (let probe = 0; probe < PARTICIPANT_COLORS.length && taken.has(index); probe += 1) {
      index = (index + 1) % PARTICIPANT_COLORS.length;
    }
    taken.add(index);
    assigned.set(userId, index);
  }
  return assigned;
}
