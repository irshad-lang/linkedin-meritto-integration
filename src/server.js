const config = require('./config/env');
const { pool } = require('./config/database');
const app = require('./app');
const logger = require('./utils/logger');
const { assertEncryptionKey } = require('./utils/encryption');

async function main() {
  config.validateProductionConfig();
  if (config.nodeEnv === 'production') assertEncryptionKey();
  await pool.query('SELECT 1');
  const server = app.listen({ port: config.port, backlog: config.listenBacklog }, () => {
    logger.info({ operation: 'api_listening', port: config.port });
  });

  const shutdown = (signal) => {
    logger.info({ operation: 'api_shutdown_started', signal });
    server.close(async (error) => {
      if (error) {
        logger.error({ operation: 'api_shutdown_failed', errorCode: error.code || 'SERVER_ERROR' });
        process.exitCode = 1;
      }
      await pool.end();
    });
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(async (error) => {
  logger.fatal({ operation: 'api_start_failed', errorCode: error.code || 'STARTUP_ERROR' });
  await pool.end();
  process.exitCode = 1;
});
