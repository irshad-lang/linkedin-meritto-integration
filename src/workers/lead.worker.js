require('../config/env');
const { pool } = require('../config/database');
const { runWorker } = require('./worker.service');
const logger = require('../utils/logger');
const config = require('../config/env');
const { assertEncryptionKey } = require('../utils/encryption');

async function main() {
  config.validateProductionConfig();
  if (config.nodeEnv === 'production') assertEncryptionKey();
  await pool.query('SELECT 1');
  const worker = await runWorker();
  const shutdown = async (signal) => {
    logger.info({ operation: 'worker_shutdown_started', signal });
    worker.stop();
    await worker.done;
    await pool.end();
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown('SIGINT'); });
  process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
}

main().catch(async (error) => {
  logger.fatal({ operation: 'worker_start_failed', errorCode: error.code || 'STARTUP_ERROR' });
  await pool.end();
  process.exitCode = 1;
});
