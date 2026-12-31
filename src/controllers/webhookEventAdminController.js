const Joi = require("joi");
const webhookEventModel = require("../models/webhookEventModel");

/**
 * GET /api/v1/admin/webhook-events
 * List all Razorpay webhook events (admin only, paginated)
 */
exports.listWebhookEvents = async (req, res) => {
  try {
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(20),
      status: Joi.string()
        .valid("all", "received", "processed", "failed")
        .default("all"),
      event_type: Joi.string().allow("").optional(),
      search: Joi.string().allow("").optional(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { page, limit, status, event_type, search } = value;

    const [{ events, total }, stats, eventTypes] = await Promise.all([
      webhookEventModel.getAllEvents({
        page,
        limit,
        status: status === "all" ? null : status,
        eventType: event_type || null,
        search: search ? search.trim() : null,
      }),
      webhookEventModel.getEventStats(),
      webhookEventModel.getDistinctEventTypes(),
    ]);

    res.json({
      success: true,
      events: events.map((e) => ({
        id: e.id,
        razorpay_event_id: e.razorpay_event_id,
        event_type: e.event_type,
        status: e.status,
        payment_id: e.payment_id || null,
        order_id: e.order_id || null,
        subscription_id: e.subscription_id || null,
        processed_at: e.processed_at,
        created_at: e.created_at,
      })),
      stats,
      eventTypes,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    console.error("List webhook events error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch webhook events",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};

/**
 * GET /api/v1/admin/webhook-events/:id
 * Get single webhook event details including signature and payload (admin only)
 */
exports.getWebhookEventById = async (req, res) => {
  try {
    const schema = Joi.object({
      id: Joi.number().integer().positive().required(),
    });

    const { error, value } = schema.validate(req.params);
    if (error) {
      return res.status(400).json({
        success: false,
        message: "Invalid webhook event ID",
      });
    }

    const event = await webhookEventModel.getEventById(value.id);
    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Webhook event not found",
      });
    }

    res.json({
      success: true,
      event,
    });
  } catch (err) {
    console.error("Get webhook event by ID error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch webhook event details",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
