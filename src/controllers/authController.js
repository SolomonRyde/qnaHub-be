const jwt = require("jsonwebtoken");
const Joi = require("joi");
const db = require("../config/db");
const User = require("../models/userModel");
const subscriptionService = require("../services/subscriptionService");
const { sendOTP, sendResetLink } = require("../utils/mailer");
const { catchAsync, throwError } = require("../utils/errorHandler");
const crypto = require("crypto");
const OTPRateLimitService = require("../services/otpRateLimitService");

const generateResetToken = () => {
  return crypto.randomBytes(32).toString("hex");
};

// Validation schemas
const signUpSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().min(6).required(),
  name: Joi.string().required(),
  phone_number: Joi.string().length(10).required(),
  country_code: Joi.string().length(3).default("+1").required(),
});

const verifyOTPSchema = Joi.object({
  email: Joi.string().email().required(),
  otp: Joi.string().length(6).required(),
});

const loginSchema = Joi.object({
  email: Joi.string().email().required(),
  password: Joi.string().required(),
});

const updateProfileSchema = Joi.object({
  name: Joi.string().min(2).max(100).required(),
  phone_number: Joi.string().length(10).required(),
  country_code: Joi.string().min(2).max(4).default("+1"),
});

// Referral source allowlist — MUST stay in sync with the frontend constant
// `src/lib/referralSources.js`. Values are stored verbatim (display = value).
// "Other" is a free-text catch-all chosen by the user, so Joi only enforces a
// non-empty string here; the dropdown drives the standard options.
const updateReferralSchema = Joi.object({
  referral_source: Joi.string().trim().min(1).max(50).required(),
  referral_name: Joi.string().trim().min(1).max(255).required(),
});

const updateEmailSchema = Joi.object({
  email: Joi.string().email().required(),
  current_password: Joi.string().required(),
});

const changePasswordSchema = Joi.object({
  current_password: Joi.string().required(),
  new_password: Joi.string().min(6).required(),
});

// Generate random 6-digit OTP
const generateOTP = () =>
  Math.floor(100000 + Math.random() * 900000).toString();

// Helper function to generate JWT token
const generateToken = (user) => {
  return jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRES_IN || "1d" },
  );
};

// Helper function to set auth cookie
const setAuthCookie = (res, token) => {
  res.cookie("authToken", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
  });
};

exports.signup = catchAsync(async (req, res, next) => {
  const { error, value } = signUpSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  const { email, password, name, phone_number, country_code } = value;

  // Check rate limit BEFORE existing user lookup
  const rateLimitCheck = await OTPRateLimitService.checkAndIncrement(email);
  if (!rateLimitCheck.allowed) {
    return res.status(429).json({
      success: false,
      message: rateLimitCheck.reason,
      retryAfter: rateLimitCheck.retryAfter,
    });
  }

  const existingUser = await User.findByEmail(email);

  // Generate OTP and expiry times for both new and re-signup cases
  const otp = generateOTP();
  const expiry = new Date(Date.now() + 10 * 60 * 1000);
  const otpLastSent = new Date();

  if (existingUser) {
    // If verified user exists, block signup
    if (existingUser.is_verified) {
      throwError("Email already registered", 409);
    }

    // If unverified user exists, allow re-signup by updating the record
    const updated = await User.updateUnverifiedUser({
      email,
      password,
      name,
      phone_number,
      country_code,
      otp,
      otp_expiry: expiry,
      otp_last_sent: otpLastSent,
    });

    if (!updated) {
      throwError("Failed to update account. Please try again.", 500);
    }

    // Send OTP email
    await sendOTP(email, otp, name);

    return res.status(200).json({
      success: true,
      message: "Verification code resent. Please check your email.",
      email,
      phone_number,
      ...(process.env.NODE_ENV === "development" && { otp }), // ⭐ Return OTP in development
    });
  }

  // Create new user (no existing user found)
  await User.create({
    email,
    password,
    name,
    phone_number,
    country_code,
    role: "user",
    status: 1,
  });

  await User.updateOTP(email, otp, expiry, otpLastSent);

  await sendOTP(email, otp, name);

  res.status(201).json({
    success: true,
    message:
      "User created. OTP sent to email. Please verify to complete signup.",
    email,
    phone_number,
    ...(process.env.NODE_ENV === "development" && { otp }), // ⭐ Return OTP in development
  });
});

// UPDATE THIS FUNCTION
exports.verifyOTP = catchAsync(async (req, res, next) => {
  const { error, value } = verifyOTPSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  const { email, otp } = value;

  // ✅ Use verification-specific rate limit (no 60-second cooldown, but prevents brute force)
  const rateLimitCheck =
    await OTPRateLimitService.checkVerificationAttempt(email);
  if (!rateLimitCheck.allowed) {
    return res.status(429).json({
      success: false,
      message: rateLimitCheck.reason,
      retryAfter: rateLimitCheck.retryAfter,
    });
  }

  // F-25: Filter by BOTH email/pending_email AND otp, and wrap initial signup
  // verification + Free subscription provisioning inside ONE DB transaction.
  const connection = await db.getConnection();
  let user;
  let updatedUser;

  try {
    await connection.beginTransaction();

    user = await User.findByOTP(email, otp, connection, { forUpdate: true });

    if (!user) throwError("Invalid or expired OTP", 400);

    // Check expiry
    if (!user.otp_expiry || new Date() > new Date(user.otp_expiry)) {
      throwError("Invalid or expired OTP", 400);
    }

    // Check if the OTP matches the input (redundant but safe)
    if (user.otp !== otp) throwError("Invalid OTP", 400);

    const isEmailChange = Boolean(
      user.pending_email &&
        user.pending_email.toLowerCase() === email.toLowerCase(),
    );

    if (isEmailChange) {
      // Email-change verification: do NOT re-provision Free subscription
      const finalized = await User.finalizeEmailChange(user.id, connection);
      if (!finalized) {
        throwError("Failed to finalize email change", 500);
      }
    } else {
      // Initial signup verification: verify user + ensure Free subscription atomically
      const verified = await User.verifyOTP(user.email, otp, connection);
      if (!verified) {
        throwError("Invalid or expired OTP", 400);
      }

      await subscriptionService.ensureFreeSubscription(user.id, connection, {
        note: "Auto-provisioned Free subscription on signup verification",
      });
    }

    updatedUser = await User.findById(user.id, connection);
    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }

  // Reset rate limit counters after successful verification commit
  await OTPRateLimitService.reset(user.email);

  const token = generateToken(updatedUser);
  setAuthCookie(res, token);

  res.json({
    success: true,
    message: "Email verified successfully.",
    token,
    user: {
      id: updatedUser.id,
      email: updatedUser.email,
      name: updatedUser.name,
      phone_number: updatedUser.phone_number,
      country_code: updatedUser.country_code,
      role: updatedUser.role,
      is_verified: updatedUser.is_verified,
      created_at: updatedUser.created_at,
      referral_source: updatedUser.referral_source,
      referral_name: updatedUser.referral_name,
    },
  });
});

exports.login = catchAsync(async (req, res, next) => {
  const { error, value } = loginSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  const { email, password } = value;

  const user = await User.findByEmail(email);
  if (!user) throwError("Invalid email or password", 401);

  if (!user.is_verified) {
    throwError("Email not verified. Please verify your email first.", 403);
  }

  if (user.is_deleted) {
    throwError("Account has been deleted by admin", 403);
  }

  if (user.status !== 1) {
    throwError("Account is inactive", 403);
  }

  const isMatch = await User.comparePassword(password, user.password);
  if (!isMatch) throwError("Invalid email or password", 401);

  await User.updateLastLogin(user.id);

  // F-25: Self-heal missing Free subscription on login (skips halted/unexpired refunded)
  try {
    await subscriptionService.ensureFreeSubscription(user.id, null, {
      note: "Auto-provisioned Free fallback on login",
      skipIfBlocked: true,
    });
  } catch (subErr) {
    console.error("Login ensureFreeSubscription error:", subErr);
  }

  // ✅ ALWAYS generate new token
  const token = generateToken(user);
  setAuthCookie(res, token);

  res.json({
    success: true,
    message: "Login successful",
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      phone_number: user.phone_number,
      country_code: user.country_code,
      role: user.role,
      is_verified: user.is_verified,
      created_at: user.created_at,
      referral_source: user.referral_source,
      referral_name: user.referral_name,
    },
  });
});

// UPDATE THIS FUNCTION
exports.resendOTP = async (req, res, next) => {
  try {
    const schema = Joi.object({
      email: Joi.string().email().required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const { email } = value;

    // Check rate limit BEFORE processing resend request
    const rateLimitCheck = await OTPRateLimitService.checkAndIncrement(email);
    if (!rateLimitCheck.allowed) {
      return res.status(429).json({
        success: false,
        message: rateLimitCheck.reason,
        retryAfter: rateLimitCheck.retryAfter,
      });
    }

    // Try finding by email first (for signup)
    let user = await User.findByEmail(email);

    // If not found, maybe it's a pending email change?
    // ✅ FIX: Use Model method instead of pool.query
    if (!user) {
      user = await User.findByPendingEmail(email);
    }

    if (!user) return res.status(404).json({ error: "User not found" });

    if (user.is_verified && !user.pending_email) {
      return res.status(400).json({ error: "Email already verified" });
    }

    // Generate and send new OTP
    const otp = generateOTP();
    const expiry = new Date(Date.now() + 10 * 60 * 1000);
    const otpLastSent = new Date();

    // Store OTP on main record (using current email in DB)
    await User.updateOTP(user.email, otp, expiry, otpLastSent);

    // Send OTP to the requested email (which might be the pending one)
    await sendOTP(email, otp, user.name);

    res.json({
      message: "OTP resent successfully",
      email,
    });
  } catch (err) {
    console.error("Resend OTP error:", err);
    next(err);
  }
};

exports.forgotPassword = catchAsync(async (req, res, next) => {
  const { email } = req.body;

  // Check rate limit BEFORE processing password reset
  const rateLimitCheck = await OTPRateLimitService.checkAndIncrement(email);
  if (!rateLimitCheck.allowed) {
    return res.status(429).json({
      success: false,
      message: rateLimitCheck.reason,
      retryAfter: rateLimitCheck.retryAfter,
    });
  }

  const user = await User.findByEmail(email);
  if (!user) throwError("User not found", 404);

  const token = generateResetToken();
  const expiry = new Date(Date.now() + 30 * 60 * 1000); // 30 mins
  const hashedToken = crypto.createHash("sha256").update(token).digest("hex");
  await User.saveResetToken(email, hashedToken, expiry);
  const FRONTEND_URL =
    process.env.NODE_FRONT_ENV === "production"
      ? process.env.FRONTEND_PROD_URL
      : process.env.FRONTEND_LOCAL_URL; // i want better centralized way to manage frontend urls later #eaff00

  const resetLink = `${FRONTEND_URL}/reset-password/${token}`;

  await sendResetLink(email, resetLink, user.name);

  res.json({
    success: true,
    message: "Password reset link sent to email",
  });
});

exports.resetPassword = catchAsync(async (req, res, next) => {
  const { token, new_password } = req.body;
  const hashedToken = crypto.createHash("sha256").update(token).digest("hex");
  const user = await User.findByResetToken(hashedToken);

  if (!user) throwError("Invalid or expired token", 400);

  await User.updatePassword(user.email, new_password);

  res.json({
    success: true,
    message: "Password reset successful",
  });
});

exports.logout = (req, res) => {
  res.cookie("authToken", "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    expires: new Date(0),
  });

  res.status(200).json({
    success: true,
    message: "Logged out successfully",
  });
};

exports.getMe = catchAsync(async (req, res) => {
  if (!req.user?.id) {
    throwError("User not authenticated", 401);
  }

  const meUser = await User.findById(req.user.id);

  if (!meUser) {
    throwError("User not found", 404);
  }

  // remove sensitive data
  delete meUser.password;
  delete meUser.otp;
  delete meUser.otp_expiry;
  delete meUser.reset_token;
  delete meUser.reset_token_expiry;
  // Not needed by the frontend and only leaks internal auth state — strip too.
  delete meUser.otp_last_sent;
  delete meUser.pending_email;

  res.status(200).json({
    success: true,
    user: meUser,
  });
});

// ─── Self-service profile management ──────────────────────────────────────

/**
 * PATCH /api/v1/auth/profile
 * Updates name, phone_number, country_code for the logged-in user.
 * Does NOT touch email or password — those have their own endpoints
 * because they need extra verification.
 */
exports.updateProfile = catchAsync(async (req, res) => {
  if (!req.user?.id) throwError("User not authenticated", 401);

  const { error, value } = updateProfileSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  await User.updateProfile(req.user.id, value);

  const updatedUser = await User.findById(req.user.id);
  delete updatedUser.password;
  delete updatedUser.otp;
  delete updatedUser.otp_expiry;
  delete updatedUser.reset_token;
  delete updatedUser.reset_token_expiry;
  // Not needed by the frontend and only leaks internal auth state — strip too.
  delete updatedUser.otp_last_sent;
  delete updatedUser.pending_email;

  res.json({
    success: true,
    message: "Profile updated successfully",
    user: updatedUser,
  });
});

/**
 * PATCH /api/v1/auth/referral
 * Saves the logged-in user's referral source + name. Scoped to req.user.id —
 * there is no admin path that writes these fields.
 */
exports.updateReferral = catchAsync(async (req, res) => {
  if (!req.user?.id) throwError("User not authenticated", 401);

  const { error, value } = updateReferralSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  await User.updateReferral(req.user.id, value);

  const updatedUser = await User.findById(req.user.id);
  delete updatedUser.password;
  delete updatedUser.otp;
  delete updatedUser.otp_expiry;
  delete updatedUser.reset_token;
  delete updatedUser.reset_token_expiry;
  // Not needed by the frontend and only leaks internal auth state — strip too.
  delete updatedUser.otp_last_sent;
  delete updatedUser.pending_email;

  res.json({
    success: true,
    message: "Referral details saved successfully",
    user: updatedUser,
  });
});

/**
 * PATCH /api/v1/auth/email
 * Changes the account email. Requires the current password as proof of
 * ownership, then re-uses the existing OTP flow (generateOTP / sendOTP /
 * User.updateOTP) so the new address is verified exactly like at signup.
 * The account is marked unverified until the OTP is confirmed via the
 * existing POST /verify-otp endpoint.
 */

// UPDATE THIS FUNCTION
exports.updateEmail = catchAsync(async (req, res) => {
  if (!req.user?.id) throwError("User not authenticated", 401);

  const { error, value } = updateEmailSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  const { email: newEmail, current_password } = value;

  const currentUser = await User.findById(req.user.id);
  if (!currentUser) throwError("User not found", 404);

  const isMatch = await User.comparePassword(
    current_password,
    currentUser.password,
  );
  if (!isMatch) throwError("Current password is incorrect", 401);

  if (newEmail.toLowerCase() === currentUser.email.toLowerCase()) {
    throwError("New email must be different from your current email", 400);
  }

  const taken = await User.emailExists(newEmail, req.user.id);
  if (taken) throwError("This email is already in use", 409);

  // ✅ CHANGE: Do NOT update main email yet. Store in pending.
  await User.updateEmailRequest(req.user.id, newEmail);

  const otp = generateOTP();
  const expiry = new Date(Date.now() + 10 * 60 * 1000);
  const otpLastSent = new Date();

  // Save OTP against the user's main record (so we can find them by OTP later)
  await User.updateOTP(currentUser.email, otp, expiry, otpLastSent);

  // Send OTP to the NEW email
  await sendOTP(newEmail, otp, currentUser.name);

  res.json({
    success: true,
    message:
      "Verification code sent to your new email. Verify it to finish the change.",
    email: newEmail, // Return the pending email so frontend knows what to verify
    ...(process.env.NODE_ENV === "development" && { otp }),
  });
});

/**
 * PATCH /api/v1/auth/password
 * Changes the account password. Requires the current password.
 */
exports.changePassword = catchAsync(async (req, res) => {
  if (!req.user?.id) throwError("User not authenticated", 401);

  const { error, value } = changePasswordSchema.validate(req.body);
  if (error) throwError(error.details[0].message, 400);

  const { current_password, new_password } = value;

  const currentUser = await User.findById(req.user.id);
  if (!currentUser) throwError("User not found", 404);

  const isMatch = await User.comparePassword(
    current_password,
    currentUser.password,
  );
  if (!isMatch) throwError("Current password is incorrect", 401);

  const isSamePassword = await User.comparePassword(
    new_password,
    currentUser.password,
  );
  if (isSamePassword) {
    throwError(
      "New password must be different from your current password",
      400,
    );
  }

  await User.updatePassword(currentUser.email, new_password);

  res.json({
    success: true,
    message: "Password changed successfully",
  });
});
