/**
 * HA self-check, run inside the backend image against the real env:
 *   docker compose ... run --rm backend node scripts/ha-check.js
 * Exits 1 if any check fails. Safe to run on staging or in the Zone B pilot.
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
