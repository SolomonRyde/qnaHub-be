const express = require('express');
const router = express.Router();
const { authenticateToken, authorizeAdmin } = require('../middleware/auth');
const {
  orderCreationLimiter,
  couponValidationLimiter,
  paymentVerifyLimiter,
} = require('../middleware/ipRateLimit');
const paymentController = require('../controllers/paymentController');
const webhookController = require('../controllers/webhookController');
const subscriptionController = require('../controllers/subscriptionController');
const invoiceController = require('../controllers/invoiceController');
const couponController = require('../controllers/couponController');
const upgradeController = require('../controllers/upgradeController');

// Public route - anyone can view plans
router.get('/plans', paymentController.getPlans);

// Protected routes - require authentication (+ rate limiters — F-40)
router.post('/orders', authenticateToken, orderCreationLimiter, paymentController.createOrder);

// Phase 2: Payment verification endpoint
router.post('/verify', authenticateToken, paymentVerifyLimiter, paymentController.verifyPayment);

// Phase 3: Webhook endpoint (NO authentication and NO rate limiter - webhooks come from Razorpay)
router.post('/webhook', webhookController.handleWebhook);

// Phase 4: Get user's active subscription with quota
router.get('/subscription', authenticateToken, subscriptionController.getSubscription);

// Phase 5: Invoice routes
router.get('/invoices', authenticateToken, invoiceController.getUserInvoices);
router.get('/invoices/:id/pdf', authenticateToken, invoiceController.downloadInvoicePDF);

// Phase 6: Coupon routes
router.get('/coupons/stats', authenticateToken, authorizeAdmin, couponController.getCouponStats);
router.post('/coupons/validate', authenticateToken, couponValidationLimiter, couponController.validateCoupon);
router.post('/coupons', authenticateToken, authorizeAdmin, couponController.createCoupon);
router.get('/coupons', authenticateToken, authorizeAdmin, couponController.listCoupons);
router.patch('/coupons/:id', authenticateToken, authorizeAdmin, couponController.updateCoupon);
router.delete('/coupons/:id', authenticateToken, authorizeAdmin, couponController.deleteCoupon);

// Phase 8: Upgrade routes (flat-30 grace model)
router.get('/upgrade/preview', authenticateToken, upgradeController.previewUpgrade);
router.post('/upgrade', authenticateToken, orderCreationLimiter, upgradeController.createUpgradeOrder);
router.post('/upgrade/verify', authenticateToken, paymentVerifyLimiter, upgradeController.verifyUpgrade);

module.exports = router;