import { describe, expect, it } from 'vitest';
import { relayUrl } from '../../src/net/webSocketConnector.js';

describe('relayUrl', () => {
  it.each([
    ['http://localhost:8080', 'ws://localhost:8080/v1/ws'],
    ['https://relay.example.com', 'wss://relay.example.com/v1/ws'],
    ['https://example.com/coedit/', 'wss://example.com/coedit/v1/ws'],
    ['https://relay.example.com/?x=1#frag', 'wss://relay.example.com/v1/ws'],
  ])('turns %s into %s', (server, expected) => {
    expect(relayUrl(server)).toBe(expected);
  });

  it.each(['', 'not a url', 'ftp://relay.example.com', 'ws://relay.example.com'])(
    'rejects %j',
    (server) => {
      expect(relayUrl(server)).toBeNull();
    },
  );
});
