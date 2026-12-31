const db = require("../config/db");

/**
 * Normalize applicable_plan_ids into an array of numbers (or null).
 * Handles: null, JSON string, already-parsed array (mysql2 parses JSON columns),
 * and a bare number (e.g. 2 -> [2]).
 */
const normalizePlanIds = (value) => {
  if (value === null || value === undefined || value === "") return null;

  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch (e) {
      return null;
    }
  }

  if (Array.isArray(parsed)) return parsed.map(Number);
  if (typeof parsed === "number") return [parsed];
  return null;
};

/**
 * Create new coupon
 */
exports.create = async ({
  code,
  description,
  discount_type,
  discount_value,
  max_discount_amount,
  applicable_plan_ids,
  usage_limit_total,
  usage_limit_per_user,
  valid_from,
  valid_until,
  is_active,
}) => {
  const planIds = normalizePlanIds(applicable_plan_ids);

  const [result] = await db.execute(
    `INSERT INTO coupons 
     (code, description, discount_type, discount_value, max_discount_amount,
      applicable_plan_ids, usage_limit_total, usage_limit_per_user,
      valid_from, valid_until, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      code.toUpperCase(),
      description || null,
      discount_type,
      discount_value,
      max_discount_amount || null,
      planIds ? JSON.stringify(planIds) : null,
      usage_limit_total || null,
      usage_limit_per_user || 1,
      valid_from || null,
      valid_until || null,
      is_active === false ? 0 : 1,
    ],
  );
  return result.insertId;
};

/**
 * Get coupon by code (with row lock for transaction)
 */
exports.getByCodeForUpdate = async (connection, code) => {
  const [rows] = await connection.execute(
    `SELECT * FROM coupons WHERE code = ? AND is_active = 1 FOR UPDATE`,
    [code.toUpperCase()],
  );

  if (!rows[0]) return null;
  rows[0].applicable_plan_ids = normalizePlanIds(rows[0].applicable_plan_ids);
  return rows[0];
};

/**
 * Get coupon by ID
 */
exports.getById = async (id) => {
  const [rows] = await db.execute(`SELECT * FROM coupons WHERE id = ?`, [id]);

  if (!rows[0]) return null;
  rows[0].applicable_plan_ids = normalizePlanIds(rows[0].applicable_plan_ids);
  return rows[0];
};

/**
 * List all coupons (admin) -> { coupons, total }
 */
exports.listAll = async (limit = 50, offset = 0) => {
  const [rows] = await db.execute(
    `SELECT c.*,
       (SELECT COUNT(*) FROM coupon_redemptions WHERE coupon_id = c.id) as times_used
     FROM coupons c
     ORDER BY c.created_at DESC
     LIMIT ? OFFSET ?`,
    [limit, offset],
  );

  const [countRows] = await db.execute(`SELECT COUNT(*) as total FROM coupons`);

  const coupons = rows.map((row) => ({
    ...row,
    applicable_plan_ids: normalizePlanIds(row.applicable_plan_ids),
  }));

  return { coupons, total: parseInt(countRows[0].total) || 0 };
};

/**
 * Update coupon
 */
exports.update = async (id, updates) => {
  const allowed = [
    "code",
    "description",
    "discount_type",
    "discount_value",
    "max_discount_amount",
    "applicable_plan_ids",
    "usage_limit_total",
    "usage_limit_per_user",
    "valid_from",
    "valid_until",
    "is_active",
  ];

  const fields = [];
  const values = [];

  Object.entries(updates).forEach(([key, val]) => {
    if (!allowed.includes(key)) return;

    let v = val;
    if (key === "code" && typeof v === "string") v = v.toUpperCase();
    if (key === "applicable_plan_ids") {
      const ids = normalizePlanIds(v);
      v = ids ? JSON.stringify(ids) : null;
    }
    if (key === "is_active") v = v ? 1 : 0;

    fields.push(`${key} = ?`);
    values.push(v);
  });

  if (!fields.length) return;

  values.push(id);
  await db.execute(
    `UPDATE coupons SET ${fields.join(", ")} WHERE id = ?`,
    values,
  );
};

/**
 * Delete (deactivate) coupon
 */
exports.deactivate = async (id) => {
  await db.execute(`UPDATE coupons SET is_active = 0 WHERE id = ?`, [id]);
};

/**
 * Get usage statistics
 */
exports.getUsageStats = async (couponId) => {
  const [rows] = await db.execute(
    `SELECT
       COUNT(*) as total_redemptions,
       SUM(discount_applied) as total_discount_given
     FROM coupon_redemptions
     WHERE coupon_id = ?`,
    [couponId],
  );
  return rows[0];
};

/**
 * Get overall coupon statistics
 */
exports.getCouponStats = async () => {
  const [stats] = await db.execute(
    `SELECT
       COUNT(*) as total_coupons,
       SUM(CASE WHEN is_active = 1 AND (valid_until IS NULL OR valid_until > NOW()) THEN 1 ELSE 0 END) as active_coupons,
       SUM(CASE WHEN is_active = 1 AND valid_until IS NOT NULL AND valid_until <= NOW() THEN 1 ELSE 0 END) as expired_coupons,
       SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) as inactive_coupons
     FROM coupons`,
  );

  const [redemptions] = await db.execute(
    `SELECT
       COUNT(*) as total_redemptions,
       COALESCE(SUM(discount_applied), 0) as total_discount_given
     FROM coupon_redemptions`,
  );

  return {
    total_coupons: parseInt(stats[0].total_coupons) || 0,
    active_coupons: parseInt(stats[0].active_coupons) || 0,
    expired_coupons: parseInt(stats[0].expired_coupons) || 0,
    inactive_coupons: parseInt(stats[0].inactive_coupons) || 0,
    total_redemptions: parseInt(redemptions[0].total_redemptions) || 0,
    total_discount_given: parseFloat(redemptions[0].total_discount_given) || 0,
  };
};
