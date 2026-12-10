# TAS two-zone HA pilot: results and findings

Copy this file, fill it in, and send it to the HA lead. Test numbers follow [TEST-STEPS.md](TEST-STEPS.md).

| | |
|---|---|
| App | TAS (talent-acquisition-management) |
| Branch / commit | `feat/ha-readiness` / `____` |
| Pilot dates | `____` |
| Run by | `____` |
| Servers | FE Zone A Test `____`, FE Zone B `____`, BE Zone A Test `____`, BE Zone B `____`; ALB-Local, test host `____` |
| Result | **PASS / FAIL / PASS WITH FINDINGS** |

## 1. Summary

Three sentences: what was tested, whether failover worked, what is blocking production.

## 2. Isolation (nothing reached production)

| Item | Pilot setting | Confirmed |
|---|---|---|
| Database | `tas_pilot` on the staging RDS, restored with `copy-db.sh` (row counts matched) | [ ] |
| Redis | `____` (separate database or instance) | [ ] |
| Files | `APPs/dev/TAS-PILOT` at `/mnt/tas-pilot-nas`, marker `.tas-mount` | [ ] |
| E-mail | Shared Mailpit on BE Zone B only; the real relay was never configured | [ ] |
| SSO | Off | [ ] |
| Secrets | New `JWT_*` and `ENCRYPTION_KEY`; nothing copied from Zone A | [ ] |
| Clone clean-up | containers, crontab, host nginx, fstab, Docker networks (DEPLOY-STEPS.md section 4) | [ ] |
| Production unchanged | T12: containers, logs, row counts and mail logs compared before and after | [ ] |

## 3. Preflight and deploy

- `preflight.sh be` and `fe` on each server: paste the output (all PASS, or list the WARN lines accepted and why).
- `release.sh be` and `fe` output: commit printed, migration step, each container healthy after N seconds.
- Time taken from clean servers to a working pilot: `____`.

## 4. Test results

| # | Test | Pass criterion | Result |
|---|---|---|---|
| T1 | Health of every part | 4 x ready, 2 x 200, backend `/` is 404, ALB groups healthy | |
| T2 | Cross-node checks (`ha-check.js`) | every line PASS | `__/__` |
| T3 | Sign-in and navigation through the ALB name | no redirect to login, data on every page | |
| T4 | Failover (4 single stops, all backends down, Zone B down) | 150 x 200 (one or two 503 at an abrupt stop is normal) | `__ x 200, __ x other` |
| T5 | Planned drain (backend and frontend) | 150 x 200, no 503 | |
| T6 | Database connections cut | loop all 200, no restart, ready again, still signed in | |
| T7 | Files across zones | listed on both backends, every download works, same checksum | |
| T8 | Reminder job and e-mail once | one run, one node logs `held by another node`, each mail once in Mailpit | |
| T9 | Backends reachable only by the ALB | direct call from a frontend blocked; internal listener closed to the PC | |
| T10 | Redis down and back | browsing works, reconnect in the log, no restart | |
| T11 | Rolling release and rollback | no 5xx, healthy on the previous image after rollback | |
| T12 | Production untouched | no change, no mail left Mailpit | |

Attach the raw outputs (`ha-check.js`, loop counts, `docker ps`, ALB health screenshots, the Mailpit screenshot, job log lines).

## 5. Findings

| # | What happened | Risk for production | Owner | Needed before cutover |
|---|---|---|---|---|
| 1 | | | | |

Known from the build (confirm or update):

- A fresh empty database cannot be built from `prisma migrate deploy` alone (the first migrations assume tables created outside Prisma, and `20251110085045_allow_null_fptk_number/migration.sql` starts with a UTF-8 BOM that Postgres rejects). The pilot restores a production dump, so it is not affected; disaster recovery to an empty database would be.
- Database TLS: `sslmode=require` without a CA setting; what Prisma verifies against the ApsaraDB certificate is untested.
- The ALB internal listener times out at 120 s; our nginx allows 300 s for bulk upload.
- `docker stop` needs `stop_grace_period` (30 s in the compose files) on the server's Docker daemon.
- `runOnboardingReminders.js` (manual script) bypasses the job lock.
- Servers in KPN-EUP can still reach each other on any port until the security groups are split per role.

## 6. Open decisions and dependencies

- ALB internal listener port and zone addresses (D3).
- Synology route from Zone B and the production folder `APPs/TAS` (D2).
- Office route to Zone B (`172.28.96.0/20`).
- Security groups: backend ports only from the ALB addresses; Deny on the internal-listener port in the ALB's own group.
- DWS Hub redirect URI `https://<host>/api/auth/oidc/callback`.
- RDS `max_connections` against all apps x 2 nodes; ApsaraDB CA file for production.

## 7. Clean-up

- [ ] Pilot containers removed (`down -v`), `tas_pilot` dropped, dumps deleted, `/opt/tas-pilot/` removed, pilot Redis data removed.
- [ ] Test Synology folder, fstab line and credentials file removed on both backends.
- [ ] Test host rule, server groups, hosts-file lines and RDS whitelist entries removed.

## 8. Recommendation

Go / no-go for ALB onboarding with the production host name, and the conditions.
