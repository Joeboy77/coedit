import { describe, expect, it } from 'vitest';
import { createLogger } from '../src/logger.js';

describe('createLogger', () => {
  it('writes one JSON line per event with level, event and timestamp', () => {
    const lines: string[] = [];
    const logger = createLogger(
      (line) => lines.push(line),
      () => new Date('2026-12-07T12:00:00.000Z'),
    );

    logger.info('room_created', { roomId: 'r1', participants: 1 });
    logger.warn('rate_limited');
    logger.error('envelope_rejected', { reason: 'too_large' });

    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        ts: '2026-12-07T12:00:00.000Z',
        level: 'info',
        event: 'room_created',
        roomId: 'r1',
        participants: 1,
      },
      { ts: '2026-12-07T12:00:00.000Z', level: 'warn', event: 'rate_limited' },
      {
        ts: '2026-12-07T12:00:00.000Z',
        level: 'error',
        event: 'envelope_rejected',
        reason: 'too_large',
      },
    ]);
  });

  it('never lets caller fields overwrite the level, event or timestamp', () => {
    const lines: string[] = [];
    const logger = createLogger((line) => lines.push(line));

    logger.info('real_event', { level: 'error', event: 'forged', ts: 'forged' });

    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(entry['level']).toBe('info');
    expect(entry['event']).toBe('real_event');
    expect(entry['ts']).not.toBe('forged');
  });
});
