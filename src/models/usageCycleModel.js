const db = require('../config/db');

/**
 * Create new usage cycle
 * @param {Object} connection - MySQL connection (for transaction)
 * @param {Object} cycleData - Usage cycle data
 */
exports.create = async (connection, {
  user_id,
  subscription_id,
  cycle_start,
  cycle_end,
  monthly_limit
}) => {
  await connection.execute(
    `INSERT INTO usage_cycles
     (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [user_id, subscription_id, cycle_start, cycle_end, monthly_limit]
  );
};

/**
 * Get current usage cycle for subscription using date-range matching (F-26)
 * @param {number} subscriptionId - Subscription ID
 * @param {Date|string|null} [referenceTime=null] - Optional reference timestamp (defaults to SQL NOW())
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 * @returns {Object|null} Usage cycle object
 */
exports.getCurrentCycle = async (subscriptionId, referenceTime = null, connection = null) => {
  const executor = connection || db;
  if (referenceTime) {
    const [rows] = await executor.execute(
      `SELECT * FROM usage_cycles
       WHERE subscription_id = ?
         AND cycle_start <= ?
         AND cycle_end > ?
       ORDER BY cycle_start DESC, id DESC
       LIMIT 1`,
      [subscriptionId, referenceTime, referenceTime]
    );
    return rows[0] || null;
  }

  const [rows] = await executor.execute(
    `SELECT * FROM usage_cycles
     WHERE subscription_id = ?
       AND cycle_start <= NOW()
       AND cycle_end > NOW()
     ORDER BY cycle_start DESC, id DESC
     LIMIT 1`,
    [subscriptionId]
  );
  return rows[0] || null;
};

/**
 * Increment attempts count (with row lock)
 * @param {Object} connection - MySQL connection
 * @param {number} cycleId - Usage cycle ID
 */
exports.incrementAttempts = async (connection, cycleId) => {
  await connection.execute(
    `UPDATE usage_cycles
     SET attempts_count = attempts_count + 1, updated_at = NOW()
     WHERE id = ?`,
    [cycleId]
  );
};

/**
 * Get usage history for user
 * @param {number} userId - User ID
 * @param {number} limit - Number of records
 * @returns {Array} Usage cycles
 */
exports.getUserHistory = async (userId, limit = 12) => {
  const [rows] = await db.execute(
    `SELECT uc.*, s.tier_level, p.name as plan_name
     FROM usage_cycles uc
     JOIN subscriptions s ON uc.subscription_id = s.id
     JOIN plans p ON s.plan_id = p.id
     WHERE uc.user_id = ?
     ORDER BY uc.cycle_start DESC
     LIMIT ?`,
    [userId, limit]
  );
  return rows;
};