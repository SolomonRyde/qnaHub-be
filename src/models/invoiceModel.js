const db = require("../config/db");

let invoiceRefundedStatusSupported = false;

/**
 * Create new invoice
 * @param {Object} connection - MySQL connection (for transaction)
 * @param {Object} invoiceData - Invoice details
 * @returns {number} Invoice ID
 */
exports.create = async (
  connection,
  {
    subscription_id,
    razorpay_invoice_id = null,
    amount,
    tax_amount = 0,
    discount_amount = 0,
    subtotal,
    billing_period_start = null,
    billing_period_end = null,
  },
) => {
  // Coerce DECIMAL strings / inputs to numbers before arithmetic (F-23)
  const numTax = Number(tax_amount ?? 0);
  const numDiscount = Number(discount_amount ?? 0);
  const total_amount =
    amount !== undefined && amount !== null
      ? Number(amount)
      : Math.round((Number(subtotal ?? 0) + numTax - numDiscount) * 100) / 100;
  const safeSubtotal =
    subtotal !== undefined && subtotal !== null
      ? Number(subtotal)
      : Math.round((total_amount + numDiscount - numTax) * 100) / 100;

  const [result] = await connection.execute(
    `INSERT INTO invoices
     (subscription_id, razorpay_invoice_id, subtotal, tax_amount,
      discount_amount, amount, total_amount, status, billing_period_start,
      billing_period_end)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'paid', ?, ?)
     ON DUPLICATE KEY UPDATE
       id = LAST_INSERT_ID(id)`,
    [
      subscription_id,
      razorpay_invoice_id ?? null,
      safeSubtotal,
      numTax,
      numDiscount,
      total_amount, // amount column
      total_amount, // total_amount column
      billing_period_start ?? null,
      billing_period_end ?? null,
    ],
  );

  return result.insertId;
};

/**
 * Update invoice status
 * @param {Object} connection - Database connection
 * @param {number} id - Invoice ID
 * @param {string} status - New status (pending/paid/failed/refunded)
 */
exports.updateStatus = async (connection, id, status) => {
  await connection.execute(
    `UPDATE invoices
     SET status = ?
     WHERE id = ?`,
    [status, id],
  );
};

/**
 * Mark an invoice as 'refunded' only if the DB schema ENUM already includes 'refunded'.
 * Avoids aborting refund.processed / dispute.lost webhooks before migration 006 is applied.
 *
 * @param {Object} connection - Database connection (for transaction)
 * @param {number|null} invoiceId - Invoice ID
 * @returns {Promise<boolean>} True if updated, false if skipped
 */
exports.markRefundedIfSupported = async (connection, invoiceId) => {
  if (!invoiceId) {
    return false;
  }

  if (!invoiceRefundedStatusSupported) {
    const [cols] = await connection.execute(
      `SELECT COLUMN_TYPE
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'invoices'
         AND COLUMN_NAME = 'status'
       LIMIT 1`,
    );

    const columnType = cols[0]?.COLUMN_TYPE || "";
    if (!columnType.includes("'refunded'")) {
      console.warn(
        `Skipping invoices.status='refunded' for invoice ${invoiceId}: invoices.status ENUM does not include 'refunded'.`,
      );
      return false;
    }

    invoiceRefundedStatusSupported = true;
  }

  await connection.execute(
    `UPDATE invoices
     SET status = 'refunded'
     WHERE id = ?`,
    [invoiceId],
  );
  return true;
};

/**
 * Get user's invoices with subscription and plan details
 * @param {number} userId - User ID
 * @param {number} limit - Number of invoices to fetch
 * @returns {Array} Array of invoice objects with related data
 */
exports.getUserInvoices = async (userId, limit = 20) => {
  const [rows] = await db.execute(
    `SELECT
       i.*,
       s.razorpay_subscription_id,
       s.tier_level,
       p.name as plan_name,
       p.tier_level as plan_tier,
       u.email as user_email,
       u.name as user_name
     FROM invoices i
     JOIN subscriptions s ON i.subscription_id = s.id
     JOIN plans p ON s.plan_id = p.id
     JOIN users u ON s.user_id = u.id
     WHERE u.id = ?
     ORDER BY i.created_at DESC
     LIMIT ?`,
    [userId, limit],
  );
  return rows;
};

/**
 * Get invoice by ID
 * @param {number} id - Invoice ID
 * @returns {Object|null} Invoice object with related data or null
 */
exports.getById = async (id) => {
  const [rows] = await db.execute(
    `SELECT
       i.*,
       s.razorpay_subscription_id,
       s.tier_level,
       s.user_id,
       p.name as plan_name,
       p.tier_level as plan_tier,
       u.email as user_email,
       u.name as user_name
     FROM invoices i
     JOIN subscriptions s ON i.subscription_id = s.id
     JOIN plans p ON s.plan_id = p.id
     JOIN users u ON s.user_id = u.id
     WHERE i.id = ?`,
    [id],
  );
  return rows[0] || null;
};

/**
 * Get invoice by Razorpay invoice ID
 * @param {Object} connection - Database connection
 * @param {string} razorpayInvoiceId - Razorpay invoice ID
 * @returns {Object|null} Invoice object or null
 */
exports.getByRazorpayInvoiceId = async (connection, razorpayInvoiceId) => {
  const [rows] = await connection.execute(
    `SELECT
       i.*,
       s.razorpay_subscription_id,
       s.user_id,
       s.tier_level,
       p.name as plan_name,
       u.email as user_email
     FROM invoices i
     JOIN subscriptions s ON i.subscription_id = s.id
     JOIN plans p ON s.plan_id = p.id
     JOIN users u ON s.user_id = u.id
     WHERE i.razorpay_invoice_id = ?`,
    [razorpayInvoiceId],
  );
  return rows[0] || null;
};

/**
 * Get invoices by subscription ID
 * @param {number} subscriptionId - Subscription ID
 * @returns {Array} Array of invoice objects
 */
exports.getBySubscriptionId = async (subscriptionId) => {
  const [rows] = await db.execute(
    `SELECT * FROM invoices
     WHERE subscription_id = ?
     ORDER BY created_at DESC`,
    [subscriptionId],
  );
  return rows;
};

/**
 * Get user's invoices with pagination
 * @param {number} userId - User ID
 * @param {number} limit - Number of invoices per page
 * @param {number} offset - Number of invoices to skip
 * @returns {Array} Array of invoice objects with related data
 */
exports.getUserInvoicesPaginated = async (userId, limit = 10, offset = 0) => {
  const [rows] = await db.execute(
    `SELECT
       i.*,
       s.razorpay_subscription_id,
       s.tier_level,
       p.name as plan_name,
       p.tier_level as plan_tier,
       u.email as user_email,
       u.name as user_name
     FROM invoices i
     JOIN subscriptions s ON i.subscription_id = s.id
     JOIN plans p ON s.plan_id = p.id
     JOIN users u ON s.user_id = u.id
     WHERE u.id = ?
     ORDER BY i.created_at DESC
     LIMIT ? OFFSET ?`,
    [userId, limit, offset],
  );
  return rows;
};

/**
 * Count total invoices for a user
 * @param {number} userId - User ID
 * @returns {number} Total count of invoices
 */
exports.countUserInvoices = async (userId) => {
  const [rows] = await db.execute(
    `SELECT COUNT(*) as total
     FROM invoices i
     JOIN subscriptions s ON i.subscription_id = s.id
     WHERE s.user_id = ?`,
    [userId],
  );
  return rows[0].total;
};
