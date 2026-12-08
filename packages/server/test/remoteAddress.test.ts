import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { remoteAddress } from '../src/httpServer.js';

function request(headers: Record<string, string | string[]>, socket = '10.0.0.1'): IncomingMessage {
  return { headers, socket: { remoteAddress: socket } } as unknown as IncomingMessage;
}

describe('remoteAddress', () => {
  it('uses the socket address unless a proxy is trusted', () => {
    expect(remoteAddress(request({ 'x-forwarded-for': '1.1.1.1' }), { trustProxy: false })).toBe(
      '10.0.0.1',
    );
    expect(
      remoteAddress({ headers: {}, socket: {} } as unknown as IncomingMessage, {
        trustProxy: false,
      }),
    ).toBe('unknown');
  });

  it('takes the address the trusted proxy appended, not one the client forged', () => {
    const forged = request({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' });
    expect(remoteAddress(forged, { trustProxy: true })).toBe('203.0.113.9');
    expect(remoteAddress(forged, { trustProxy: true, proxyHops: 2 })).toBe('6.6.6.6');
    expect(
      remoteAddress(request({ 'x-forwarded-for': ['6.6.6.6', '203.0.113.9, 198.51.100.4'] }), {
        trustProxy: true,
        proxyHops: 2,
      }),
    ).toBe('203.0.113.9');
    expect(
      remoteAddress(request({ 'x-forwarded-for': '203.0.113.9' }), {
        trustProxy: true,
        proxyHops: 3,
      }),
    ).toBe('10.0.0.1');
    expect(remoteAddress(request({ 'x-forwarded-for': ' , ' }), { trustProxy: true })).toBe(
      '10.0.0.1',
    );
  });

  it('prefers a header the platform sets when one is configured', () => {
    const headers = {
      'cf-connecting-ip': '203.0.113.7',
      'x-forwarded-for': '6.6.6.6, 198.51.100.1',
    };
    expect(
      remoteAddress(request(headers), { trustProxy: true, clientIpHeader: 'cf-connecting-ip' }),
    ).toBe('203.0.113.7');
    expect(
      remoteAddress(request({ 'x-forwarded-for': '6.6.6.6, 198.51.100.1' }), {
        trustProxy: true,
        clientIpHeader: 'cf-connecting-ip',
      }),
    ).toBe('198.51.100.1');
    expect(
      remoteAddress(request(headers), { trustProxy: false, clientIpHeader: 'cf-connecting-ip' }),
    ).toBe('10.0.0.1');
  });
});
