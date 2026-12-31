const db = require('../config/db');

/**
 * Record coupon redemption
 * UNIQUE(coupon_id, user_id) constraint acts as final safeguard
 *
 * @param {Connection|Object} connectionOrParams - MySQL connection (if using transaction) or params object
 * @param {Object} params - Redemption params (if connection is provided)
 */
exports.record = async (connectionOrParams, params) => {
  // Handle both signatures: record(connection, params) and record(params)
  let connection, redemptionData;

  if (params) {
    // Called with connection: record(connection, {...})
    connection = connectionOrParams;
    redemptionData = params;
  } else {
    // Called without connection: record({...})
    connection = db;
    redemptionData = connectionOrParams;
  }

  const { coupon_id, user_id, subscription_id, discount_applied } = redemptionData;

  try {
    const [result] = await connection.execute(
      `INSERT INTO coupon_redemptions
       (coupon_id, user_id, subscription_id, discount_applied)
       VALUES (?, ?, ?, ?)`,
      [coupon_id, user_id, subscription_id, discount_applied]
    );
    return result.insertId;
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      // F-19: Only treat as idempotent when the existing redemption belongs to the same subscription_id.
      const [existing] = await connection.execute(
        `SELECT id, subscription_id FROM coupon_redemptions
         WHERE coupon_id = ? AND user_id = ?`,
        [coupon_id, user_id]
      );
      if (
        existing.length > 0 &&
        subscription_id !== null &&
        subscription_id !== undefined &&
        Number(existing[0].subscription_id) === Number(subscription_id)
      ) {
        return existing[0].id;
      }

      const dupErr = new Error(
        `Coupon ${coupon_id} already redeemed by user ${user_id} for subscription ${existing[0]?.subscription_id ?? 'unknown'}`
      );
      dupErr.code = 'COUPON_ALREADY_REDEEMED';
      throw dupErr;
    }
    throw err;
  }
};

/**
 * Check if user has used a coupon
 */
exports.hasUserUsed = async (couponId, userId) => {
  const [rows] = await db.execute(
    `SELECT id FROM coupon_redemptions 
     WHERE coupon_id = ? AND user_id = ?`,
    [couponId, userId]
  );
  return rows.length > 0;
};

/**
 * Count redemptions for a coupon
 */
exports.countByCoupon = async (couponId) => {
  const [rows] = await db.execute(
    `SELECT COUNT(*) as count FROM coupon_redemptions WHERE coupon_id = ?`,
    [couponId]
  );
  return rows[0].count;
};
