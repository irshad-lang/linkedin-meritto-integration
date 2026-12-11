const test = require('node:test');
const assert = require('node:assert/strict');

test('MySQL worker retries and recovers expired leases safely', {
  skip: process.env.RUN_DATABASE_RELIABILITY_TESTS !== 'true'
}, async () => {
  const { pool } = require('../src/config/database');
  const { claimNextJob, markFailure } = require('../src/workers/worker.service');
  const { AppError } = require('../src/utils/errors');
  const connection = await pool.getConnection();
  const originalGetConnection = pool.getConnection;
  const originalExecute = pool.execute;
  try {
    const [definition] = await connection.query('SHOW CREATE TABLE linkedin_leads');
    const temporaryDefinition = definition[0]['Create Table'].replace(
      /^CREATE TABLE `linkedin_leads`/, 'CREATE TEMPORARY TABLE `linkedin_leads`'
    );
    assert.match(temporaryDefinition, /^CREATE TEMPORARY TABLE/);
    await connection.query(temporaryDefinition);
    const wrapper = {
      beginTransaction: () => connection.beginTransaction(),
      commit: () => connection.commit(),
      rollback: () => connection.rollback(),
      query: (...args) => connection.query(...args),
      execute: (...args) => connection.execute(...args),
      release() {}
    };
    pool.getConnection = async () => wrapper;
    pool.execute = (...args) => connection.execute(...args);
    await connection.execute(
      `INSERT INTO linkedin_leads (event_id, linkedin_lead_id, lead_gen_form, lead_type, lead_action)
       VALUES (?, ?, ?, ?, ?)`,
      ['test-event', 'urn:li:leadGenFormResponse:test', 'urn:li:leadGenForm:1', 'SPONSORED', 'CREATED']
    );

    const first = await claimNextJob();
    assert.equal(first.attempt, 1);
    assert.equal(await claimNextJob(), null);
    await markFailure(first, new AppError('LINKEDIN_HTTP_429', 'rate limited', { retryable: true }));
    let [rows] = await connection.query('SELECT status, retry_count, next_retry_at FROM linkedin_leads');
    assert.equal(rows[0].status, 'PENDING');
    assert.equal(rows[0].retry_count, 1);
    assert.ok(rows[0].next_retry_at);
    await connection.query('UPDATE linkedin_leads SET next_retry_at = UTC_TIMESTAMP()');
    const second = await claimNextJob();
    assert.equal(second.attempt, 2);

    await connection.query('UPDATE linkedin_leads SET locked_until = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND)');
    const recovered = await claimNextJob();
    assert.equal(recovered.attempt, 3);
    assert.notEqual(recovered.leaseToken, second.leaseToken);
    await markFailure(second, new AppError('LINKEDIN_HTTP_429', 'rate limited', { retryable: true }));
    [rows] = await connection.query('SELECT status, lease_token FROM linkedin_leads');
    assert.equal(rows[0].status, 'PROCESSING');
    assert.equal(rows[0].lease_token, recovered.leaseToken);
    await connection.query('UPDATE linkedin_leads SET locked_until = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND), meritto_request_started_at = UTC_TIMESTAMP()');
    assert.equal(await claimNextJob(), null);
    [rows] = await connection.query('SELECT status, last_error FROM linkedin_leads');
    assert.equal(rows[0].status, 'FAILED');
    assert.match(rows[0].last_error, /^MERITTO_OUTCOME_UNKNOWN:/);
  } finally {
    pool.getConnection = originalGetConnection;
    pool.execute = originalExecute;
    connection.release();
    await pool.end();
  }
});
