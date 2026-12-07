import { describe, expect, it } from 'vitest';
import { assignColors, PARTICIPANT_COLORS, preferredColorIndex } from '../src/presence/colors.js';

function channel(value: number): number {
  const scaled = value / 255;
  return scaled <= 0.040_45 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = channel((value >> 16) & 0xff);
  const green = channel((value >> 8) & 0xff);
  const blue = channel(value & 0xff);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(first: string, second: string): number {
  const [light, dark] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

describe('participant colours', () => {
  it.each(PARTICIPANT_COLORS)(
    'keeps %s readable on light and dark editors and under white labels',
    (color) => {
      expect(contrast(color, '#FFFFFF')).toBeGreaterThanOrEqual(3);
      expect(contrast(color, '#1E1E1E')).toBeGreaterThanOrEqual(3);
    },
  );

  it('offers twelve distinct colours', () => {
    expect(new Set(PARTICIPANT_COLORS).size).toBe(12);
  });

  it('gives a user the same preferred colour every time', () => {
    expect(preferredColorIndex('alice')).toBe(preferredColorIndex('alice'));
    expect(preferredColorIndex('alice')).toBeLessThan(PARTICIPANT_COLORS.length);
  });

  it('gives every participant a different colour, up to twelve', () => {
    const users = Array.from({ length: 12 }, (_, index) => `user-${String(index)}`);

    expect(new Set(assignColors(users).values()).size).toBe(12);
  });

  it('assigns the same colours whatever order participants are listed in', () => {
    const users = ['zed', 'amy', 'kofi', 'ama', 'bo'];

    expect(assignColors(users)).toEqual(assignColors([...users].reverse()));
  });

  it('keeps preferred colours when there is no clash', () => {
    const assigned = assignColors(['solo']);

    expect(assigned.get('solo')).toBe(preferredColorIndex('solo'));
  });
});
