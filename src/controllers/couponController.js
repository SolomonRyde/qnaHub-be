const Joi = require("joi");
const couponModel = require("../models/couponModel");
const planModel = require("../models/planModel");
const db = require("../config/db");

/**
 * GET /api/v1/payments/coupons/stats
 */
exports.getCouponStats = async (req, res) => {
  try {
    const stats = await couponModel.getCouponStats();
    return res.status(200).json({ success: true, data: stats });
  } catch (err) {
    console.error("Error fetching coupon stats:", err);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch coupon statistics",
    });
  }
};

/**
 * POST /api/v1/payments/coupons/validate
 */
exports.validateCoupon = async (req, res) => {
  try {
    const schema = Joi.object({
      code: Joi.string().required(),
      plan_id: Joi.number().integer().required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { code, plan_id } = value;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const plan = await planModel.getById(plan_id);
    if (!plan) {
      return res
        .status(404)
        .json({ success: false, message: "Plan not found" });
    }

    if (plan.tier_level === 0) {
      return res.status(400).json({
        success: false,
        message: "Coupons cannot be applied to free tier",
      });
    }

    // Use shared validation service (no transaction for preview)
    const couponService = require('../services/couponService');
    const result = await couponService.validateAndPrice(null, code, plan_id, userId);

    if (!result.valid) {
      return res.status(400).json({
        success: false,
        message: result.error,
      });
    }

    return res.json({
      success: true,
      message: "Coupon is valid",
      coupon: {
        id: result.coupon.id,
        code: result.coupon.code,
        discount_type: result.coupon.discount_type,
        discount_value: parseFloat(result.coupon.discount_value),
      },
      pricing: {
        original_price: result.pricing.original,
        discount: result.pricing.discount,
        final_price: result.pricing.final,
      },
    });
  } catch (err) {
    console.error("Validate coupon error:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to validate coupon",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};

/**
 * POST /api/v1/payments/coupons
 */
exports.createCoupon = async (req, res) => {
  try {
    const schema = Joi.object({
      code: Joi.string().min(3).max(50).required(),
      description: Joi.string().max(255).optional().allow("", null),
      discount_type: Joi.string().valid("flat", "percent").required(),
      discount_value: Joi.number().positive().required(),
      max_discount_amount: Joi.number().positive().optional().allow(null),
      valid_from: Joi.date().iso().required(),
      valid_until: Joi.date()
        .iso()
        .greater(Joi.ref("valid_from"))
        .optional()
        .allow(null),
      usage_limit_total: Joi.number()
        .integer()
        .positive()
        .optional()
        .allow(null),
      // accept a single number or an array; model normalizes to an array
      applicable_plan_ids: Joi.alternatives()
        .try(Joi.array().items(Joi.number().integer()), Joi.number().integer())
        .optional()
        .allow(null),
      is_active: Joi.boolean().optional().default(true),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    // Validate percent < 100 (not <=)
    if (value.discount_type === "percent" && value.discount_value >= 100) {
      return res.status(400).json({
        success: false,
        message: "Percent discount must be less than 100%",
      });
    }

    // Validate flat value leaves at least Rs. 1.00 on the lowest active paid plan (F-35)
    if (value.discount_type === "flat") {
      const [plans] = await db.execute(
        'SELECT MIN(price) as min_price FROM plans WHERE is_active = 1 AND tier_level > 0'
      );
      const minPrice = parseFloat(plans[0]?.min_price);

      if (!Number.isFinite(minPrice) || minPrice <= 1) {
        return res.status(400).json({
          success: false,
          message: "Cannot create flat coupon: no active paid plans priced above Rs 1.00",
        });
      }

      if (minPrice - value.discount_value < 1) {
        return res.status(400).json({
          success: false,
          message: `Flat discount must leave at least Rs 1.00 on the lowest paid plan (max Rs ${(minPrice - 1).toFixed(2)})`,
        });
      }

      // Cap applies only to percentage coupons (F-35)
      value.max_discount_amount = null;
    }

    // Validate date range if both provided
    if (value.valid_from && value.valid_until) {
      const validFrom = new Date(value.valid_from);
      const validUntil = new Date(value.valid_until);

      if (validUntil <= validFrom) {
        return res.status(400).json({
          success: false,
          message: "valid_until must be after valid_from",
        });
      }
    }

    const couponId = await couponModel.create(value);

    return res.status(201).json({
      success: true,
      message: "Coupon created successfully",
      data: { id: couponId, code: value.code.toUpperCase() },
    });
  } catch (err) {
    console.error("Create coupon error:", err);

    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "A coupon with this code already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to create coupon",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};

/**
 * GET /api/v1/payments/coupons
 */
exports.listCoupons = async (req, res) => {
  try {
    const schema = Joi.object({
      page: Joi.number().integer().min(1).default(1),
      limit: Joi.number().integer().min(1).max(100).default(20),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const { page, limit } = value;
    const offset = (page - 1) * limit;

    const { coupons: rows, total } = await couponModel.listAll(limit, offset);

    const coupons = rows.map((coupon) => ({
      ...coupon,
      times_used: parseInt(coupon.times_used) || 0,
      discount_value: parseFloat(coupon.discount_value),
      max_discount_amount: coupon.max_discount_amount
        ? parseFloat(coupon.max_discount_amount)
        : null,
    }));

    // An empty list is a valid result, not a 404
    return res.json({
      success: true,
      message: "Coupons retrieved successfully",
      data: {
        coupons,
        pagination: {
          page,
          limit,
          total,
          total_pages: Math.max(Math.ceil(total / limit), 1),
        },
      },
    });
  } catch (err) {
    console.error("List coupons error:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to retrieve coupons",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};

/**
 * PATCH /api/v1/payments/coupons/:id
 */
exports.updateCoupon = async (req, res) => {
  try {
    const idSchema = Joi.number().integer().positive().required();
    const { error: idError, value: couponId } = idSchema.validate(
      req.params.id,
    );

    if (idError) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid coupon ID" });
    }

    const schema = Joi.object({
      code: Joi.string().min(3).max(50).optional(),
      description: Joi.string().max(255).optional().allow("", null),
      discount_type: Joi.string().valid("flat", "percent").optional(),
      discount_value: Joi.number().positive().optional(),
      max_discount_amount: Joi.number().positive().optional().allow(null),
      valid_from: Joi.date().iso().optional(),
      valid_until: Joi.date().iso().optional().allow(null),
      usage_limit_total: Joi.number()
        .integer()
        .positive()
        .optional()
        .allow(null),
      applicable_plan_ids: Joi.alternatives()
        .try(Joi.array().items(Joi.number().integer()), Joi.number().integer())
        .optional()
        .allow(null),
      is_active: Joi.boolean().optional(),
    }).min(1);

    const { error, value } = schema.validate(req.body);
    if (error) {
      return res.status(400).json({
        success: false,
        message: error.details[0].message,
      });
    }

    const existingCoupon = await couponModel.getById(couponId);
    if (!existingCoupon) {
      return res
        .status(404)
        .json({ success: false, message: "Coupon not found" });
    }

    // Merge existing + update values for validation
    const merged = {
      discount_type: value.discount_type || existingCoupon.discount_type,
      discount_value: value.discount_value !== undefined
        ? value.discount_value
        : parseFloat(existingCoupon.discount_value),
      valid_from: value.valid_from || existingCoupon.valid_from,
      valid_until: value.valid_until !== undefined
        ? value.valid_until
        : existingCoupon.valid_until,
    };

    // Validate percent < 100
    if (merged.discount_type === "percent" && merged.discount_value >= 100) {
      return res.status(400).json({
        success: false,
        message: "Percent discount must be less than 100%",
      });
    }

    // Validate flat value leaves at least Rs. 1.00 on the lowest active paid plan (F-35)
    if (merged.discount_type === "flat") {
      const [plans] = await db.execute(
        'SELECT MIN(price) as min_price FROM plans WHERE is_active = 1 AND tier_level > 0'
      );
      const minPrice = parseFloat(plans[0]?.min_price);

      if (!Number.isFinite(minPrice) || minPrice <= 1) {
        return res.status(400).json({
          success: false,
          message: "Cannot validate flat coupon: no active paid plans priced above Rs 1.00",
        });
      }

      if (minPrice - merged.discount_value < 1) {
        return res.status(400).json({
          success: false,
          message: `Flat discount must leave at least Rs 1.00 on the lowest paid plan (max Rs ${(minPrice - 1).toFixed(2)})`,
        });
      }

      // Clear percent cap whenever coupon is (or switches to) flat (F-35)
      value.max_discount_amount = null;
    }

    // Validate date range
    if (merged.valid_from && merged.valid_until) {
      const validFrom = new Date(merged.valid_from);
      const validUntil = new Date(merged.valid_until);

      if (validUntil <= validFrom) {
        return res.status(400).json({
          success: false,
          message: "valid_until must be after valid_from",
        });
      }
    }

    await couponModel.update(couponId, value);

    return res.json({
      success: true,
      message: "Coupon updated successfully",
      data: { id: couponId },
    });
  } catch (err) {
    console.error("Update coupon error:", err);

    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "A coupon with this code already exists",
      });
    }

    return res.status(500).json({
      success: false,
      message: "Failed to update coupon",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};

/**
 * DELETE /api/v1/payments/coupons/:id  (soft delete)
 */
exports.deleteCoupon = async (req, res) => {
  try {
    const idSchema = Joi.number().integer().positive().required();
    const { error: idError, value: couponId } = idSchema.validate(
      req.params.id,
    );

    if (idError) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid coupon ID" });
    }

    const existingCoupon = await couponModel.getById(couponId);
    if (!existingCoupon) {
      return res
        .status(404)
        .json({ success: false, message: "Coupon not found" });
    }

    await couponModel.deactivate(couponId);

    return res.json({
      success: true,
      message: "Coupon deactivated successfully",
      data: { id: couponId },
    });
  } catch (err) {
    console.error("Delete coupon error:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to deactivate coupon",
      error: process.env.NODE_ENV === "development" ? err.message : undefined,
    });
  }
};
