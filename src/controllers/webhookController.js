const crypto = require('crypto');
const db = require('../config/db');
const invoiceModel = require('../models/invoiceModel');
const usageCycleModel = require('../models/usageCycleModel');
const paymentModel = require('../models/paymentModel');
const orderModel = require('../models/orderModel');
const paymentFulfillmentService = require('../services/paymentFulfillmentService');
const { sendPaymentSuccessEmail, sendUpgradeEmail } = require('../utils/mailer');

const {
  appendHistoryMeta,
  extractHistoryMeta,
  normalizeRawResponse,
} = paymentFulfillmentService;

/**
 * Verify Razorpay webhook signature using HMAC-SHA256
 * @param {string} rawBody - Raw request body as string
 * @param {string} signature - X-Razorpay-Signature header value
 * @returns {boolean} True if signature is valid
 */
function verifyWebhookSignature(rawBody, signature) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;

  if (!secret) {
    console.error('❌ RAZORPAY_WEBHOOK_SECRET not configured');
    return false;
  }

  if (!signature || typeof signature !== 'string') {
    return false;
  }

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedSignature, 'utf8');
  const signatureBuf = Buffer.from(signature, 'utf8');

  // Compare Buffer byte lengths before timingSafeEqual (F-42)
  if (expectedBuf.length !== signatureBuf.length) {
    return false;
  }

  try {
    return crypto.timingSafeEqual(expectedBuf, signatureBuf);
  } catch (err) {
    return false;
  }
}

/**
 * Persist webhook_events.status = 'failed' on a separate pool connection after rollback (F-21).
 * Leaves an audit trail in DB while allowing Razorpay retries to re-enter processing.
 */
async function persistFailedWebhookEvent({ eventId, eventType, signature, body }) {
  try {
    await db.execute(
      `INSERT INTO webhook_events
       (razorpay_event_id, event_type, signature, payload, status, processed_at, created_at)
       VALUES (?, ?, ?, ?, 'failed', NOW(), NOW())
       ON DUPLICATE KEY UPDATE
         status = 'failed',
         processed_at = NOW()`,
      [eventId, eventType, signature, JSON.stringify(body)]
    );
  } catch (auditErr) {
    console.error(`Failed to persist failed status for webhook ${eventId}:`, auditErr);
  }
}

/**
 * Send purchase/upgrade confirmation email after webhook transaction commit (F-40).
 * Non-blocking; called only on first fulfillment.
 */
function dispatchFulfillmentEmail(emailContext) {
  if (!emailContext || !emailContext.email) return;

  if (emailContext.type === 'purchase') {
    sendPaymentSuccessEmail(
      emailContext.email,
      emailContext.amount,
      emailContext.planName,
      emailContext.orderNumber
    ).catch((err) => console.error('Webhook purchase email failed:', err));
  } else if (emailContext.type === 'upgrade') {
    // mailer.sendUpgradeEmail expects positional args: (email, oldPlanName, newPlanName, amountCharged, newExpiry)
    sendUpgradeEmail(
      emailContext.email,
      emailContext.oldPlanName,
      emailContext.newPlanName,
      emailContext.amountCharged,
      emailContext.newExpiry
    ).catch((err) => console.error('Webhook upgrade email failed:', err));
  }
}

/**
 * Main webhook handler - receives ALL Razorpay events
 * @route POST /api/v1/payments/webhook
 */
exports.handleWebhook = async (req, res) => {
  let connection;
  let eventType;
  let eventId;
  let signature;

  try {
    // ========================================
    // STEP 1: Verify Signature FIRST
    // ========================================
    signature = req.headers['x-razorpay-signature'];
    const rawBody = req.rawBody; // Captured by express.json({ verify }) middleware

    if (!rawBody || !signature) {
      console.error('❌ Webhook signature verification failed', {
        hasRawBody: !!rawBody,
        hasSignature: !!signature
      });
      return res.status(400).json({
        success: false,
        message: 'Invalid signature'
      });
    }

    if (!verifyWebhookSignature(rawBody, signature)) {
      console.error('❌ Webhook signature verification failed');
      return res.status(400).json({
        success: false,
        message: 'Invalid signature'
      });
    }

    // ========================================
    // STEP 2: Parse Event Data
    // ========================================
    eventType = req.body.event; // Razorpay sends event as a string
    eventId = req.headers['x-razorpay-event-id']; // Event ID in header
    const payload = req.body.payload;

    if (!eventId || !eventType) {
      console.error('❌ Invalid webhook payload structure', {
        eventType,
        eventId,
        body: req.body
      });
      return res.status(400).json({
        success: false,
        message: 'Invalid event structure'
      });
    }

    console.log(`📥 Webhook received: ${eventType} [${eventId}]`);

    // ========================================
    // STEP 3: Get Database Connection for Transaction
    // ========================================
    connection = await db.getConnection();
    await connection.beginTransaction();

    // ========================================
    // STEP 4: Insert Event (Idempotent; retries allowed for previously failed events)
    // ========================================
    try {
      await connection.execute(
        `INSERT INTO webhook_events
         (razorpay_event_id, event_type, signature, payload, status, created_at)
         VALUES (?, ?, ?, ?, 'received', NOW())`,
        [eventId, eventType, signature, JSON.stringify(req.body)]
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        const [existingEvents] = await connection.execute(
          `SELECT id, status FROM webhook_events WHERE razorpay_event_id = ? LIMIT 1 FOR UPDATE`,
          [eventId]
        );

        if (existingEvents.length > 0 && existingEvents[0].status === 'processed') {
          await connection.rollback();
          console.log(`✅ Duplicate event ${eventId} - already processed, returning 200`);
          return res.status(200).json({
            success: true,
            message: 'Event already processed'
          });
        }

        // Previous attempt failed (audit trail persisted by F-21) — allow retry
        await connection.execute(
          `UPDATE webhook_events
           SET status = 'received', processed_at = NULL
           WHERE razorpay_event_id = ?`,
          [eventId]
        );
        console.log(`🔁 Retrying previously non-processed webhook event ${eventId} (prior status: ${existingEvents[0]?.status})`);
      } else {
        throw err;
      }
    }

    // ========================================
    // STEP 5: Route to Appropriate Handler
    // ========================================
    let handlerResult;

    switch (eventType) {
      case 'payment.captured':
        handlerResult = await handlePaymentCaptured(connection, payload);
        break;

      case 'order.paid':
        handlerResult = await handleOrderPaid(connection, payload);
        break;

      case 'payment.failed':
        handlerResult = await handlePaymentFailed(connection, payload);
        break;

      case 'subscription.charged':
        handlerResult = await handleSubscriptionCharged(connection, payload);
        break;

      case 'subscription.activated':
        handlerResult = await handleSubscriptionActivated(connection, payload);
        break;

      case 'subscription.cancelled':
        handlerResult = await handleSubscriptionCancelled(connection, payload);
        break;

      case 'subscription.completed':
        handlerResult = await handleSubscriptionCompleted(connection, payload);
        break;

      case 'subscription.paused':
        handlerResult = await handleSubscriptionPaused(connection, payload);
        break;

      case 'refund.processed':
        handlerResult = await handleRefundUpdate(connection, payload, 'processed');
        break;

      case 'refund.failed':
        handlerResult = await handleRefundUpdate(connection, payload, 'failed');
        break;

      case 'payment.dispute.created':
        handlerResult = await handleDisputeCreated(connection, payload);
        break;

      case 'payment.dispute.won':
        handlerResult = await handleDisputeWon(connection, payload);
        break;

      case 'payment.dispute.lost':
        handlerResult = await handleDisputeLost(connection, payload);
        break;

      case 'payment.dispute.closed':
        handlerResult = await handleDisputeClosed(connection, payload);
        break;

      default:
        console.log(`ℹ️ Unhandled event type: ${eventType} - marking as processed`);
        handlerResult = { success: true, note: 'Event type not handled' };
    }

    // ========================================
    // STEP 6: Mark Event as Processed or Failed
    // ========================================
    if (handlerResult.success) {
      await connection.execute(
        `UPDATE webhook_events
         SET status = 'processed', processed_at = NOW()
         WHERE razorpay_event_id = ?`,
        [eventId]
      );
      await connection.commit();
      console.log(`✅ Event ${eventId} processed successfully`);

      // Dispatch confirmation email strictly after commit and only on first fulfillment (F-40)
      if (handlerResult.emailContext) {
        dispatchFulfillmentEmail(handlerResult.emailContext);
      }

      return res.status(200).json({
        success: true,
        message: 'Webhook received',
        event_id: eventId
      });
    } else {
      // Roll back domain mutations, then persist failed audit trail on a separate connection (F-21)
      await connection.rollback();
      await persistFailedWebhookEvent({ eventId, eventType, signature, body: req.body });

      console.error(`❌ Event ${eventId} handler failed:`, handlerResult.error);

      // Non-retryable mismatch (e.g., F-09 amount/currency mismatch): ack 200 to stop infinite retries
      // while leaving webhook_events.status = 'failed' for admin review.
      if (handlerResult.retryable === false) {
        return res.status(200).json({
          success: true,
          message: 'Webhook recorded and flagged for manual review',
          event_id: eventId
        });
      }

      return res.status(500).json({
        success: false,
        message: 'Webhook processing failed',
        error: process.env.NODE_ENV === 'development' ? handlerResult.error : undefined
      });
    }

  } catch (err) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackErr) {
        console.error('Rollback error:', rollbackErr);
      }
    }

    if (eventId && eventType) {
      await persistFailedWebhookEvent({ eventId, eventType, signature: signature || null, body: req.body });
    }

    console.error('❌ Webhook processing error:', err);

    return res.status(500).json({
      success: false,
      message: 'Webhook processing error',
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });

  } finally {
    if (connection) {
      connection.release();
    }
  }
};

// ========================================
// EVENT HANDLER FUNCTIONS
// ========================================

/**
 * Handle payment.captured event
 * Triggered when a payment is successfully captured
 */
async function handlePaymentCaptured(connection, payload) {
  try {
    const payment = payload.payment?.entity;

    if (!payment) {
      return { success: false, error: 'Missing payment data' };
    }

    const razorpayOrderId = payment.order_id;
    const razorpayPaymentId = payment.id;

    if (!razorpayOrderId) {
      console.log('Payment not linked to order - ignoring');
      return { success: true, note: 'Payment not linked to order' };
    }

    // Pass active transaction connection (F-37)
    const order = await orderModel.findByRazorpayOrderId(razorpayOrderId, connection);

    if (!order) {
      console.log(`Order not found for razorpay_order_id: ${razorpayOrderId} - might be external payment`);
      return { success: true, note: 'Order not found - external payment' };
    }

    const isUpgrade = order.order_number && order.order_number.startsWith('UPG-');
    const fulfillmentParams = {
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: null,
      payment_amount_paise: payment.amount,
      payment_currency: payment.currency,
      method: payment.method || null,
      raw_response: JSON.stringify(payment),
    };

    const result = isUpgrade
      ? await paymentFulfillmentService.fulfillUpgradeOrder(connection, fulfillmentParams)
      : await paymentFulfillmentService.fulfillPurchaseOrder(connection, fulfillmentParams);

    if (!result.success) {
      return {
        success: false,
        retryable: result.retryable,
        error: result.error || 'Fulfillment failed',
      };
    }

    console.log(`✅ Payment captured and fulfilled: ${razorpayPaymentId} for order ${order.order_number}`);
    return {
      success: true,
      emailContext:
        result.newlyFulfilled && result.emailContext
          ? { ...result.emailContext, email: order.user_email }
          : null,
    };

  } catch (err) {
    console.error('handlePaymentCaptured error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle order.paid event
 * Triggered when an order is marked as paid
 */
async function handleOrderPaid(connection, payload) {
  try {
    const order = payload.order?.entity;
    const payment = payload.payment?.entity;

    if (!order || !payment) {
      return { success: false, error: 'Missing order or payment data' };
    }

    const razorpayOrderId = order.id;
    const razorpayPaymentId = payment.id;

    // Pass active transaction connection (F-37)
    const dbOrder = await orderModel.findByRazorpayOrderId(razorpayOrderId, connection);

    if (!dbOrder) {
      console.log(`Order not found for razorpay_order_id: ${razorpayOrderId}`);
      return { success: true, note: 'Order not found - external order' };
    }

    const isUpgrade = dbOrder.order_number && dbOrder.order_number.startsWith('UPG-');
    const fulfillmentParams = {
      razorpay_order_id: razorpayOrderId,
      razorpay_payment_id: razorpayPaymentId,
      razorpay_signature: null,
      payment_amount_paise: payment.amount,
      payment_currency: payment.currency,
      method: payment.method || null,
      raw_response: JSON.stringify(payment),
    };

    const result = isUpgrade
      ? await paymentFulfillmentService.fulfillUpgradeOrder(connection, fulfillmentParams)
      : await paymentFulfillmentService.fulfillPurchaseOrder(connection, fulfillmentParams);

    if (!result.success) {
      return {
        success: false,
        retryable: result.retryable,
        error: result.error || 'Fulfillment failed',
      };
    }

    console.log(`✅ Order paid and fulfilled: ${razorpayOrderId}`);
    return {
      success: true,
      emailContext:
        result.newlyFulfilled && result.emailContext
          ? { ...result.emailContext, email: dbOrder.user_email }
          : null,
    };

  } catch (err) {
    console.error('handleOrderPaid error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle payment.failed event
 * Triggered when a payment attempt fails
 */
async function handlePaymentFailed(connection, payload) {
  try {
    const payment = payload.payment?.entity;

    if (!payment) {
      return { success: false, error: 'Missing payment data' };
    }

    const razorpayOrderId = payment.order_id;
    const reason = payment.error_description || payment.error_reason || 'Unknown error';

    console.log(`⚠️ Payment failed for order ${razorpayOrderId}: ${reason}`);

    // Do NOT update order status - Razorpay allows retry on same order.
    // If this was a recurring subscription payment, mark subscription at risk.
    const subscriptionId = payment.subscription_id;
    if (subscriptionId) {
      const [rows] = await connection.execute(
        `SELECT s.*, u.email, u.name
         FROM subscriptions s
         JOIN users u ON s.user_id = u.id
         WHERE s.razorpay_subscription_id = ?
         LIMIT 1
         FOR UPDATE`,
        [subscriptionId]
      );

      if (rows.length > 0) {
        const sub = rows[0];

        await connection.execute(
          `UPDATE subscriptions
           SET payment_at_risk = 1, updated_at = NOW()
           WHERE id = ?`,
          [sub.id]
        );

        await connection.execute(
          `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
           VALUES (?, 'payment_failed', ?, NOW())`,
          [sub.id, `Payment failed: ${reason}`]
        );
      } else {
        console.warn(`⚠️ Payment failed for unknown recurring subscription: ${subscriptionId}`);
      }
    }

    // Return 200 (no retry) for payment failures - user needs to retry manually
    return { success: true, note: 'Payment failure logged' };

  } catch (err) {
    console.error('handlePaymentFailed error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle subscription.charged event
 * Deduplicated by razorpay_payment_id (F-22) with SQL-consistent dates.
 */
async function handleSubscriptionCharged(connection, payload) {
  try {
    const subscription = payload.subscription?.entity;
    const payment = payload.payment?.entity;

    if (!subscription || !payment) {
      return { success: false, error: 'Missing subscription or payment data' };
    }

    const razorpaySubId = subscription.id;
    const razorpayPaymentId = payment.id;
    const amount = Number(payment.amount) / 100; // Convert paise to rupees

    // Deduplicate recurring charges by razorpay_payment_id (F-22)
    const [existingPayments] = await connection.execute(
      `SELECT id FROM payments WHERE razorpay_payment_id = ? LIMIT 1`,
      [razorpayPaymentId]
    );
    if (existingPayments.length > 0) {
      console.log(`✅ Recurring payment ${razorpayPaymentId} already processed`);
      return { success: true, note: 'Recurring payment already processed' };
    }

    // Lock subscription row in our database
    const [rows] = await connection.execute(
      `SELECT s.*, u.email, u.name, p.name as plan_name, p.monthly_limit
       FROM subscriptions s
       JOIN users u ON s.user_id = u.id
       JOIN plans p ON s.plan_id = p.id
       WHERE s.razorpay_subscription_id = ?
       LIMIT 1
       FOR UPDATE`,
      [razorpaySubId]
    );

    if (rows.length === 0) {
      return { success: false, error: `Subscription ${razorpaySubId} not found` };
    }

    const sub = rows[0];

    // Update subscription billing dates in SQL and read back exact values
    await connection.execute(
      `UPDATE subscriptions
       SET current_start = NOW(),
           current_end = DATE_ADD(NOW(), INTERVAL 30 DAY),
           next_billing_date = DATE_ADD(NOW(), INTERVAL 30 DAY),
           payment_at_risk = 0,
           updated_at = NOW()
       WHERE id = ?`,
      [sub.id]
    );

    const [updatedSub] = await connection.execute(
      `SELECT current_start, current_end FROM subscriptions WHERE id = ?`,
      [sub.id]
    );
    const billingStart = updatedSub[0].current_start;
    const billingEnd = updatedSub[0].current_end;

    // Create invoice for this billing period
    const invoiceId = await invoiceModel.create(connection, {
      subscription_id: sub.id,
      razorpay_invoice_id: payment.invoice_id || null,
      amount: amount,
      subtotal: amount,
      tax_amount: 0,
      discount_amount: 0,
      billing_period_start: billingStart,
      billing_period_end: billingEnd
    });

    // Record payment using paymentModel
    await paymentModel.recordPayment(connection, {
      invoice_id: invoiceId,
      subscription_id: sub.id,
      razorpay_payment_id: razorpayPaymentId,
      amount: amount,
      status: 'captured',
      method: payment.method || null,
      raw_response: payment
    });

    // Create new usage cycle with exact SQL-computed dates
    await usageCycleModel.create(connection, {
      user_id: sub.user_id,
      subscription_id: sub.id,
      cycle_start: billingStart,
      cycle_end: billingEnd,
      monthly_limit: sub.monthly_limit
    });

    // Log to subscription history
    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
       VALUES (?, 'renewed', ?, NOW())`,
      [sub.id, `Recurring payment successful (${razorpayPaymentId})`]
    );

    console.log(`✅ Subscription charged: ${razorpaySubId} - ₹${amount}`);
    return { success: true };

  } catch (err) {
    console.error('handleSubscriptionCharged error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle subscription.activated event
 * Enforces monotonic state-transition guard (F-22): never overwrites cancelled/completed/expired/refunded.
 */
async function handleSubscriptionActivated(connection, payload) {
  try {
    const subscription = payload.subscription?.entity;

    if (!subscription) {
      return { success: false, error: 'Missing subscription data' };
    }

    const razorpaySubId = subscription.id;

    const [rows] = await connection.execute(
      `SELECT id, status FROM subscriptions WHERE razorpay_subscription_id = ? LIMIT 1 FOR UPDATE`,
      [razorpaySubId]
    );

    if (rows.length === 0) {
      return { success: false, error: `Subscription ${razorpaySubId} not found` };
    }

    const sub = rows[0];
    if (sub.status === 'active') {
      return { success: true, note: 'Subscription already active' };
    }

    const allowedFrom = ['created', 'authenticated', 'pending', 'halted'];
    if (!allowedFrom.includes(sub.status)) {
      console.warn(`⚠️ Ignoring subscription.activated for ${razorpaySubId}: current status is '${sub.status}'`);
      return { success: true, note: `Ignored transition ${sub.status} -> active` };
    }

    const [result] = await connection.execute(
      `UPDATE subscriptions
       SET status = 'active', updated_at = NOW()
       WHERE id = ? AND status IN ('created', 'authenticated', 'pending', 'halted')`,
      [sub.id]
    );

    if (result.affectedRows > 0) {
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
         VALUES (?, 'activated', ?, NOW())`,
        [sub.id, `Subscription activated from '${sub.status}' by Razorpay webhook`]
      );
    }

    console.log(`✅ Subscription activated: ${razorpaySubId}`);
    return { success: true };

  } catch (err) {
    console.error('handleSubscriptionActivated error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle subscription.cancelled event
 * Enforces monotonic state-transition guard (F-22): never overwrites completed/expired/refunded.
 */
async function handleSubscriptionCancelled(connection, payload) {
  try {
    const subscription = payload.subscription?.entity;

    if (!subscription) {
      return { success: false, error: 'Missing subscription data' };
    }

    const razorpaySubId = subscription.id;

    const [rows] = await connection.execute(
      `SELECT id, status FROM subscriptions WHERE razorpay_subscription_id = ? LIMIT 1 FOR UPDATE`,
      [razorpaySubId]
    );

    if (rows.length === 0) {
      console.warn(`⚠️ subscription.cancelled for unknown subscription: ${razorpaySubId}`);
      return { success: true, note: 'Subscription not found' };
    }

    const sub = rows[0];
    if (['cancelled', 'completed', 'expired', 'refunded'].includes(sub.status)) {
      return { success: true, note: `Ignored transition ${sub.status} -> cancelled` };
    }

    const [updateResult] = await connection.execute(
      `UPDATE subscriptions
       SET status = 'cancelled',
           auto_renew = 0,
           cancelled_at = NOW(),
           updated_at = NOW()
       WHERE id = ? AND status NOT IN ('cancelled', 'completed', 'expired', 'refunded')`,
      [sub.id]
    );

    if (updateResult.affectedRows > 0) {
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
         VALUES (?, 'cancelled', 'Subscription cancelled by Razorpay webhook', NOW())`,
        [sub.id]
      );
    }

    console.log(`✅ Subscription cancelled: ${razorpaySubId}`);
    return { success: true };

  } catch (err) {
    console.error('handleSubscriptionCancelled error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle subscription.completed event
 * Enforces monotonic state-transition guard (F-22): never overwrites expired/refunded/completed.
 */
async function handleSubscriptionCompleted(connection, payload) {
  try {
    const subscription = payload.subscription?.entity;

    if (!subscription) {
      return { success: false, error: 'Missing subscription data' };
    }

    const razorpaySubId = subscription.id;

    const [rows] = await connection.execute(
      `SELECT id, status FROM subscriptions WHERE razorpay_subscription_id = ? LIMIT 1 FOR UPDATE`,
      [razorpaySubId]
    );

    if (rows.length === 0) {
      console.warn(`⚠️ subscription.completed for unknown subscription: ${razorpaySubId}`);
      return { success: true, note: 'Subscription not found' };
    }

    const sub = rows[0];
    if (['completed', 'expired', 'refunded'].includes(sub.status)) {
      return { success: true, note: `Ignored transition ${sub.status} -> completed` };
    }

    const [updateResult] = await connection.execute(
      `UPDATE subscriptions
       SET status = 'completed', updated_at = NOW()
       WHERE id = ? AND status NOT IN ('completed', 'expired', 'refunded')`,
      [sub.id]
    );

    if (updateResult.affectedRows > 0) {
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
         VALUES (?, 'completed', 'Subscription lifecycle completed', NOW())`,
        [sub.id]
      );
    }

    console.log(`✅ Subscription completed: ${razorpaySubId}`);
    return { success: true };

  } catch (err) {
    console.error('handleSubscriptionCompleted error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle subscription.paused event
 * Enforces monotonic state-transition guard (F-22): only pauses active/pending/authenticated.
 */
async function handleSubscriptionPaused(connection, payload) {
  try {
    const subscription = payload.subscription?.entity;

    if (!subscription) {
      return { success: false, error: 'Missing subscription data' };
    }

    const razorpaySubId = subscription.id;

    const [rows] = await connection.execute(
      `SELECT id, status FROM subscriptions WHERE razorpay_subscription_id = ? LIMIT 1 FOR UPDATE`,
      [razorpaySubId]
    );

    if (rows.length === 0) {
      console.warn(`⚠️ subscription.paused for unknown subscription: ${razorpaySubId}`);
      return { success: true, note: 'Subscription not found' };
    }

    const sub = rows[0];
    if (!['active', 'pending', 'authenticated'].includes(sub.status)) {
      return { success: true, note: `Ignored transition ${sub.status} -> halted` };
    }

    const [updateResult] = await connection.execute(
      `UPDATE subscriptions
       SET status = 'halted', updated_at = NOW()
       WHERE id = ? AND status IN ('active', 'pending', 'authenticated')`,
      [sub.id]
    );

    if (updateResult.affectedRows > 0) {
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
         VALUES (?, 'paused', 'Subscription paused/halted', NOW())`,
        [sub.id]
      );
    }

    console.log(`✅ Subscription paused: ${razorpaySubId}`);
    return { success: true };

  } catch (err) {
    console.error('handleSubscriptionPaused error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle refund.processed and refund.failed events (F-05, F-16, F-22, F-34, F-37).
 * - Verified webhooks are the ONLY place that mutates payment, subscription, usage cycle, and invoice state on refund.
 * - Decision #1: coupon_redemptions is intentionally left intact on full refund.
 */
async function handleRefundUpdate(connection, payload, newStatus) {
  try {
    const refund = payload.refund?.entity;

    if (!refund) {
      return { success: false, error: 'Missing refund data' };
    }

    const razorpayRefundId = refund.id;
    const rawRefundJson = normalizeRawResponse(refund);

    // Lock refund row alone (F-37)
    const [refundRows] = await connection.execute(
      `SELECT id, payment_id, razorpay_refund_id, amount, status AS refund_status
       FROM refunds
       WHERE razorpay_refund_id = ?
       LIMIT 1
       FOR UPDATE`,
      [razorpayRefundId]
    );

    if (refundRows.length === 0) {
      return { success: false, error: `Refund ${razorpayRefundId} not found in database` };
    }

    const refundRow = refundRows[0];

    // Prevent redundant or invalid backwards transitions
    if (refundRow.refund_status === newStatus) {
      await connection.execute(
        `UPDATE refunds SET raw_response = COALESCE(?, raw_response), updated_at = NOW() WHERE id = ?`,
        [rawRefundJson, refundRow.id]
      );
      return { success: true, note: `Refund already ${newStatus}` };
    }

    if (newStatus === 'processed' && refundRow.refund_status === 'failed') {
      console.warn(`⚠️ Ignoring refund.processed for already failed refund ${razorpayRefundId}`);
      return { success: true, note: 'Ignored processed after failed' };
    }

    // Lock payment row (LEFT JOIN orders so recurring payments aren't dropped — F-37)
    const [paymentRows] = await connection.execute(
      `SELECT p.id, p.invoice_id, p.order_id, p.subscription_id, p.razorpay_payment_id,
              p.amount AS payment_amount, p.status AS payment_status,
              o.order_number
       FROM payments p
       LEFT JOIN orders o ON p.order_id = o.id
       WHERE p.id = ?
       LIMIT 1
       FOR UPDATE`,
      [refundRow.payment_id]
    );

    if (paymentRows.length === 0) {
      return { success: false, error: `Payment ${refundRow.payment_id} not found for refund ${razorpayRefundId}` };
    }

    const payment = paymentRows[0];

    // Update refund status and raw_response (F-16)
    await connection.execute(
      `UPDATE refunds
       SET status = ?, raw_response = COALESCE(?, raw_response), updated_at = NOW()
       WHERE id = ?`,
      [newStatus, rawRefundJson, refundRow.id]
    );

    console.log(`✅ Refund ${razorpayRefundId} updated to ${newStatus}`);

    const paymentPaise = Math.round(Number(payment.payment_amount) * 100);

    // ========================================
    // BRANCH A: refund.processed (F-05, F-34, F-37)
    // ========================================
    if (newStatus === 'processed') {
      const [sumRows] = await connection.execute(
        `SELECT COALESCE(SUM(amount), 0) AS total_processed
         FROM refunds
         WHERE payment_id = ? AND status = 'processed'`,
        [payment.id]
      );
      const totalProcessedPaise = Math.round(Number(sumRows[0].total_processed) * 100);
      const isFullyRefunded = totalProcessedPaise >= paymentPaise;

      if (!isFullyRefunded || payment.payment_status === 'refunded') {
        return { success: true };
      }

      // Mark payment as refunded
      await connection.execute(
        `UPDATE payments SET status = 'refunded', updated_at = NOW() WHERE id = ?`,
        [payment.id]
      );

      // Update invoice to 'refunded' only if migration 006 has been applied (F-23 / F-37)
      await invoiceModel.markRefundedIfSupported(connection, payment.invoice_id);

      // Decision #1: Intentionally leave coupon_redemptions intact on full refund.

      if (!payment.subscription_id) {
        return { success: true };
      }

      const [subRows] = await connection.execute(
        `SELECT id, plan_id, tier_level, monthly_limit, status, payment_at_risk,
                DATE_FORMAT(current_start, '%Y-%m-%d %H:%i:%s') AS current_start_str,
                DATE_FORMAT(current_end, '%Y-%m-%d %H:%i:%s') AS current_end_str,
                DATE_FORMAT(next_billing_date, '%Y-%m-%d %H:%i:%s') AS next_billing_date_str,
                DATE_FORMAT(cancelled_at, '%Y-%m-%d %H:%i:%s') AS cancelled_at_str
         FROM subscriptions
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [payment.subscription_id]
      );

      if (subRows.length === 0) {
        return { success: true };
      }

      const subSnap = subRows[0];
      const orderNumber = payment.order_number || '';
      const isUpgrade = orderNumber.startsWith('UPG-');
      const isFirstPurchase = orderNumber.startsWith('ORD-') || !isUpgrade;

      // Safety check: do not revoke/revert if a newer un-refunded upgrade exists on this subscription
      const [newerUpgrades] = await connection.execute(
        `SELECT p.id FROM payments p
         JOIN orders o ON p.order_id = o.id
         WHERE p.subscription_id = ?
           AND o.order_number LIKE 'UPG-%'
           AND p.status != 'refunded'
           AND p.id > ?
         LIMIT 1`,
        [payment.subscription_id, payment.id]
      );

      if (newerUpgrades.length > 0) {
        console.error(
          `CRITICAL: Full refund ${razorpayRefundId} processed for payment ${payment.razorpay_payment_id} while newer upgrade payment exists on subscription ${payment.subscription_id}. Manual review required.`
        );
        await connection.execute(
          `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
           VALUES (?, 'refund_review', ?, NOW())`,
          [
            payment.subscription_id,
            `Full refund ${razorpayRefundId} processed while newer upgrade exists - manual review required`,
          ]
        );
        return { success: true };
      }

      if (isFirstPurchase) {
        const [activeCycleRows] = await connection.execute(
          `SELECT id, DATE_FORMAT(cycle_end, '%Y-%m-%d %H:%i:%s') AS cycle_end_str
           FROM usage_cycles
           WHERE subscription_id = ? AND cycle_end > NOW()
           ORDER BY cycle_end DESC, id DESC
           LIMIT 1`,
          [payment.subscription_id]
        );
        const activeCycle = activeCycleRows[0] || null;

        await connection.execute(
          `UPDATE subscriptions SET status = 'refunded', updated_at = NOW() WHERE id = ?`,
          [payment.subscription_id]
        );

        await connection.execute(
          `UPDATE usage_cycles SET cycle_end = NOW(), updated_at = NOW()
           WHERE subscription_id = ? AND cycle_end > NOW()`,
          [payment.subscription_id]
        );

        const refundMeta = {
          type: 'refund_snapshot',
          kind: 'first_purchase',
          razorpay_refund_id: razorpayRefundId,
          razorpay_payment_id: payment.razorpay_payment_id,
          previous_status: subSnap.status,
          previous_current_end: subSnap.current_end_str,
          closed_cycle_id: activeCycle ? activeCycle.id : null,
          closed_cycle_end: activeCycle ? activeCycle.cycle_end_str : null,
        };

        await connection.execute(
          `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
           VALUES (?, 'refunded', ?, NOW())`,
          [
            payment.subscription_id,
            appendHistoryMeta('Full refund processed - access revoked', refundMeta),
          ]
        );
      } else if (isUpgrade) {
        const [upgradeHistRows] = await connection.execute(
          `SELECT id, old_plan_id, new_plan_id, note
           FROM subscription_history
           WHERE subscription_id = ? AND event_type = 'upgraded'
           ORDER BY changed_at DESC, id DESC`,
          [payment.subscription_id]
        );

        let matchedRow = null;
        let matchedMeta = null;
        for (const row of upgradeHistRows) {
          const meta = extractHistoryMeta(row.note);
          if (
            meta &&
            (meta.razorpay_payment_id === payment.razorpay_payment_id ||
              meta.payment_id === payment.id)
          ) {
            matchedRow = row;
            matchedMeta = meta;
            break;
          }
        }
        if (!matchedRow && upgradeHistRows.length > 0) {
          matchedRow = upgradeHistRows[0];
          matchedMeta = extractHistoryMeta(matchedRow.note);
        }

        const [activeUpgradeCycleRows] = await connection.execute(
          `SELECT id, DATE_FORMAT(cycle_end, '%Y-%m-%d %H:%i:%s') AS cycle_end_str
           FROM usage_cycles
           WHERE subscription_id = ? AND cycle_end > NOW()
           ORDER BY cycle_end DESC, id DESC
           LIMIT 1`,
          [payment.subscription_id]
        );
        const activeUpgradeCycle = activeUpgradeCycleRows[0] || null;

        // Decision #3 (Option A) standalone fresh cycle after expiry -> revoke access cleanly
        if (matchedMeta && matchedMeta.type === 'late_upgrade_fresh_cycle') {
          await connection.execute(
            `UPDATE subscriptions SET status = 'refunded', updated_at = NOW() WHERE id = ?`,
            [payment.subscription_id]
          );

          await connection.execute(
            `UPDATE usage_cycles SET cycle_end = NOW(), updated_at = NOW()
             WHERE subscription_id = ? AND cycle_end > NOW()`,
            [payment.subscription_id]
          );

          const refundMeta = {
            type: 'refund_snapshot',
            kind: 'late_upgrade',
            razorpay_refund_id: razorpayRefundId,
            razorpay_payment_id: payment.razorpay_payment_id,
            previous_status: subSnap.status,
            previous_current_end: subSnap.current_end_str,
            closed_cycle_id: activeUpgradeCycle ? activeUpgradeCycle.id : null,
            closed_cycle_end: activeUpgradeCycle ? activeUpgradeCycle.cycle_end_str : null,
          };

          await connection.execute(
            `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
             VALUES (?, 'refunded', ?, NOW())`,
            [
              payment.subscription_id,
              appendHistoryMeta('Late upgrade full refund processed - access revoked', refundMeta),
            ]
          );
          return { success: true };
        }

        // Standard upgrade refund: restore previous plan, current_end, next_billing_date & prior cycle usage (F-34)
        const targetOldPlanId = matchedMeta?.old_plan_id ?? matchedRow?.old_plan_id ?? null;
        if (!targetOldPlanId) {
          console.error(
            `CRITICAL: Upgrade refund ${razorpayRefundId} has no old_plan_id snapshot for subscription ${payment.subscription_id}`
          );
          await connection.execute(
            `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
             VALUES (?, 'refund_review', ?, NOW())`,
            [
              payment.subscription_id,
              `Upgrade refund ${razorpayRefundId} missing old plan snapshot - manual review required`,
            ]
          );
          return { success: true };
        }

        const [oldPlanRows] = await connection.execute(
          `SELECT id, tier_level, monthly_limit FROM plans WHERE id = ? LIMIT 1`,
          [targetOldPlanId]
        );
        const oldPlan = oldPlanRows[0] || null;

        const restoredPlanId = matchedMeta?.old_plan_id ?? oldPlan?.id;
        const restoredTierLevel = matchedMeta?.old_tier_level ?? oldPlan?.tier_level;
        const restoredMonthlyLimit = matchedMeta?.old_monthly_limit ?? oldPlan?.monthly_limit;

        if (!restoredPlanId || restoredTierLevel === undefined || restoredMonthlyLimit === undefined) {
          await connection.execute(
            `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
             VALUES (?, 'refund_review', ?, NOW())`,
            [
              payment.subscription_id,
              `Upgrade refund ${razorpayRefundId} could not resolve previous plan ${targetOldPlanId} - manual review required`,
            ]
          );
          return { success: true };
        }

        const previousPlanId = subSnap.plan_id;

        if (matchedMeta && matchedMeta.type === 'upgrade_snapshot') {
          await connection.execute(
            `UPDATE subscriptions
             SET plan_id = ?,
                 tier_level = ?,
                 monthly_limit = ?,
                 status = ?,
                 payment_at_risk = ?,
                 current_start = ?,
                 current_end = ?,
                 next_billing_date = ?,
                 cancelled_at = ?,
                 updated_at = NOW()
             WHERE id = ?`,
            [
              restoredPlanId,
              restoredTierLevel,
              restoredMonthlyLimit,
              matchedMeta.old_status || subSnap.status,
              matchedMeta.old_payment_at_risk ?? 0,
              matchedMeta.old_current_start,
              matchedMeta.old_current_end,
              matchedMeta.old_next_billing_date,
              matchedMeta.old_cancelled_at,
              payment.subscription_id,
            ]
          );
        } else {
          // Legacy pre-Phase-2 upgrade row without full snapshot
          await connection.execute(
            `UPDATE subscriptions
             SET plan_id = ?, tier_level = ?, monthly_limit = ?, updated_at = NOW()
             WHERE id = ?`,
            [restoredPlanId, restoredTierLevel, restoredMonthlyLimit, payment.subscription_id]
          );
        }

        // Close active upgrade usage cycle
        await connection.execute(
          `UPDATE usage_cycles SET cycle_end = NOW(), updated_at = NOW()
           WHERE subscription_id = ? AND cycle_end > NOW()`,
          [payment.subscription_id]
        );

        // Restore prior usage cycle with its original attempts_count & cycle_end (F-34)
        let restoredCycleId = null;
        if (matchedMeta?.old_cycle_id && matchedMeta?.old_cycle_end) {
          await connection.execute(
            `UPDATE usage_cycles SET cycle_end = ?, updated_at = NOW() WHERE id = ?`,
            [matchedMeta.old_cycle_end, matchedMeta.old_cycle_id]
          );
          restoredCycleId = matchedMeta.old_cycle_id;
        } else {
          await connection.execute(
            `INSERT INTO usage_cycles
             (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
             SELECT s.user_id, s.id, NOW(), s.current_end, 0, ?
             FROM subscriptions s
             WHERE s.id = ? AND s.current_end > NOW()`,
            [restoredMonthlyLimit, payment.subscription_id]
          );
        }

        const refundMeta = {
          type: 'refund_snapshot',
          kind: 'upgrade',
          razorpay_refund_id: razorpayRefundId,
          razorpay_payment_id: payment.razorpay_payment_id,
          upgrade_plan_id: previousPlanId,
          upgrade_tier_level: subSnap.tier_level,
          upgrade_monthly_limit: subSnap.monthly_limit,
          upgrade_status: subSnap.status,
          upgrade_payment_at_risk: subSnap.payment_at_risk,
          upgrade_current_start: subSnap.current_start_str,
          upgrade_current_end: subSnap.current_end_str,
          upgrade_next_billing_date: subSnap.next_billing_date_str,
          upgrade_cancelled_at: subSnap.cancelled_at_str,
          closed_upgrade_cycle_id: activeUpgradeCycle ? activeUpgradeCycle.id : null,
          closed_upgrade_cycle_end: activeUpgradeCycle ? activeUpgradeCycle.cycle_end_str : null,
          restored_old_cycle_id: restoredCycleId,
          restored_old_cycle_end: matchedMeta?.old_cycle_end || null,
        };

        await connection.execute(
          `INSERT INTO subscription_history (subscription_id, event_type, old_plan_id, new_plan_id, note, changed_at)
           VALUES (?, 'refunded', ?, ?, ?, NOW())`,
          [
            payment.subscription_id,
            previousPlanId,
            restoredPlanId,
            appendHistoryMeta('Upgrade refunded - reverted to previous plan and cycle', refundMeta),
          ]
        );
      }

      return { success: true };
    }

    // ========================================
    // BRANCH B: refund.failed (F-05, F-22)
    // ========================================
    if (newStatus === 'failed') {
      // Under webhook-only flow, pending -> failed never mutated payment/subscription/invoice/cycles.
      if (payment.payment_status !== 'refunded') {
        return { success: true };
      }

      // Include BOTH processed and pending refunds when checking if payment stays covered (F-22)
      const [sumRows] = await connection.execute(
        `SELECT COALESCE(SUM(amount), 0) AS other_refunds
         FROM refunds
         WHERE payment_id = ?
           AND status IN ('processed', 'pending')
           AND id != ?`,
        [payment.id, refundRow.id]
      );
      const otherRefundsPaise = Math.round(Number(sumRows[0].other_refunds) * 100);

      if (otherRefundsPaise >= paymentPaise) {
        return { success: true };
      }

      // Revert payment back to captured and invoice back to paid
      await connection.execute(
        `UPDATE payments SET status = 'captured', updated_at = NOW() WHERE id = ?`,
        [payment.id]
      );
      if (payment.invoice_id) {
        await invoiceModel.updateStatus(connection, payment.invoice_id, 'paid');
      }

      if (!payment.subscription_id) {
        return { success: true };
      }

      // Find exact refund_snapshot so we restore prior status & cycle without resurrecting cancelled/expired subs
      const [refundHistRows] = await connection.execute(
        `SELECT id, note
         FROM subscription_history
         WHERE subscription_id = ? AND event_type = 'refunded'
         ORDER BY changed_at DESC, id DESC`,
        [payment.subscription_id]
      );

      let refundMeta = null;
      for (const row of refundHistRows) {
        const meta = extractHistoryMeta(row.note);
        if (
          meta &&
          meta.type === 'refund_snapshot' &&
          (meta.razorpay_refund_id === razorpayRefundId ||
            meta.razorpay_payment_id === payment.razorpay_payment_id)
        ) {
          refundMeta = meta;
          break;
        }
      }

      if (!refundMeta) {
        console.warn(
          `⚠️ Refund ${razorpayRefundId} failed without refund_snapshot on subscription ${payment.subscription_id}; refusing to blindly set 'active'`
        );
        await connection.execute(
          `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
           VALUES (?, 'refund_failed', ?, NOW())`,
          [
            payment.subscription_id,
            `Refund ${razorpayRefundId} failed; no prior status snapshot found - manual review required`,
          ]
        );
        return { success: true };
      }

      const [subRows] = await connection.execute(
        `SELECT id, status,
                CASE WHEN current_end IS NOT NULL AND current_end <= NOW() THEN 1 ELSE 0 END AS is_expired
         FROM subscriptions
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [payment.subscription_id]
      );
      if (subRows.length === 0) {
        return { success: true };
      }
      const currentSub = subRows[0];

      if (refundMeta.kind === 'first_purchase' || refundMeta.kind === 'late_upgrade') {
        if (currentSub.status === 'refunded') {
          let restoredStatus = refundMeta.previous_status || 'expired';
          if (restoredStatus === 'active' && currentSub.is_expired === 1) {
            restoredStatus = 'expired';
          }

          await connection.execute(
            `UPDATE subscriptions SET status = ?, updated_at = NOW() WHERE id = ?`,
            [restoredStatus, payment.subscription_id]
          );

          if (
            refundMeta.closed_cycle_id &&
            refundMeta.closed_cycle_end &&
            ['active', 'pending', 'cancelled'].includes(restoredStatus) &&
            currentSub.is_expired === 0
          ) {
            await connection.execute(
              `UPDATE usage_cycles SET cycle_end = ?, updated_at = NOW() WHERE id = ?`,
              [refundMeta.closed_cycle_end, refundMeta.closed_cycle_id]
            );
          }

          await connection.execute(
            `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
             VALUES (?, 'refund_failed', ?, NOW())`,
            [
              payment.subscription_id,
              `Refund ${razorpayRefundId} failed - restored previous status '${restoredStatus}'`,
            ]
          );
        }
      } else if (refundMeta.kind === 'upgrade') {
        let restoredStatus = refundMeta.upgrade_status || 'expired';
        const [endCheck] = await connection.execute(
          `SELECT CASE WHEN ? IS NOT NULL AND ? <= NOW() THEN 1 ELSE 0 END AS is_expired`,
          [refundMeta.upgrade_current_end, refundMeta.upgrade_current_end]
        );
        const upgradeExpired = endCheck[0].is_expired === 1;
        if (restoredStatus === 'active' && upgradeExpired) {
          restoredStatus = 'expired';
        }

        await connection.execute(
          `UPDATE subscriptions
           SET plan_id = ?,
               tier_level = ?,
               monthly_limit = ?,
               status = ?,
               payment_at_risk = ?,
               current_start = ?,
               current_end = ?,
               next_billing_date = ?,
               cancelled_at = ?,
               updated_at = NOW()
           WHERE id = ?`,
          [
            refundMeta.upgrade_plan_id,
            refundMeta.upgrade_tier_level,
            refundMeta.upgrade_monthly_limit,
            restoredStatus,
            refundMeta.upgrade_payment_at_risk ?? 0,
            refundMeta.upgrade_current_start,
            refundMeta.upgrade_current_end,
            refundMeta.upgrade_next_billing_date,
            refundMeta.upgrade_cancelled_at,
            payment.subscription_id,
          ]
        );

        if (refundMeta.restored_old_cycle_id) {
          await connection.execute(
            `UPDATE usage_cycles SET cycle_end = NOW(), updated_at = NOW()
             WHERE id = ? AND cycle_end > NOW()`,
            [refundMeta.restored_old_cycle_id]
          );
        }

        if (
          refundMeta.closed_upgrade_cycle_id &&
          refundMeta.closed_upgrade_cycle_end &&
          ['active', 'pending', 'cancelled'].includes(restoredStatus) &&
          !upgradeExpired
        ) {
          await connection.execute(
            `UPDATE usage_cycles SET cycle_end = ?, updated_at = NOW() WHERE id = ?`,
            [refundMeta.closed_upgrade_cycle_end, refundMeta.closed_upgrade_cycle_id]
          );
        }

        await connection.execute(
          `INSERT INTO subscription_history (subscription_id, event_type, new_plan_id, note, changed_at)
           VALUES (?, 'refund_failed', ?, ?, NOW())`,
          [
            payment.subscription_id,
            refundMeta.upgrade_plan_id,
            `Upgrade refund ${razorpayRefundId} failed - restored upgrade plan and cycle`,
          ]
        );
      }
    }

    return { success: true };

  } catch (err) {
    console.error('handleRefundUpdate error:', err);
    return { success: false, error: err.message };
  }
}

// ========================================
// DISPUTE / CHARGEBACK HANDLERS (F-20)
// ========================================

/**
 * Resolve payment & subscription rows for a Razorpay dispute payload.
 */
async function findDisputeContext(connection, payload) {
  const dispute = payload.dispute?.entity;
  if (!dispute) {
    return { error: 'Missing dispute data' };
  }

  const razorpayPaymentId = dispute.payment_id || payload.payment?.entity?.id;
  if (!razorpayPaymentId) {
    return { error: 'Missing payment_id in dispute payload' };
  }

  const [paymentRows] = await connection.execute(
    `SELECT id, invoice_id, subscription_id, razorpay_payment_id, status
     FROM payments
     WHERE razorpay_payment_id = ?
     LIMIT 1
     FOR UPDATE`,
    [razorpayPaymentId]
  );

  if (paymentRows.length === 0) {
    return { dispute, razorpayPaymentId, payment: null, subscription: null };
  }

  const payment = paymentRows[0];
  let subscription = null;

  if (payment.subscription_id) {
    const [subRows] = await connection.execute(
      `SELECT id, status, payment_at_risk,
              CASE WHEN current_end IS NOT NULL AND current_end <= NOW() THEN 1 ELSE 0 END AS is_expired
       FROM subscriptions
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [payment.subscription_id]
    );
    subscription = subRows[0] || null;
  }

  return { dispute, razorpayPaymentId, payment, subscription };
}

/**
 * Handle payment.dispute.created: flag payment_at_risk and freeze access by halting active subscription.
 */
async function handleDisputeCreated(connection, payload) {
  try {
    const ctx = await findDisputeContext(connection, payload);
    if (ctx.error) return { success: false, error: ctx.error };

    if (!ctx.payment || !ctx.subscription) {
      console.warn(`⚠️ Dispute ${ctx.dispute.id} references unknown payment/subscription: ${ctx.razorpayPaymentId}`);
      return { success: true, note: 'Payment not found for dispute' };
    }

    const { dispute, razorpayPaymentId, subscription } = ctx;
    const shouldHalt = ['active', 'pending', 'cancelled'].includes(subscription.status);

    if (shouldHalt) {
      await connection.execute(
        `UPDATE subscriptions
         SET status = 'halted', payment_at_risk = 1, updated_at = NOW()
         WHERE id = ?`,
        [subscription.id]
      );
    } else {
      await connection.execute(
        `UPDATE subscriptions
         SET payment_at_risk = 1, updated_at = NOW()
         WHERE id = ?`,
        [subscription.id]
      );
    }

    const meta = {
      type: 'dispute_snapshot',
      dispute_id: dispute.id,
      razorpay_payment_id: razorpayPaymentId,
      reason_code: dispute.reason_code || null,
      amount_paise: dispute.amount ?? null,
      previous_status: subscription.status,
      previous_payment_at_risk: subscription.payment_at_risk,
    };

    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
       VALUES (?, 'dispute_created', ?, NOW())`,
      [
        subscription.id,
        appendHistoryMeta(
          `Chargeback dispute ${dispute.id} opened (${dispute.reason_code || 'unspecified'}) - access ${shouldHalt ? 'frozen' : 'flagged'}`,
          meta
        ),
      ]
    );

    console.log(`⚠️ Dispute created: ${dispute.id} for payment ${razorpayPaymentId} (sub #${subscription.id})`);
    return { success: true };
  } catch (err) {
    console.error('handleDisputeCreated error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle payment.dispute.won: clear risk flag and restore previous status if subscription is still halted.
 */
async function handleDisputeWon(connection, payload) {
  try {
    const ctx = await findDisputeContext(connection, payload);
    if (ctx.error) return { success: false, error: ctx.error };

    if (!ctx.payment || !ctx.subscription) {
      console.warn(`⚠️ Dispute won ${ctx.dispute.id} references unknown payment/subscription: ${ctx.razorpayPaymentId}`);
      return { success: true, note: 'Payment not found for dispute' };
    }

    const { dispute, razorpayPaymentId, subscription } = ctx;

    const [histRows] = await connection.execute(
      `SELECT note FROM subscription_history
       WHERE subscription_id = ? AND event_type = 'dispute_created'
       ORDER BY changed_at DESC, id DESC`,
      [subscription.id]
    );

    let disputeMeta = null;
    for (const row of histRows) {
      const meta = extractHistoryMeta(row.note);
      if (meta && meta.type === 'dispute_snapshot' && (meta.dispute_id === dispute.id || meta.razorpay_payment_id === razorpayPaymentId)) {
        disputeMeta = meta;
        break;
      }
    }

    let restoredStatus = subscription.status;
    if (subscription.status === 'halted' && disputeMeta?.previous_status) {
      restoredStatus = disputeMeta.previous_status;
      if (restoredStatus === 'active' && subscription.is_expired === 1) {
        restoredStatus = 'expired';
      }
    }

    await connection.execute(
      `UPDATE subscriptions
       SET status = ?, payment_at_risk = 0, updated_at = NOW()
       WHERE id = ?`,
      [restoredStatus, subscription.id]
    );

    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
       VALUES (?, 'dispute_won', ?, NOW())`,
      [
        subscription.id,
        `Chargeback dispute ${dispute.id} won - risk cleared, status set to '${restoredStatus}'`,
      ]
    );

    console.log(`✅ Dispute won: ${dispute.id} for payment ${razorpayPaymentId} (sub #${subscription.id} -> ${restoredStatus})`);
    return { success: true };
  } catch (err) {
    console.error('handleDisputeWon error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle payment.dispute.lost: revoke access, close usage cycle, mark payment/invoice refunded.
 */
async function handleDisputeLost(connection, payload) {
  try {
    const ctx = await findDisputeContext(connection, payload);
    if (ctx.error) return { success: false, error: ctx.error };

    if (!ctx.payment || !ctx.subscription) {
      console.warn(`⚠️ Dispute lost ${ctx.dispute.id} references unknown payment/subscription: ${ctx.razorpayPaymentId}`);
      return { success: true, note: 'Payment not found for dispute' };
    }

    const { dispute, razorpayPaymentId, payment, subscription } = ctx;

    await connection.execute(
      `UPDATE payments SET status = 'refunded', updated_at = NOW() WHERE id = ?`,
      [payment.id]
    );

    await invoiceModel.markRefundedIfSupported(connection, payment.invoice_id);

    const [newerUpgrades] = await connection.execute(
      `SELECT p.id FROM payments p
       JOIN orders o ON p.order_id = o.id
       WHERE p.subscription_id = ?
         AND o.order_number LIKE 'UPG-%'
         AND p.status != 'refunded'
         AND p.id > ?
       LIMIT 1`,
      [subscription.id, payment.id]
    );

    if (newerUpgrades.length > 0) {
      await connection.execute(
        `UPDATE subscriptions SET payment_at_risk = 1, updated_at = NOW() WHERE id = ?`,
        [subscription.id]
      );
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
         VALUES (?, 'dispute_lost', ?, NOW())`,
        [
          subscription.id,
          `Chargeback dispute ${dispute.id} lost for payment ${razorpayPaymentId} while newer upgrade exists - manual review required`,
        ]
      );
      return { success: true };
    }

    await connection.execute(
      `UPDATE subscriptions
       SET status = 'refunded', payment_at_risk = 0, updated_at = NOW()
       WHERE id = ?`,
      [subscription.id]
    );

    await connection.execute(
      `UPDATE usage_cycles
       SET cycle_end = NOW(), updated_at = NOW()
       WHERE subscription_id = ? AND cycle_end > NOW()`,
      [subscription.id]
    );

    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
       VALUES (?, 'dispute_lost', ?, NOW())`,
      [
        subscription.id,
        `Chargeback dispute ${dispute.id} lost for payment ${razorpayPaymentId} - access revoked`,
      ]
    );

    console.log(`⚠️ Dispute lost: ${dispute.id} for payment ${razorpayPaymentId} (sub #${subscription.id} revoked)`);
    return { success: true };
  } catch (err) {
    console.error('handleDisputeLost error:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Handle payment.dispute.closed: delegates to won/lost based on dispute.status, or logs outcome.
 */
async function handleDisputeClosed(connection, payload) {
  try {
    const dispute = payload.dispute?.entity;
    if (!dispute) {
      return { success: false, error: 'Missing dispute data' };
    }

    if (dispute.status === 'won') {
      return handleDisputeWon(connection, payload);
    }
    if (dispute.status === 'lost') {
      return handleDisputeLost(connection, payload);
    }

    const ctx = await findDisputeContext(connection, payload);
    if (ctx.subscription) {
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, note, changed_at)
         VALUES (?, 'dispute_closed', ?, NOW())`,
        [
          ctx.subscription.id,
          `Chargeback dispute ${dispute.id} closed with status '${dispute.status || 'unknown'}'`,
        ]
      );
    }

    return { success: true, note: `Dispute closed (${dispute.status || 'unknown'})` };
  } catch (err) {
    console.error('handleDisputeClosed error:', err);
    return { success: false, error: err.message };
  }
}
