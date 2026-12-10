# Test steps

Run these after the deployment in DEPLOY-STEPS.md. Fill the results into [PILOT-RESULTS.md](PILOT-RESULTS.md). For another application, change the IPs, ports,
host name and container names (`tas-pilot-backend-1`, `tas-fe-nginx-1`, `tas-fe-frontend-1`).

Where to run: **BE** = on a backend server, **FE** = on a frontend server, **Any** = any Linux server in the network, **PC** = your computer (PowerShell).
Stop only one container at a time, and wait until the ALB shows it healthy again before the next test.
Use a tester sign-in from DEPLOY-STEPS.md section 7. The pilot database is a copy of production; mail goes to Mailpit only.

## T1. Health of every part

**Any:**

```bash
for ip in 172.28.96.51 172.28.85.51; do curl -s http://$ip:13123/health/ready; echo; done
for ip in 172.28.96.50 172.28.85.50; do curl -sI http://$ip:8093/health | head -1; curl -s http://$ip:8093/api/health/ready; echo; done
```

Expected: `{"status":"ready",...}` four times and `HTTP/1.1 200 OK` twice. In the ALB console both server groups show every member healthy.
On each backend `curl -s -o /dev/null -w "%{http_code}\n" http://<BE IP>:13123/` prints `404` (API-only).

## T2. Cross-node checks (login, tokens, files, locks)

**BE-B**, with a tester sign-in (the password stays in the shell history; clear it afterwards):

```bash
cd /opt/tas-production
docker compose --env-file $BACKEND_ENV_FILE -f docker-compose.ha.backend.yml -p tas-pilot exec \
  -e HA_NODE1=http://172.28.96.51:13123 -e HA_NODE2=http://172.28.85.51:13123 \
  -e PILOT_EMAIL=<tester email> -e PILOT_PASSWORD='<password>' \
  backend node scripts/ha-check.js
```

Expected: every line `PASS` and `N/N checks passed`. Without `PILOT_EMAIL` and `PILOT_PASSWORD` the sign-in lines show `SKIP`.

| FAIL | Meaning |
|---|---|
| `token from node 1 accepted by node 2` (401) | `JWT_SECRET` differs between the backends (DEPLOY-STEPS.md section 3) |
| `/ is 404 (API only)` | `BACKEND_API_ONLY` is not true on that backend |
| `ECONNREFUSED` or timeout for one node | That backend is not running or not reachable: `docker ps -a`, `docker logs`, security group |
| `R4 file store ready` | Synology not mounted or marker missing |
| `R6 redis reachable` | Wrong `REDIS_URL` or no route to the pilot Redis |

The check also proves the job lock (two concurrent starts run once) and the shared cache. After the lock-down (T9) it cannot call the other backend directly from a frontend; it runs on a backend, which is allowed.

## T3. Sign-in and navigation through the ALB name

**PC**, after DEPLOY-STEPS.md section 9. Open `http://tas-pilot.energi-up.com`, sign in, open the dashboard, the FPTK list, a candidate, an application and a document download, and open a generated candidate form link (`/candidate-form/<token>`) in a private window, and reload a few times.
Expected: no redirect to the login page, data loads on every page, and the dashboard changes you make on one request are visible on the next (shared cache).

## T4. Failover: one part stops suddenly

Open two windows. In window 1 start the loop, in window 2 stop a container a few seconds later. Each run takes about 45 seconds.

**Window 1, Any (Linux):**

```bash
for i in $(seq 1 150); do curl -s -o /dev/null -w "%{http_code}\n" --resolve tas-pilot.energi-up.com:80:172.28.92.68 http://tas-pilot.energi-up.com/api/health; sleep 0.3; done | sort | uniq -c
```

**Window 1, PC (PowerShell) instead:**

```powershell
1..150 | ForEach-Object { curl.exe -s -o NUL -w "%{http_code}`n" --resolve tas-pilot.energi-up.com:80:172.28.92.68 http://tas-pilot.energi-up.com/api/health; Start-Sleep -Milliseconds 300 } | Group-Object | Select-Object Count, Name
```

**Window 2:** run one of the lines below, wait for the loop to finish, then start the container again.

| Test | Where | Stop | Start again |
|---|---|---|---|
| Backend, Zone A Test | BE-A | `docker stop -t 30 tas-pilot-backend-1` | `docker start tas-pilot-backend-1` |
| Backend, Zone B | BE-B | `docker stop -t 30 tas-pilot-backend-1` | `docker start tas-pilot-backend-1` |
| Frontend, Zone A Test | FE-A | `docker stop tas-fe-nginx-1` | `docker start tas-fe-nginx-1` |
| Frontend, Zone B | FE-B | `docker stop tas-fe-nginx-1` | `docker start tas-fe-nginx-1` |

Expected: `150  200`. One or two `503` right when a part stops abruptly is normal: the ALB needs about 4 s (2 s interval, 2 failures) to notice. Record the counts.
Also run it once with every backend down (stop both, then start both): 502 while down, 200 within about 10 s of the start. And once with Zone B down (FE-B nginx and BE-B backend together): a few failures for at most about 8 s, then all 200.

## T5. Planned drain (no errors expected)

1. Start the loop from T4.
2. In the ALB console, set the weight of one `tas-api` member to **0**. Wait about 30 s.
3. Stop that backend's container, as in T4. Nothing uses it by then.
4. Expected: `150  200` and no 503.
5. Start the container, wait until healthy, set the weight back to 100.

Repeat for one `tas-web` member.

## T6. Database connections cut

In DMS on the staging RDS (this ends every session of the pilot user, which is only TAS's pilot):

```sql
SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'tas_pilot' AND pid <> pg_backend_pid();
```

Run the T4 loop right after (or during) and click around in the signed-in page. Expected: `150  200` (a request or two during the reconnect is acceptable), no container restart, `docker ps` shows the same uptime, `/health/ready` is back to ready, you stay signed in.

## T7. Files across zones

Upload a candidate document in the app while the loop is running. Then:

```bash
ls -lt /mnt/tas-pilot-nas | head -5       # on BE-A and on BE-B: the file is listed on both
```

Download it several times through the ALB name (the requests land on both backends). Expected: every download works and the checksum is the same. Then stop one backend, download again through the other.

## T8. Scheduled jobs and e-mail run once

TAS has one scheduled job (the hourly onboarding join reminder) and sends mail only through SMTP. On **both backends**, temporarily set `ONBOARDING_REMINDER_RUN_ON_START=true` in the settings file and recreate (`release.sh be` or `up -d --force-recreate backend`), with a test candidate that is due a reminder. Then check:

```bash
docker logs tas-pilot-backend-1 --since 15m 2>&1 | grep -i -E 'onboarding|held by another node|reminder'
```

Expected: the reminder run appears on one backend and the other logs `held by another node, skipping`. In the Mailpit inbox (PuTTY tunnel to `127.0.0.1:8025` on BE-B) each reminder e-mail appears **once**. Set the setting back afterwards. Never do this with a real SMTP relay.

## T9. Backends reachable only by the ALB

**FE-A and FE-B**, one at a time:

```bash
curl -m 5 -s -o /dev/null -w "%{http_code}\n" http://172.28.85.51:13123/health/ready || echo "blocked"
curl -m 5 -s -o /dev/null -w "%{http_code}\n" http://172.28.96.51:13123/health/ready || echo "blocked"
```

Expected: `blocked` or a timeout. `200` means the security group still allows the frontends (INFRA-REQUEST.md section 5). Also from the **PC**:

```powershell
Test-NetConnection 172.28.96.51 -Port 13123
curl.exe -s -m 5 -o NUL -w "%{http_code}" http://172.28.92.68:<internal port>/health/ready
```

Expected: `False` and `000` (the internal listener is closed to users). From an FE the same listener URL returns `200`. After any change, redo T3 and one T4 loop and check both `tas-api` members are healthy.

## T10. Redis down and back

On the pilot Redis (or by blocking it), stop it for a minute. Sign in and browse: pages still work (rate limits and caches are per node while Redis is away). Start it again. Expected: the backend logs show a reconnect (`Redis connected successfully`), no restart. If SSO is later turned on, the same applies to the sign-in state.

## T11. Rolling release and rollback

On one backend, with the T4 loop running and the server drained (T5 steps 1 and 2):

```bash
BACKEND_ENV_FILE=$BACKEND_ENV_FILE bash deploy/zone-b-pilot/release.sh be feat/ha-readiness
BACKEND_ENV_FILE=$BACKEND_ENV_FILE bash deploy/zone-b-pilot/release.sh rollback
```

Expected: no 5xx, the new container is healthy before the old one goes, and after the rollback the container is healthy on the previous image. Do the same with `release.sh fe`. Optional on the pilot; do it once before production.

## T12. Production untouched

Compare before and after: production containers and logs, production database row counts (`users`, `candidates`, `fptk`, `applications`), and the real mail relay logs. Expected: no change, and no mail left Mailpit.

## Record

For each test write the result, the counts and the date in PILOT-RESULTS.md and attach: the `ha-check.js` output, the loop counts, the ALB health screenshots, the Mailpit screenshot, and the job log lines.
