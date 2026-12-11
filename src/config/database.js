const fs = require('node:fs');
const path = require('node:path');
const mysql = require('mysql2/promise');
const config = require('./env');

function readConfiguredFile(filePath, settingName) {
  if (!filePath) return undefined;
  try {
    return fs.readFileSync(path.resolve(filePath));
  } catch {
    throw new Error(`${settingName} points to a file that cannot be read`);
  }
}

const sslCa = readConfiguredFile(config.database.sslCaPath, 'DATABASE_SSL_CA_PATH');
const serverPublicKey = readConfiguredFile(
  config.database.serverPublicKeyPath,
  'DATABASE_SERVER_PUBLIC_KEY_PATH'
);

const pool = mysql.createPool({
  host: config.database.host,
  port: config.database.port,
  database: config.database.name,
  user: config.database.user,
  password: config.database.password,
  connectionLimit: config.database.connectionLimit,
  waitForConnections: true,
  queueLimit: config.database.queueLimit,
  connectTimeout: 10000,
  timezone: 'Z',
  enableKeepAlive: true,
  keepAliveInitialDelay: 0,
  ssl: config.database.ssl
    ? { rejectUnauthorized: true, ca: sslCa }
    : undefined,
  serverPublicKey: serverPublicKey ? serverPublicKey.toString('utf8') : undefined
});

async function withTransactionRetry(operation, maxAttempts) {
  const attempts = maxAttempts || 5;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const connection = await pool.getConnection();
    try {
      // Prevent broad next-key locks while recovery scans expired jobs.
      await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await connection.beginTransaction();
      const result = await operation(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      const retryable = error.code === 'ER_LOCK_DEADLOCK' ||
        error.code === 'ER_LOCK_WAIT_TIMEOUT';
      if (!retryable || attempt === attempts) throw error;
    } finally {
      connection.release();
    }
  }
}

// A deadlock aborts this single MySQL statement, so it can be retried without
// repeating an external Meritto request. Other connection errors may have an
// unknown outcome and must not be retried here.
async function executeWithDeadlockRetry(sql, params, connection = pool) {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      return await connection.execute(sql, params);
    } catch (error) {
      if (error.code !== 'ER_LOCK_DEADLOCK' || attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 10 + Math.random() * 20));
    }
  }
}

module.exports = { pool, withTransactionRetry, executeWithDeadlockRetry };
