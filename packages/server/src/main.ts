import { ConfigError, loadConfig } from './config.js';
import { createHttpServer } from './httpServer.js';
import { createLogger } from './logger.js';

function main(): void {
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

  const server = createHttpServer();
  server.on('error', (error: NodeJS.ErrnoException) => {
    logger.error('server_failed', { code: error.code ?? 'unknown' });
    process.exitCode = 1;
  });
  server.listen(config.port, config.host, () => {
    logger.info('server_listening', { host: config.host, port: config.port });
  });

  const shutdown = (signal: string): void => {
    logger.info('server_stopping', { signal });
    server.close(() => {
      logger.info('server_stopped');
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main();
