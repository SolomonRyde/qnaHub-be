const crypto = require('crypto');
const planModel = require('../models/planModel');
const invoiceModel = require('../models/invoiceModel');
const couponRedemptionModel = require('../models/couponRedemptionModel');
const { calculateUpgradeExpiry } = require('../utils/upgradeExpiry');

const HISTORY_META_MARKER = ' | META:';

/**
 * Append structured JSON metadata to a human-readable subscription_history note
 * without requiring schema changes.
 */
function appendHistoryMeta(text, meta) {
  return `${text}${HISTORY_META_MARKER}${JSON.stringify(meta)}`;
}

/**
 * Extract structured JSON metadata previously appended with appendHistoryMeta.
 */
function extractHistoryMeta(note) {
  if (!note || typeof note !== 'string') return null;
  const idx = note.lastIndexOf(HISTORY_META_MARKER);
  if (idx === -1) return null;
  try {
    return JSON.parse(note.slice(idx + HISTORY_META_MARKER.length));
  } catch {
    return null;
  }
}

/**
 * Normalize raw gateway response to valid JSON string or null.
 */
function normalizeRawResponse(rawResponse) {
  if (rawResponse === undefined || rawResponse === null) return null;
  if (typeof rawResponse === 'string') {
    try {
      JSON.parse(rawResponse);
      return rawResponse;
    } catch {
      return JSON.stringify({ raw: rawResponse });
    }
  }
  return JSON.stringify(rawResponse);
}

/**
 * Verify captured Razorpay payment amount (paise) and currency against DB order (F-09).
 */
function verifyPaymentAmountAndCurrency(order, paymentAmountPaise, paymentCurrency) {
  const expectedPaise = Math.round(Number(order.amount) * 100);
  const expectedCurrency = String(order.currency || 'INR').toUpperCase();

  const hasValidAmount =
    paymentAmountPaise !== undefined &&
    paymentAmountPaise !== null &&
    Number.isInteger(Number(paymentAmountPaise));
  const actualPaise = hasValidAmount ? Number(paymentAmountPaise) : null;
  const actualCurrency = paymentCurrency ? String(paymentCurrency).toUpperCase() : null;

  if (actualPaise === null || !actualCurrency) {
    return {
      valid: false,
      reason: `Missing captured payment amount/currency for order ${order.order_number} (expected ${expectedPaise} ${expectedCurrency}, got ${actualPaise} ${actualCurrency})`,
      expectedPaise,
      actualPaise,
      expectedCurrency,
      actualCurrency,
    };
  }

  if (actualPaise !== expectedPaise || actualCurrency !== expectedCurrency) {
    return {
      valid: false,
      reason: `Payment mismatch for order ${order.order_number}: expected ${expectedPaise} ${expectedCurrency}, got ${actualPaise} ${actualCurrency}`,
      expectedPaise,
      actualPaise,
      expectedCurrency,
      actualCurrency,
    };
  }

  return {
    valid: true,
    expectedPaise,
    expectedCurrency,
  };
}

/**
 * Verify Razorpay signature using timing-safe comparison
 * @param {string} razorpay_order_id
 * @param {string} razorpay_payment_id
 * @param {string} razorpay_signature
 * @returns {boolean}
 */
function verifyRazorpaySignature(razorpay_order_id, razorpay_payment_id, razorpay_signature) {
  try {
    const secret = process.env.RAZORPAY_KEY_SECRET;
    if (!secret || !razorpay_signature || typeof razorpay_signature !== 'string') {
      console.error('Signature verification failed: missing secret or signature');
      return false;
    }

    const expectedSignature = crypto
      .createHmac('sha256', secret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const expectedBuf = Buffer.from(expectedSignature, 'hex');
    const receivedBuf = Buffer.from(razorpay_signature, 'hex');

    // Compare Buffer byte lengths before timingSafeEqual (F-42)
    if (
      expectedBuf.length !== receivedBuf.length ||
      Buffer.byteLength(expectedSignature, 'utf8') !== Buffer.byteLength(razorpay_signature, 'utf8')
    ) {
      console.error('Signature verification failed: length mismatch');
      return false;
    }

    const isValid = crypto.timingSafeEqual(expectedBuf, receivedBuf);

    if (!isValid) {
      console.error('Signature verification failed: signature mismatch');
    }

    return isValid;
  } catch (err) {
    console.error('Signature verification error:', err.message);
    return false;
  }
}

/**
 * Fulfill a first-time purchase order (order_number starts with 'ORD-' or no prefix)
 * Idempotent: returns success with newlyFulfilled=false if already fulfilled
 *
 * @param {Connection} connection - MySQL connection with active transaction
 * @param {Object} params
 * @param {string} params.razorpay_order_id
 * @param {string} params.razorpay_payment_id
 * @param {string|null} params.razorpay_signature
 * @param {number} params.payment_amount_paise - Captured payment amount in paise from Razorpay webhook
 * @param {string} params.payment_currency - Captured payment currency from Razorpay webhook
 * @param {string|null} params.method - Payment method from webhook
 * @param {string|Object|null} params.raw_response - Raw response JSON from webhook
 * @returns {Promise<{success: boolean, newlyFulfilled?: boolean, subscription?: Object, emailContext?: Object, code?: string, retryable?: boolean, error?: string, message?: string}>}
 */
async function fulfillPurchaseOrder(connection, {
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature = null,
  payment_amount_paise,
  payment_currency,
  method = null,
  raw_response = null,
}) {
  // Lock order row
  const [orders] = await connection.execute(
    'SELECT * FROM orders WHERE razorpay_order_id = ? LIMIT 1 FOR UPDATE',
    [razorpay_order_id]
  );

  if (orders.length === 0) {
    throw new Error('Order not found');
  }

  const order = orders[0];

  // F-19: Lock users row before existingPayments/activeSubs check so two concurrent
  // ORD- captures for the same user cannot both see activeSubs.length === 0.
  await connection.execute(
    'SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
    [order.user_id]
  );

  // Check if already fulfilled (payment exists with this razorpay_payment_id)
  const [existingPayments] = await connection.execute(
    'SELECT id, subscription_id FROM payments WHERE razorpay_payment_id = ? LIMIT 1',
    [razorpay_payment_id]
  );

  if (existingPayments.length > 0) {
    const [subs] = await connection.execute(
      'SELECT * FROM subscriptions WHERE id = ? LIMIT 1',
      [existingPayments[0].subscription_id]
    );

    return {
      success: true,
      newlyFulfilled: false,
      subscription: subs[0],
      message: 'Order already processed'
    };
  }

  // Verify captured amount & currency against server order (F-09)
  const amountCheck = verifyPaymentAmountAndCurrency(order, payment_amount_paise, payment_currency);
  if (!amountCheck.valid) {
    console.error(`CRITICAL AMOUNT/CURRENCY MISMATCH: ${amountCheck.reason}`, {
      razorpay_order_id,
      razorpay_payment_id,
      user_id: order.user_id,
    });
    return {
      success: false,
      retryable: false,
      code: 'AMOUNT_CURRENCY_MISMATCH',
      error: amountCheck.reason,
    };
  }

  const safeMethod = method || null;
  const safeRawResponse = normalizeRawResponse(raw_response);
  const orderAmount = Number(order.amount);
  const discountAmount = Number(order.discount_amount || 0);
  const invoiceSubtotal = Math.round((orderAmount + discountAmount) * 100) / 100;

  // Get plan details using the active transaction connection (F-37)
  const plan = await planModel.getById(order.plan_id, connection);
  if (!plan) {
    throw new Error('Plan not found');
  }

  // Check for active paid subscription (duplicate purchase detection)
  const [activeSubs] = await connection.execute(
    `SELECT id, tier_level FROM subscriptions
     WHERE user_id = ?
       AND status IN ('active', 'pending', 'cancelled')
       AND tier_level > 0
       AND (current_end IS NULL OR current_end > NOW())
     LIMIT 1`,
    [order.user_id]
  );

  if (activeSubs.length > 0) {
    // User already has active paid subscription - duplicate purchase
    // Record payment + invoice but flag for manual review (no activation email)
    const [paymentResult] = await connection.execute(
      `INSERT INTO payments
       (order_id, subscription_id, razorpay_payment_id, razorpay_signature,
        signature_verified, amount, status, method, raw_response, captured_at)
       VALUES (?, ?, ?, ?, 1, ?, 'captured', ?, ?, NOW())`,
      [order.id, activeSubs[0].id, razorpay_payment_id, razorpay_signature,
       orderAmount, safeMethod, safeRawResponse]
    );

    const paymentId = paymentResult.insertId;

    // Create invoice with pre-discount subtotal (F-23)
    const invoiceId = await invoiceModel.create(connection, {
      subscription_id: activeSubs[0].id,
      razorpay_invoice_id: null,
      subtotal: invoiceSubtotal,
      tax_amount: 0,
      discount_amount: discountAmount,
      amount: orderAmount,
      billing_period_start: null,
      billing_period_end: null,
    });

    // Link invoice to payment
    await connection.execute(
      'UPDATE payments SET invoice_id = ? WHERE id = ?',
      [invoiceId, paymentId]
    );

    // Mark duplicate order as 'paid' since payment was captured & recorded (F-39)
    await connection.execute(
      'UPDATE orders SET status = ?, updated_at = NOW() WHERE id = ?',
      ['paid', order.id]
    );

    // Add subscription history note
    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, note)
       VALUES (?, 'payment_received', ?)`,
      [activeSubs[0].id, `Duplicate purchase (${order.order_number}) - needs manual refund review`]
    );

    console.error(`DUPLICATE PURCHASE DETECTED: User ${order.user_id} purchased plan ${order.plan_id} but already has active paid subscription`);

    const [sub] = await connection.execute(
      'SELECT * FROM subscriptions WHERE id = ?',
      [activeSubs[0].id]
    );

    return {
      success: true,
      newlyFulfilled: true,
      isDuplicatePurchase: true,
      subscription: sub[0],
      message: 'Payment recorded - duplicate purchase flagged for review'
    };
  }

  // Mark Free subscription as completed if exists (and record history — F-33)
  const [freeSubs] = await connection.execute(
    `SELECT id, plan_id FROM subscriptions
     WHERE user_id = ?
       AND tier_level = 0
       AND status = 'active'
     LIMIT 1
     FOR UPDATE`,
    [order.user_id]
  );

  if (freeSubs.length > 0) {
    await connection.execute(
      'UPDATE subscriptions SET status = ?, updated_at = NOW() WHERE id = ?',
      ['completed', freeSubs[0].id]
    );
    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, old_plan_id, new_plan_id, note)
       VALUES (?, 'completed', ?, ?, ?)`,
      [
        freeSubs[0].id,
        freeSubs[0].plan_id,
        plan.id,
        `Completed upon purchase of ${plan.name} (${order.order_number})`,
      ]
    );
  }

  // Create new subscription with SQL-computed dates
  const [subResult] = await connection.execute(
    `INSERT INTO subscriptions
     (user_id, plan_id, tier_level, monthly_limit, status,
      current_start, current_end, next_billing_date, auto_renew, coupon_id, discount_amount)
     VALUES (?, ?, ?, ?, 'active', NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY), NULL, 0, ?, ?)`,
    [order.user_id, order.plan_id, plan.tier_level, plan.monthly_limit,
     order.coupon_id, discountAmount]
  );

  const subscriptionId = subResult.insertId;

  // Read back the computed dates
  const [newSub] = await connection.execute(
    'SELECT current_start, current_end FROM subscriptions WHERE id = ?',
    [subscriptionId]
  );

  const { current_start, current_end } = newSub[0];

  // Create usage cycle with exact same dates
  await connection.execute(
    `INSERT INTO usage_cycles
     (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [order.user_id, subscriptionId, current_start, current_end, plan.monthly_limit]
  );

  // F-12b & F-19: Re-check coupon usage_limit_total and per-user redemption under lock at fulfillment.
  // Decision #1: coupon_redemptions stays permanently consumed on full refund.
  let couponReviewNote = null;
  if (order.coupon_id) {
    const [couponRows] = await connection.execute(
      `SELECT id, code, usage_limit_total FROM coupons WHERE id = ? LIMIT 1 FOR UPDATE`,
      [order.coupon_id]
    );
    const coupon = couponRows[0] || null;

    const [existingRedemptions] = await connection.execute(
      `SELECT id, subscription_id FROM coupon_redemptions
       WHERE coupon_id = ? AND user_id = ?
       LIMIT 1`,
      [order.coupon_id, order.user_id]
    );

    if (existingRedemptions.length > 0 && Number(existingRedemptions[0].subscription_id) !== Number(subscriptionId)) {
      console.error(
        `CRITICAL: Coupon ${coupon?.code || order.coupon_id} already redeemed by user ${order.user_id} on subscription #${existingRedemptions[0].subscription_id}; late order ${order.order_number} captured for subscription #${subscriptionId}`
      );
      couponReviewNote = `Coupon ${coupon?.code || order.coupon_id} already redeemed on subscription #${existingRedemptions[0].subscription_id} - manual review required (${order.order_number})`;
    } else {
      if (coupon && coupon.usage_limit_total !== null) {
        const [countRows] = await connection.execute(
          `SELECT COUNT(*) AS used FROM coupon_redemptions WHERE coupon_id = ?`,
          [order.coupon_id]
        );
        const totalUsed = countRows[0].used;
        if (totalUsed >= coupon.usage_limit_total) {
          console.error(
            `CRITICAL: Coupon ${coupon.code} exceeded usage_limit_total (${totalUsed}/${coupon.usage_limit_total}) on late capture of order ${order.order_number}`
          );
          couponReviewNote = `Coupon ${coupon.code} exceeded usage_limit_total (${totalUsed}/${coupon.usage_limit_total}) on delayed capture - manual review required (${order.order_number})`;
        }
      }

      await couponRedemptionModel.record(connection, {
        coupon_id: order.coupon_id,
        user_id: order.user_id,
        subscription_id: subscriptionId,
        discount_applied: discountAmount
      });
    }
  }

  // Create payment record
  const [paymentResult] = await connection.execute(
    `INSERT INTO payments
     (order_id, subscription_id, razorpay_payment_id, razorpay_signature,
      signature_verified, amount, status, method, raw_response, captured_at)
     VALUES (?, ?, ?, ?, 1, ?, 'captured', ?, ?, NOW())`,
    [order.id, subscriptionId, razorpay_payment_id, razorpay_signature,
     orderAmount, safeMethod, safeRawResponse]
  );

  const paymentId = paymentResult.insertId;

  // Create invoice with pre-discount subtotal (F-23)
  const invoiceId = await invoiceModel.create(connection, {
    subscription_id: subscriptionId,
    razorpay_invoice_id: null,
    subtotal: invoiceSubtotal,
    tax_amount: 0,
    discount_amount: discountAmount,
    amount: orderAmount,
    billing_period_start: current_start,
    billing_period_end: current_end,
  });

  // Link invoice to payment
  await connection.execute(
    'UPDATE payments SET invoice_id = ? WHERE id = ?',
    [invoiceId, paymentId]
  );

  // Update order status
  await connection.execute(
    'UPDATE orders SET status = ? WHERE id = ?',
    ['paid', order.id]
  );

  // Insert subscription history
  await connection.execute(
    `INSERT INTO subscription_history (subscription_id, event_type, new_plan_id, note)
     VALUES (?, 'created', ?, 'First-time subscription purchase')`,
    [subscriptionId, plan.id]
  );

  if (couponReviewNote) {
    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, note)
       VALUES (?, 'coupon_review', ?)`,
      [subscriptionId, couponReviewNote]
    );
  }

  // Get full subscription for return
  const [subscription] = await connection.execute(
    'SELECT * FROM subscriptions WHERE id = ?',
    [subscriptionId]
  );

  return {
    success: true,
    newlyFulfilled: true,
    subscription: subscription[0],
    emailContext: {
      type: 'purchase',
      amount: orderAmount,
      planName: plan.name,
      orderNumber: order.order_number,
    },
  };
}

/**
 * Fulfill an upgrade order (order_number starts with 'UPG-')
 * Idempotent: returns success with newlyFulfilled=false if already fulfilled
 *
 * Decision #3 (Option A, F-11): If the old paid plan has expired before the UPG- webhook arrives,
 * fulfill it as a fresh 30-day cycle on the upgraded plan starting today, record payment + invoice,
 * trigger email, and return success (HTTP 200, no 500 retry loop).
 *
 * @param {Connection} connection - MySQL connection with active transaction
 * @param {Object} params
 * @param {string} params.razorpay_order_id
 * @param {string} params.razorpay_payment_id
 * @param {string|null} params.razorpay_signature
 * @param {number} params.payment_amount_paise - Captured payment amount in paise from Razorpay webhook
 * @param {string} params.payment_currency - Captured payment currency from Razorpay webhook
 * @param {string|null} params.method
 * @param {string|Object|null} params.raw_response
 * @returns {Promise<{success: boolean, newlyFulfilled?: boolean, lateUpgradeFreshCycle?: boolean, subscription?: Object, emailContext?: Object, code?: string, retryable?: boolean, error?: string, message?: string}>}
 */
async function fulfillUpgradeOrder(connection, {
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature = null,
  payment_amount_paise,
  payment_currency,
  method = null,
  raw_response = null,
}) {
  // Lock order row and verify it's an upgrade order
  const [orders] = await connection.execute(
    `SELECT * FROM orders
     WHERE razorpay_order_id = ?
       AND order_number LIKE 'UPG-%'
     LIMIT 1 FOR UPDATE`,
    [razorpay_order_id]
  );

  if (orders.length === 0) {
    throw new Error('Upgrade order not found');
  }

  const order = orders[0];

  // Lock users row to keep lock ordering consistent with fulfillPurchaseOrder (orders -> users -> subscriptions)
  await connection.execute(
    'SELECT id FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
    [order.user_id]
  );

  // Check if already fulfilled
  const [existingPayments] = await connection.execute(
    'SELECT id, subscription_id FROM payments WHERE razorpay_payment_id = ? LIMIT 1',
    [razorpay_payment_id]
  );

  if (existingPayments.length > 0) {
    const [subs] = await connection.execute(
      'SELECT * FROM subscriptions WHERE id = ? LIMIT 1',
      [existingPayments[0].subscription_id]
    );

    return {
      success: true,
      newlyFulfilled: false,
      subscription: subs[0],
      message: 'Upgrade already processed'
    };
  }

  // Verify captured amount & currency against server order (F-09)
  const amountCheck = verifyPaymentAmountAndCurrency(order, payment_amount_paise, payment_currency);
  if (!amountCheck.valid) {
    console.error(`CRITICAL AMOUNT/CURRENCY MISMATCH (UPGRADE): ${amountCheck.reason}`, {
      razorpay_order_id,
      razorpay_payment_id,
      user_id: order.user_id,
    });
    return {
      success: false,
      retryable: false,
      code: 'AMOUNT_CURRENCY_MISMATCH',
      error: amountCheck.reason,
    };
  }

  const safeMethod = method || null;
  const safeRawResponse = normalizeRawResponse(raw_response);
  const orderAmount = Number(order.amount);
  const discountAmount = Number(order.discount_amount || 0);
  const invoiceSubtotal = Math.round((orderAmount + discountAmount) * 100) / 100;

  // Fetch target plan inside transaction (F-37)
  const newPlan = await planModel.getById(order.plan_id, connection);
  if (!newPlan) {
    throw new Error('Plan not found');
  }

  // Get active unexpired paid subscription with lock
  const [subs] = await connection.execute(
    `SELECT * FROM subscriptions
     WHERE user_id = ?
       AND status IN ('active', 'pending', 'cancelled')
       AND current_end > NOW()
     ORDER BY tier_level DESC
     LIMIT 1 FOR UPDATE`,
    [order.user_id]
  );

  // Decision #3 (Option A, F-11): Old plan expired before late UPG- webhook arrived ->
  // activate a fresh 30-day cycle on the upgraded plan starting today.
  if (subs.length === 0) {
    // Mark any active Free subscription as completed (and record history — F-33)
    const [freeSubs] = await connection.execute(
      `SELECT id, plan_id FROM subscriptions
       WHERE user_id = ?
         AND tier_level = 0
         AND status = 'active'
       LIMIT 1
       FOR UPDATE`,
      [order.user_id]
    );

    if (freeSubs.length > 0) {
      await connection.execute(
        'UPDATE subscriptions SET status = ?, updated_at = NOW() WHERE id = ?',
        ['completed', freeSubs[0].id]
      );
      await connection.execute(
        `INSERT INTO subscription_history (subscription_id, event_type, old_plan_id, new_plan_id, note)
         VALUES (?, 'completed', ?, ?, ?)`,
        [
          freeSubs[0].id,
          freeSubs[0].plan_id,
          newPlan.id,
          `Completed upon late upgrade to ${newPlan.name} (${order.order_number})`,
        ]
      );
    }

    const [subResult] = await connection.execute(
      `INSERT INTO subscriptions
       (user_id, plan_id, tier_level, monthly_limit, status,
        current_start, current_end, next_billing_date, auto_renew, coupon_id, discount_amount)
       VALUES (?, ?, ?, ?, 'active', NOW(), DATE_ADD(NOW(), INTERVAL 30 DAY), NULL, 0, NULL, ?)`,
      [order.user_id, newPlan.id, newPlan.tier_level, newPlan.monthly_limit, discountAmount]
    );

    const subscriptionId = subResult.insertId;

    const [freshSubDates] = await connection.execute(
      'SELECT current_start, current_end FROM subscriptions WHERE id = ?',
      [subscriptionId]
    );
    const { current_start, current_end } = freshSubDates[0];

    await connection.execute(
      `INSERT INTO usage_cycles
       (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
       VALUES (?, ?, ?, ?, 0, ?)`,
      [order.user_id, subscriptionId, current_start, current_end, newPlan.monthly_limit]
    );

    const [paymentResult] = await connection.execute(
      `INSERT INTO payments
       (order_id, subscription_id, razorpay_payment_id, razorpay_signature,
        signature_verified, amount, status, method, raw_response, captured_at)
       VALUES (?, ?, ?, ?, 1, ?, 'captured', ?, ?, NOW())`,
      [order.id, subscriptionId, razorpay_payment_id, razorpay_signature,
       orderAmount, safeMethod, safeRawResponse]
    );

    const paymentId = paymentResult.insertId;

    const invoiceId = await invoiceModel.create(connection, {
      subscription_id: subscriptionId,
      razorpay_invoice_id: null,
      subtotal: invoiceSubtotal,
      tax_amount: 0,
      discount_amount: discountAmount,
      amount: orderAmount,
      billing_period_start: current_start,
      billing_period_end: current_end,
    });

    await connection.execute(
      'UPDATE payments SET invoice_id = ? WHERE id = ?',
      [invoiceId, paymentId]
    );

    await connection.execute(
      'UPDATE orders SET status = ? WHERE id = ?',
      ['paid', order.id]
    );

    const lateUpgradeNote = appendHistoryMeta(
      `Late upgrade webhook after plan expiry - activated fresh 30-day cycle on ${newPlan.name}`,
      {
        type: 'late_upgrade_fresh_cycle',
        order_id: order.id,
        order_number: order.order_number,
        payment_id: paymentId,
        razorpay_payment_id,
      }
    );

    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, new_plan_id, note)
       VALUES (?, 'upgraded', ?, ?)`,
      [subscriptionId, newPlan.id, lateUpgradeNote]
    );

    const [finalSub] = await connection.execute(
      'SELECT * FROM subscriptions WHERE id = ?',
      [subscriptionId]
    );

    console.log(`ℹ️ Late upgrade order ${order.order_number} fulfilled as fresh 30-day cycle (sub #${subscriptionId})`);

    return {
      success: true,
      newlyFulfilled: true,
      lateUpgradeFreshCycle: true,
      subscription: finalSub[0],
      emailContext: {
        type: 'upgrade',
        oldPlanName: 'Previous Plan (Expired)',
        newPlanName: newPlan.name,
        amountCharged: orderAmount,
        newExpiry: finalSub[0].current_end,
      },
    };
  }

  const subscription = subs[0];

  // Get old plan details including inactive plans so legacy deactivated plans don't break upgrades (F-37, F-39)
  const oldPlan = await planModel.getByIdIncludingInactive(subscription.plan_id, connection);
  if (!oldPlan) {
    throw new Error('Plan not found');
  }

  // Re-validate upgrade direction (F-39): if a late UPG- webhook arrives after the user
  // already upgraded to an equal or higher tier, record payment + invoice for manual review
  // instead of downgrading or looping with HTTP 500.
  if (newPlan.tier_level <= oldPlan.tier_level) {
    const [paymentResult] = await connection.execute(
      `INSERT INTO payments
       (order_id, subscription_id, razorpay_payment_id, razorpay_signature,
        signature_verified, amount, status, method, raw_response, captured_at)
       VALUES (?, ?, ?, ?, 1, ?, 'captured', ?, ?, NOW())`,
      [order.id, subscription.id, razorpay_payment_id, razorpay_signature,
       orderAmount, safeMethod, safeRawResponse]
    );

    const paymentId = paymentResult.insertId;

    const invoiceId = await invoiceModel.create(connection, {
      subscription_id: subscription.id,
      razorpay_invoice_id: null,
      subtotal: invoiceSubtotal,
      tax_amount: 0,
      discount_amount: discountAmount,
      amount: orderAmount,
      billing_period_start: null,
      billing_period_end: null,
    });

    await connection.execute(
      'UPDATE payments SET invoice_id = ? WHERE id = ?',
      [invoiceId, paymentId]
    );

    await connection.execute(
      'UPDATE orders SET status = ?, updated_at = NOW() WHERE id = ?',
      ['paid', order.id]
    );

    await connection.execute(
      `INSERT INTO subscription_history (subscription_id, event_type, old_plan_id, new_plan_id, note)
       VALUES (?, 'payment_received', ?, ?, ?)`,
      [
        subscription.id,
        oldPlan.id,
        newPlan.id,
        `Late upgrade order ${order.order_number} blocked (current tier ${oldPlan.tier_level} >= target tier ${newPlan.tier_level}) - needs manual refund review`,
      ]
    );

    console.error(
      `CRITICAL: Blocked downgrade on late upgrade ${order.order_number} (user ${order.user_id}, current tier ${oldPlan.tier_level} >= target tier ${newPlan.tier_level})`
    );

    const [currentSubRows] = await connection.execute(
      'SELECT * FROM subscriptions WHERE id = ?',
      [subscription.id]
    );

    return {
      success: true,
      newlyFulfilled: true,
      isDowngradeBlocked: true,
      subscription: currentSubRows[0],
      message: 'Payment recorded - late upgrade to equal/lower tier flagged for review',
    };
  }

  // Snapshot pre-upgrade subscription & active cycle for clean refund rollback (F-34)
  const [subSnapRows] = await connection.execute(
    `SELECT id, plan_id, tier_level, monthly_limit, status, payment_at_risk,
            DATE_FORMAT(current_start, '%Y-%m-%d %H:%i:%s') AS current_start_str,
            DATE_FORMAT(current_end, '%Y-%m-%d %H:%i:%s') AS current_end_str,
            DATE_FORMAT(next_billing_date, '%Y-%m-%d %H:%i:%s') AS next_billing_date_str,
            DATE_FORMAT(cancelled_at, '%Y-%m-%d %H:%i:%s') AS cancelled_at_str
     FROM subscriptions
     WHERE id = ?`,
    [subscription.id]
  );
  const prevSub = subSnapRows[0];

  const [prevCycleRows] = await connection.execute(
    `SELECT id, attempts_count, monthly_limit,
            DATE_FORMAT(cycle_start, '%Y-%m-%d %H:%i:%s') AS cycle_start_str,
            DATE_FORMAT(cycle_end, '%Y-%m-%d %H:%i:%s') AS cycle_end_str
     FROM usage_cycles
     WHERE subscription_id = ? AND cycle_end > NOW()
     ORDER BY cycle_end DESC, id DESC
     LIMIT 1`,
    [subscription.id]
  );
  const prevCycle = prevCycleRows[0] || null;

  // Calculate new expiry (Decision #2: keep flat-30 IST calendar grace formula)
  const upgradeCalculation = calculateUpgradeExpiry(new Date());
  const totalDays = upgradeCalculation.total_days;

  // Update subscription with SQL-computed expiry and clear cancelled_at/payment_at_risk (F-39)
  await connection.execute(
    `UPDATE subscriptions
     SET plan_id = ?,
         tier_level = ?,
         monthly_limit = ?,
         current_start = NOW(),
         current_end = DATE_ADD(NOW(), INTERVAL ? DAY),
         next_billing_date = DATE_ADD(NOW(), INTERVAL ? DAY),
         status = 'active',
         cancelled_at = NULL,
         payment_at_risk = 0,
         updated_at = NOW()
     WHERE id = ?`,
    [newPlan.id, newPlan.tier_level, newPlan.monthly_limit, totalDays, totalDays, subscription.id]
  );

  // Read back both current_start and current_end so usage_cycles matches exactly
  const [updatedSub] = await connection.execute(
    'SELECT current_start, current_end FROM subscriptions WHERE id = ?',
    [subscription.id]
  );
  const { current_start: newCurrentStart, current_end: newCurrentEnd } = updatedSub[0];

  // Close old usage cycle
  await connection.execute(
    `UPDATE usage_cycles
     SET cycle_end = NOW()
     WHERE subscription_id = ? AND cycle_end > NOW()`,
    [subscription.id]
  );

  // Create new usage cycle
  await connection.execute(
    `INSERT INTO usage_cycles
     (user_id, subscription_id, cycle_start, cycle_end, attempts_count, monthly_limit)
     VALUES (?, ?, ?, ?, 0, ?)`,
    [order.user_id, subscription.id, newCurrentStart, newCurrentEnd, newPlan.monthly_limit]
  );

  // Create payment record
  const [paymentResult] = await connection.execute(
    `INSERT INTO payments
     (order_id, subscription_id, razorpay_payment_id, razorpay_signature,
      signature_verified, amount, status, method, raw_response, captured_at)
     VALUES (?, ?, ?, ?, 1, ?, 'captured', ?, ?, NOW())`,
    [order.id, subscription.id, razorpay_payment_id, razorpay_signature,
     orderAmount, safeMethod, safeRawResponse]
  );

  const paymentId = paymentResult.insertId;

  // Create invoice with pre-discount subtotal (F-23)
  const invoiceId = await invoiceModel.create(connection, {
    subscription_id: subscription.id,
    razorpay_invoice_id: null,
    subtotal: invoiceSubtotal,
    tax_amount: 0,
    discount_amount: discountAmount,
    amount: orderAmount,
    billing_period_start: newCurrentStart,
    billing_period_end: newCurrentEnd,
  });

  // Link invoice to payment
  await connection.execute(
    'UPDATE payments SET invoice_id = ? WHERE id = ?',
    [invoiceId, paymentId]
  );

  // Update order status
  await connection.execute(
    'UPDATE orders SET status = ? WHERE id = ?',
    ['paid', order.id]
  );

  // Insert subscription history with pre-upgrade snapshot (F-34)
  const upgradeMeta = {
    type: 'upgrade_snapshot',
    order_id: order.id,
    order_number: order.order_number,
    payment_id: paymentId,
    razorpay_payment_id,
    old_plan_id: prevSub.plan_id,
    old_tier_level: prevSub.tier_level,
    old_monthly_limit: prevSub.monthly_limit,
    old_status: prevSub.status,
    old_payment_at_risk: prevSub.payment_at_risk,
    old_current_start: prevSub.current_start_str,
    old_current_end: prevSub.current_end_str,
    old_next_billing_date: prevSub.next_billing_date_str,
    old_cancelled_at: prevSub.cancelled_at_str,
    old_cycle_id: prevCycle ? prevCycle.id : null,
    old_cycle_start: prevCycle ? prevCycle.cycle_start_str : null,
    old_cycle_end: prevCycle ? prevCycle.cycle_end_str : null,
    old_attempts_count: prevCycle ? prevCycle.attempts_count : 0,
    old_cycle_monthly_limit: prevCycle ? prevCycle.monthly_limit : prevSub.monthly_limit,
  };

  await connection.execute(
    `INSERT INTO subscription_history
     (subscription_id, event_type, old_plan_id, new_plan_id, note)
     VALUES (?, 'upgraded', ?, ?, ?)`,
    [
      subscription.id,
      oldPlan.id,
      newPlan.id,
      appendHistoryMeta(`Upgraded from ${oldPlan.name} to ${newPlan.name}`, upgradeMeta),
    ]
  );

  // Get full subscription for return
  const [finalSub] = await connection.execute(
    'SELECT * FROM subscriptions WHERE id = ?',
    [subscription.id]
  );

  return {
    success: true,
    newlyFulfilled: true,
    subscription: finalSub[0],
    emailContext: {
      type: 'upgrade',
      oldPlanName: oldPlan.name,
      newPlanName: newPlan.name,
      amountCharged: orderAmount,
      newExpiry: finalSub[0].current_end,
    },
  };
}

module.exports = {
  verifyRazorpaySignature,
  fulfillPurchaseOrder,
  fulfillUpgradeOrder,
  appendHistoryMeta,
  extractHistoryMeta,
  normalizeRawResponse,
};