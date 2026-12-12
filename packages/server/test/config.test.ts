import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

describe('loadConfig', () => {
  it('applies the documented defaults when nothing is set', () => {
    expect(loadConfig({})).toEqual({
      port: 8080,
      host: '0.0.0.0',
      publicUrl: 'http://localhost:8080',
      dbPath: './data/coedit.sqlite',
      keepAliveMaxRoomBytes: 268_435_456,
      maxParticipants: 25,
      maxMessageBytes: 4_194_304,
      roomRetentionDays: 30,
      hostGraceSeconds: 300,
      maxRooms: 10_000,
      githubApiUrl: 'https://api.github.com',
      trustProxy: false,
      proxyHops: 1,
      extensionId: 'joeboy.coedit',
    });
  });

  it('reads numeric values from environment strings', () => {
    const config = loadConfig({ PORT: '9000', MAX_PARTICIPANTS: '10', HOST_GRACE_SECONDS: '60' });

    expect(config.port).toBe(9000);
    expect(config.maxParticipants).toBe(10);
    expect(config.hostGraceSeconds).toBe(60);
  });

  it('rejects a port that is not a number', () => {
    expect(() => loadConfig({ PORT: 'eighty' })).toThrow(ConfigError);
  });

  it('rejects a port outside the valid range', () => {
    expect(() => loadConfig({ PORT: '70000' })).toThrow(ConfigError);
  });

  it('rejects a public url that is not http or https', () => {
    expect(() => loadConfig({ PUBLIC_URL: 'ftp://relay.example.com' })).toThrow(ConfigError);
  });

  it('rejects limits that are zero or negative', () => {
    expect(() => loadConfig({ MAX_MESSAGE_BYTES: '0' })).toThrow(ConfigError);
    expect(() => loadConfig({ ROOM_RETENTION_DAYS: '-1' })).toThrow(ConfigError);
  });

  it('names every invalid key without echoing its value', () => {
    const secretLookingValue = 'not-a-url-but-maybe-sensitive';
    try {
      loadConfig({ PORT: 'x', PUBLIC_URL: secretLookingValue });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issues = (error as ConfigError).issues;
      expect(issues.some((issue) => issue.startsWith('PORT'))).toBe(true);
      expect(issues.some((issue) => issue.startsWith('PUBLIC_URL'))).toBe(true);
      expect(issues.join(' ')).not.toContain(secretLookingValue);
    }
  });

  it('reads the proxy flag, extension id and server secret', () => {
    const secret = 'a'.repeat(43);
    const config = loadConfig({
      TRUST_PROXY: 'true',
      EXTENSION_ID: 'acme.coedit',
      SERVER_SECRET: secret,
    });

    expect(config.trustProxy).toBe(true);
    expect(config.clientIpHeader).toBeUndefined();
    expect(
      loadConfig({ CLIENT_IP_HEADER: 'CF-Connecting-IP', TRUSTED_PROXY_HOPS: '2' }),
    ).toMatchObject({
      clientIpHeader: 'cf-connecting-ip',
      proxyHops: 2,
    });
    expect(config.extensionId).toBe('acme.coedit');
    expect(config.serverSecret).toEqual(Buffer.from(secret, 'base64url'));
  });

  it.each([
    ['a short server secret', { SERVER_SECRET: 'short' }],
    ['an extension id without a publisher', { EXTENSION_ID: 'coedit' }],
    ['a proxy flag that is not a boolean', { TRUST_PROXY: 'yes' }],
    ['a client address header with spaces', { CLIENT_IP_HEADER: 'x real ip' }],
    ['more than ten proxy hops', { TRUSTED_PROXY_HOPS: '11' }],
    ['a database url that is not postgres', { DATABASE_URL: 'mysql://user:pw@host/db' }],
  ])('rejects %s', (_label, env) => {
    expect(() => loadConfig(env)).toThrow(ConfigError);
  });

  it('reads a Postgres database url and the keep-alive room limit', () => {
    const config = loadConfig({
      DATABASE_URL: 'postgresql://user:pw@db.example.com/coedit?sslmode=require',
      KEEP_ALIVE_MAX_ROOM_MB: '64',
    });
    expect(config.databaseUrl).toBe('postgresql://user:pw@db.example.com/coedit?sslmode=require');
    expect(config.keepAliveMaxRoomBytes).toBe(67_108_864);
  });

  it('reads a ports origin that must be secure and separate from the relay', () => {
    const PUBLIC_URL = 'https://relay.example.com';
    expect(loadConfig({ PUBLIC_URL, PORTS_ORIGIN: 'https://ports.example.com/' }).portsOrigin).toBe(
      'https://ports.example.com',
    );
    expect(loadConfig({ PUBLIC_URL, PORTS_ORIGIN: 'http://localhost:4000' }).portsOrigin).toBe(
      'http://localhost:4000',
    );
    expect(loadConfig({ PUBLIC_URL }).portsOrigin).toBeUndefined();
    for (const PORTS_ORIGIN of [
      'http://ports.example.com',
      'https://relay.example.com',
      'not a url',
      'javascript:alert(1)',
    ]) {
      expect(() => loadConfig({ PUBLIC_URL, PORTS_ORIGIN })).toThrow(ConfigError);
    }
  });

  it('never echoes a rejected database url', () => {
    try {
      loadConfig({ DATABASE_URL: 'mysql://user:hunter2@host/db' });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect(String((error as ConfigError).issues)).not.toContain('hunter2');
      expect((error as ConfigError).message).not.toContain('hunter2');
    }
  });
});
