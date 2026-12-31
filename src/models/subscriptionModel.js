const db = require('../config/db');

/**
 * Create new subscription
 * @param {Object} connection - MySQL connection (for transaction)
 * @param {Object} subData - Subscription data
 * @returns {number} Subscription ID
 */
exports.create = async (connection, {
  user_id,
  plan_id,
  tier_level,
  monthly_limit,
  razorpay_subscription_id = null,
  coupon_id = null,
  discount_amount = 0
}) => {
  const [result] = await connection.execute(
    `INSERT INTO subscriptions
     (user_id, plan_id, razorpay_subscription_id, status, tier_level, monthly_limit,
      current_start, current_end, next_billing_date, coupon_id, discount_amount, auto_renew)
     VALUES (?, ?, ?, 'active', ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY),
             DATE_ADD(NOW(), INTERVAL 30 DAY), ?, ?, 0)`,
    [user_id, plan_id, razorpay_subscription_id, tier_level, monthly_limit, coupon_id, discount_amount]
  );

  return result.insertId;
};

/**
 * Get active subscription for user
 * @param {number} userId - User ID
 * @returns {Object|null} Subscription object or null
 */
exports.getActiveByUserId = async (userId) => {
  const [rows] = await db.execute(
    `SELECT s.*, p.name as plan_name
     FROM subscriptions s
     JOIN plans p ON s.plan_id = p.id
     WHERE s.user_id = ?
       AND s.status IN ('active', 'pending', 'cancelled')
       AND (s.current_end IS NULL OR s.current_end > NOW())
     ORDER BY s.tier_level DESC
     LIMIT 1`,
    [userId]
  );
  return rows[0] || null;
};

/**
 * Get subscription by ID
 * @param {number} id - Subscription ID
 * @returns {Object|null} Subscription object
 */
exports.getById = async (id) => {
  const [rows] = await db.execute(
    `SELECT s.*, p.name as plan_name
     FROM subscriptions s
     JOIN plans p ON s.plan_id = p.id
     WHERE s.id = ?`,
    [id]
  );
  return rows[0] || null;
};

/**
 * Update subscription status
 * @param {number} id - Subscription ID
 * @param {string} status - New status
 */
exports.updateStatus = async (id, status) => {
  await db.execute(
    `UPDATE subscriptions SET status = ?, updated_at = NOW() WHERE id = ?`,
    [status, id]
  );
};

/**
 * Cancel subscription (user-initiated)
 * @param {number} id - Subscription ID
 */
exports.cancel = async (id) => {
  await db.execute(
    `UPDATE subscriptions
     SET status = 'cancelled', cancelled_at = NOW(), auto_renew = 0, updated_at = NOW()
     WHERE id = ?`,
    [id]
  );
};

/**
 * Get user's subscription history
 * @param {number} userId - User ID
 * @returns {Array} Array of subscription objects
 */
exports.getUserHistory = async (userId) => {
  const [rows] = await db.execute(
    `SELECT s.*, p.name as plan_name
     FROM subscriptions s
     JOIN plans p ON s.plan_id = p.id
     WHERE s.user_id = ?
     ORDER BY s.created_at DESC`,
    [userId]
  );
  return rows;
};

/**
 * Get all subscriptions with pagination and filters (Admin only)
 * @param {Object} params - Query parameters
 * @param {number} params.page - Page number
 * @param {number} params.limit - Items per page
 * @param {string} params.status - Optional status filter
 * @param {string} params.search - Optional search term for user name/email
 * @returns {Object} { subscriptions: Array, total: number }
 */
exports.getAllSubscriptions = async ({ page = 1, limit = 20, status = null, search = null }) => {
  const offset = (page - 1) * limit;
  const params = [];

  let query = `
    SELECT
      s.*,
      p.name as plan_name,
      p.price as plan_price,
      u.name as user_name,
      u.email as user_email,
      u.role as user_role
    FROM subscriptions s
    JOIN plans p ON s.plan_id = p.id
    JOIN users u ON s.user_id = u.id
    WHERE 1=1
  `;

  // Status filter
  if (status && status !== 'all') {
    query += ' AND s.status = ?';
    params.push(status);
  }

  // Search filter
  if (search) {
    query += ' AND (u.name LIKE ? OR u.email LIKE ?)';
    const searchTerm = `%${search}%`;
    params.push(searchTerm, searchTerm);
  }

  // Count total matching records
  const countQuery = query.replace(
    /SELECT.*FROM/s,
    'SELECT COUNT(*) as total FROM'
  );
  const [countResult] = await db.execute(countQuery, params);
  const total = countResult[0].total;

  // Add ordering and pagination
  query += ' ORDER BY s.created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const [rows] = await db.execute(query, params);

  return {
    subscriptions: rows,
    total
  };
};