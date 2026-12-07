import { describe, expect, it } from 'vitest';
import { REDACTED, redact } from '../src/redact.js';

describe('redact', () => {
  it('removes registered secrets wherever they appear', () => {
    expect(redact('value=hunter22 and again hunter22', ['hunter22'])).toBe(
      `value=${REDACTED} and again ${REDACTED}`,
    );
  });

  it('ignores secrets too short to match safely', () => {
    expect(redact('a b c', ['a'])).toBe('a b c');
  });

  it('hides the room key fragment and invite token of a link', () => {
    expect(redact('https://relay.example.com/j/room1?i=tok123#k=abcDEF')).toBe(
      `https://relay.example.com/j/room1?i=${REDACTED}#k=${REDACTED}`,
    );
    expect(redact('vscode://coedit.coedit/join?s=x&r=room1&i=tok#k=key')).toBe(
      `vscode://coedit.coedit/join?s=x&r=room1&i=${REDACTED}#k=${REDACTED}`,
    );
  });

  it('hides bearer credentials and long tokens', () => {
    expect(redact('Authorization: Bearer abc.def')).toBe(`Authorization: Bearer ${REDACTED}`);
    const token = `${'a'.repeat(40)}.${'b'.repeat(10)}`;
    expect(redact(`token ${token} end`)).toBe(`token ${REDACTED} end`);
  });

  it('keeps room ids, paths and ordinary text', () => {
    const line = 'Joined room 1ciy6jl7yo8xzr__3g2qmg as editor, opened src/app.ts';
    expect(redact(line)).toBe(line);
  });
});
