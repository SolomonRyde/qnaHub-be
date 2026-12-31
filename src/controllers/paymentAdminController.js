const db = require("../config/db");
const Joi = require("joi");

/**
 * GET /api/v1/admin/payments
 * List all payments (admin only, paginated)
 */
exports.listPayments = async (req, res) => {
  try {
    // Validate query params
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(20),
      status: Joi.string().valid(
        "authorized",
        "captured",
        "failed",
        "refunded",
      ),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { page, limit, status } = value;
    const offset = (page - 1) * limit;

    // Build query with optional status filter
    // Join orders' plan_id (fallback to s.plan_id) and expose preview modal fields (F-41)
    let query = `
      SELECT
        p.*,
        s.user_id,
        u.email as user_email,
        u.name as user_name,
        COALESCE(o.plan_id, s.plan_id) as plan_id,
        pl.name as plan_name,
        o.order_number,
        o.razorpay_order_id,
        COALESCE(o.currency, pl.currency, 'INR') as currency,
        COALESCE(SUM(r.amount), 0) as total_refunded
      FROM payments p
      LEFT JOIN orders o ON p.order_id = o.id
      JOIN subscriptions s ON p.subscription_id = s.id
      JOIN users u ON s.user_id = u.id
      JOIN plans pl ON COALESCE(o.plan_id, s.plan_id) = pl.id
      LEFT JOIN refunds r ON p.id = r.payment_id AND r.status IN ('processed', 'pending')
    `;

    const params = [];

    if (status) {
      query += " WHERE p.status = ?";
      params.push(status);
    }

    query += " GROUP BY p.id ORDER BY p.created_at DESC LIMIT ? OFFSET ?";
    params.push(limit, offset);

    const [payments] = await db.execute(query, params);

    // Count total
    let countQuery = "SELECT COUNT(*) as total FROM payments p";
    const countParams = [];

    if (status) {
      countQuery += " WHERE p.status = ?";
      countParams.push(status);
    }

    const [countResult] = await db.execute(countQuery, countParams);
    const total = countResult[0].total;

    res.json({
      success: true,
      payments: payments.map((p) => ({
        id: p.id,
        razorpay_payment_id: p.razorpay_payment_id,
        razorpay_order_id: p.razorpay_order_id || null,
        order_number: p.order_number || null,
        user_id: p.user_id,
        user_email: p.user_email,
        user_name: p.user_name,
        plan_id: p.plan_id,
        plan_name: p.plan_name,
        currency: p.currency || "INR",
        amount: parseFloat(p.amount),
        total_refunded: parseFloat(p.total_refunded),
        method: p.method,
        status: p.status,
        created_at: p.created_at,
        captured_at: p.captured_at,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("List payments error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch payments",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
