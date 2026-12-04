const crypto = require('crypto');
const prismaBase = require('../config/prismaBase');
const logger = require('./logger');

/**
 * Cluster-wide "run once" guard using a Postgres transaction-level advisory lock.
 * The lock is released automatically when the transaction ends (commit, rollback
 * or lost connection), so a crashed node can never hold it forever.
 *
 * Transaction-level on purpose: Prisma pools connections, so a session-level
 * pg_try_advisory_lock could be unlocked from a different connection.
 *
 * @param {string} name   Stable job name (hashed to a 64-bit key)
 * @param {() => Promise<any>} fn  Work to run while holding the lock
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<{ ran: boolean, result?: any }>}
 */
function lockKey(name) {
  // pg advisory locks take a signed bigint
  return crypto.createHash('sha256').update(`tas:${name}`).digest().readBigInt64BE(0);
}

async function runWithAdvisoryLock(name, fn, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
  const key = lockKey(name);
  return prismaBase.$transaction(
    async (tx) => {
      const rows = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${key}::bigint) AS locked`;
      if (!rows?.[0]?.locked) {
        logger.info(`[advisoryLock] ${name}: held by another node, skipping`);
        return { ran: false };
      }
      const result = await fn();
      return { ran: true, result };
    },
    { maxWait: 5000, timeout: timeoutMs }
  );
}

module.exports = { runWithAdvisoryLock, lockKey };
