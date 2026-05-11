const { Pool } = require('pg');
const logger = require('../utils/logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  min: parseInt(process.env.DB_POOL_MIN || '2'),
  max: parseInt(process.env.DB_POOL_MAX || '10'),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  logger.error({ err }, 'Idle DB client error');
});

/**
 * Run a single query. Prefer this for simple reads/writes.
 */
async function query(text, params) {
  const start = Date.now();
  const res = await pool.query(text, params);
  logger.debug({ query: text, duration: Date.now() - start, rows: res.rowCount }, 'db query');
  return res;
}

/**
 * Run multiple queries in a transaction.
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 */
async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { query, transaction, pool };