const orderModel = require("../models/orderModel");
const Joi = require("joi");

/**
 * GET /api/v1/admin/orders
 * List all orders (admin only, paginated)
 */
exports.listOrders = async (req, res) => {
  try {
    // Validate query params
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(20),
      status: Joi.string().valid(
        "all",
        "pending",
        "paid",
        "failed",
        "cancelled"
      ).default("all"),
      search: Joi.string().allow("").optional(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { page, limit, status, search } = value;

    // Get orders from model
    const { orders, total } = await orderModel.getAllOrders({
      page,
      limit,
      status: status === "all" ? null : status,
      search: search || null,
    });

    res.json({
      success: true,
      orders: orders.map((o) => ({
        id: o.id,
        order_number: o.order_number,
        user_id: o.user_id,
        user_name: o.user_name,
        user_email: o.user_email,
        user_role: o.user_role,
        plan_id: o.plan_id,
        plan_name: o.plan_name,
        plan_price: parseFloat(o.plan_price || 0),
        amount: parseFloat(o.amount),
        currency: o.currency,
        razorpay_order_id: o.razorpay_order_id,
        status: o.status,
        coupon_id: o.coupon_id,
        coupon_code: o.coupon_code || null,
        discount_amount: parseFloat(o.discount_amount || 0),
        final_amount: parseFloat(o.amount),
        created_at: o.created_at,
        updated_at: o.updated_at,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("List orders error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch orders",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
