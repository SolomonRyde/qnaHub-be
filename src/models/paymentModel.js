const db = require("../config/db");

const VALID_PAYMENT_STATUSES = ['authorized', 'captured', 'failed', 'refunded'];

const paymentModel = {
  /**
   * Record a payment transaction with idempotency support (F-28b).
   * Uses INSERT ... ON DUPLICATE KEY UPDATE with LAST_INSERT_ID(id) so the
   * real row ID is returned on duplicates, sets captured_at only for 'captured',
   * and enforces monotonic status transitions.
   *
   * @param {Object} connection - Database connection (for transaction support)
   * @param {Object} paymentData - Payment details
   * @param {number|null} paymentData.invoice_id - Invoice ID (optional)
   * @param {number} paymentData.order_id - Order ID (NOT NULL in DB)
   * @param {number} paymentData.subscription_id - Subscription ID (NOT NULL in DB)
   * @param {string} paymentData.razorpay_payment_id - Razorpay payment ID (unique)
   * @param {number} paymentData.amount - Payment amount in rupees
   * @param {'authorized'|'captured'|'failed'|'refunded'} paymentData.status - Payment status
   * @param {string|null} paymentData.method - Payment method (e.g., 'card', 'upi', 'netbanking')
   * @param {Object|string|null} paymentData.raw_response - Raw Razorpay response (stored as JSON)
   * @returns {Promise<number>} - Real payments.id (even on duplicate key update)
   */
  recordPayment: async (connection, paymentData) => {
    const {
      invoice_id = null,
      order_id,
      subscription_id,
      razorpay_payment_id,
      amount,
      status,
      method = null,
      raw_response = null,
    } = paymentData || {};

    if (!order_id || !subscription_id || !razorpay_payment_id) {
      throw new Error(
        'Missing required payment fields: order_id, subscription_id, razorpay_payment_id'
      );
    }

    const numericAmount = Number(amount);
    if (!Number.isFinite(numericAmount) || numericAmount < 0) {
      throw new Error(`Invalid payment amount: ${amount}`);
    }

    if (!VALID_PAYMENT_STATUSES.includes(status)) {
      throw new Error(
        `Invalid payment status '${status}'. Expected one of: ${VALID_PAYMENT_STATUSES.join(', ')}`
      );
    }

    const rawResponseValue = raw_response
      ? typeof raw_response === 'string'
        ? raw_response
        : JSON.stringify(raw_response)
      : null;

    const query = `
      INSERT INTO payments
      (invoice_id, order_id, subscription_id, razorpay_payment_id,
       amount, status, method, captured_at, raw_response)
      VALUES (?, ?, ?, ?, ?, ?, ?, IF(? = 'captured', NOW(), NULL), ?)
      ON DUPLICATE KEY UPDATE
        id = LAST_INSERT_ID(id),
        status = CASE
          WHEN status = 'refunded' THEN status
          WHEN status = 'captured' AND VALUES(status) IN ('authorized', 'failed') THEN status
          WHEN status = 'failed' AND VALUES(status) = 'authorized' THEN status
          ELSE VALUES(status)
        END,
        captured_at = CASE
          WHEN captured_at IS NOT NULL THEN captured_at
          WHEN VALUES(status) = 'captured' THEN NOW()
          ELSE NULL
        END,
        method = COALESCE(VALUES(method), method),
        raw_response = COALESCE(VALUES(raw_response), raw_response),
        updated_at = NOW()
    `;

    const values = [
      invoice_id ?? null,
      order_id,
      subscription_id,
      razorpay_payment_id,
      numericAmount,
      status,
      method ?? null,
      status,
      rawResponseValue,
    ];

    const [result] = await connection.execute(query, values);
    return result.insertId;
  },

  /**
   * Update payment status for a given payment ID with monotonic transition guard (F-28b).
   * Transaction-safe operation for status updates.
   *
   * @param {Object} connection - Database connection (for transaction support)
   * @param {string} razorpayPaymentId - Razorpay payment ID
   * @param {'authorized'|'captured'|'failed'|'refunded'} status - New payment status
   * @param {Object|string|null} rawResponse - Optional raw response to update
   * @param {Object} [options]
   * @param {boolean} [options.allowRevert=false] - Allow reverting refunded -> captured (e.g., refund.failed)
   * @returns {Promise<boolean>} - True if update succeeded
   */
  updateStatus: async (
    connection,
    razorpayPaymentId,
    status,
    rawResponse = null,
    { allowRevert = false } = {}
  ) => {
    if (!VALID_PAYMENT_STATUSES.includes(status)) {
      throw new Error(
        `Invalid payment status '${status}'. Expected one of: ${VALID_PAYMENT_STATUSES.join(', ')}`
      );
    }

    const rawResponseValue = rawResponse
      ? typeof rawResponse === 'string'
        ? rawResponse
        : JSON.stringify(rawResponse)
      : null;

    let query = `
      UPDATE payments
      SET status = ?,
          captured_at = CASE
            WHEN captured_at IS NOT NULL THEN captured_at
            WHEN ? = 'captured' THEN NOW()
            ELSE captured_at
          END,
          updated_at = NOW()
    `;

    const values = [status, status];

    if (rawResponseValue) {
      query += `, raw_response = ?`;
      values.push(rawResponseValue);
    }

    query += ` WHERE razorpay_payment_id = ?`;
    values.push(razorpayPaymentId);

    if (!allowRevert) {
      if (status === 'authorized') {
        query += ` AND status = 'authorized'`;
      } else if (status === 'failed') {
        query += ` AND status IN ('authorized', 'failed')`;
      } else if (status === 'captured') {
        query += ` AND status IN ('authorized', 'failed', 'captured')`;
      }
    }

    const [result] = await connection.execute(query, values);
    return result.affectedRows > 0;
  },
};

module.exports = paymentModel;
