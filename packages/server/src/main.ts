import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { loadPolicy, PolicyError } from './policy.js';
import { createRelayServer } from './relayServer.js';

function defaultWebClientDir(): string {
  const bundleDir = dirname(process.argv[1] ?? '.');
  const bundled = join(bundleDir, 'web');
  return existsSync(join(bundled, 'index.html'))
    ? bundled
    : join(bundleDir, '..', '..', 'web', 'dist');
}

async function main(): Promise<void> {
  const logger = createLogger((line) => process.stdout.write(`${line}\n`));

  let config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error('config_invalid', { issues: error.issues.join('; ') });
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  let policy;
  try {
    policy = await loadPolicy(config.policyFile);
  } catch (error) {
    if (error instanceof PolicyError) {
      logger.error('policy_invalid', { issues: error.message });
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  if (policy.sso !== undefined) {
    logger.info('sso_enabled', { issuer: policy.sso.issuer });
  }
  const webClientDir = config.webClientDir ?? defaultWebClientDir();
  const relay = await createRelayServer({ ...config, policy, webClientDir }, logger);
  const server = relay.http;
  server.on('error', (error: NodeJS.ErrnoException) => {
    logger.error('server_failed', { code: error.code ?? 'unknown' });
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : config.port;
    logger.info('server_listening', { host: config.host, port });
  });

  const shutdown = (signal: string): void => {
    logger.info('server_stopping', { signal });
    relay.close().then(
      () => {
        logger.info('server_stopped');
      },
      () => {
        logger.error('server_stop_failed');
        process.exitCode = 1;
      },
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch(() => {
  process.exitCode = 1;
});
