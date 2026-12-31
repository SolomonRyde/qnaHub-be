const db = require('../config/db');

/**
 * Shared coupon validation and pricing function
 * Used by both validateCoupon (preview) and createOrder (enforcement)
 *
 * @param {Connection|null} connection - MySQL connection for transaction (null for preview)
 * @param {string} code - Coupon code
 * @param {number} planId - Plan ID
 * @param {number} userId - User ID
 * @returns {Object} { valid: boolean, coupon?, pricing?, error? }
 */
exports.validateAndPrice = async (connection, code, planId, userId) => {
  const usePool = !connection;
  const conn = connection || db;

  try {
    // Get coupon (with FOR UPDATE if in transaction)
    const query = connection
      ? 'SELECT * FROM coupons WHERE code = ? LIMIT 1 FOR UPDATE'
      : 'SELECT * FROM coupons WHERE code = ?';
    const [coupons] = await conn.execute(query, [code]);

    if (!coupons.length) {
      return { valid: false, error: 'Invalid coupon code' };
    }

    const coupon = coupons[0];

    // Parse applicable_plan_ids if JSON
    if (typeof coupon.applicable_plan_ids === 'string') {
      try {
        coupon.applicable_plan_ids = JSON.parse(coupon.applicable_plan_ids);
      } catch (e) {
        coupon.applicable_plan_ids = null;
      }
    }

    // Check active
    if (!coupon.is_active) {
      return { valid: false, error: 'This coupon is no longer active' };
    }

    // Check dates
    const now = new Date();
    if (coupon.valid_from && now < new Date(coupon.valid_from)) {
      return { valid: false, error: `This coupon will be valid from ${new Date(coupon.valid_from).toLocaleDateString()}` };
    }
    if (coupon.valid_until && now > new Date(coupon.valid_until)) {
      return { valid: false, error: 'This coupon has expired' };
    }

    // Check plan applicability
    if (Array.isArray(coupon.applicable_plan_ids) &&
        coupon.applicable_plan_ids.length > 0 &&
        !coupon.applicable_plan_ids.includes(planId)) {
      return { valid: false, error: 'This coupon is not applicable to the selected plan' };
    }

    // Calculate discount early so callers checking pending-order reuse on total limit can match pricing
    const [plans] = await conn.execute('SELECT price FROM plans WHERE id = ?', [planId]);
    if (!plans.length) {
      return { valid: false, error: 'Plan not found' };
    }

    const planPrice = Math.round(parseFloat(plans[0].price) * 100) / 100;

    let discount = 0;
    if (coupon.discount_type === 'flat') {
      discount = Math.min(parseFloat(coupon.discount_value), planPrice);
    } else if (coupon.discount_type === 'percent') {
      const percentDiscount = (parseFloat(coupon.discount_value) / 100) * planPrice;
      discount = coupon.max_discount_amount
        ? Math.min(percentDiscount, parseFloat(coupon.max_discount_amount))
        : percentDiscount;
    }

    discount = Math.round(discount * 100) / 100;
    const finalAmount = Math.round(Math.max(planPrice - discount, 1.00) * 100) / 100; // Never < Rs 1
    const pricing = {
      original: planPrice,
      discount: Math.round((planPrice - finalAmount) * 100) / 100,
      final: finalAmount
    };

    // Check per-user redemption (UNIQUE key enforces one use per user)
    const [userRows] = await conn.execute(
      `SELECT id FROM coupon_redemptions WHERE coupon_id = ? AND user_id = ?`,
      [coupon.id, userId]
    );
    if (userRows.length > 0) {
      return { valid: false, code: 'ALREADY_USED', error: 'You have already used this coupon' };
    }

    // Check total usage limit (including pending orders in last 30 min)
    if (coupon.usage_limit_total !== null) {
      const [totalRows] = await conn.execute(
        `SELECT COUNT(*) as used FROM coupon_redemptions WHERE coupon_id = ?`,
        [coupon.id]
      );
      const [pendingRows] = await conn.execute(
        `SELECT COUNT(*) as pending FROM orders
         WHERE coupon_id = ? AND status = 'pending'
         AND created_at > DATE_SUB(NOW(), INTERVAL 30 MINUTE)`,
        [coupon.id]
      );
      const totalUsed = totalRows[0].used + pendingRows[0].pending;

      if (totalUsed >= coupon.usage_limit_total) {
        return {
          valid: false,
          code: 'USAGE_LIMIT_REACHED',
          error: 'This coupon has reached its usage limit',
          coupon,
          pricing,
        };
      }
    }

    return {
      valid: true,
      coupon,
      pricing,
    };
  } catch (err) {
    throw err;
  }
};