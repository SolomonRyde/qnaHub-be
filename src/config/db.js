const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASS,
  database: process.env.DB_NAME,
  timezone: 'Z',
  waitForConnections: true,
  connectionLimit: Number(process.env.DB_POOL_LIMIT) || 10,
  maxIdle: Number(process.env.DB_MAX_IDLE) || 10,
  idleTimeout: 60000,
  queueLimit: 0,
  enableKeepAlive: true,
  keepAliveInitialDelay: 10000,
});

// Note: `timezone: 'Z'` only controls JS Date <-> string serialization in mysql2;
// it does NOT change MySQL's server-side NOW() / CURRENT_TIMESTAMP evaluation.
// Run `SELECT @@global.time_zone, @@session.time_zone, NOW(), UTC_TIMESTAMP();`
// against live DB before adding `SET time_zone = '+00:00'` on connection, since
// switching session timezone changes NOW() relative to existing DATETIME rows.

module.exports = pool;