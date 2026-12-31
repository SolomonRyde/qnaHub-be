const express = require("express");
const router = express.Router();
const { authenticateToken, authorizeAdmin } = require("../middleware/auth");
const {
  getDashboardStats,
  getAllUsers,
  softDeleteUser,
  hardDeleteUser,
  bulkHardDeleteUsers,
  bulkSoftDeleteUsers,
  restoreUser,
  bulkRestoreUsers,
  getSingleUser,
  updateUserRole,
} = require("../controllers/adminController");
const {
  createRefund,
  listRefunds,
} = require("../controllers/refundController");
const { listPayments } = require("../controllers/paymentAdminController");
const { listSubscriptions } = require("../controllers/subscriptionAdminController");
const { listOrders } = require("../controllers/orderAdminController");
const {
  listWebhookEvents,
  getWebhookEventById,
} = require("../controllers/webhookEventAdminController");

router.get(
  "/dashboard-stats",
  authenticateToken,
  authorizeAdmin,
  getDashboardStats,
);

router.get("/users", authenticateToken, authorizeAdmin, getAllUsers);
router.get("/users/:id", authenticateToken, authorizeAdmin, getSingleUser);

router.patch(
  "/users/:id/delete",
  authenticateToken,
  authorizeAdmin,
  softDeleteUser,
);
router.delete(
  "/users/:id/purge",
  authenticateToken,
  authorizeAdmin,
  hardDeleteUser,
);

router.patch(
  "/users/bulk-delete",
  authenticateToken,
  authorizeAdmin,
  bulkSoftDeleteUsers,
);
router.delete(
  "/users/bulk-purge",
  authenticateToken,
  authorizeAdmin,
  bulkHardDeleteUsers,
);

router.patch(
  "/users/:id/restore",
  authenticateToken,
  authorizeAdmin,
  restoreUser,
);
router.patch(
  "/users/bulk-restore",
  authenticateToken,
  authorizeAdmin,
  bulkRestoreUsers,
);

router.patch(
  "/users/:id/update-role",
  authenticateToken,
  authorizeAdmin,
  updateUserRole,
);

// Phase 5: Refund management routes
router.post("/refunds", authenticateToken, authorizeAdmin, createRefund);
router.get("/refunds", authenticateToken, authorizeAdmin, listRefunds);

// Phase 5: Payment management routes
router.get("/payments", authenticateToken, authorizeAdmin, listPayments);

// Phase 5: Subscription management routes
router.get("/subscriptions", authenticateToken, authorizeAdmin, listSubscriptions);

// Phase 5: Order management routes
router.get("/orders", authenticateToken, authorizeAdmin, listOrders);

// Webhook events viewer routes
router.get("/webhook-events", authenticateToken, authorizeAdmin, listWebhookEvents);
router.get("/webhook-events/:id", authenticateToken, authorizeAdmin, getWebhookEventById);

module.exports = router;
