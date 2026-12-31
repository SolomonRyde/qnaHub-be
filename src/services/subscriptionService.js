const db = require('../config/db');

/**
 * Internal helper executed on an open transaction connection.
 * Caller must already hold (or acquire below) a lock on the users row.
 */
async function ensureFreeOnConnection(connection, userId, { note, skipIfBlocked }) {
  // Lock user row and ensure user is eligible for a Free subscription
  const [users] = await connection.execute(
    'SELECT id, is_verified, is_deleted, status FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
    [userId]
  );

  if (users.length === 0) {
    return null;
  }

  const user = users[0];
  if (user.is_verified !== 1 || user.is_deleted === 1 || user.status !== 1) {
    return null;
  }

  // Check if user already has an active unexpired subscription
  const [existing] = await connection.execute(
    `SELECT * FROM subscriptions
     WHERE user_id = ?
       AND status IN ('active', 'pending', 'cancelled')
       AND (current_end IS NULL OR current_end > NOW())
     ORDER BY tier_level DESC
     LIMIT 1`,
    [userId]
  );

  if (existing.length > 0) {
    return existing[0];
  }

  // Respect chargeback freezes ('halted') and unexpired full refunds ('refunded')
  // so lazy fallbacks never weaken Rule 6 access revocation.
  if (skipIfBlocked) {
    const [blocked] = await connection.execute(
      `SELECT id, status FROM subscriptions
       WHERE user_id = ?
         AND (
           status = 'halted'
           OR (status = 'refunded' AND (current_end IS NULL OR current_end > NOW()))
         )
       ORDER BY id DESC
       LIMIT 1`,
      [userId]
    );

    if (blocked.length > 0) {
      return null;
    }
  }

  // Get Free plan (tier_level 0)
  const [plans] = await connection.execute(
    'SELECT id, monthly_limit FROM plans WHERE tier_level = 0 AND is_active = 1 LIMIT 1'
  );

  if (plans.length === 0) {
    throw new Error('Free plan not found');
  }

  const freePlan = plans[0];

  // Create Free subscription using SQL NOW()
  const [subResult] = await connection.execute(
    `INSERT INTO subscriptions
     (user_id, plan_id, tier_level, monthly_limit, status, current_start, current_end, auto_renew)
     VALUES (?, ?, 0, ?, 'active', NOW(), NULL, 0)`,
    [userId, freePlan.id, freePlan.monthly_limit]
  );

  const subscriptionId = subResult.insertId;

  // Read back SQL-computed current_start so usage_cycles matches exactly (F-26, F-33)
  const [createdRows] = await connection.execute(
    `SELECT * FROM subscriptions WHERE id = ? LIMIT 1`,
    [subscriptionId]
  );
  const createdSub = createdRows[0];

  // Create initial Free 30-day usage_cycles row (F-33)
  await connection.execute(
    `INSERT INTO usage_cycles
     (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
     VALUES (?, ?, ?, DATE_ADD(?, INTERVAL 30 DAY), 0, ?)`,
    [userId, subscriptionId, createdSub.current_start, createdSub.current_start, freePlan.monthly_limit]
  );

  // Record subscription_history entry for Free subscription creation (F-33)
  await connection.execute(
    `INSERT INTO subscription_history (subscription_id, event_type, new_plan_id, note)
     VALUES (?, 'created', ?, ?)`,
    [subscriptionId, freePlan.id, note || 'Auto-provisioned Free subscription']
  );

  return createdSub;
}

/**
 * Ensure user has a Free subscription (idempotent with user-row lock).
 * Also creates initial Free usage_cycles and subscription_history rows (F-33).
 *
 * @param {number} userId - User ID
 * @param {Object|null} [existingConnection=null] - Optional active transaction connection
 * @param {Object} [options={}]
 * @param {string} [options.note] - History note to record if created
 * @param {boolean} [options.skipIfBlocked=false] - Skip creation if user has halted or unexpired refunded sub
 * @returns {Promise<Object|null>} Active subscription row or null if skipped
 */
exports.ensureFreeSubscription = async (
  userId,
  existingConnection = null,
  options = {}
) => {
  const {
    note = 'Auto-provisioned Free subscription',
    skipIfBlocked = false,
  } = options;

  // When caller passes an active transaction connection, participate directly in it
  if (existingConnection) {
    return ensureFreeOnConnection(existingConnection, userId, { note, skipIfBlocked });
  }

  // Cheap non-locking check first
  const [existing] = await db.execute(
    `SELECT * FROM subscriptions
     WHERE user_id = ?
       AND status IN ('active', 'pending', 'cancelled')
       AND (current_end IS NULL OR current_end > NOW())
     ORDER BY tier_level DESC
     LIMIT 1`,
    [userId]
  );

  if (existing.length > 0) {
    return existing[0];
  }

  // Acquire transaction and lock user row
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const sub = await ensureFreeOnConnection(connection, userId, { note, skipIfBlocked });
    await connection.commit();
    return sub;
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
};