# TAS Zone B HA pilot: results and findings

Copy this file, fill it in, and send it to the HA lead. Shape follows the PM Tool pilot write-up.

| | |
|---|---|
| App | TAS (talent-acquisition-management) |
| Branch / commit | `feat/ha-readiness` / `____` |
| Pilot dates | `____` |
| Run by | `____` |
| Servers | FE `____`, BE `____` (Zone B) |
| Result | **PASS / FAIL / PASS WITH FINDINGS** |

## 1. Summary
Three sentences: what was tested, whether failover worked, what is blocking production.

## 2. Isolation (nothing reached production)
| Item | Pilot setting | Confirmed |
|---|---|---|
| Database | `tas_pilot` on staging RDS, restored with `copy-db.sh` | [ ] |
| Redis | `____` | [ ] |
| Files | `____` (own folder, marker `.tas-mount`) | [ ] |
| E-mail | Mailpit only | [ ] |
| SSO | Off | [ ] |
| Clone clean-up | `docker ps -a`, `crontab -l`, host nginx, Docker networks, secrets (section 0 of the checklist) | [ ] |
| Production unchanged | Row counts and mail logs compared before and after | [ ] |

## 3. Pre-flight and deploy
- `preflight.sh be` and `fe`: paste the output (all PASS, or list the WARN lines accepted).
- Release: `release.sh be` output (migration step, each container healthy after N seconds).
- Time taken from clean servers to a working pilot: `____`.

## 4. Test results
| Test | How | Pass criterion | Result |
|---|---|---|---|
| App checks | `node scripts/ha-check.js` inside the image | all checks pass | `__/__` |
| Spread | 40 requests, count `up=` per backend in the nginx log | both backends used | `__ / __` |
| Failover | 100+ requests, `docker stop -t 30` one backend mid-way | all 200 | `__/__` |
| Restart | `docker start` the stopped backend | healthy, takes traffic | |
| Same files on both nodes | upload while only BE1 is up, download via BE2 | same checksum | |
| DB drop | `pg_terminate_backend` on the pilot DB | next request works | |
| Redis drop | stop Redis, browse, start Redis | works; logs show reconnect | |
| Job runs once | `ONBOARDING_REMINDER_RUN_ON_START=true` with a test candidate | Mailpit shows each mail once; one node logs `held by another node` | |
| Rolling release | `release.sh be` under a request loop | no 5xx | |
| Rollback | `release.sh rollback` | both healthy on the previous image | |

Attach the raw outputs (request-loop counts, `docker ps`, the Mailpit screenshot).

## 5. Findings
| # | What happened | Risk for production | Owner | Needed before cutover |
|---|---|---|---|---|
| 1 | | | | |

Known from the build (confirm or update):
- A fresh empty database cannot be built from `prisma migrate deploy` alone (the first migrations assume tables that were created outside Prisma), and `20251110085045_allow_null_fptk_number/migration.sql` starts with a UTF-8 BOM that Postgres rejects. The pilot restores a production dump, so it is not affected; disaster recovery to an empty database would be.
- The ALB internal listener times out at 120 s; our nginx allows 300 s for bulk upload.
- `docker stop` needs `stop_grace_period` (30 s in the compose files) on the server's Docker daemon.

## 6. Open decisions and dependencies
- D3: ALB internal listener (address and port) for `BACKEND_SERVERS`.
- Synology route from Zone B (D2).
- Office route to Zone B (`172.28.96.0/20`).
- Security groups: BE ports only from the ALB addresses.
- DWS Hub redirect URI `https://<host>/api/auth/oidc/callback`.
- Candidate portal exposure class and ALB rule.
- RDS `max_connections` against all apps x 2 nodes.

## 7. Clean-up
- [ ] Pilot containers removed (`down -v`), `tas_pilot` dropped, dumps deleted, `/opt/tas-pilot/` removed, pilot Redis data removed.

## 8. Recommendation
Go / no-go for ALB onboarding with a test hostname, and the conditions.
