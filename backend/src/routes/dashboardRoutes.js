const express = require('express');
const { createSharedCache } = require('../utils/sharedCache');
const router = express.Router();
const { authenticate, authorize } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/errorHandler');
const dashboardService = require('../services/dashboardService');

/**
 * TTL cache for dashboard stats, shared between backend nodes via Redis
 * (falls back to per-process when Redis is down).
 * Key: "<userId>:<serialised filter options>"
 * Prevents redundant DB round-trips when the same user refreshes or
 * toggles filters rapidly. Entries expire after CACHE_TTL_MS.
 */
const CACHE_TTL_MS = 30_000; // 30 seconds
const statsCache = createSharedCache('dashboardStats', { ttlMs: CACHE_TTL_MS, maxLocal: 200 });

function buildStatsCacheKey(user, options) {
  const userId = user?.id ?? 'anon';
  const opts = JSON.stringify(options);
  return `${userId}:${opts}`;
}

const getCachedStats = (key) => statsCache.get(key);
const setCachedStats = (key, data) => statsCache.set(key, data);

/**
 * @route   GET /api/dashboard/stats
 * @desc    Get dashboard statistics
 * @access  Private (TA, HRBP, Admin, CHRO)
 */
router.get(
  '/stats',
  authenticate,
  authorize('TA_HO', 'HRBP', 'TA_SITE', 'SUPER_ADMIN', 'CHRO', 'DEPARTMENT_HEAD', 'HIRING_MANAGER'),
  asyncHandler(async (req, res) => {
    const { priority, positionStatus, area, areaDetails, periodStart, periodEnd, previousStart, previousEnd } =
      req.query;
    const options = {
      priority,
      positionStatus,
      area,
      areaDetails,
      periodStart,
      periodEnd,
      previousStart,
      previousEnd,
    };

    const cacheKey = buildStatsCacheKey(req.user, options);
    const cached = await getCachedStats(cacheKey);
    if (cached) {
      res.set('Cache-Control', `private, max-age=${Math.floor(CACHE_TTL_MS / 1000)}`);
      res.set('X-Dashboard-Cache', 'HIT');
      return res.json({ success: true, data: cached });
    }

    const stats = await dashboardService.getDashboardStats(req.user, options);
    await setCachedStats(cacheKey, stats);
    res.set('Cache-Control', `private, max-age=${Math.floor(CACHE_TTL_MS / 1000)}`);
    res.set('X-Dashboard-Cache', 'MISS');
    res.json({
      success: true,
      data: stats,
    });
  })
);

/**
 * @route   GET /api/dashboard/metrics
 * @desc    Get dashboard metrics (alias for stats)
 * @access  Private (TA, HRBP, Admin, CHRO)
 */
router.get(
  '/metrics',
  authenticate,
  authorize('TA_HO', 'HRBP', 'TA_SITE', 'SUPER_ADMIN', 'CHRO', 'DEPARTMENT_HEAD', 'HIRING_MANAGER'),
  asyncHandler(async (req, res) => {
    const { priority, positionStatus, area, areaDetails, periodStart, periodEnd, previousStart, previousEnd } =
      req.query;
    const options = {
      priority,
      positionStatus,
      area,
      areaDetails,
      periodStart,
      periodEnd,
      previousStart,
      previousEnd,
    };

    const cacheKey = buildStatsCacheKey(req.user, options);
    const cached = await getCachedStats(cacheKey);
    if (cached) {
      res.set('Cache-Control', `private, max-age=${Math.floor(CACHE_TTL_MS / 1000)}`);
      res.set('X-Dashboard-Cache', 'HIT');
      return res.json({ success: true, data: cached });
    }

    const stats = await dashboardService.getDashboardStats(req.user, options);
    await setCachedStats(cacheKey, stats);
    res.set('Cache-Control', `private, max-age=${Math.floor(CACHE_TTL_MS / 1000)}`);
    res.set('X-Dashboard-Cache', 'MISS');
    res.json({
      success: true,
      data: stats,
    });
  })
);

/**
 * @route   GET /api/dashboard/details
 * @desc    Drill-down list for dashboard cards / location overview (same filters as stats)
 * @access  Private
 */
router.get(
  '/details',
  authenticate,
  authorize('TA_HO', 'HRBP', 'TA_SITE', 'SUPER_ADMIN', 'CHRO', 'DEPARTMENT_HEAD', 'HIRING_MANAGER'),
  asyncHandler(async (req, res) => {
    const {
      priority,
      positionStatus,
      area,
      areaDetails,
      periodStart,
      periodEnd,
      previousStart,
      previousEnd,
      detail,
      areaDetail,
      slaBucket,
      usePeriod,
    } = req.query;
    const result = await dashboardService.getDashboardDetailList(req.user, {
      priority,
      positionStatus,
      area,
      areaDetails,
      periodStart,
      periodEnd,
      previousStart,
      previousEnd,
      detail,
      areaDetail,
      slaBucket,
      usePeriod,
    });
    // Detail lists are user-scoped drill-downs; short private cache is safe
    res.set('Cache-Control', 'private, max-age=30');
    res.json({
      success: true,
      data: result,
    });
  })
);

module.exports = router;

