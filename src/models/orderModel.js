const db = require('../config/db');
const crypto = require('crypto');

/**
 * Generate unique order number
 * Format: ORD-{timestamp}-{random} for first purchase
 * Format: UPG-{timestamp}-{random} for upgrades
 * Example: ORD-1724154896000-A3F2B1C4
 */
const generateOrderNumber = (prefix = 'ORD') => {
  const timestamp = Date.now();
  const random = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${timestamp}-${random}`;
};

/**
 * Generate upgrade order number
 * Format: UPG-{timestamp}-{random}
 */
const generateUpgradeOrderNumber = () => {
  return generateOrderNumber('UPG');
};

/**
 * Create new order
 * Supports persisting a local pending order with razorpay_order_id = NULL before calling Razorpay (F-18).
 * @param {Object} orderData - Order details
 * @param {string} orderData.prefix - Optional prefix for order number ('ORD' or 'UPG')
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 * @returns {Object} Created order with id, order_number, and razorpay_order_id
 */
exports.create = async (
  {
    user_id,
    plan_id,
    amount,
    currency,
    razorpay_order_id = null,
    coupon_id = null,
    discount_amount = 0,
    prefix = 'ORD',
  },
  connection = null
) => {
  const executor = connection || db;
  const order_number = generateOrderNumber(prefix);

  const [result] = await executor.execute(
    `INSERT INTO orders
     (order_number, user_id, plan_id, amount, currency, razorpay_order_id, coupon_id, discount_amount, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    [order_number, user_id, plan_id, amount, currency, razorpay_order_id, coupon_id, discount_amount]
  );

  return {
    id: result.insertId,
    order_number,
    razorpay_order_id,
  };
};

/**
 * Attach a Razorpay order ID to a previously persisted local pending order (F-18).
 * @param {number} id - Order ID
 * @param {string} razorpayOrderId - Razorpay order ID
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 */
exports.attachRazorpayOrderId = async (id, razorpayOrderId, connection = null) => {
  const executor = connection || db;
  await executor.execute(
    `UPDATE orders SET razorpay_order_id = ?, updated_at = NOW() WHERE id = ?`,
    [razorpayOrderId, id]
  );
};

/**
 * Find a recent matching pending order for safe double-click / multi-tab reuse (F-18).
 * Uses a non-locking SELECT so it stays deadlock-free with webhook order-row locks.
 */
exports.findRecentPendingOrder = async (
  connection,
  {
    user_id,
    plan_id,
    amount,
    currency,
    coupon_id = null,
    prefix = 'ORD',
    windowMinutes = 30,
  }
) => {
  const executor = connection || db;
  const [rows] = await executor.execute(
    `SELECT *, TIMESTAMPDIFF(SECOND, created_at, NOW()) AS age_seconds
     FROM orders
     WHERE user_id = ?
       AND plan_id = ?
       AND order_number LIKE ?
       AND status = 'pending'
       AND coupon_id <=> ?
       AND amount = ?
       AND currency = ?
       AND created_at > DATE_SUB(NOW(), INTERVAL ? MINUTE)
     ORDER BY (razorpay_order_id IS NOT NULL) DESC, created_at DESC, id DESC
     LIMIT 1`,
    [user_id, plan_id, `${prefix}-%`, coupon_id, amount, currency, windowMinutes]
  );
  return rows[0] || null;
};

/**
 * Update order status
 * @param {number} id - Order ID
 * @param {string} status - New status (pending/paid/failed/cancelled)
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 */
exports.updateStatus = async (id, status, connection = null) => {
  const executor = connection || db;
  await executor.execute(
    `UPDATE orders SET status = ?, updated_at = NOW() WHERE id = ?`,
    [status, id]
  );
};

/**
 * Find order by Razorpay order ID
 * @param {string} razorpayOrderId - Razorpay order ID
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 * @returns {Object|null} Order object or null
 */
exports.findByRazorpayOrderId = async (razorpayOrderId, connection = null) => {
  const executor = connection || db;
  const [rows] = await executor.execute(
    `SELECT o.*, p.name as plan_name, p.tier_level, u.email as user_email
     FROM orders o
     JOIN plans p ON o.plan_id = p.id
     JOIN users u ON o.user_id = u.id
     WHERE o.razorpay_order_id = ?`,
    [razorpayOrderId]
  );
  return rows[0] || null;
};

/**
 * Get user's orders
 * @param {number} userId - User ID
 * @param {number} limit - Number of orders to fetch
 * @returns {Array} Array of order objects
 */
exports.getUserOrders = async (userId, limit = 10) => {
  const [rows] = await db.execute(
    `SELECT o.*, p.name as plan_name
     FROM orders o
     JOIN plans p ON o.plan_id = p.id
     WHERE o.user_id = ?
     ORDER BY o.created_at DESC
     LIMIT ?`,
    [userId, limit]
  );
  return rows;
};

/**
 * Get all orders with pagination and filters (Admin only)
 * @param {Object} params - Query parameters
 * @param {number} params.page - Page number
 * @param {number} params.limit - Items per page
 * @param {string} params.status - Optional status filter
 * @param {string} params.search - Optional search term for user name/email/order number
 * @returns {Object} { orders: Array, total: number }
 */
exports.getAllOrders = async ({ page = 1, limit = 20, status = null, search = null }) => {
  const offset = (page - 1) * limit;
  const params = [];

  let query = `
    SELECT
      o.*,
      p.name as plan_name,
      p.price as plan_price,
      u.name as user_name,
      u.email as user_email,
      u.role as user_role,
      c.code as coupon_code
    FROM orders o
    JOIN plans p ON o.plan_id = p.id
    JOIN users u ON o.user_id = u.id
    LEFT JOIN coupons c ON o.coupon_id = c.id
    WHERE 1=1
  `;

  // Status filter
  if (status && status !== 'all') {
    query += ' AND o.status = ?';
    params.push(status);
  }

  // Search filter
  if (search) {
    query += ' AND (u.name LIKE ? OR u.email LIKE ? OR o.order_number LIKE ?)';
    const searchTerm = `%${search}%`;
    params.push(searchTerm, searchTerm, searchTerm);
  }

  // Count total matching records
  const countQuery = query.replace(
    /SELECT.*FROM/s,
    'SELECT COUNT(*) as total FROM'
  );
  const [countResult] = await db.execute(countQuery, params);
  const total = countResult[0].total;

  // Add ordering and pagination
  query += ' ORDER BY o.created_at DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const [rows] = await db.execute(query, params);

  return {
    orders: rows,
    total
  };
};

// Export helper functions
exports.generateUpgradeOrderNumber = generateUpgradeOrderNumber;