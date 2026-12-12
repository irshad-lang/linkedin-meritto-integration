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

test('TiDB concurrently claims a single isolated synthetic queue record once', {
  skip: process.env.RUN_TIDB_RELIABILITY_TESTS !== 'true'
}, async (t) => {
  const crypto = require('node:crypto');
  const { pool } = require('../src/config/database');
  const { claimNextJob } = require('../src/workers/worker.service');
  const originalGetConnection = pool.getConnection;
  const table = `linkedin_claim_test_${crypto.randomBytes(12).toString('hex')}`;
  const marker = `tidb-claim-test-${crypto.randomUUID()}`;
  let tableCreated = false;
  try {
    try {
      const [rows] = await pool.query('SELECT TIDB_VERSION() AS version');
      if (!/^Release Version:/m.test(String(rows[0]?.version || ''))) {
        t.skip('Configured connection did not identify itself as TiDB');
        return;
      }
    } catch (error) {
      if (error.code === 'ER_SP_DOES_NOT_EXIST' || error.code === 'ER_UNKNOWN_FUNCTION') {
        t.skip('Configured connection is not TiDB');
        return;
      }
      throw error;
    }
    if (pool.pool.config.connectionLimit < 2) throw new Error('TiDB concurrency test requires at least two pool connections');
    await pool.query(`CREATE TABLE \`${table}\` LIKE linkedin_leads`);
    tableCreated = true;
    const [insert] = await pool.execute(
      `INSERT INTO \`${table}\` (event_id, linkedin_lead_id, lead_gen_form, lead_type, lead_action, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [marker, 'urn:li:leadGenFormResponse:synthetic', 'urn:li:versionedLeadGenForm:(urn:li:leadGenForm:1,1)', 'SPONSORED', 'CREATED', 'PENDING']
    );
    const id = String(insert.insertId);
    let claimReads = 0;
    let releaseReads;
    let readGate;
    let gateTimer;
    pool.getConnection = async () => {
      const connection = await originalGetConnection.call(pool);
      try {
        const [[settings]] = await connection.query('SELECT @@tidb_txn_mode AS mode');
        if (String(settings.mode).toLowerCase() === 'optimistic') {
          throw new Error('TiDB claim test requires pessimistic transaction mode');
        }
      } catch (error) {
        connection.release();
        throw error;
      }
      return {
        query: (...args) => connection.query(...args),
        execute: async (sql, params) => {
          if (sql.includes('SELECT id, linkedin_lead_id') && claimReads < 2) {
            claimReads += 1;
            if (!readGate) {
              readGate = new Promise((resolve, reject) => {
                releaseReads = resolve;
                gateTimer = setTimeout(() => reject(new Error('Concurrent claim barrier timed out')), 10000);
              });
            }
            if (claimReads === 2) {
              clearTimeout(gateTimer);
              releaseReads();
            }
            await readGate;
          }
          return connection.execute(sql.replace(/\blinkedin_leads\b/g, `\`${table}\``), params);
        },
        beginTransaction: () => connection.beginTransaction(),
        commit: () => connection.commit(),
        rollback: () => connection.rollback(),
        release: () => connection.release()
      };
    };
    const attempts = await Promise.allSettled([claimNextJob(id), claimNextJob(id)]);
    const failed = attempts.find((attempt) => attempt.status === 'rejected');
    if (failed) throw failed.reason;
    const results = attempts.map((attempt) => attempt.value);
    assert.equal(claimReads, 2, 'both transactions must reach the claim query');
    assert.equal(results.filter(Boolean).length, 1, 'exactly one worker must claim the record');
    const [rows] = await pool.execute(`SELECT event_id, status, retry_count FROM \`${table}\` WHERE id = ?`, [id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_id, marker);
    assert.equal(rows[0].status, 'PROCESSING');
    assert.equal(Number(rows[0].retry_count), 1);
  } catch (error) {
    if (typeof error.code === 'string' && /^(?:ER_|E[A-Z]+|PROTOCOL_)/.test(error.code)) {
      throw Object.assign(new Error('TiDB reliability test database operation failed'), { code: error.code });
    }
    throw error;
  } finally {
    pool.getConnection = originalGetConnection;
    try {
      if (tableCreated) {
        try {
          await pool.query(`DROP TABLE \`${table}\``);
        } catch {
          throw new Error(`Could not remove isolated test table ${table}`);
        }
      }
    } finally {
      await pool.end();
    }
  }
});
