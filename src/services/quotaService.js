const db = require("../config/db");

/**
 * Check quota and consume if available (with row-level locking).
 * - Locks the subscriptions row FOR UPDATE before checking/lazily creating usage_cycles (F-33).
 * - Uses SQL NOW() / DATE_ADD() and date-range lookups instead of JS Date / exact DATETIME equality (F-26).
 * - Accepts an optional transaction connection so examAttemptController.startExam can wrap
 *   quota consumption + createAttempt in a single atomic transaction (F-29c).
 *
 * @param {number} userId - User ID
 * @param {Object|null} [existingConnection=null] - Optional transactional MySQL connection
 * @param {Object} [options={}]
 * @param {number|null} [options.minTierRequired=null] - Optional minimum tier level to enforce inside lock
 * @returns {Promise<Object>} { allowed, used, limit, tier_level, subscription_id?, cycle_id?, code?, error? }
 */
exports.checkAndConsumeQuota = async (
  userId,
  existingConnection = null,
  options = {},
) => {
  const { minTierRequired = null } = options;
  const ownsTransaction = !existingConnection;
  const connection = existingConnection || (await db.getConnection());

  try {
    if (ownsTransaction) {
      await connection.beginTransaction();
    }

    // ========================================
    // STEP 1: Lock Active Subscription Row (F-33)
    // Serializes lazy usage_cycles creation and quota checks per subscription.
    // ========================================
    const [subs] = await connection.execute(
      `SELECT id, tier_level, monthly_limit, current_start, current_end
       FROM subscriptions
       WHERE user_id = ?
         AND status IN ('active', 'cancelled', 'pending')
         AND (current_end IS NULL OR current_end > NOW())
       ORDER BY tier_level DESC
       LIMIT 1
       FOR UPDATE`,
      [userId],
    );

    if (!subs.length) {
      if (ownsTransaction) {
        await connection.rollback();
      }
      return {
        allowed: false,
        code: "NO_SUBSCRIPTION",
        used: 0,
        limit: 0,
        tier_level: -1,
        error: "No active subscription found",
      };
    }

    const sub = subs[0];

    if (minTierRequired !== null && sub.tier_level < minTierRequired) {
      if (ownsTransaction) {
        await connection.rollback();
      }
      return {
        allowed: false,
        code: "TIER_REQUIRED",
        used: 0,
        limit: sub.monthly_limit,
        tier_level: sub.tier_level,
        subscription_id: sub.id,
        error: "Subscription tier is insufficient for this exam",
      };
    }

    // ========================================
    // STEP 2: Lock Active Usage Cycle Row (date-range lookup — F-26)
    // ========================================
    let [cycles] = await connection.execute(
      `SELECT id, attempts_count, monthly_limit, cycle_start, cycle_end
       FROM usage_cycles
       WHERE subscription_id = ?
         AND cycle_start <= NOW()
         AND cycle_end > NOW()
       ORDER BY cycle_start DESC, id DESC
       LIMIT 1
       FOR UPDATE`,
      [sub.id],
    );

    if (!cycles.length) {
      try {
        if (sub.tier_level === 0) {
          // Free tier: create 30-day cycle using SQL clock (F-26)
          await connection.execute(
            `INSERT INTO usage_cycles
             (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
             VALUES (?, ?, NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY), 0, ?)`,
            [userId, sub.id, sub.monthly_limit],
          );
        } else {
          // Paid tier: reuse exact SQL-stored current_start / current_end from subscriptions
          await connection.execute(
            `INSERT INTO usage_cycles
             (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
             VALUES (?, ?, ?, ?, 0, ?)`,
            [
              userId,
              sub.id,
              sub.current_start,
              sub.current_end,
              sub.monthly_limit,
            ],
          );
        }
      } catch (insertErr) {
        // Defense-in-depth if an identical cycle_start already exists
        if (insertErr.code !== "ER_DUP_ENTRY") {
          throw insertErr;
        }
      }

      [cycles] = await connection.execute(
        `SELECT id, attempts_count, monthly_limit, cycle_start, cycle_end
         FROM usage_cycles
         WHERE subscription_id = ?
           AND cycle_start <= NOW()
           AND cycle_end > NOW()
         ORDER BY cycle_start DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [sub.id],
      );
    }

    if (!cycles.length) {
      throw new Error(`Failed to initialize usage cycle for subscription ${sub.id}`);
    }

    const cycle = cycles[0];

    // ========================================
    // STEP 3: Check Quota
    // ========================================
    if (cycle.attempts_count >= cycle.monthly_limit) {
      if (ownsTransaction) {
        await connection.rollback();
      }
      return {
        allowed: false,
        code: "QUOTA_EXCEEDED",
        used: cycle.attempts_count,
        limit: cycle.monthly_limit,
        tier_level: sub.tier_level,
        subscription_id: sub.id,
        cycle_id: cycle.id,
      };
    }

    // ========================================
    // STEP 4: Increment Usage
    // ========================================
    await connection.execute(
      `UPDATE usage_cycles
       SET attempts_count = attempts_count + 1, updated_at = NOW()
       WHERE id = ?`,
      [cycle.id],
    );

    if (ownsTransaction) {
      await connection.commit();
    }

    return {
      allowed: true,
      used: cycle.attempts_count + 1,
      limit: cycle.monthly_limit,
      tier_level: sub.tier_level,
      subscription_id: sub.id,
      cycle_id: cycle.id,
    };
  } catch (err) {
    if (ownsTransaction) {
      await connection.rollback();
    }
    throw err;
  } finally {
    if (ownsTransaction) {
      connection.release();
    }
  }
};

/**
 * Get current quota status (read-only, no locking).
 * Returns real zero quota when user has no active subscription instead of fake 0/10 Free data (F-10).
 * Uses date-range cycle lookup (F-26).
 *
 * @param {number} userId - User ID
 * @returns {Object} { tier_level, used, limit, percentage, remaining, cycle_end }
 */
exports.getQuotaStatus = async (userId) => {
  const [subs] = await db.execute(
    `SELECT s.id, s.tier_level, s.monthly_limit, s.current_start, s.current_end
     FROM subscriptions s
     WHERE s.user_id = ?
       AND s.status IN ('active', 'cancelled', 'pending')
       AND (s.current_end IS NULL OR s.current_end > NOW())
     ORDER BY s.tier_level DESC
     LIMIT 1`,
    [userId],
  );

  if (!subs.length) {
    return {
      tier_level: -1,
      used: 0,
      limit: 0,
      remaining: 0,
      percentage: 0,
      cycle_end: null,
    };
  }

  const sub = subs[0];

  // Date-range lookup avoids exact DATETIME equality drift (F-26)
  const [cycles] = await db.execute(
    `SELECT attempts_count, cycle_end
     FROM usage_cycles
     WHERE subscription_id = ?
       AND cycle_start <= NOW()
       AND cycle_end > NOW()
     ORDER BY cycle_start DESC, id DESC
     LIMIT 1`,
    [sub.id],
  );

  const used = cycles.length > 0 ? cycles[0].attempts_count : 0;
  const limit = sub.monthly_limit;
  const remaining = Math.max(limit - used, 0);
  const percentage = limit > 0 ? Math.round((used / limit) * 100) : 0;

  return {
    tier_level: sub.tier_level,
    used,
    limit,
    remaining,
    percentage,
    cycle_end: sub.current_end,
  };
};

/**
 * Decrement quota (for rollback scenarios)
 * Uses date-range lookup when cycleStart is omitted (F-26).
 *
 * @param {number} subscriptionId - Subscription ID
 * @param {Date|string|null} [cycleStart=null] - Optional reference time inside cycle
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 */
exports.decrementQuota = async (
  subscriptionId,
  cycleStart = null,
  connection = null,
) => {
  const executor = connection || db;
  if (cycleStart) {
    await executor.execute(
      `UPDATE usage_cycles
       SET attempts_count = GREATEST(attempts_count - 1, 0), updated_at = NOW()
       WHERE subscription_id = ?
         AND cycle_start <= ?
         AND cycle_end > ?`,
      [subscriptionId, cycleStart, cycleStart],
    );
    return;
  }

  await executor.execute(
    `UPDATE usage_cycles
     SET attempts_count = GREATEST(attempts_count - 1, 0), updated_at = NOW()
     WHERE subscription_id = ?
       AND cycle_start <= NOW()
       AND cycle_end > NOW()`,
    [subscriptionId],
  );
};
