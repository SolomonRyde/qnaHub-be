const db = require('../config/db');

const CLEANUP_LOCK_NAME = 'qnahub_cleanup_pending_orders';
const STALE_HOURS = 24;
const BATCH_SIZE = 100;

/**
 * Mark abandoned 'pending' orders older than 24 hours as 'cancelled' (F-36).
 * - Uses a MySQL advisory lock so overlapping/multi-instance runs do not collide.
 * - Updates in bounded batches to avoid long table locks.
 * - Leaves recently created pending orders (<24h) untouched so in-flight payments
 *   and Razorpay modal retries still complete normally.
 * Runs hourly via setInterval in server.js.
 */
async function cleanupPendingOrders() {
  let lockConnection = null;
  let lockAcquired = false;

  try {
    lockConnection = await db.getConnection();

    const [lockRows] = await lockConnection.execute(
      'SELECT GET_LOCK(?, 0) AS acquired',
      [CLEANUP_LOCK_NAME]
    );
    lockAcquired = lockRows[0]?.acquired === 1;

    if (!lockAcquired) {
      console.log('[Order Cleanup Job] Skipping run - another instance holds the cleanup lock');
      return;
    }

    let totalCancelled = 0;

    while (true) {
      const [result] = await lockConnection.execute(
        `UPDATE orders
         SET status = 'cancelled', updated_at = NOW()
         WHERE status = 'pending'
           AND created_at < DATE_SUB(NOW(), INTERVAL ? HOUR)
         ORDER BY id ASC
         LIMIT ?`,
        [STALE_HOURS, BATCH_SIZE]
      );

      totalCancelled += result.affectedRows;

      if (result.affectedRows < BATCH_SIZE) {
        break;
      }
    }

    if (totalCancelled === 0) {
      console.log('[Order Cleanup Job] No stale pending orders to cancel');
    } else {
      console.log(`[Order Cleanup Job] Cancelled ${totalCancelled} stale pending orders (>${STALE_HOURS}h old)`);
    }
  } catch (err) {
    console.error('[Order Cleanup Job] Error:', err);
  } finally {
    if (lockConnection) {
      if (lockAcquired) {
        try {
          await lockConnection.execute('DO RELEASE_LOCK(?)', [CLEANUP_LOCK_NAME]);
        } catch (releaseErr) {
          console.error('[Order Cleanup Job] Failed to release advisory lock:', releaseErr);
        }
      }
      lockConnection.release();
    }
  }
}

module.exports = cleanupPendingOrders;
