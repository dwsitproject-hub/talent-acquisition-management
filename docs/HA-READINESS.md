# TAS — HA readiness (Application Team Guideline v4)

Branch `feat/ha-readiness`. Every change is behind an env setting whose default is today's behaviour, so the
current staging/production deployment is unchanged until the HA compose files are used.

## What changed

| Rule | Change | Switch (default = unchanged) | Files |
|---|---|---|---|
| R1 | Trust-proxy hop count from env | `TRUST_PROXY` (default `1`; HA compose sets `2` for the pilot (FE nginx + ALB internal listener); production counts every hop in front of the backend, including the WAF) | `src/app.js`, `src/utils/ha.js` |
| R2 | HA compose files with no `container_name`, host ports bound to the node's private IP | `docker-compose.ha.*.yml` | new |
| R3 | API-only backend; FE nginx forwards `/api` and `/uploads` to **both** BE nodes by name, retries on the other node | `BACKEND_API_ONLY=true`, `BACKEND_SERVERS` | `src/app.js`, `nginx/nginx.ha.conf`, `nginx/ha-start-nginx.sh` |
| R4 | Dashboard and FPTK-summary caches shared through Redis (version key, so an invalidate on one node clears all); rate limiter can use Redis; file store refuses to auto-create the share root | `RATE_LIMIT_STORE=redis`, `STORAGE_REQUIRE_MOUNT=true`, `STORAGE_MOUNT_MARKER` | `src/utils/sharedCache.js`, `src/middleware/rateLimiter.js`, `src/config/storage.js` |
| R5 | Hourly onboarding reminder runs on one node (Postgres transaction-level advisory lock) | `ONBOARDING_REMINDER_USE_LOCK` (default on; `false` restores old) | `src/utils/advisoryLock.js`, `src/jobs/onboardingJoinReminderJob.js` |
| R6 | Redis reconnects forever with capped back-off (used to give up after 3 tries); optional TLS | `REDIS_TLS=true` or `rediss://` URL | `src/config/redis.js` |
| R7 | Migrations as a one-off `migrate` service; pool size and `sslmode` stay in `DATABASE_URL` | `PRISMA_MIGRATE_ON_START=false` in HA compose | `docker-compose.ha.backend.yml` |
| R8 | Subnet pinned per compose file; hard-coded `172.30.63.129` removed from dev/prod compose CORS | `TAS_SUBNET` | `docker-compose*.yml` |
| R9/R10 | One compose file per tier + per-node env file kept outside the checkout (`/opt/tas/`) | `.env.ha.*.example` | new |
| Health | `/health/live`, `/health/ready` (DB + file store, 503 while draining); `/health` unchanged | — | `src/app.js` |
| Stop | On SIGTERM: fail readiness, optional drain, finish requests, close DB and Redis, force-exit limit configurable | `SHUTDOWN_DRAIN_MS` (0), `SHUTDOWN_TIMEOUT_MS` (10000; HA sets 5000 / 25000) | `src/server.js` |
| Secrets | Warn at start-up on placeholder/short secrets; refuse to start when `STRICT_SECRETS=true` | `STRICT_SECRETS` | `src/server.js`, `src/utils/ha.js` |

New endpoint alias: documents are also served at `/api/uploads/*` (same handler as `/uploads/*`), so a backend that only
exposes `/api` can still serve them. The HA nginx maps the browser's `/uploads/*` to it.

## How it was verified (2026-12-01)

- Unit tests: `tests/unit/ha.test.js`, `sharedCache.test.js`, `advisoryLock.test.js` (12 tests pass). The only failing
  suite, `dashboardService.filters.test.js`, fails identically without these changes.
- Booted the app with `BACKEND_API_ONLY=true`, `TRUST_PROXY=3`: `/health`, `/health/live` 200; `/health/ready` 503 with the
  database down; `/api` and `/auth/oidc/status` 404; `/api/uploads/x` 401 (auth enforced).
- Against throwaway Postgres 16 and Redis 7 containers, `node scripts/ha-check.js`: 9/9 checks pass, including two
  concurrent job starts running once. Redis stop/start: the client reconnected on its own.
- `docker compose config` is valid for both HA files; `nginx -t` passes and the generated upstream lists both BE nodes.

## Two-node run (2026-12-02, local Docker: Postgres 16, Redis 7, two backend containers, HA nginx)

- Both backends `healthy`; FE `/health` 200; `/api/health` `ready`; `/api/` 404 (API-only).
- Spread across nodes: 19 and 21 of 40 requests.
- Failover: 100 of 100 requests returned 200 while one backend was stopped (graceful stop, exit 0, "Graceful shutdown completed").
- Job lock across two real containers: the second node got `{"ran":false}` while the first held the lock.
- Rate-limit counters were written to the shared Redis (`rl:general:*`).
- **Bug found and fixed by this run:** with `RATE_LIMIT_STORE=redis` the store loaded its Lua script at start-up before
  Redis was connected; the rejection was unhandled and winston exited the process. `SafeRedisStore` now swallows that
  and the library reloads the script on the first request.
- nginx will not start if a name in `BACKEND_SERVERS` does not resolve at boot (`host not found in upstream`). Use DNS names
  that always resolve (PrivateZone A records), even when a node is down.
- Local Docker here has a 1 s default stop timeout, so `docker stop` without `-t` killed the backend (exit 137). The compose
  files set `stop_grace_period: 30s`; confirm the Zone B daemon does not override it.

## Not verified yet

- `/health/ready` with a real mounted Synology share, and the Zone B route to it (open decision D2).
- Reconnect after killing DB sessions (`pg_terminate_backend`); Prisma reconnects by itself but this was not exercised.
- Cross-node cache invalidation with an authenticated user (unit-tested with a fake Redis only).
- Everything on the real Zone B servers: see `deploy/zone-b-pilot/DEPLOY-STEPS.md` (with INFRA-REQUEST.md, TEST-STEPS.md and PILOT-RESULTS.md).

## Still open

1. **D3 (guideline rev 33):** FE to BE goes through an internal listener on the ALB (frontend-only port, BE server group, dedicated ALB security group). Set `BACKEND_SERVERS` to the ALB's two zone addresses and that port once Infra creates it; the pilot uses the BE server directly.
2. **Root-level `/uploads` still exists** on the backend. It cannot be removed until the admin and candidate frontends
   stop calling it directly; the HA nginx already routes around it.
3. **Hub redirect URI:** in API-only mode the root alias `/auth/oidc/callback` is off. Register
   `https://<host>/api/auth/oidc/callback` in the DWS Hub and set `OIDC_REDIRECT_URI` to match before enabling it.
4. **`NEXT_PUBLIC_*` values are baked into the frontend image at build time**, so the FE image still differs per environment
   (R10). Moving them to a runtime config is a separate change.
5. **Exposure class:** TAS is public (`energi-up.com`, production `tas.energi-up.com`, test `tas-pilot.energi-up.com`). Candidates use the
   admin site's own pages on the same host (`/candidate-form/<token>`); the separate `candidate-portal/` app is not deployed, so the HA
   compose does not build or run it.
6. **Logs:** the file loggers are still on (written to `/tmp/tas-logs` in HA). Stdout logging is already on; removing the
   file transports is optional.
7. **Unused dependency:** `bull` is in `backend/package.json` but not used.
8. **API Gateway:** route inventory for external callers not done. TAS has no external-system callers identified in code.
9. **Connection budget:** the HA example sets `connection_limit=10` per container; check the RDS `max_connections` against
   all apps x 2 nodes.

## Rollout (guideline steps 2 to 4)

1. Merge to the SIT branch; deploy to today's staging with no new env set. Nothing should change for users.
2. Fill `.env.ha.backend` / `.env.ha.frontend` on the Zone B pilot servers (isolated DB copy, Mailpit, SSO off, own
   Synology folder) and run the `migrate` service, then `backend`, then the FE stack.
3. `docker compose ... run --rm backend node scripts/ha-check.js`, then the failover loop and the Mailpit once-only check.
4. Send results to the HA lead; ALB onboarding with a test hostname follows.
