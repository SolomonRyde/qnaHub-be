const Razorpay = require('razorpay');
const Joi = require('joi');
const crypto = require('crypto');
const planModel = require('../models/planModel');
const orderModel = require('../models/orderModel');
const subscriptionModel = require('../models/subscriptionModel');
const db = require('../config/db');

// Initialize Razorpay instance
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/**
 * GET /api/v1/payments/plans
 * List all active subscription plans
 */
exports.getPlans = async (req, res) => {
  try {
    const plans = await planModel.getActivePlans();

    res.json({
      success: true,
      plans: plans.map(plan => ({
        id: plan.id,
        name: plan.name,
        tier_level: plan.tier_level,
        price: parseFloat(plan.price),
        currency: plan.currency,
        monthly_limit: plan.monthly_limit,
        description: plan.description,
      }))
    });
  } catch (err) {
    console.error('Get plans error:', err);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch plans',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};

const couponService = require('../services/couponService');
const IN_PROGRESS_ORDER_SECONDS = 30;

/**
 * POST /api/v1/payments/orders
 * Create Razorpay order for subscription purchase.
 * - Decision #4 (Option A): Keeps blocking cancelled-but-unexpired paid plans with 409 UPGRADE_REQUIRED.
 * - F-12b: Holds coupon FOR UPDATE lock across local pending order insert to atomically reserve usage_limit_total.
 * - F-18: Reuses recent matching pending order and persists local pending order BEFORE calling Razorpay
 *   (no DB lock held across the Razorpay HTTP call).
 */
exports.createOrder = async (req, res) => {
  try {
    // Validate request
    const schema = Joi.object({
      plan_id: Joi.number().integer().required(),
      coupon_code: Joi.string().optional(),
      idempotency_key: Joi.string().max(128).optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message
      });
    }

    const { plan_id, coupon_code } = value;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required'
      });
    }

    // Short transaction: lock user row -> validate plan & coupon (FOR UPDATE) ->
    // reuse recent matching pending order OR persist local pending order before Razorpay call.
    const connection = await db.getConnection();
    let plan;
    let finalAmount;
    let discount = 0;
    let couponId = null;
    let couponData = null;
    let localOrder;
    let reusedOrder = null;

    try {
      await connection.beginTransaction();

      // Serialize concurrent order creation attempts for the same user (F-18)
      await connection.execute('SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE', [userId]);

      // Decision #4 (Option A): Block active/pending/cancelled-but-unexpired paid subscriptions
      const [existingSubs] = await connection.execute(
        `SELECT id, tier_level FROM subscriptions
         WHERE user_id = ?
           AND status IN ('active', 'pending', 'cancelled')
           AND (current_end IS NULL OR current_end > NOW())
         ORDER BY tier_level DESC
         LIMIT 1`,
        [userId]
      );
      if (existingSubs.length > 0 && existingSubs[0].tier_level > 0) {
        await connection.rollback();
        return res.status(409).json({
          success: false,
          code: 'UPGRADE_REQUIRED',
          message: 'You already have an active subscription. Please use the upgrade flow.'
        });
      }

      // Get plan details inside transaction
      plan = await planModel.getById(plan_id, connection);
      if (!plan) {
        await connection.rollback();
        return res.status(404).json({
          success: false,
          message: 'Plan not found'
        });
      }

      // Prevent purchasing free tier
      if (plan.tier_level === 0) {
        await connection.rollback();
        return res.status(400).json({
          success: false,
          message: 'Free tier cannot be purchased'
        });
      }

      finalAmount = parseFloat(plan.price);
      let couponLimitError = null;

      if (coupon_code) {
        const result = await couponService.validateAndPrice(connection, coupon_code, plan_id, userId);

        if (result.valid) {
          couponId = result.coupon.id;
          discount = result.pricing.discount;
          finalAmount = result.pricing.final;
          couponData = {
            code: result.coupon.code,
            discount_type: result.coupon.discount_type,
            discount_value: result.coupon.discount_value,
          };
        } else if (result.code === 'USAGE_LIMIT_REACHED' && result.coupon && result.pricing) {
          // Allow reusing THIS user's own pending order that already holds the coupon slot
          couponId = result.coupon.id;
          discount = result.pricing.discount;
          finalAmount = result.pricing.final;
          couponData = {
            code: result.coupon.code,
            discount_type: result.coupon.discount_type,
            discount_value: result.coupon.discount_value,
          };
          couponLimitError = result.error;
        } else {
          await connection.rollback();
          return res.status(400).json({
            success: false,
            message: result.error
          });
        }
      }

      // Check for a recent matching pending order (double-click / multi-tab dedup — F-18)
      const existingPending = await orderModel.findRecentPendingOrder(connection, {
        user_id: userId,
        plan_id,
        amount: finalAmount,
        currency: plan.currency,
        coupon_id: couponId,
        prefix: 'ORD',
      });

      if (existingPending) {
        if (existingPending.razorpay_order_id) {
          reusedOrder = existingPending;
          await connection.commit();
        } else if (Number(existingPending.age_seconds) <= IN_PROGRESS_ORDER_SECONDS) {
          await connection.rollback();
          return res.status(409).json({
            success: false,
            code: 'ORDER_IN_PROGRESS',
            message: 'An order is already being created for this plan. Please wait a moment and try again.',
          });
        } else {
          // Stale local-only pending row (previous crash before Razorpay completed) -> mark failed
          await orderModel.updateStatus(existingPending.id, 'failed', connection);
        }
      }

      if (!reusedOrder) {
        if (couponLimitError) {
          await connection.rollback();
          return res.status(400).json({
            success: false,
            message: couponLimitError,
          });
        }

        // Persist local pending order while holding the coupon FOR UPDATE lock (F-12b, F-18)
        localOrder = await orderModel.create(
          {
            user_id: userId,
            plan_id: plan_id,
            amount: finalAmount,
            currency: plan.currency,
            razorpay_order_id: null,
            coupon_id: couponId,
            discount_amount: discount,
            prefix: 'ORD',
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
        message: 'Existing pending order retrieved',
        order: {
          id: reusedOrder.id,
          order_number: reusedOrder.order_number,
          razorpay_order_id: reusedOrder.razorpay_order_id,
          amount: parseFloat(reusedOrder.amount),
          original_amount: parseFloat(plan.price),
          discount: parseFloat(reusedOrder.discount_amount || 0),
          currency: reusedOrder.currency,
          plan_name: plan.name,
          coupon: couponData,
          razorpay_key_id: process.env.RAZORPAY_KEY_ID,
        },
      });
    }

    // Create Razorpay order outside DB transaction (no locks held during HTTP call)
    let razorpayOrder;
    try {
      const receiptSuffix = crypto.randomBytes(2).toString('hex').toUpperCase();
      razorpayOrder = await razorpay.orders.create({
        amount: Math.round(finalAmount * 100), // Convert rupees to paise
        currency: plan.currency,
        receipt: `${localOrder.order_number}-${receiptSuffix}`, // <= 40 chars (31 chars) & random suffix (F-36)
        notes: {
          order_type: 'first_purchase',
          order_id: localOrder.id,
          order_number: localOrder.order_number,
          user_id: userId,
          plan_id: plan_id,
          plan_name: plan.name,
          ...(couponData ? { coupon_code: couponData.code } : {}),
        },
      });
    } catch (rzpErr) {
      // Immediately release reserved coupon slot and pending order state on Razorpay failure
      try {
        await orderModel.updateStatus(localOrder.id, 'failed');
      } catch (statusErr) {
        console.error(`Failed to mark order #${localOrder.id} as failed after Razorpay error:`, statusErr);
      }
      throw rzpErr;
    }

    // Attach Razorpay order ID to local order
    try {
      await orderModel.attachRazorpayOrderId(localOrder.id, razorpayOrder.id);
    } catch (attachErr) {
      console.error(
        `CRITICAL: Created Razorpay order ${razorpayOrder.id} for local order #${localOrder.id} (${localOrder.order_number}) but failed to save razorpay_order_id`,
        attachErr
      );
      throw attachErr;
    }

    res.status(201).json({
      success: true,
      message: 'Order created successfully',
      order: {
        id: localOrder.id,
        order_number: localOrder.order_number,
        razorpay_order_id: razorpayOrder.id,
        amount: finalAmount,
        original_amount: parseFloat(plan.price),
        discount: discount,
        currency: plan.currency,
        plan_name: plan.name,
        coupon: couponData,
        razorpay_key_id: process.env.RAZORPAY_KEY_ID, // Frontend needs this
      },
    });

  } catch (err) {
    console.error('Create order error:', err);
    res.status(500).json({
      success: false,
      message: 'Failed to create order',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};

/**
 * POST /api/v1/payments/verify
 * Verify Razorpay checkout HMAC signature and ownership only (F-01).
 * Never mutates subscriptions, payments, invoices, or coupon redemptions —
 * verified Razorpay webhooks are the single source of truth for activation.
 */
exports.verifyPayment = async (req, res) => {
  try {
    // Validate request
    const schema = Joi.object({
      razorpay_order_id: Joi.string().required(),
      razorpay_payment_id: Joi.string().required(),
      razorpay_signature: Joi.string().required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message
      });
    }

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = value;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required'
      });
    }

    // Verify Razorpay Signature
    const paymentFulfillmentService = require('../services/paymentFulfillmentService');
    const isValidSignature = paymentFulfillmentService.verifyRazorpaySignature(
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature
    );

    if (!isValidSignature) {
      return res.status(400).json({
        success: false,
        message: 'Invalid payment signature. Payment verification failed.'
      });
    }

    // Check order type and ownership (read-only)
    const order = await orderModel.findByRazorpayOrderId(razorpay_order_id);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: 'Order not found'
      });
    }

    // Reject if this is an upgrade order (should use /upgrade/verify)
    if (order.order_number && order.order_number.startsWith('UPG-')) {
      return res.status(400).json({
        success: false,
        message: 'This is an upgrade order. Please use the upgrade verification endpoint.'
      });
    }

    // Verify order belongs to authenticated user
    if (order.user_id !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    // Return confirmed only if webhook already processed this exact order
    const alreadyPaid = order.status === 'paid';
    const activeSub = alreadyPaid ? await subscriptionModel.getActiveByUserId(userId) : null;

    return res.status(200).json({
      success: true,
      status: alreadyPaid ? 'confirmed' : 'pending_confirmation',
      message: alreadyPaid
        ? 'Payment confirmed! Your subscription is now active.'
        : 'Payment signature verified. Confirming your payment with Razorpay...',
      order_number: order.order_number,
      ...(alreadyPaid && activeSub
        ? {
            subscription: {
              id: activeSub.id,
              tier_level: activeSub.tier_level,
              monthly_limit: activeSub.monthly_limit,
              plan_name: activeSub.plan_name,
              current_end: activeSub.current_end,
            },
          }
        : {}),
    });

  } catch (err) {
    console.error('Payment verification error:', err);

    res.status(500).json({
      success: false,
      message: 'Payment verification failed',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
};