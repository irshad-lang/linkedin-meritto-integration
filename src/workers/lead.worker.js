require('../config/env');
const { pool } = require('../config/database');
const { runWorker, claimNextJob, processJob } = require('./worker.service');
const logger = require('../utils/logger');
const config = require('../config/env');
const { assertEncryptionKey } = require('../utils/encryption');

async function main() {
  if (process.argv.length === 2 && !config.worker.enabled) {
    logger.info({ operation: 'worker_disabled' });
    await pool.end();
    return;
  }
  config.validateProductionConfig();
  if (config.nodeEnv === 'production') assertEncryptionKey();
  await pool.query('SELECT 1');
  if (process.argv.length > 2) {
    if (process.argv.length !== 4 || process.argv[2] !== '--test-lead-id' || !/^[1-9]\d*$/.test(process.argv[3])) {
      throw new Error('Usage: node src/workers/lead.worker.js --test-lead-id <queue-id>');
    }
    const job = await claimNextJob(process.argv[3]);
    if (!job) {
      logger.warn({ operation: 'test_lead_not_eligible' });
      process.exitCode = 1;
    } else if (!await processJob(job, { requireTestLead: true })) {
      process.exitCode = 1;
    }
    await pool.end();
    return;
  }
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
