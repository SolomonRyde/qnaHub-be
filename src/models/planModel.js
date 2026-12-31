const db = require('../config/db');

/**
 * Get all active plans for public display
 * @returns {Array} Array of plan objects
 */
exports.getActivePlans = async () => {
  const [rows] = await db.execute(
    `SELECT id, name, tier_level, price, currency, monthly_limit, description, razorpay_plan_id
     FROM plans
     WHERE is_active = 1
     ORDER BY tier_level ASC`
  );
  return rows;
};

/**
 * Get plan by ID
 * @param {number} id - Plan ID
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 * @returns {Object|null} Plan object or null if not found
 */
exports.getById = async (id, connection = null) => {
  const executor = connection || db;
  const [rows] = await executor.execute(
    `SELECT * FROM plans WHERE id = ? AND is_active = 1`,
    [id]
  );
  return rows[0] || null;
};

/**
 * Get plan by ID including inactive plans (F-39).
 * Used for existing subscribers' current/previous plans during upgrades and refunds.
 * @param {number} id - Plan ID
 * @param {Object|null} [connection=null] - Optional transactional MySQL connection
 * @returns {Object|null} Plan object or null if not found
 */
exports.getByIdIncludingInactive = async (id, connection = null) => {
  const executor = connection || db;
  const [rows] = await executor.execute(
    `SELECT * FROM plans WHERE id = ?`,
    [id]
  );
  return rows[0] || null;
};

/**
 * Get plan by tier level
 * @param {number} tierLevel - Tier level (0, 1, 2)
 * @returns {Object|null} Plan object or null if not found
 */
exports.getByTierLevel = async (tierLevel) => {
  const [rows] = await db.execute(
    `SELECT * FROM plans WHERE tier_level = ? AND is_active = 1`,
    [tierLevel]
  );
  return rows[0] || null;
};