const db = require("../config/db");

const refundModel = {
  /**
   * Create a new refund record.
   * Transaction-safe operation for recording refund details.
   *
   * @param {Object} connection - Database connection (for transaction support)
   * @param {Object} refundData - Refund details
   * @param {number} refundData.payment_id - Payment ID to refund
   * @param {string} refundData.razorpay_refund_id - Razorpay refund ID (unique)
   * @param {number} refundData.amount - Refund amount
   * @param {string} refundData.reason - Reason for refund
   * @param {string} refundData.status - Refund status ('pending', 'processed', 'failed')
   * @param {number|null} [refundData.processed_by] - Admin user ID who initiated the refund
   * @param {Object|string|null} [refundData.raw_response] - Raw Razorpay refund response JSON
   * @returns {Promise<number>} - Insert ID
   */
  create: async (connection, refundData) => {
    let rawResponseValue = null;
    if (refundData.raw_response !== undefined && refundData.raw_response !== null) {
      if (typeof refundData.raw_response === "string") {
        try {
          JSON.parse(refundData.raw_response);
          rawResponseValue = refundData.raw_response;
        } catch {
          rawResponseValue = JSON.stringify({ raw: refundData.raw_response });
        }
      } else {
        rawResponseValue = JSON.stringify(refundData.raw_response);
      }
    }

    const query = `
      INSERT INTO refunds
      (payment_id, razorpay_refund_id, amount, reason, status, processed_by, raw_response, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
    `;

    const values = [
      refundData.payment_id,
      refundData.razorpay_refund_id,
      refundData.amount,
      refundData.reason,
      refundData.status,
      refundData.processed_by ?? null,
      rawResponseValue,
    ];

    const [result] = await connection.execute(query, values);
    return result.insertId;
  },

  /**
   * Get payment details by payment ID with row lock.
   * Used within transactions to prevent concurrent refund processing.
   *
   * @param {Object} connection - Database connection (for transaction support)
   * @param {number} paymentId - Payment ID
   * @returns {Promise<Object|null>} - Payment record or null if not found
   */
  getPaymentById: async (connection, paymentId) => {
    const query = `
      SELECT
        id,
        invoice_id,
        order_id,
        subscription_id,
        razorpay_payment_id,
        amount,
        status,
        method,
        captured_at,
        raw_response
      FROM payments
      WHERE id = ?
      FOR UPDATE
    `;

    const [rows] = await connection.execute(query, [paymentId]);
    return rows.length > 0 ? rows[0] : null;
  },

  /**
   * Get total refunded amount for a payment.
   * Sums all processed refunds for the given payment ID.
   *
   * @param {Object} connection - Database connection (for transaction support)
   * @param {number} paymentId - Payment ID
   * @returns {Promise<number>} - Total refunded amount (0 if no refunds)
   */
  getTotalRefunded: async (connection, paymentId) => {
    const query = `
      SELECT COALESCE(SUM(amount), 0) as total_refunded
      FROM refunds
      WHERE payment_id = ?
        AND status = 'processed'
    `;

    const [rows] = await connection.execute(query, [paymentId]);
    return rows[0].total_refunded;
  },

  /**
   * List all refunds with pagination and related data.
   * Joins with payments, subscriptions, users, and plans to provide full context.
   *
   * @param {number} limit - Number of records to return
   * @param {number} offset - Number of records to skip
   * @returns {Promise<Array>} - Array of refund records with related data
   */
  listAll: async (limit, offset) => {
    const query = `
      SELECT
        r.id,
        r.payment_id,
        r.razorpay_refund_id,
        r.amount as refund_amount,
        r.reason,
        r.status as refund_status,
        r.created_at as refund_created_at,
        r.updated_at,
        p.razorpay_payment_id,
        p.amount as original_amount,
        p.status as payment_status,
        p.method as payment_method,
        u.email as user_email,
        u.name as user_name,
        pl.name as plan_name,
        s.current_start as subscription_start_date,
        s.current_end as subscription_end_date,
        s.status as subscription_status
      FROM refunds r
      INNER JOIN payments p ON r.payment_id = p.id
      LEFT JOIN subscriptions s ON p.subscription_id = s.id
      LEFT JOIN users u ON s.user_id = u.id
      LEFT JOIN plans pl ON s.plan_id = pl.id
      ORDER BY r.created_at DESC
      LIMIT ? OFFSET ?
    `;

    const [rows] = await db.execute(query, [limit, offset]);
    return rows;
  },

  list: async (filters = {}, limit = 20, offset = 0) => {
    const where = [];
    const params = [];

    if (filters.status) {
      where.push("r.status = ?");
      params.push(filters.status);
    }
    if (filters.payment_id) {
      where.push("p.razorpay_payment_id = ?");
      params.push(filters.payment_id);
    }
    if (filters.start_date) {
      where.push("r.created_at >= ?");
      params.push(filters.start_date);
    }
    if (filters.end_date) {
      where.push("r.created_at <= ?");
      params.push(filters.end_date);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows] = await db.query(
      `SELECT
       r.id,
       r.payment_id,
       r.razorpay_refund_id,
       r.amount,
       r.reason,
       r.status,
       r.created_at,
       p.razorpay_payment_id,
       u.email AS user_email
     FROM refunds r
     INNER JOIN payments p ON r.payment_id = p.id
     LEFT JOIN subscriptions s ON p.subscription_id = s.id
     LEFT JOIN users u ON s.user_id = u.id
     ${whereSql}
     ORDER BY r.created_at DESC
     LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );

    const [[{ total }]] = await db.query(
      `SELECT COUNT(*) AS total
     FROM refunds r
     INNER JOIN payments p ON r.payment_id = p.id
     ${whereSql}`,
      params,
    );

    return { refunds: rows, total };
  },

  /**
   * Count total number of refunds.
   * Used for pagination.
   *
   * @returns {Promise<number>} - Total refund count
   */
  countAll: async () => {
    const query = `
      SELECT COUNT(*) as total
      FROM refunds
    `;

    const [rows] = await db.execute(query);
    return rows[0].total;
  },
};

module.exports = refundModel;
