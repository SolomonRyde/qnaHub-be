const subscriptionModel = require("../models/subscriptionModel");
const Joi = require("joi");

/**
 * GET /api/v1/admin/subscriptions
 * List all subscriptions (admin only, paginated)
 */
exports.listSubscriptions = async (req, res) => {
  try {
    // Validate query params
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(20),
      status: Joi.string().valid(
        "all",
        "created",
        "authenticated",
        "active",
        "pending",
        "halted",
        "cancelled",
        "completed",
        "expired",
        "refunded"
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

    // Get subscriptions from model
    const { subscriptions, total } = await subscriptionModel.getAllSubscriptions({
      page,
      limit,
      status: status === "all" ? null : status,
      search: search || null,
    });

    res.json({
      success: true,
      subscriptions: subscriptions.map((s) => ({
        id: s.id,
        user_id: s.user_id,
        user_name: s.user_name,
        user_email: s.user_email,
        user_role: s.user_role,
        plan_id: s.plan_id,
        plan_name: s.plan_name,
        plan_price: parseFloat(s.plan_price || 0),
        razorpay_subscription_id: s.razorpay_subscription_id,
        status: s.status,
        tier_level: s.tier_level,
        monthly_limit: s.monthly_limit,
        current_start: s.current_start,
        current_end: s.current_end,
        auto_renew: Boolean(s.auto_renew),
        next_billing_date: s.next_billing_date,
        coupon_id: s.coupon_id,
        discount_amount: parseFloat(s.discount_amount || 0),
        payment_at_risk: Boolean(s.payment_at_risk),
        cancelled_at: s.cancelled_at,
        created_at: s.created_at,
        updated_at: s.updated_at,
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("List subscriptions error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch subscriptions",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
