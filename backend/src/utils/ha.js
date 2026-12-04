/**
 * HA helpers: runtime flags shared by app.js, server.js and the health checks.
 * Every default keeps today's single-node behaviour (see docs/HA-READINESS.md).
 */

const state = { shuttingDown: false };

function envBool(name, fallback = false) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(v).trim());
}

/**
 * TRUST_PROXY: number of proxy hops in front of the backend (WAF, ALB, FE nginx = 3),
 * or an Express trust-proxy string ("loopback", "10.0.0.0/8"). Default 1 (unchanged).
 */
function getTrustProxy() {
  const raw = String(process.env.TRUST_PROXY ?? '').trim();
  if (!raw) return 1;
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  if (/^(true|false)$/i.test(raw)) return /^true$/i.test(raw);
  return raw;
}

/** BACKEND_API_ONLY=true: serve only /api and health checks (no API index, no root-level OIDC aliases). */
function isApiOnly() {
  return envBool('BACKEND_API_ONLY', false);
}

function isShuttingDown() {
  return state.shuttingDown;
}

function markShuttingDown() {
  state.shuttingDown = true;
}

/** Weak or placeholder secret detection (JWT_SECRET etc). */
const WEAK_PATTERNS = [/change[_-]?me/i, /^default/i, /^secret$/i, /^password/i, /your[_-]?secret/i, /0123456789abcdef/i];

function findWeakSecrets(names = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ENCRYPTION_KEY']) {
  const weak = [];
  for (const name of names) {
    const v = process.env[name];
    if (!v) {
      weak.push(`${name} is not set`);
      continue;
    }
    if (WEAK_PATTERNS.some((re) => re.test(v))) weak.push(`${name} looks like a placeholder/default`);
    else if (name !== 'ENCRYPTION_KEY' && v.length < 32) weak.push(`${name} is shorter than 32 characters`);
  }
  return weak;
}

module.exports = {
  envBool,
  getTrustProxy,
  isApiOnly,
  isShuttingDown,
  markShuttingDown,
  findWeakSecrets,
};
