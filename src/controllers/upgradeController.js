const Joi = require("joi");
const crypto = require("crypto");
const Razorpay = require("razorpay");
const db = require("../config/db");
const subscriptionModel = require("../models/subscriptionModel");
const planModel = require("../models/planModel");
const orderModel = require("../models/orderModel");
const { calculateUpgradeExpiry } = require("../utils/upgradeExpiry");

const IN_PROGRESS_ORDER_SECONDS = 30;

// Initialize Razorpay instance
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/**
 * Preview upgrade details before creating order
 * GET /api/v1/subscriptions/upgrade/preview
 */
const previewUpgrade = async (req, res) => {
  try {
    const schema = Joi.object({
      new_plan_id: Joi.number().integer().positive().required(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: error.details.map((detail) => detail.message),
      });
    }

    const { new_plan_id } = value;
    const user_id = req.user.id;

    // Get current active subscription
    const currentSubscription =
      await subscriptionModel.getActiveByUserId(user_id);
    if (!currentSubscription) {
      return res.status(404).json({
        success: false,
        message: "No active subscription found",
      });
    }

    // Check user has active PAID subscription (aligned with createUpgradeOrder — F-39)
    if (currentSubscription.tier_level === 0) {
      return res.status(400).json({
        success: false,
        message: "No paid subscription found. Please purchase a plan first.",
      });
    }

    // Include inactive plans for currentPlan so legacy deactivated plans don't break upgrades (F-39)
    const currentPlan = await planModel.getByIdIncludingInactive(currentSubscription.plan_id);
    const newPlan = await planModel.getById(new_plan_id);

    if (!currentPlan || !newPlan) {
      return res.status(404).json({
        success: false,
        message: "Plan not found",
      });
    }

    // Validate upgrade is moving to higher tier (compare tier_level numbers)
    if (newPlan.tier_level <= currentPlan.tier_level) {
      return res.status(400).json({
        success: false,
        message: "Can only upgrade to a higher-tier plan",
      });
    }

    // Calculate new expiry date
    const upgradeCalculation = calculateUpgradeExpiry(new Date());

    // Prepare preview response with actual new plan price
    const previewData = {
      current_plan: currentPlan.name,
      new_plan: newPlan.name,
      grace_days: upgradeCalculation.grace_days,
      total_days: upgradeCalculation.total_days,
      new_expiry: upgradeCalculation.new_expiry,
      amount_due: Number(newPlan.price), // Full new plan price, not flat 30
    };

    return res.status(200).json({
      success: true,
      message: "Upgrade preview retrieved successfully",
      data: previewData,
    });
  } catch (err) {
    console.error("Error in previewUpgrade:", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined,
    });
  }
};

/**
 * Create Razorpay order for upgrade
 * - F-18: Reuses recent matching pending UPG- order and persists local pending order
 *   BEFORE calling Razorpay (no DB lock held across the Razorpay HTTP call).
 * POST /api/v1/subscriptions/upgrade/order
 */
const createUpgradeOrder = async (req, res) => {
  try {
    const schema = Joi.object({
      new_plan_id: Joi.number().integer().positive().required(),
      idempotency_key: Joi.string().max(128).optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: error.details.map((detail) => detail.message),
      });
    }

    const { new_plan_id } = value;
    const user_id = req.user.id;

    // Short transaction: lock user row -> validate upgrade -> reuse or insert local pending order
    const connection = await db.getConnection();
    let currentSubscription;
    let newPlan;
    let localOrder;
    let reusedOrder = null;

    try {
      await connection.beginTransaction();

      await connection.execute("SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE", [user_id]);

      const [subs] = await connection.execute(
        `SELECT s.*, p.name as plan_name
         FROM subscriptions s
         JOIN plans p ON s.plan_id = p.id
         WHERE s.user_id = ?
           AND s.status IN ('active', 'pending', 'cancelled')
           AND (s.current_end IS NULL OR s.current_end > NOW())
         ORDER BY s.tier_level DESC
         LIMIT 1`,
        [user_id]
      );
      currentSubscription = subs[0] || null;

      if (!currentSubscription) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: "No active subscription found",
        });
      }

      // Check user has active PAID subscription
      if (currentSubscription.tier_level === 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "No paid subscription found. Please purchase a plan first.",
        });
      }

      // Include inactive plans for currentPlan so legacy deactivated plans don't break upgrades (F-39)
      const currentPlan = await planModel.getByIdIncludingInactive(currentSubscription.plan_id, connection);
      newPlan = await planModel.getById(new_plan_id, connection);

      if (!currentPlan || !newPlan) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: "Plan not found",
        });
      }

      // Compare tier_level numbers (not price strings)
      if (newPlan.tier_level <= currentPlan.tier_level) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: "Can only upgrade to a higher-tier plan",
        });
      }

      const upgradeAmount = Number(newPlan.price);
      const existingPending = await orderModel.findRecentPendingOrder(connection, {
        user_id,
        plan_id: new_plan_id,
        amount: upgradeAmount,
        currency: "INR",
        coupon_id: null,
        prefix: "UPG",
      });

      if (existingPending) {
        if (existingPending.razorpay_order_id) {
          reusedOrder = existingPending;
          await connection.commit();
        } else if (Number(existingPending.age_seconds) <= IN_PROGRESS_ORDER_SECONDS) {
          await connection.rollback();
          return res.status(409).json({
            success: false,
            code: "ORDER_IN_PROGRESS",
            message: "An upgrade order is already being created. Please wait a moment and try again.",
          });
        } else {
          await orderModel.updateStatus(existingPending.id, "failed", connection);
        }
      }

      if (!reusedOrder) {
        localOrder = await orderModel.create(
          {
            user_id,
            plan_id: new_plan_id,
            razorpay_order_id: null,
            amount: upgradeAmount,
            currency: "INR",
            coupon_id: null,
            discount_amount: 0,
            prefix: "UPG",
          },
          connection
        );
        await connection.commit();
      }
    } catch (txErr) {
      await connection.rollback();
      throw txErr;
    } finally {
      connection.release();
    }

    if (reusedOrder) {
      return res.status(200).json({
        success: true,
        reused: true,
        message: "Existing pending upgrade order retrieved",
        order: {
          order_id: reusedOrder.id,
          order_number: reusedOrder.order_number,
          razorpay_order_id: reusedOrder.razorpay_order_id,
          amount: Number(reusedOrder.amount),
          currency: reusedOrder.currency,
          razorpay_key_id: process.env.RAZORPAY_KEY_ID,
        },
      });
    }

    // Create Razorpay order outside DB transaction (no locks held during HTTP call)
    let razorpayOrder;
    try {
      const receiptSuffix = crypto.randomBytes(2).toString("hex").toUpperCase();
      razorpayOrder = await razorpay.orders.create({
        amount: Math.round(Number(newPlan.price) * 100), // Convert to paise
        currency: "INR",
        receipt: `${localOrder.order_number}-${receiptSuffix}`, // <= 40 chars (31 chars) & random suffix (F-36)
        notes: {
          order_type: "upgrade",
          order_id: localOrder.id,
          order_number: localOrder.order_number,
          user_id,
          plan_id: new_plan_id,
          subscription_id: currentSubscription.id,
        },
      });
    } catch (rzpErr) {
      try {
        await orderModel.updateStatus(localOrder.id, "failed");
      } catch (statusErr) {
        console.error(`Failed to mark upgrade order #${localOrder.id} as failed after Razorpay error:`, statusErr);
      }
      throw rzpErr;
    }

    try {
      await orderModel.attachRazorpayOrderId(localOrder.id, razorpayOrder.id);
    } catch (attachErr) {
      console.error(
        `CRITICAL: Created Razorpay upgrade order ${razorpayOrder.id} for local order #${localOrder.id} (${localOrder.order_number}) but failed to save razorpay_order_id`,
        attachErr
      );
      throw attachErr;
    }

    return res.status(201).json({
      success: true,
      message: "Upgrade order created successfully",
      order: {
        order_id: localOrder.id,
        order_number: localOrder.order_number,
        razorpay_order_id: razorpayOrder.id,
        amount: Number(newPlan.price),
        currency: "INR",
        razorpay_key_id: process.env.RAZORPAY_KEY_ID,
      },
    });
  } catch (err) {
    console.error("Error in createUpgradeOrder:", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined,
    });
  }
};

/**
 * Verify Razorpay checkout HMAC signature and ownership for upgrade order only (F-02).
 * Never mutates subscriptions, payments, invoices, or usage cycles —
 * verified Razorpay webhooks are the single source of truth for upgrades.
 * POST /api/v1/payments/upgrade/verify
 */
const verifyUpgrade = async (req, res) => {
  try {
    const schema = Joi.object({
      razorpay_order_id: Joi.string().required(),
      razorpay_payment_id: Joi.string().required(),
      razorpay_signature: Joi.string().required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: error.details.map((detail) => detail.message),
      });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
      value;
    const user_id = req.user.id;

    // Verify Razorpay signature
    const paymentFulfillmentService = require('../services/paymentFulfillmentService');
    const isValidSignature = paymentFulfillmentService.verifyRazorpaySignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    );

    if (!isValidSignature) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment signature",
      });
    }

    // Check order type and ownership (read-only)
    const order = await orderModel.findByRazorpayOrderId(razorpay_order_id);

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    // Reject if this is a first purchase order (should use /verify)
    if (order.order_number && order.order_number.startsWith('ORD-')) {
      return res.status(400).json({
        success: false,
        message: 'This is a first purchase order. Please use the payment verification endpoint.'
      });
    }

    // Verify order belongs to authenticated user
    if (order.user_id !== user_id) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    // Return confirmed only if webhook already processed this exact upgrade order
    const alreadyPaid = order.status === 'paid';
    const currentSub = alreadyPaid ? await subscriptionModel.getActiveByUserId(user_id) : null;

    return res.status(200).json({
      success: true,
      status: alreadyPaid ? 'confirmed' : 'pending_confirmation',
      message: alreadyPaid
        ? "Upgrade confirmed! Your subscription has been updated."
        : "Payment signature verified. Confirming your upgrade with Razorpay...",
      order_number: order.order_number,
      ...(alreadyPaid && currentSub
        ? {
            data: {
              subscription_id: currentSub.id,
              new_plan: {
                id: currentSub.plan_id,
                name: currentSub.plan_name,
                monthly_limit: currentSub.monthly_limit,
              },
              expiry_date: currentSub.current_end,
            },
          }
        : {}),
    });
  } catch (err) {
    console.error("Error in verifyUpgrade:", err);
    return res.status(500).json({
      success: false,
      message: "Internal server error",
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};

module.exports = {
  previewUpgrade,
  createUpgradeOrder,
  verifyUpgrade,
};
