const db = require('../config/db');
const subscriptionService = require('../services/subscriptionService');

const EXPIRY_LOCK_NAME = 'qnahub_expire_subscriptions';
const BATCH_SIZE = 100;

/**
 * Expire subscriptions that have passed their current_end date (F-10, F-24).
 * - Uses a MySQL advisory lock (GET_LOCK) so overlapping/multi-instance runs do not collide.
 * - Processes in batches with a per-subscription transaction.
 * - Repeats status + current_end <= NOW() inside UPDATE to prevent TOCTOU overwrites of renewals/upgrades.
 * - Closes open usage_cycles, logs subscription_history only for updated rows,
 *   and provisions a Free fallback subscription + Free usage_cycles + history row.
 * Runs hourly via setInterval in server.js
 */
async function expireSubscriptions() {
  let lockConnection = null;
  let lockAcquired = false;

  try {
    lockConnection = await db.getConnection();

    // Acquire non-blocking advisory lock (session-scoped)
    const [lockRows] = await lockConnection.execute(
      'SELECT GET_LOCK(?, 0) AS acquired',
      [EXPIRY_LOCK_NAME]
    );
    lockAcquired = lockRows[0]?.acquired === 1;

    if (!lockAcquired) {
      console.log('[Expiry Job] Skipping run - another instance holds the expiry lock');
      return;
    }

    let lastId = 0;
    let totalExpired = 0;
    let totalFreeFallbacks = 0;

    while (true) {
      const [candidates] = await lockConnection.execute(
        `SELECT id, user_id, plan_id, tier_level
         FROM subscriptions
         WHERE id > ?
           AND status IN ('active', 'pending', 'cancelled')
           AND current_end IS NOT NULL
           AND current_end <= NOW()
         ORDER BY id ASC
         LIMIT ?`,
        [lastId, BATCH_SIZE]
      );

      if (candidates.length === 0) {
        break;
      }

      for (const candidate of candidates) {
        lastId = candidate.id;

        try {
          await lockConnection.beginTransaction();

          // Re-check status and current_end inside UPDATE to avoid TOCTOU race
          // with a renewal or upgrade arriving between SELECT and UPDATE (F-24).
          const [updateResult] = await lockConnection.execute(
            `UPDATE subscriptions
             SET status = 'expired', updated_at = NOW()
             WHERE id = ?
               AND status IN ('active', 'pending', 'cancelled')
               AND current_end IS NOT NULL
               AND current_end <= NOW()`,
            [candidate.id]
          );

          if (updateResult.affectedRows !== 1) {
            await lockConnection.rollback();
            continue;
          }

          // Close any open usage cycle for the expired subscription (F-10)
          await lockConnection.execute(
            `UPDATE usage_cycles
             SET cycle_end = NOW(), updated_at = NOW()
             WHERE subscription_id = ? AND cycle_end > NOW()`,
            [candidate.id]
          );

          // Log expiry history only for rows that actually transitioned to 'expired' (F-24)
          await lockConnection.execute(
            `INSERT INTO subscription_history (subscription_id, event_type, old_plan_id, note)
             VALUES (?, 'expired', ?, 'Automatically expired by cron job')`,
            [candidate.id, candidate.plan_id]
          );

          // Auto-provision Free fallback subscription + Free cycle + history row (F-10, F-33)
          let fallbackSub = null;
          if (candidate.tier_level > 0) {
            fallbackSub = await subscriptionService.ensureFreeSubscription(
              candidate.user_id,
              lockConnection,
              {
                note: `Auto-provisioned Free fallback after subscription #${candidate.id} expired`,
                skipIfBlocked: true,
              }
            );
          }

          await lockConnection.commit();
          totalExpired += 1;
          if (fallbackSub && fallbackSub.tier_level === 0) {
            totalFreeFallbacks += 1;
          }
        } catch (rowErr) {
          try {
            await lockConnection.rollback();
          } catch (rollbackErr) {
            console.error(`[Expiry Job] Rollback error for subscription #${candidate.id}:`, rollbackErr);
          }
          console.error(`[Expiry Job] Failed to expire subscription #${candidate.id}:`, rowErr);
        }
      }

      if (candidates.length < BATCH_SIZE) {
        break;
      }
    }

    if (totalExpired === 0) {
      console.log('[Expiry Job] No subscriptions to expire');
    } else {
      console.log(
        `[Expiry Job] Expired ${totalExpired} subscriptions (Free fallbacks ensured: ${totalFreeFallbacks})`
      );
    }
  } catch (err) {
    console.error('[Expiry Job] Error:', err);
  } finally {
    if (lockConnection) {
      if (lockAcquired) {
        try {
          await lockConnection.execute('DO RELEASE_LOCK(?)', [EXPIRY_LOCK_NAME]);
        } catch (releaseErr) {
          console.error('[Expiry Job] Failed to release advisory lock:', releaseErr);
        }
      }
      lockConnection.release();
    }
  }
}

module.exports = expireSubscriptions;