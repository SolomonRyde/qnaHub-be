const rateLimit = require("express-rate-limit");

/**
 * IP Rate Limiting Middleware
 *
 * Protects authentication endpoints from brute force attacks and abuse.
 * Tracks requests by IP address with time-based windows.
 *
 * Optional Enhancement: For production environments with multiple servers,
 * consider using Redis as a shared store:
 *
 * const RedisStore = require('rate-limit-redis');
 * const redis = require('redis');
 * const redisClient = redis.createClient({ host: 'localhost', port: 6379 });
 *
 * Then add to limiter config:
 * store: new RedisStore({ client: redisClient })
 */

/**
 * Signup Rate Limiter
 *
 * Limits signup attempts to prevent spam account creation.
 * 10 requests per hour per IP address.
 */
const signupLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10, // 10 requests per window
  message: {
    success: false,
    message: "Too many signup attempts. Please try again after an hour.",
  },
  standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disable `X-RateLimit-*` headers
  // skipSuccessfulRequests: false, // Count all requests, not just failed ones
  // skipFailedRequests: false, // Count failed requests too
});

/**
 * OTP Resend Rate Limiter
 *
 * Prevents OTP resend abuse and SMS/email flooding.
 * 5 requests per hour per IP address.
 */
const otpResendLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5, // 5 requests per window
  message: {
    success: false,
    message: "Too many OTP resend requests. Please try again after an hour.",
  },
  standardHeaders: true, // Return rate limit info in `RateLimit-*` headers
  legacyHeaders: false, // Disable `X-RateLimit-*` headers
  // skipSuccessfulRequests: false, // Count all requests
  // skipFailedRequests: false, // Count failed requests too
});

/**
 * Order Creation Rate Limiter (F-40)
 *
 * Limits purchase and upgrade order creation to prevent order spam.
 * 20 requests per 15 minutes per IP address.
 */
const orderCreationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20,
  message: {
    success: false,
    message: "Too many order requests. Please try again shortly.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Coupon Validation Rate Limiter (F-40)
 *
 * Prevents coupon code brute-forcing / enumeration.
 * 30 requests per 15 minutes per IP address.
 */
const couponValidationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  message: {
    success: false,
    message: "Too many coupon validation attempts. Please try again shortly.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Payment Verification Rate Limiter (F-40)
 *
 * Limits verification callbacks to prevent abuse.
 * 30 requests per 15 minutes per IP address.
 */
const paymentVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 30,
  message: {
    success: false,
    message: "Too many payment verification attempts. Please try again shortly.",
  },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = {
  signupLimiter,
  otpResendLimiter,
  orderCreationLimiter,
  couponValidationLimiter,
  paymentVerifyLimiter,
};
