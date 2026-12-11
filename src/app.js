const crypto = require('node:crypto');
const express = require('express');
const helmet = require('helmet');
const config = require('./config/env');
const { pool } = require('./config/database');
const { AppError } = require('./utils/errors');
const logger = require('./utils/logger');
const authRoutes = require('./routes/auth.routes');
const linkedinRoutes = require('./routes/linkedin.routes');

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
app.use(express.json({ limit: '16kb' }));

function sameSecret(left, right) {
  if (!left || !right) return false;
  const a = crypto.createHash('sha256').update(left).digest();
  const b = crypto.createHash('sha256').update(right).digest();
  return crypto.timingSafeEqual(a, b);
}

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
  const status = error.status === 413 ? 413 : 500;
  logger.error({
    operation: 'http_request_failed',
    status,
    errorCode: error.code || (status === 413 ? 'REQUEST_TOO_LARGE' : 'INTERNAL_ERROR')
  });
  if (res.headersSent) return next(error);
  return res.status(status).json({
    error: status === 413 ? 'request_too_large' : 'internal_server_error'
  });
});

module.exports = app;
