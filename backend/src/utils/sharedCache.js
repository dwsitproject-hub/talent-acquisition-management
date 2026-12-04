const redis = require('../config/redis');

/**
 * Small TTL cache that is shared between backend nodes when Redis is reachable
 * and falls back to a per-process Map when it is not (today's behaviour).
 *
 * invalidate() bumps a namespace version, so every node stops serving the old
 * entries at once without scanning keys.
 */
function createSharedCache(namespace, { ttlMs, maxLocal = 200 }) {
  const local = new Map();
  let localVersion = 0;
  const verKey = `cache:${namespace}:ver`;

  async function currentVersion() {
    if (!redis.isConnected()) return `L${localVersion}`;
    try {
      const v = await redis.get(verKey);
      return `R${v || 0}`;
    } catch (_) {
      return `L${localVersion}`;
    }
  }

  async function get(key) {
    const ver = await currentVersion();
    if (ver.startsWith('R')) {
      const raw = await redis.get(`cache:${namespace}:${ver}:${key}`);
      if (raw) {
        try {
          return JSON.parse(raw);
        } catch (_) {
          return null;
        }
      }
      return null;
    }
    const entry = local.get(`${ver}:${key}`);
    if (!entry) return null;
    if (Date.now() - entry.ts > ttlMs) {
      local.delete(`${ver}:${key}`);
      return null;
    }
    return entry.data;
  }

  async function set(key, data) {
    const ver = await currentVersion();
    if (ver.startsWith('R')) {
      await redis.set(`cache:${namespace}:${ver}:${key}`, JSON.stringify(data), 'PX', ttlMs);
      return;
    }
    if (local.size >= maxLocal) local.delete(local.keys().next().value);
    local.set(`${ver}:${key}`, { ts: Date.now(), data });
  }

  async function invalidate() {
    localVersion += 1;
    local.clear();
    if (redis.isConnected()) {
      try {
        await redis.client.incr(verKey);
      } catch (_) {
        /* Redis is a cache only; TTL bounds staleness */
      }
    }
  }

  return { get, set, invalidate };
}

module.exports = { createSharedCache };
