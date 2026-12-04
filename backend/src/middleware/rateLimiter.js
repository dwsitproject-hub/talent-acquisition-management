const rateLimit = require('express-rate-limit');
const { RedisStore } = require('rate-limit-redis');
const redis = require('../config/redis');

/**
 * RATE_LIMIT_STORE=redis shares counters between backend nodes (needed with two BE nodes,
 * otherwise each node enforces its own limit). Default "memory" keeps today's behaviour.
 * passOnStoreError: if Redis is down the request is allowed (per-node limits are gone, API stays up).
 */
const useRedisStore = String(process.env.RATE_LIMIT_STORE || 'memory').toLowerCase() === 'redis';
// Own connection that queues commands until Redis is reachable: RedisStore loads its Lua
// script when it is created (at start-up), which the cache client (no offline queue) would reject.
// commandTimeout keeps a Redis outage from stalling requests; passOnStoreError then lets them through.
let rateLimitClient = null;
function getRateLimitClient() {
  if (!rateLimitClient) {
    rateLimitClient = redis.createClient({
      enableOfflineQueue: true,
      commandTimeout: 500,
      lazyConnect: false,
    });
    rateLimitClient.on('error', () => {});
  }
  return rateLimitClient;
}

// RedisStore loads its Lua scripts in the constructor. If Redis is slow or down at start-up that
// promise rejects, and an unhandled rejection kills the process (winston exitOnError). Swallow it:
// the store reloads the script on the first request that needs it (passOnStoreError covers the gap).
class SafeRedisStore extends RedisStore {
  constructor(options) {
    super(options);
    this.incrementScriptSha.catch(() => {});
    this.getScriptSha.catch(() => {});
  }
}

function storeFor(prefix) {
  if (!useRedisStore) return {};
  const client = getRateLimitClient();
  return {
    store: new SafeRedisStore({
      prefix: `rl:${prefix}:`,
      sendCommand: (...args) => client.call(...args),
    }),
    passOnStoreError: true,
  };
}

/**
 * General API rate limiter
 */
const generalLimiter = rateLimit({
  ...storeFor('general'),
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS) || 100,
  message: {
    success: false,
    message: 'Too many requests, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => {
    // When mounted on /api, req.path will look like "/auth/login", "/health", etc.
    // Keep auth endpoints controlled by their own limiters (e.g., loginLimiter) instead of generalLimiter.
    if (req.path === '/health') return true;
    if (req.path.startsWith('/auth/')) return true;
    return false;
  },
});

/**
 * Login endpoint rate limiter (stricter)
 */
const loginLimiter = rateLimit({
  ...storeFor('login'),
  windowMs: parseInt(process.env.RATE_LIMIT_LOGIN_WINDOW) || 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.RATE_LIMIT_LOGIN_MAX) || 20, // Increased from 5 to 20
  skipSuccessfulRequests: true, // Don't count successful logins
  message: {
    success: false,
    message: 'Too many login attempts, please try again after 15 minutes',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * File upload rate limiter
 * Increased limit to allow multiple file uploads (e.g., 5 additional files + CV)
 */
const uploadLimiter = rateLimit({
  ...storeFor('upload'),
  windowMs: 60 * 60 * 1000, // 1 hour
  max: parseInt(process.env.UPLOAD_RATE_LIMIT_MAX) || 50, // 50 uploads per hour (allows multiple files per candidate)
  message: {
    success: false,
    message: 'Too many file uploads, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * AI endpoints rate limiter (more restrictive)
 */
const aiLimiter = rateLimit({
  ...storeFor('ai'),
  windowMs: parseInt(process.env.AI_RATE_LIMIT_WINDOW) || 60 * 60 * 1000, // 1 hour
  max: parseInt(process.env.AI_RATE_LIMIT_MAX) || 10,
  message: {
    success: false,
    message: 'AI service rate limit exceeded, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Password reset rate limiter
 */
const passwordResetLimiter = rateLimit({
  ...storeFor('password-reset'),
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3, // 3 attempts per hour
  message: {
    success: false,
    message: 'Too many password reset attempts, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Registration rate limiter
 */
const registrationLimiter = rateLimit({
  ...storeFor('register'),
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5, // 5 registrations per hour per IP
  message: {
    success: false,
    message: 'Too many registration attempts, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * Document download limiter. Separate store from generalLimiter so file
 * downloads do not consume the /api request budget.
 */
const downloadLimiter = rateLimit({
  ...storeFor('download'),
  windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000,
  max: parseInt(process.env.DOWNLOAD_RATE_LIMIT_MAX) || 300,
  message: {
    success: false,
    message: 'Too many file downloads, please try again later',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = {
  generalLimiter,
  loginLimiter,
  uploadLimiter,
  downloadLimiter,
  aiLimiter,
  passwordResetLimiter,
  registrationLimiter,
};

