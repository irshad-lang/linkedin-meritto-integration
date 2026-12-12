const crypto = require('node:crypto');
const config = require('../config/env');
const { pool, withTransactionRetry, executeWithDeadlockRetry } = require('../config/database');
const { fetchNormalizedLead } = require('../services/linkedin.service');
const { sendToMeritto } = require('../services/meritto.service');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function claimNextJob(onlyId) {
  return withTransactionRetry(async (connection) => {
    if (onlyId === undefined) {
    await connection.execute(
      `UPDATE linkedin_leads
       SET status = 'FAILED', locked_until = NULL, lease_token = NULL,
           last_error = 'MERITTO_OUTCOME_UNKNOWN: worker lease expired after request began'
       WHERE status = 'PROCESSING'
         AND locked_until < UTC_TIMESTAMP()
         AND meritto_request_started_at IS NOT NULL`,
      []
    );
    await connection.execute(
      `UPDATE linkedin_leads
       SET status = 'FAILED', locked_until = NULL, lease_token = NULL,
           last_error = 'MAX_RETRY_ATTEMPTS: processing lease expired'
       WHERE status = 'PROCESSING'
         AND locked_until < UTC_TIMESTAMP()
         AND retry_count >= ?`,
      [config.worker.maxAttempts]
    );
    }

    const [rows] = await connection.execute(
      `SELECT id, linkedin_lead_id, lead_gen_form, retry_count
       FROM linkedin_leads
       WHERE ((status = 'PENDING'
              AND (next_retry_at IS NULL OR next_retry_at <= UTC_TIMESTAMP()))
          OR (status = 'PROCESSING'
              AND locked_until < UTC_TIMESTAMP()
              AND meritto_request_started_at IS NULL
              AND retry_count < ?))
         ${onlyId === undefined ? '' : "AND id = ? AND status = 'PENDING'"}
       ORDER BY created_at ASC
       LIMIT 1
       FOR UPDATE`,
      onlyId === undefined ? [config.worker.maxAttempts] : [config.worker.maxAttempts, onlyId]
    );
    if (!rows.length) return null;

    const job = rows[0];
    const leaseToken = crypto.randomUUID();
    await connection.execute(
      `UPDATE linkedin_leads
       SET status = 'PROCESSING',
           retry_count = retry_count + 1,
           locked_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND),
           lease_token = ?,
           meritto_request_started_at = NULL,
           last_error = NULL
       WHERE id = ?`,
      [config.worker.leaseSeconds, leaseToken, job.id]
    );
    return {
      id: job.id,
      leadUrn: job.linkedin_lead_id,
      formUrn: job.lead_gen_form,
      leaseToken,
      attempt: Number(job.retry_count) + 1
    };
  });
}

async function markSuccess(job) {
  const [result] = await executeWithDeadlockRetry(
    `UPDATE linkedin_leads
     SET status = 'SUCCESS', locked_until = NULL, lease_token = NULL,
         next_retry_at = NULL, meritto_request_started_at = NULL, last_error = NULL
     WHERE id = ? AND lease_token = ? AND status = 'PROCESSING'`,
    [job.id, job.leaseToken]
  );
  if (result.affectedRows === 1) {
    try {
      await pool.execute(
        `INSERT INTO integration_metrics (metric_key, metric_value)
         VALUES ('last_meritto_success_at', UTC_TIMESTAMP())
         ON DUPLICATE KEY UPDATE metric_value = VALUES(metric_value)`
      );
    } catch (error) {
      logger.error({
        operation: 'success_metric_update_failed',
        leadId: job.id,
        errorCode: error.code || 'DATABASE_ERROR'
      });
    }
  }
  return result.affectedRows === 1;
}

async function markMerittoRequestStarted(job, connection) {
  const leaseSeconds = Math.max(config.worker.leaseSeconds, Math.ceil(config.httpTimeoutMs / 1000) + 10);
  const [result] = await executeWithDeadlockRetry(
    `UPDATE linkedin_leads
     SET meritto_request_started_at = UTC_TIMESTAMP(),
         locked_until = DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? SECOND)
     WHERE id = ? AND lease_token = ? AND status = 'PROCESSING'
       AND locked_until > UTC_TIMESTAMP()`,
    [leaseSeconds, job.id, job.leaseToken],
    connection
  );
  if (result.affectedRows !== 1) {
    throw new AppError('WORKER_LEASE_LOST', 'Worker lease was lost before the Meritto request');
  }
}

async function sendUnderEmailLock(job, email, send) {
  const lockName = crypto.createHash('sha256').update(`meritto-email:${email}`).digest('hex');
  const connection = await pool.getConnection();
  let acquired;
  try {
    const [[row]] = await connection.execute('SELECT GET_LOCK(?, 1) AS acquired', [lockName]);
    acquired = row.acquired;
    if (acquired === 0) {
      throw new AppError('MERITTO_EMAIL_BUSY', 'Another worker is syncing this email');
    }
    if (acquired !== 1) {
      throw new AppError('MERITTO_EMAIL_LOCK_UNAVAILABLE', 'Unable to lock this email', { retryable: true });
    }
    await markMerittoRequestStarted(job, connection);
    return await send();
  } finally {
    let safeToRelease = acquired === 0;
    if (acquired === 1) {
      try {
        const [[row]] = await connection.execute('SELECT RELEASE_LOCK(?) AS released', [lockName]);
        safeToRelease = row.released === 1;
      } catch (error) {
        logger.warn({ operation: 'meritto_email_lock_release_failed', errorCode: error.code || 'DATABASE_ERROR' });
      }
    }
    // Never return a connection with a potentially held lock to the pool.
    if (safeToRelease) connection.release();
    else connection.destroy();
  }
}

function retryDelayMs(attempt) {
  const cap = 15 * 60 * 1000;
  const base = Math.min(1000 * (2 ** Math.max(0, attempt - 1)), cap);
  return Math.floor(base * (0.5 + Math.random() * 0.5));
}

async function markFailure(job, error) {
  const known = error instanceof AppError;
  const code = known ? error.code : 'WORKER_UNEXPECTED_ERROR';
  const message = known ? error.message : 'Unexpected worker error';
  const emailBusy = code === 'MERITTO_EMAIL_BUSY';
  const canRetry = emailBusy || (known && error.retryable && !error.ambiguous &&
    job.attempt < config.worker.maxAttempts);
  const status = canRetry ? 'PENDING' : 'FAILED';
  const wait = canRetry ? retryDelayMs(job.attempt) : 0;
  const errorText = `${code}: ${message}`.slice(0, 1000);
  const [result] = await executeWithDeadlockRetry(
    `UPDATE linkedin_leads
     SET status = ?,
         next_retry_at = IF(? = 'PENDING',
           DATE_ADD(UTC_TIMESTAMP(), INTERVAL ? MICROSECOND), NULL),
         locked_until = NULL,
         lease_token = NULL,
         meritto_request_started_at = IF(? = 1, meritto_request_started_at, NULL),
         last_error = ?,
         retry_count = retry_count - ?
     WHERE id = ? AND lease_token = ? AND status = 'PROCESSING'`,
    [
      status,
      status,
      wait * 1000,
      error && error.ambiguous ? 1 : 0,
      errorText,
      emailBusy ? 1 : 0,
      job.id,
      job.leaseToken
    ]
  );
  if (result.affectedRows === 1) {
    logger[canRetry ? 'warn' : 'error']({
      operation: canRetry ? 'lead_retry_scheduled' : 'lead_processing_failed',
      leadId: job.id,
      attempt: job.attempt,
      errorCode: code,
      retryDelayMs: canRetry ? wait : undefined
    });
  } else {
    logger.warn({ operation: 'lead_lease_lost', leadId: job.id });
  }
}

async function processJob(job, options = {}) {
  const startedAt = Date.now();
  try {
    const lead = await fetchNormalizedLead(job.leadUrn, job.formUrn, options);
    await sendToMeritto(lead, (email, send) => sendUnderEmailLock(job, email, send));
    let updated;
    try {
      updated = await markSuccess(job);
    } catch {
      throw new AppError('MERITTO_OUTCOME_UNKNOWN',
        'Meritto responded successfully but recording the result failed; reconcile before retrying',
        { ambiguous: true });
    }
    if (updated) {
      logger.info({
        operation: 'lead_processing_succeeded',
        leadId: job.id,
        durationMs: Date.now() - startedAt
      });
    } else {
      logger.warn({ operation: 'lead_lease_lost', leadId: job.id });
    }
    return updated;
  } catch (error) {
    try {
      await markFailure(job, error);
    } catch (updateError) {
      logger.error({
        operation: 'lead_status_update_failed',
        leadId: job.id,
        errorCode: updateError.code || 'DATABASE_ERROR'
      });
      throw updateError;
    }
    return false;
  }
}

async function heartbeat(workerId) {
  await pool.execute(
    `INSERT INTO worker_heartbeat (worker_id, heartbeat_at)
     VALUES (?, UTC_TIMESTAMP())
     ON DUPLICATE KEY UPDATE heartbeat_at = VALUES(heartbeat_at)`,
    [workerId]
  );
}

async function runWorker(options) {
  const workerId = options && options.workerId || `worker-${process.pid}`;
  let stopping = false;
  const stop = () => { stopping = true; };
  const loops = Array.from({ length: config.worker.concurrency }, async () => {
    while (!stopping) {
      try {
        await heartbeat(workerId);
        const job = await claimNextJob();
        if (job) {
          await processJob(job);
        } else {
          await delay(config.worker.pollIntervalMs);
        }
      } catch (error) {
        logger.error({
          operation: 'worker_loop_failed',
          workerId,
          errorCode: error.code || 'WORKER_ERROR'
        });
        await delay(config.worker.pollIntervalMs);
      }
    }
  });
  return {
    stop,
    done: Promise.all(loops)
  };
}

module.exports = {
  claimNextJob,
  markFailure,
  markMerittoRequestStarted,
  markSuccess,
  processJob,
  retryDelayMs,
  runWorker
};
