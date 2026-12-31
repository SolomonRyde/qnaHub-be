const db = require('../config/db');

const webhookEventModel = {
  /**
   * Insert webhook event with idempotency using INSERT ... ON DUPLICATE KEY UPDATE
   * Schema columns: id, razorpay_event_id (UNIQUE), event_type, signature, payload, status, processed_at, created_at
   * @param {Object} connection - Database connection for transactions
   * @param {Object} eventData - Event data containing razorpay_event_id, event_type, signature, payload
   * @returns {Promise<Object>} {success: boolean, duplicate: boolean, eventId: number}
   */
  insertEvent: async (connection, eventData) => {
    const query = `
      INSERT INTO webhook_events
      (razorpay_event_id, event_type, signature, payload, status, created_at)
      VALUES (?, ?, ?, ?, 'received', NOW())
      ON DUPLICATE KEY UPDATE
        id = LAST_INSERT_ID(id)
    `;

    const values = [
      eventData.razorpay_event_id,
      eventData.event_type,
      eventData.signature || null,
      JSON.stringify(eventData.payload),
    ];

    const [result] = await connection.execute(query, values);

    // If affectedRows is 1, it's a new insert
    // If affectedRows is 0 or 2, it's a duplicate (ON DUPLICATE KEY was triggered)
    const isDuplicate = result.affectedRows !== 1;
    const eventId = result.insertId;

    return {
      success: true,
      duplicate: isDuplicate,
      eventId: eventId,
    };
  },

  /**
   * Mark webhook event as processed
   * @param {Object} connection - Database connection for transactions
   * @param {string} eventId - Razorpay event ID to mark as processed
   * @returns {Promise<boolean>} True if updated successfully
   */
  markProcessed: async (connection, eventId) => {
    const query = `
      UPDATE webhook_events
      SET status = 'processed',
          processed_at = NOW()
      WHERE razorpay_event_id = ?
    `;

    const [result] = await connection.execute(query, [eventId]);
    return result.affectedRows > 0;
  },

  /**
   * Mark webhook event as failed
   * @param {Object} connection - Database connection for transactions
   * @param {string} eventId - Razorpay event ID to mark as failed
   * @returns {Promise<boolean>} True if updated successfully
   */
  markFailed: async (connection, eventId) => {
    const query = `
      UPDATE webhook_events
      SET status = 'failed'
      WHERE razorpay_event_id = ?
    `;

    const [result] = await connection.execute(query, [eventId]);
    return result.affectedRows > 0;
  },

  /**
   * Get failed webhook events for manual review
   * @param {Object} connection - Database connection for transactions
   * @param {number} limit - Maximum events to fetch (default 100)
   * @returns {Promise<Array>} Array of failed events
   */
  getFailedEvents: async (connection, limit = 100) => {
    const query = `
      SELECT
        id, razorpay_event_id, event_type, signature, payload,
        status, processed_at, created_at
      FROM webhook_events
      WHERE status = 'failed'
      ORDER BY created_at DESC
      LIMIT ?
    `;

    const [rows] = await connection.execute(query, [limit]);

    // Parse JSON payload for each row
    const parsedRows = rows.map((row) => {
      if (row.payload && typeof row.payload === 'string') {
        try {
          row.payload = JSON.parse(row.payload);
        } catch (e) {
          row.payload = null;
        }
      }
      return row;
    });

    return parsedRows;
  },

  /**
   * Get paginated webhook events for admin dashboard (omits full payload for performance)
   * @param {Object} options - Filter and pagination options
   * @returns {Promise<Object>} { events, total }
   */
  getAllEvents: async ({
    page = 1,
    limit = 20,
    status = null,
    eventType = null,
    search = null,
  } = {}) => {
    const safePage = Number(page) || 1;
    const safeLimit = Number(limit) || 20;
    const offset = (safePage - 1) * safeLimit;

    const conditions = [];
    const params = [];

    if (status) {
      conditions.push('status = ?');
      params.push(status);
    }

    if (eventType) {
      conditions.push('event_type = ?');
      params.push(eventType);
    }

    if (search) {
      const likeTerm = `%${search}%`;
      conditions.push(
        '(razorpay_event_id LIKE ? OR event_type LIKE ? OR payload LIKE ?)'
      );
      params.push(likeTerm, likeTerm, likeTerm);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const dataQuery = `
      SELECT
        id,
        razorpay_event_id,
        event_type,
        status,
        processed_at,
        created_at,
        JSON_UNQUOTE(JSON_EXTRACT(payload, '$.payload.payment.entity.id')) AS payment_id,
        COALESCE(
          JSON_UNQUOTE(JSON_EXTRACT(payload, '$.payload.order.entity.id')),
          JSON_UNQUOTE(JSON_EXTRACT(payload, '$.payload.payment.entity.order_id'))
        ) AS order_id,
        COALESCE(
          JSON_UNQUOTE(JSON_EXTRACT(payload, '$.payload.subscription.entity.id')),
          JSON_UNQUOTE(JSON_EXTRACT(payload, '$.payload.payment.entity.subscription_id'))
        ) AS subscription_id
      FROM webhook_events
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT ? OFFSET ?
    `;

    const countQuery = `
      SELECT COUNT(*) AS total
      FROM webhook_events
      ${whereClause}
    `;

    const [rows] = await db.execute(dataQuery, [...params, safeLimit, offset]);
    const [countRows] = await db.execute(countQuery, params);

    return {
      events: rows,
      total: Number(countRows[0]?.total || 0),
    };
  },

  /**
   * Get single webhook event by ID including signature and parsed payload
   * @param {number} id - webhook_events primary key
   * @returns {Promise<Object|null>} Event row or null
   */
  getEventById: async (id) => {
    const query = `
      SELECT
        id,
        razorpay_event_id,
        event_type,
        signature,
        payload,
        status,
        processed_at,
        created_at
      FROM webhook_events
      WHERE id = ?
      LIMIT 1
    `;

    const [rows] = await db.execute(query, [Number(id)]);
    if (rows.length === 0) return null;

    const row = rows[0];
    if (row.payload && typeof row.payload === 'string') {
      try {
        row.payload = JSON.parse(row.payload);
      } catch (e) {
        // Keep raw string fallback if unparseable
      }
    }

    return row;
  },

  /**
   * Get aggregate webhook event counts by status
   * @returns {Promise<Object>} { total, processed, received, failed }
   */
  getEventStats: async () => {
    const query = `
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'processed' THEN 1 ELSE 0 END) AS processed,
        SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END) AS received,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
      FROM webhook_events
    `;

    const [rows] = await db.execute(query);
    const stats = rows[0] || {};

    return {
      total: Number(stats.total || 0),
      processed: Number(stats.processed || 0),
      received: Number(stats.received || 0),
      failed: Number(stats.failed || 0),
    };
  },

  /**
   * Get distinct event types stored in webhook_events for filter dropdown
   * @returns {Promise<Array<string>>} Sorted array of event type strings
   */
  getDistinctEventTypes: async () => {
    const query = `
      SELECT DISTINCT event_type
      FROM webhook_events
      ORDER BY event_type ASC
    `;

    const [rows] = await db.execute(query);
    return rows.map((r) => r.event_type);
  },
};

module.exports = webhookEventModel;
