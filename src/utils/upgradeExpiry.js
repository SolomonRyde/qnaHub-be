/**
 * Upgrade Expiry Calculator - Flat-30 Grace Period Convention
 *
 * This module implements the "flat-30" grace period system for subscription upgrades.
 * The system provides users with extra grace days based on when they upgrade within
 * a calendar month, ensuring fair treatment regardless of upgrade timing.
 *
 * @module utils/upgradeExpiry
 */

/**
 * Calculates subscription expiry date using the flat-30 grace period convention.
 *
 * **Flat-30 Convention Explanation:**
 *
 * When a user upgrades their subscription, they receive:
 * 1. Grace period days = max(0, 30 - dayOfMonth)
 *    - Upgrades on day 1-29: Receive (30 - dayOfMonth) grace days
 *    - Upgrades on day 30+: Receive 0 grace days
 * 2. Base subscription days = 30 days (always)
 * 3. Total days = grace_days + 30
 *
 * **Examples:**
 * - Upgrade on January 1st: grace = 29 days, total = 59 days → expires March 1st
 * - Upgrade on January 15th: grace = 15 days, total = 45 days → expires March 1st
 * - Upgrade on January 30th: grace = 0 days, total = 30 days → expires March 1st
 * - Upgrade on January 31st: grace = 0 days, total = 30 days → expires March 2nd
 * - Upgrade on February 28th (non-leap): grace = 2 days, total = 32 days → expires April 1st
 *
 * **Rationale:**
 * This convention ensures users who upgrade early in the month get compensated
 * for the "unused" portion of their current billing cycle, while still receiving
 * a full 30-day subscription period. It normalizes expiry dates relative to the
 * start of the month, creating predictable billing cycles.
 *
 * @param {Date|string} upgradeDate - The date when the user upgraded their subscription.
 *                                     Can be a Date object or ISO string (YYYY-MM-DD).
 *
 * @returns {Object} Upgrade calculation result
 * @returns {number} return.grace_days - Number of grace period days awarded (0-29)
 * @returns {number} return.total_days - Total days until expiry (grace_days + 30)
 * @returns {Date} return.new_expiry - The calculated expiry date
 * @returns {Date} return.upgrade_date - The original upgrade date (normalized to Date object)
 *
 * @throws {Error} If upgradeDate is invalid or cannot be parsed
 *
 * @example
 * // Upgrade on the 5th of the month
 * const result = calculateUpgradeExpiry(new Date('2026-01-05'));
 * // Returns: {
 * //   grace_days: 25,
 * //   total_days: 55,
 * //   new_expiry: Date('2026-03-01'),
 * //   upgrade_date: Date('2026-01-05')
 * // }
 *
 * @example
 * // Upgrade on the 30th of the month
 * const result = calculateUpgradeExpiry('2026-01-30');
 * // Returns: {
 * //   grace_days: 0,
 * //   total_days: 30,
 * //   new_expiry: Date('2026-03-01'),
 * //   upgrade_date: Date('2026-01-30')
 * // }
 */
function calculateUpgradeExpiry(upgradeDate) {
  // Normalize input to Date object
  let upgradeDateObj;

  if (upgradeDate instanceof Date) {
    upgradeDateObj = new Date(upgradeDate);
  } else if (typeof upgradeDate === 'string') {
    upgradeDateObj = new Date(upgradeDate);
  } else {
    throw new Error('Invalid upgradeDate: must be a Date object or ISO string');
  }

  // Validate date
  if (isNaN(upgradeDateObj.getTime())) {
    throw new Error('Invalid upgradeDate: could not parse date');
  }

  // Extract day of month (1-31) in Asia/Kolkata timezone
  const kolkataDate = new Date(upgradeDateObj.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const dayOfMonth = kolkataDate.getDate();

  // Calculate grace period: max(0, 30 - dayOfMonth)
  // - Day 1: 30 - 1 = 29 grace days
  // - Day 15: 30 - 15 = 15 grace days
  // - Day 30+: max(0, 30 - 30) = 0 grace days
  const grace_days = Math.max(0, 30 - dayOfMonth);

  // Total subscription days = grace period + base 30 days
  const total_days = grace_days + 30;

  // Calculate new expiry date by adding total_days to upgrade date
  // Uses real calendar days (handles month/year boundaries automatically)
  const new_expiry = new Date(upgradeDateObj);
  new_expiry.setDate(new_expiry.getDate() + total_days);

  return {
    grace_days,
    total_days,
    new_expiry,
    upgrade_date: upgradeDateObj
  };
}

module.exports = {
  calculateUpgradeExpiry
};