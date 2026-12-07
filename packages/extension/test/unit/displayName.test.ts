import { describe, expect, it } from 'vitest';
import {
  MAX_DISPLAY_NAME_LENGTH,
  normaliseDisplayName,
  resolveDisplayName,
} from '../../src/identity/displayName.js';

describe('normaliseDisplayName', () => {
  it.each([
    ['  Ada   Lovelace \n', 'Ada Lovelace'],
    ['Grace\tHopper', 'Grace Hopper'],
    ['Linus', 'Linus'],
  ])('tidies %j into %j', (raw, expected) => {
    expect(normaliseDisplayName(raw)).toBe(expected);
  });

  it.each(['', '   ', '\n\t'])('treats %j as no name', (raw) => {
    expect(normaliseDisplayName(raw)).toBeNull();
  });

  it('caps the length without leaving trailing space', () => {
    const name = normaliseDisplayName(`${'a'.repeat(MAX_DISPLAY_NAME_LENGTH - 1)} tail`);
    expect(name).toBe('a'.repeat(MAX_DISPLAY_NAME_LENGTH - 1));
  });
});

describe('resolveDisplayName', () => {
  it('prefers the configured name', async () => {
    await expect(resolveDisplayName('  Configured  ')).resolves.toBe('Configured');
  });

  it('falls back to a non-empty name', async () => {
    const name = await resolveDisplayName('');
    expect(name.length).toBeGreaterThan(0);
    expect(name.length).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH);
  });
});
