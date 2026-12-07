import { describe, expect, it } from 'vitest';
import { generateRoomKey } from '../src/crypto.js';

describe('crypto before initialisation', () => {
  it('fails loudly instead of producing weak keys', () => {
    expect(() => generateRoomKey()).toThrow('initCrypto() must complete');
  });
});
