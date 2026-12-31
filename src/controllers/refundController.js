const Razorpay = require("razorpay");
const Joi = require("joi");
const refundModel = require("../models/refundModel");
const db = require("../config/db");

// Initialize Razorpay instance
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/**
 * POST /api/v1/admin/refunds
 * Initiate a refund for a payment (admin only).
 *
 * Phase 2 webhook-only architecture (F-05, F-16, F-37):
 * - Phase A: Short DB transaction (no Razorpay HTTP calls while holding locks);
 *   locks payment row alone (split from SUM), validates integer paise and full-refund pre-flight checks.
 * - Phase B: Calls Razorpay APIs with zero DB locks held.
 * - Phase C: Short DB transaction inserting a 'pending' refund row only (with processed_by & raw_response).
 *   Final payment/subscription/usage-cycle/invoice mutations happen ONLY on verified refund.processed/refund.failed webhooks.
 */
exports.createRefund = async (req, res) => {
  try {
    // Validate request body
    const schema = Joi.object({
      payment_id: Joi.string().required(),
      amount: Joi.number().positive().required(),
      reason: Joi.string().max(500).required(),
      notes: Joi.object().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { payment_id, amount, reason, notes } = value;
    const adminId = req.user?.id;

    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Use integer paise and block tiny values rounding to 0 paise (F-37)
    const refundPaise = Math.round(Number(amount) * 100);
    if (!Number.isFinite(refundPaise) || refundPaise <= 0) {
      return res.status(400).json({
        success: false,
        message: "Refund amount must be at least ₹0.01 (1 paisa)",
      });
    }
    const normalizedAmount = refundPaise / 100;

    // ========================================
    // PHASE A: Short DB pre-flight check (NO HTTP calls while holding locks)
    // ========================================
    let payment;
    let paymentPaise;
    let availablePaise;
    const preflightConnection = await db.getConnection();
    try {
      await preflightConnection.beginTransaction();

      // Lock payments row alone (split FOR UPDATE from SUM/GROUP BY — F-37)
      const [payments] = await preflightConnection.execute(
        `SELECT id, razorpay_payment_id, amount, status, order_id, subscription_id
         FROM payments
         WHERE razorpay_payment_id = ?
         LIMIT 1
         FOR UPDATE`,
        [payment_id],
      );

      if (payments.length === 0) {
        await preflightConnection.rollback();
        return res.status(404).json({
          success: false,
          message: "Payment not found",
        });
      }

      payment = payments[0];

      const [sumRows] = await preflightConnection.execute(
        `SELECT COALESCE(SUM(amount), 0) AS total_refunded
         FROM refunds
         WHERE payment_id = ? AND status IN ('processed', 'pending')`,
        [payment.id],
      );

      // Convert DECIMAL strings to integer paise
      paymentPaise = Math.round(Number(payment.amount) * 100);
      const totalRefundedPaise = Math.round(Number(sumRows[0].total_refunded) * 100);
      availablePaise = paymentPaise - totalRefundedPaise;

      if (payment.status === "refunded" && availablePaise <= 0) {
        await preflightConnection.rollback();
        return res.status(400).json({
          success: false,
          message: "Payment has already been fully refunded",
        });
      }

      if (payment.status === "failed" || payment.status === "pending") {
        await preflightConnection.rollback();
        return res.status(400).json({
          success: false,
          message: `Cannot refund payment with status: ${payment.status}`,
        });
      }

      if (refundPaise > availablePaise) {
        await preflightConnection.rollback();
        return res.status(400).json({
          success: false,
          message: `Refund amount (${normalizedAmount.toFixed(2)}) exceeds available amount (${(availablePaise / 100).toFixed(2)}). Original: ${(paymentPaise / 100).toFixed(2)}, Already refunded/pending: ${(totalRefundedPaise / 100).toFixed(2)}`,
        });
      }

      // Pre-flight validation for full refunds BEFORE calling Razorpay API (F-03)
      const isFullyRefunded = totalRefundedPaise + refundPaise >= paymentPaise;
      if (isFullyRefunded && payment.subscription_id && payment.order_id) {
        const [orders] = await preflightConnection.execute(
          `SELECT order_number FROM orders WHERE id = ?`,
          [payment.order_id],
        );

        if (orders.length > 0) {
          const order = orders[0];
          const isFirstPurchase = order.order_number.startsWith("ORD-");
          const isUpgrade = order.order_number.startsWith("UPG-");

          if (isFirstPurchase) {
            const [newerUpgrades] = await preflightConnection.execute(
              `SELECT p.id FROM payments p
               JOIN orders o ON p.order_id = o.id
               WHERE p.subscription_id = ?
                 AND o.order_number LIKE 'UPG-%'
                 AND p.status != 'refunded'
                 AND p.id > ?
               LIMIT 1`,
              [payment.subscription_id, payment.id],
            );

            if (newerUpgrades.length > 0) {
              await preflightConnection.rollback();
              return res.status(400).json({
                success: false,
                message:
                  "Cannot refund original purchase while an un-refunded upgrade exists. Refund the upgrade first.",
              });
            }
          } else if (isUpgrade) {
            const [newerUpgrades] = await preflightConnection.execute(
              `SELECT p.id FROM payments p
               JOIN orders o ON p.order_id = o.id
               WHERE p.subscription_id = ?
                 AND o.order_number LIKE 'UPG-%'
                 AND p.status != 'refunded'
                 AND p.id > ?
               LIMIT 1`,
              [payment.subscription_id, payment.id],
            );

            if (newerUpgrades.length > 0) {
              await preflightConnection.rollback();
              return res.status(400).json({
                success: false,
                message:
                  "Cannot refund this upgrade while a newer un-refunded upgrade exists. Refund the newer upgrade first.",
              });
            }

            // Allow late_upgrade_fresh_cycle rows (created without old_plan_id) or normal upgrade rows
            const [history] = await preflightConnection.execute(
              `SELECT old_plan_id, note FROM subscription_history
               WHERE subscription_id = ?
                 AND event_type = 'upgraded'
               ORDER BY changed_at DESC, id DESC
               LIMIT 1`,
              [payment.subscription_id],
            );

            const isLateFreshCycle =
              history.length > 0 &&
              typeof history[0].note === "string" &&
              history[0].note.includes('"late_upgrade_fresh_cycle"');

            if (!isLateFreshCycle) {
              if (history.length === 0 || !history[0].old_plan_id) {
                await preflightConnection.rollback();
                return res.status(400).json({
                  success: false,
                  message:
                    "Cannot refund upgrade automatically: previous plan history not found.",
                });
              }

              const planModel = require("../models/planModel");
              // Include inactive plans so legacy deactivated plans don't block upgrade refunds (F-39)
              const oldPlan = await planModel.getByIdIncludingInactive(
                history[0].old_plan_id,
                preflightConnection,
              );

              if (!oldPlan) {
                await preflightConnection.rollback();
                return res.status(400).json({
                  success: false,
                  message:
                    "Cannot refund upgrade automatically: previous plan not found.",
                });
              }
            }
          }
        }
      }

      // Release transaction & locks BEFORE calling Razorpay APIs (F-37)
      await preflightConnection.commit();
    } catch (preflightErr) {
      await preflightConnection.rollback();
      throw preflightErr;
    } finally {
      preflightConnection.release();
    }

    // ========================================
    // PHASE B: Razorpay HTTP calls (no DB locks held)
    // ========================================
    let rzpPayment;
    try {
      rzpPayment = await razorpay.payments.fetch(payment_id);
    } catch (e) {
      console.error("Razorpay fetch failed:", e.statusCode, e.error);
      return res.status(502).json({
        success: false,
        message: "Could not verify payment with Razorpay",
      });
    }

    const refundablePaise = rzpPayment.amount - rzpPayment.amount_refunded;

    console.log("Refund attempt:", {
      amountFromRequest: amount,
      normalizedAmount,
      refundPaise,
      razorpayRefundablePaise: refundablePaise,
      dbPaymentAmount: payment.amount,
    });

    if (refundPaise > refundablePaise) {
      return res.status(400).json({
        success: false,
        message: `Refund (${normalizedAmount.toFixed(2)}) exceeds what Razorpay can refund (${(refundablePaise / 100).toFixed(2)})`,
      });
    }

    let razorpayRefund;
    try {
      const refundPayload = {
        amount: refundPaise,
        ...(notes ? { notes } : {}),
      };
      razorpayRefund = await razorpay.payments.refund(payment_id, refundPayload);
    } catch (razorpayError) {
      console.error("Razorpay refund error:", razorpayError);

      return res.status(500).json({
        success: false,
        message: "Razorpay refund failed",
        error:
          process.env.NODE_ENV === "development"
            ? razorpayError.error?.description || razorpayError.message
            : undefined,
      });
    }

    // ========================================
    // PHASE C: Persist 'pending' refund row only (F-05, F-16, F-17)
    // Verified refund.processed / refund.failed webhooks drive final state.
    // ========================================
    let refundId;
    const writeConnection = await db.getConnection();
    let writeRolledBack = false;
    try {
      await writeConnection.beginTransaction();

      refundId = await refundModel.create(writeConnection, {
        payment_id: payment.id,
        razorpay_refund_id: razorpayRefund.id,
        amount: normalizedAmount,
        reason: reason,
        status: "pending",
        processed_by: adminId,
        raw_response: razorpayRefund,
      });

      await writeConnection.commit();
    } catch (dbError) {
      console.error(
        `CRITICAL: Razorpay refund ${razorpayRefund.id} accepted but DB transaction failed`,
        dbError,
      );

      // Roll back first to release locks before fallback INSERT on pool connection (F-17)
      try {
        await writeConnection.rollback();
        writeRolledBack = true;
      } catch (rollbackErr) {
        console.error("Rollback error before fallback INSERT:", rollbackErr);
      }

      try {
        await db.execute(
          `INSERT INTO refunds (payment_id, razorpay_refund_id, amount, reason, status, processed_by, raw_response, created_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, NOW())`,
          [
            payment.id,
            razorpayRefund.id,
            normalizedAmount,
            reason,
            adminId,
            JSON.stringify(razorpayRefund),
          ],
        );
        console.log(`Fallback INSERT succeeded for refund ${razorpayRefund.id}`);
      } catch (fallbackError) {
        console.error(
          `CRITICAL: Fallback INSERT also failed for refund ${razorpayRefund.id}`,
          fallbackError,
        );
        console.error("===== MANUAL INTERVENTION REQUIRED =====");
        console.error(`Razorpay Refund ID: ${razorpayRefund.id}`);
        console.error(`Payment ID: ${payment_id}`);
        console.error(`Amount: ${normalizedAmount}`);
        console.error("========================================");
      }

      if (!writeRolledBack) {
        try {
          await writeConnection.rollback();
        } catch {
          // ignore
        }
      }
      throw dbError;
    } finally {
      writeConnection.release();
    }

    // ========================================
    // Return success response (awaiting webhook confirmation)
    // ========================================
    res.status(201).json({
      success: true,
      message: "Refund initiated and awaiting Razorpay webhook confirmation",
      data: {
        refund_id: refundId,
        razorpay_refund_id: razorpayRefund.id,
        amount: normalizedAmount,
        status: "pending",
        razorpay_status: razorpayRefund.status,
        payment_status: payment.status,
        remaining_amount: Math.max(0, availablePaise - refundPaise) / 100,
      },
    });
  } catch (err) {
    console.error("Create refund error:", err);

    res.status(500).json({
      success: false,
      message: "Failed to process refund",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};

/**
 * GET /api/v1/admin/refunds
 * List all refunds with pagination and filters (admin only)
 */
exports.listRefunds = async (req, res) => {
  try {
    // Validate query parameters
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(20),
      status: Joi.string().valid("pending", "processed", "failed").optional(),
      payment_id: Joi.string().optional(),
      start_date: Joi.date().iso().optional(),
      end_date: Joi.date().iso().optional(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { page, limit, status, payment_id, start_date, end_date } = value;
    const offset = (page - 1) * limit;

    // Build WHERE clause dynamically
    const conditions = [];
    const params = [];

    if (status) {
      conditions.push('r.status = ?');
      params.push(status);
    }
    if (payment_id) {
      conditions.push('p.razorpay_payment_id = ?');
      params.push(payment_id);
    }
    if (start_date) {
      conditions.push('r.created_at >= ?');
      params.push(start_date);
    }
    if (end_date) {
      conditions.push('r.created_at <= ?');
      params.push(end_date);
    }

    const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

    // Get refunds using LEFT JOIN orders so recurring refunds aren't hidden,
    // and join customer users via COALESCE(o.user_id, s.user_id) for user_email (F-37).
    const [refunds] = await db.execute(
      `SELECT r.*,
              p.razorpay_payment_id,
              o.order_number,
              cu.email as user_email,
              cu.name as user_name,
              u.email as processed_by_email
       FROM refunds r
       JOIN payments p ON r.payment_id = p.id
       LEFT JOIN orders o ON p.order_id = o.id
       LEFT JOIN subscriptions s ON p.subscription_id = s.id
       LEFT JOIN users cu ON cu.id = COALESCE(o.user_id, s.user_id)
       LEFT JOIN users u ON r.processed_by = u.id
       ${whereClause}
       ORDER BY r.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    // Get total count (matching LEFT JOIN orders so recurring refunds are counted)
    const [countResult] = await db.execute(
      `SELECT COUNT(*) as total
       FROM refunds r
       JOIN payments p ON r.payment_id = p.id
       LEFT JOIN orders o ON p.order_id = o.id
       ${whereClause}`,
      params
    );

    const total = countResult[0].total;
    const totalPages = Math.ceil(total / limit);

    res.json({
      success: true,
      message: "Refunds retrieved successfully",
      data: {
        refunds: refunds.map((refund) => ({
          id: refund.id,
          payment_id: refund.razorpay_payment_id,
          razorpay_refund_id: refund.razorpay_refund_id,
          amount: parseFloat(refund.amount),
          reason: refund.reason,
          status: refund.status,
          user_email: refund.user_email || null,
          user_name: refund.user_name || null,
          processed_by: refund.processed_by,
          processed_by_email: refund.processed_by_email,
          created_at: refund.created_at,
          updated_at: refund.updated_at,
          order_number: refund.order_number || null,
        })),
        pagination: {
          total: total,
          page: page,
          limit: limit,
          total_pages: totalPages,
          has_next_page: page < totalPages,
          has_prev_page: page > 1,
        },
      },
    });
  } catch (err) {
    console.error("List refunds error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to retrieve refunds",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
