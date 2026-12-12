const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const config = require('./config/env');
const { pool } = require('./config/database');
const { AppError } = require('./utils/errors');
const logger = require('./utils/logger');
const authRoutes = require('./routes/auth.routes');
const linkedinRoutes = require('./routes/linkedin.routes');
const { fetchNormalizedLead } = require('./services/linkedin.service');
const { claimNextJob, processJob } = require('./workers/worker.service');

const app = express();
app.disable('x-powered-by');
app.use(helmet());

app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));

app.get('/health/db', async (req, res) => {
  try {
    const [counts] = await pool.query(
      `SELECT status, COUNT(*) AS count
       FROM linkedin_leads
       GROUP BY status`
    );
    const [oldest] = await pool.query(
      `SELECT MIN(created_at) AS oldest_pending_at
       FROM linkedin_leads
       WHERE status = 'PENDING'`
    );
    const [heartbeat] = await pool.query(
      'SELECT MAX(heartbeat_at) AS worker_heartbeat_at FROM worker_heartbeat'
    );
    const [lastSuccess] = await pool.execute(
      `SELECT metric_value AS last_meritto_success_at
       FROM integration_metrics
       WHERE metric_key = 'last_meritto_success_at'`
    );
    const heartbeatAt = heartbeat[0].worker_heartbeat_at;
    const heartbeatAgeMs = heartbeatAt ? Date.now() - new Date(heartbeatAt).getTime() : null;
    const workerStatus = heartbeatAgeMs === null
      ? 'not_seen'
      : heartbeatAgeMs > 60000 ? 'stale' : 'healthy';
    return res.status(200).json({
      status: 'ok',
      queue: Object.fromEntries(counts.map((row) => [row.status, Number(row.count)])),
      oldestPendingAt: oldest[0].oldest_pending_at,
      workerStatus,
      workerHeartbeatAt: heartbeatAt,
      lastMerittoSuccessAt: lastSuccess.length ? lastSuccess[0].last_meritto_success_at : null
    });
  } catch (error) {
    logger.error({ operation: 'database_health_check_failed', errorCode: error.code || 'DATABASE_ERROR' });
    return res.status(503).json({ status: 'unavailable', dependency: 'database' });
  }
});

app.use('/auth', authRoutes);
app.use('/webhooks', linkedinRoutes);

function sameSecret(left, right) {
  if (!left || !right) return false;
  const a = crypto.createHash('sha256').update(left).digest();
  const b = crypto.createHash('sha256').update(right).digest();
  return crypto.timingSafeEqual(a, b);
}

const failedTestAuth = new Map();
let authenticatedWindow = 0;
let authenticatedAttempts = 0;

function authorizeTestEndpoint(req, res, next) {
  res.set('Cache-Control', 'no-store');
  const now = Date.now();
  if (!/^[a-f0-9]{64}$/.test(config.internalTestSecret) || new Set(config.internalTestSecret).size < 12) {
    return res.status(503).json({ error: 'test_endpoint_not_configured' });
  }
  if (!sameSecret(req.get('x-internal-test-secret'), config.internalTestSecret)) {
    // Do not trust forwarded headers without a configured trusted proxy chain.
    const address = req.socket.remoteAddress || 'unknown';
    let window = failedTestAuth.get(address);
    if (!window || now - window.started >= 60000) {
      window = { started: now, attempts: 0 };
      failedTestAuth.delete(address);
      if (failedTestAuth.size >= 1000) failedTestAuth.delete(failedTestAuth.keys().next().value);
      failedTestAuth.set(address, window);
    }
    window.attempts += 1;
    if (window.attempts > 10) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((window.started + 60000 - now) / 1000))));
      return res.status(429).json({ error: 'rate_limited' });
    }
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (now - authenticatedWindow >= 60000) {
    authenticatedWindow = now;
    authenticatedAttempts = 0;
  }
  authenticatedAttempts += 1;
  if (authenticatedAttempts > 20) {
    res.set('Retry-After', String(Math.max(1, Math.ceil((authenticatedWindow + 60000 - now) / 1000))));
    return res.status(429).json({ error: 'rate_limited' });
  }
  return next();
}

app.post('/internal/test/process-lead', authorizeTestEndpoint, express.json({ limit: '16kb' }), async (req, res) => {
  const value = req.body?.queueId;
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER) ||
      !req.body || Object.keys(req.body).length !== 1) {
    return res.status(400).json({ error: 'invalid_queue_id' });
  }
  const id = Number(value);
  const [rows] = await pool.execute(
    'SELECT status, linkedin_lead_id, lead_gen_form FROM linkedin_leads WHERE id = ?', [id]
  );
  if (!rows.length || rows[0].status !== 'PENDING') {
    return res.status(409).json({ error: 'lead_not_eligible' });
  }
  try {
    await fetchNormalizedLead(rows[0].linkedin_lead_id, rows[0].lead_gen_form, { requireTestLead: true });
  } catch (error) {
    if (error instanceof AppError && error.code === 'LINKEDIN_NOT_TEST_LEAD') {
      return res.status(409).json({ error: 'not_test_lead' });
    }
    return res.status(503).json({ error: 'test_lead_verification_failed' });
  }
  const job = await claimNextJob(id);
  if (!job) return res.status(409).json({ error: 'lead_not_eligible' });
  if (!await processJob(job, { requireTestLead: true })) {
    return res.status(502).json({ error: 'lead_processing_failed' });
  }
  return res.status(200).json({ processed: true });
});

app.use(express.json({ limit: '16kb' }));

app.post('/admin/leads/:id/retry', async (req, res) => {
  if (!config.adminApiKey) {
    return res.status(503).json({ error: 'admin_retry_not_configured' });
  }
  if (!sameSecret(req.get('x-admin-api-key'), config.adminApiKey)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!/^\d+$/.test(req.params.id)) {
    return res.status(400).json({ error: 'invalid_lead_id' });
  }

  const [rows] = await pool.execute(
    'SELECT status, last_error FROM linkedin_leads WHERE id = ?',
    [req.params.id]
  );
  if (!rows.length) return res.status(404).json({ error: 'lead_not_found' });
  if (rows[0].status !== 'FAILED') {
    return res.status(409).json({ error: 'lead_not_failed' });
  }
  if ((rows[0].last_error || '').startsWith('MERITTO_OUTCOME_UNKNOWN:')) {
    return res.status(409).json({ error: 'manual_reconciliation_required' });
  }
  const [result] = await pool.execute(
    `UPDATE linkedin_leads
     SET status = 'PENDING', retry_count = 0, next_retry_at = NULL,
         locked_until = NULL, lease_token = NULL, last_error = NULL
     WHERE id = ? AND status = 'FAILED'
       AND COALESCE(last_error, '') NOT LIKE 'MERITTO_OUTCOME_UNKNOWN:%'`,
    [req.params.id]
  );
  if (result.affectedRows !== 1) return res.status(409).json({ error: 'lead_state_changed' });
  return res.status(202).json({ accepted: true });
});

app.use((req, res) => res.status(404).json({ error: 'not_found' }));

app.use((error, req, res, next) => {
  const status = error.status === 413 ? 413 : error.type === 'entity.parse.failed' ? 400 : 500;
  logger.error({
    operation: 'http_request_failed',
    status,
    errorCode: error.code || (status === 413 ? 'REQUEST_TOO_LARGE' : status === 400 ? 'INVALID_JSON' : 'INTERNAL_ERROR')
  });
  if (res.headersSent) return next(error);
  return res.status(status).json({
    error: status === 413 ? 'request_too_large' : status === 400 ? 'invalid_json' : 'internal_server_error'
  });
});

module.exports = app;
