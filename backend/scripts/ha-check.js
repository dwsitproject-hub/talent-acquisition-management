/**
 * HA self-check, run inside the backend image against the real env:
 *   docker compose ... run --rm backend node scripts/ha-check.js
 * Exits 1 if any check fails. Safe to run on staging or in the Zone B pilot.
 *
 * Cross-node checks (guideline T1) run when both nodes are given. They need a pilot sign-in (see set-local-password.js):
 *   docker compose ... run --rm -e HA_NODE1=http://172.28.96.51:4001 -e HA_NODE2=http://172.28.85.51:4001 \
 *     -e PILOT_EMAIL=tester@pilot.local -e PILOT_PASSWORD='...' backend node scripts/ha-check.js
 * Without PILOT_EMAIL/PILOT_PASSWORD only the readiness and API-only checks run.
 */
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const ha = require('../src/utils/ha');
const { checkStorage, getStorageRoot } = require('../src/config/storage');
const prismaBase = require('../src/config/prismaBase');
const redis = require('../src/config/redis');
const { runWithAdvisoryLock } = require('../src/utils/advisoryLock');
const { createSharedCache } = require('../src/utils/sharedCache');

const results = [];
function record(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`);
}

async function http(method, url, { body, token } = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method,
      signal: ctl.signal,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null;
    try { json = await res.json(); } catch (_) { /* not JSON */ }
    return { status: res.status, json };
  } finally {
    clearTimeout(t);
  }
}

// T1: two backend nodes, one database, one JWT secret
async function crossNodeChecks(n1, n2) {
  for (const n of [n1, n2]) {
    try {
      const r = await http('GET', `${n}/health/ready`);
      record(`T1 ${n} /health/ready`, r.status === 200, `status ${r.status}`);
    } catch (e) {
      record(`T1 ${n} /health/ready`, false, e.message);
    }
    try {
      const r = await http('GET', `${n}/`);
      record(`R3 ${n} / is 404 (API only)`, r.status === 404, `status ${r.status}`);
    } catch (e) {
      record(`R3 ${n} / is 404 (API only)`, false, e.message);
    }
  }
  const email = process.env.PILOT_EMAIL;
  const password = process.env.PILOT_PASSWORD;
  if (!email || !password) {
    console.log('SKIP  sign-in across nodes (set PILOT_EMAIL and PILOT_PASSWORD)');
    return;
  }
  try {
    const login = await http('POST', `${n1}/api/auth/login`, { body: { email, password } });
    const token = login.json && login.json.data && login.json.data.accessToken;
    record('T1 sign in on node 1', login.status === 200 && !!token, `status ${login.status}`);
    if (token) {
      const r2 = await http('GET', `${n2}/api/masters/divisions`, { token });
      record('T1 token from node 1 accepted by node 2 (same JWT secret and database)', r2.status === 200, `status ${r2.status}`);
      const r1 = await http('GET', `${n1}/api/masters/divisions`, { token });
      record('T1 same read on node 1', r1.status === 200, `status ${r1.status}`);
    }
  } catch (e) {
    record('T1 sign-in across nodes', false, e.message);
  }
}

async function main() {
  // R7: database reachable (hostname, TLS and pool come from DATABASE_URL)
  try {
    await prismaBase.$queryRaw`SELECT 1`;
    record('R7 database reachable', true);
  } catch (e) {
    record('R7 database reachable', false, e.message);
  }

  // R5: a job guarded by the advisory lock runs once when two "nodes" start it together
  try {
    let runs = 0;
    const job = () =>
      runWithAdvisoryLock('ha-check-job', async () => {
        runs += 1;
        await new Promise((r) => setTimeout(r, 500));
      });
    await Promise.all([job(), job()]);
    record('R5 job lock: two concurrent starts run once', runs === 1, `ran ${runs} time(s)`);
  } catch (e) {
    record('R5 job lock: two concurrent starts run once', false, e.message);
  }

  // R4: file store reachable and writable (mount marker if configured)
  const storage = checkStorage();
  record('R4 file store ready', storage.ok, storage.ok ? getStorageRoot() : storage.reason);

  // R6: Redis from env; cache survives Redis being absent
  try {
    await redis.ping();
    record('R6 redis reachable', true);
  } catch (e) {
    record('R6 redis reachable', false, `${e.message} (app falls back to per-node cache)`);
  }
  const cache = createSharedCache('ha-check', { ttlMs: 5000 });
  await cache.set('k', { ok: 1 });
  const hit = await cache.get('k');
  await cache.invalidate();
  const miss = await cache.get('k');
  record('R4 shared cache set/get/invalidate', !!hit && miss === null);

  // R1/R3/R8 config sanity
  record('R1 TRUST_PROXY set explicitly', !!process.env.TRUST_PROXY, `value=${String(ha.getTrustProxy())}`);
  record('R3 BACKEND_API_ONLY on', ha.isApiOnly());
  record('R7 migrations not run at start-up', process.env.PRISMA_MIGRATE_ON_START !== 'true');
  const weak = ha.findWeakSecrets();
  record('Secrets are strong', weak.length === 0, weak.join('; '));

  if (process.env.HA_NODE1 && process.env.HA_NODE2) await crossNodeChecks(process.env.HA_NODE1, process.env.HA_NODE2);

  await prismaBase.$disconnect().catch(() => {});
  await redis.quit().catch(() => {});
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
