const subscriptionModel = require("../models/subscriptionModel");
const subscriptionService = require("../services/subscriptionService");
const quotaService = require("../services/quotaService");

/**
 * GET /api/v1/payment/subscription
 * Get user's active subscription with quota data.
 * Lazily ensures Free fallback if a paid plan expired before the hourly cron runs (F-10).
 */
exports.getSubscription = async (req, res) => {
  try {
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Get active subscription (lazy Free fallback on expiry; skips halted/unexpired refunded)
    let subscription = await subscriptionModel.getActiveByUserId(userId);
    if (!subscription) {
      await subscriptionService.ensureFreeSubscription(userId, null, {
        note: "Auto-provisioned Free fallback on subscription fetch",
        skipIfBlocked: true,
      });
      subscription = await subscriptionModel.getActiveByUserId(userId);
    }

    // Get quota status
    const quota = await quotaService.getQuotaStatus(userId);

    res.json({
      success: true,
      subscription: subscription || null,
      quota,
    });
  } catch (err) {
    console.error("Get subscription error:", err);
    res.status(500).json({
      success: false,
      message: "Failed to fetch subscription",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
