import { ConfigError, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { createRelayServer } from './relayServer.js';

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

  const relay = await createRelayServer(config, logger);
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
