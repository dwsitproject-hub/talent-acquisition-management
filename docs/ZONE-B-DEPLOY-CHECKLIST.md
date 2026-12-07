# TAS — Zone B pilot deployment checklist

Goal: run the HA build on the Zone B servers, isolated from production, and prove failover (guideline steps 3 and 4).
Branch `feat/ha-readiness`. Tick every box in order; do not start a section until the previous one is done.
Fill the server details first (they are not in the repo):

| Item | Value |
|---|---|
| Zone B FE server (private IP) | `____` (PM used 172.28.96.50; Zone B is 172.28.96.0/20 since 2 Dec) |
| Zone B BE server (private IP) | `____` (PM used 172.28.96.51) |
| Free ports (checked with `ss -ltn`) | BE1 `____`, BE2 `____`, FE nginx `____`, candidate portal `____` |
| Pilot DB name | `tas_pilot` on the staging RDS |
| Docker subnet for TAS (from the Infra register) | `____` |

## 0. STOP: the servers are clones of Zone A

A cloned server still carries Zone A's containers, host nginx, cron jobs, Docker networks and secrets. At the first boot
of the PM pilot, a clone ran production frontends and jobs against production databases. Do this before anything else,
on **both** Zone B servers:

- [ ] `docker ps -a` : list everything that is running or was copied.
- [ ] `docker stop $(docker ps -q)` : stop every container. Remove the ones that are not part of this pilot (`docker rm`).
- [ ] `systemctl stop nginx && systemctl disable nginx` : host nginx must not run (it holds the production vhosts).
- [ ] `crontab -l` and `ls /etc/cron.d` : remove or comment out every line (DB dumps, `refresh.sh`, JPS jobs, health scripts).
- [ ] `docker network ls` then `docker network inspect`: remove copied networks that sit in `172.16.0.0/12`
      or an office range (`docker network rm`). A copied Docker network (e.g. `172.31.0.0/16`) cut the PM server off from its backend.
- [ ] Look for copied settings and secrets: `ls /opt`, `find / -name "*.env*" -path "*tas*" 2>/dev/null`. Do not reuse them.
      Anything copied from Zone A is treated as leaked: rotate it (DB password, JWT secrets, ENCRYPTION_KEY, SMTP, Redis).
- [ ] `ss -ltn` : note every port in use; pick the free ones for the table above.
- [ ] `ip route` : confirm the VPC, RDS and Synology networks are routed through the VPC, not a Docker bridge.
- [ ] Confirm the NAT/SNAT entry for the Zone B vSwitch exists (Internet for `git pull` and image builds): `curl -sI https://github.com | head -1`.
- [ ] Confirm the server can reach the staging RDS: `nc -vz <rds-host> 5432`.
- [ ] Hand a screenshot of `docker ps -a`, `crontab -l` and `ss -ltn` to the HA lead (gate for the rest).

## 1. Isolated resources (nothing may reach production)

- [ ] Create an empty database `tas_pilot` on the **staging** RDS, with its own user. Never point at the production DB.
- [ ] Dump production and restore into `tas_pilot` (read-only on production; refuses unless the destination name contains `pilot` and is empty; stops on the first error; deletes the dump):
      `SRC_DATABASE_URL='<prod url>' DEST_DATABASE_URL='<pilot url>' deploy/zone-b-pilot/copy-db.sh --yes`
- [ ] Use a separate Redis database or instance for the pilot (`REDIS_URL` ending `/1`, or a pilot instance). Never the production Redis.
- [ ] Own file folder for the pilot (Synology subfolder or a local directory): `mkdir -p /mnt/tas-pilot-files && touch /mnt/tas-pilot-files/.tas-mount`.
      On both BE containers this path must be the same one. Never the production share.
- [ ] SSO off for the pilot: leave `OIDC_DISCOVERY_URL`, `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI` empty and
      `NEXT_PUBLIC_OIDC_ENABLED=false` (the Hub only knows production redirect URLs).
- [ ] Mail goes to Mailpit only (included in `docker-compose.ha.pilot.yml`): `SMTP_HOST=mailpit`, `SMTP_PORT=1025`,
      `SMTP_SECURE=false`, `SMTP_USER=` and `SMTP_PASSWORD=` empty.

## 2. Get the code and settings onto the servers

On both servers:

- [ ] `git clone <repo> /opt/talent-acquisition-management && cd /opt/talent-acquisition-management && git checkout feat/ha-readiness`
      (or the SIT branch once merged).
- [ ] `mkdir -p /opt/tas-pilot`. Settings live here, outside the checkout, so `git pull` never overwrites them. Not in Git.

BE server:

- [ ] `cp .env.ha.backend.example /opt/tas-pilot/.env.ha.backend` and fill every value:
  - `BE_BIND_IP` = this server's private IP; `BACKEND_HOST_PORT=` BE1 port, add `BACKEND2_HOST_PORT=` BE2 port.
  - `TAS_SUBNET` = the registered subnet (must not overlap anything in `ip route`).
  - `DATABASE_URL` points to `tas_pilot` (URL-encode the password); keep `connection_limit=10`.
  - `REDIS_URL` pilot Redis. `JWT_SECRET`, `JWT_REFRESH_SECRET` (`openssl rand -hex 32`), `ENCRYPTION_KEY` (`openssl rand -hex 16`) : **new values**, not Zone A's.
  - `STORAGE_HOST_MOUNT` and `STORAGE_LOCAL_PATH` = the pilot folder; `STORAGE_MOUNT_MARKER=.tas-mount`.
  - `CORS_ORIGIN`, `FRONTEND_URL`, `CANDIDATE_PORTAL_URL`, `API_BASE_URL` = the pilot hostnames.
  - `STRICT_SECRETS=true`.
- [ ] `chmod 600 /opt/tas-pilot/.env.ha.backend`.

FE server:

- [ ] `cp .env.ha.frontend.example /opt/tas-pilot/.env.ha.frontend` and fill: `FE_BIND_IP`, `FRONTEND_HOST_PORT`,
      `CANDIDATE_PORTAL_HOST_PORT`, `TAS_SUBNET`, `NEXT_PUBLIC_API_URL` (the pilot site URL + `/api`),
      `BACKEND_SERVERS=<BE IP>:<BE1 port>,<BE IP>:<BE2 port>` (IPs are acceptable in the pilot only; use DNS names in production),
      `UPLOADS_PROXY_TARGET=http://<BE IP>:<BE1 port>`, `REAL_IP_FROM` (the ALB ranges `172.28.80.0/20,172.28.96.0/20`).
- [ ] `chmod 600` the file.

## 3. Pre-flight (all must be true before starting containers)

- [ ] Run the script on each server; it must end with `0 failure(s)` (warnings need a reason):
      BE: `BACKEND_ENV_FILE=/opt/tas-pilot/.env.ha.backend deploy/zone-b-pilot/preflight.sh be`
      FE: `FRONTEND_ENV_FILE=/opt/tas-pilot/.env.ha.frontend deploy/zone-b-pilot/preflight.sh fe` (run it after the BE is up so the backend check passes).
      It checks the values, ports, subnet, clone leftovers, DB/Redis/backend reachability, Internet and the file share.

Manual equivalents, if the script cannot be used:

- [ ] Ports in the env files are free: `ss -ltn | grep -E ':(<ports>)\b'` returns nothing.
- [ ] The subnet does not clash: `ip route | grep <subnet>` returns nothing.
- [ ] From the BE server: `nc -vz <rds-host> 5432`, `nc -vz <redis-host> 6379`, and the file folder is writable.
- [ ] From the FE server: `nc -vz <BE IP> <BE1 port>` works after step 4 (re-check there).
- [ ] `docker compose --env-file /opt/tas-pilot/.env.ha.backend -f docker-compose.ha.backend.yml -f docker-compose.ha.pilot.yml config -q`
      prints nothing (no missing variables).

## 4. Deploy the backend (BE server)

- [ ] Run the schema step once: `export BACKEND_ENV_FILE=/opt/tas-pilot/.env.ha.backend`, then
      `docker compose --env-file $BACKEND_ENV_FILE -f docker-compose.ha.backend.yml -p tas-pilot --profile migrate run --rm migrate`
- [ ] Start both backends and Mailpit:
      `docker compose --env-file $BACKEND_ENV_FILE -f docker-compose.ha.backend.yml -f docker-compose.ha.pilot.yml -p tas-pilot up -d --build backend backend2 mailpit`
- [ ] Both backends become `healthy` (`docker ps`). If not, `docker logs` the container; a missing mount marker shows as `storage: fail`.
- [ ] `curl -s http://<BE IP>:<BE1 port>/health/ready` and the same for BE2: both `{"status":"ready",...}`.
- [ ] Run the self-check: `docker compose ... -p tas-pilot run --rm backend node scripts/ha-check.js` : all checks pass (keep the output).
- [ ] Backends are bound to the private IP only: `ss -ltn | grep <port>` shows `<BE IP>`, not `0.0.0.0`.
- [ ] Create a local sign-in for testers (SSO is off). The script refuses unless the DB name contains `pilot`, and never prints the password:
      `docker compose --env-file $BACKEND_ENV_FILE -f docker-compose.ha.backend.yml -p tas-pilot run --rm -e PILOT_EMAIL=tester@pilot.local -e PILOT_PASSWORD='<12+ chars>' backend node scripts/set-local-password.js`
- [ ] Releases after the first one: `BACKEND_ENV_FILE=... PILOT=1 deploy/zone-b-pilot/release.sh be` (keeps `:prev`, migrates once, rolls one container at a time, aborts on an unhealthy one). Undo with `release.sh rollback`. Frontend: `FRONTEND_ENV_FILE=... deploy/zone-b-pilot/release.sh fe`.

## 5. Deploy the frontend (FE server)

- [ ] `docker compose --env-file /opt/tas-pilot/.env.ha.frontend -f docker-compose.ha.frontend.yml -p tas-fe up -d --build`
- [ ] All three containers `healthy`.
- [ ] `curl -s -o /dev/null -w "%{http_code}\n" http://<FE IP>:<FE port>/health` returns `200`.
- [ ] `curl -s http://<FE IP>:<FE port>/api/health` returns `{"status":"ready",...}` (proves FE nginx to BE).
- [ ] Open the pilot URL from the office or VPN, log in with the local account, click through: dashboard, FPTK list, a candidate, a document download.

## 6. Prove HA (keep every output for the write-up)

- [ ] **Spread:** send 40 requests to a logged endpoint through the FE nginx and count the upstream in its log
      (`docker logs <nginx> | grep "up="`): both BE addresses appear. (Local test: 19 and 21.)
- [ ] **Failover:** loop 100+ requests through the FE and run `docker stop -t 30 <backend container>` mid-way. Pass = all `200`.
      (Local test: 100 of 100.)
- [ ] **Restart:** `docker start` it again; it returns to `healthy` and takes traffic.
- [ ] **Same data on both nodes:** upload a document while only BE1 is up, stop BE1, download it through BE2 (same checksum).
- [ ] **DB drop:** `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='tas_pilot' AND pid <> pg_backend_pid();`
      then click around: the next request works.
- [ ] **Redis drop:** stop the pilot Redis, log in and browse (works, limits per node); start Redis; logs show `Redis connected successfully`.
- [ ] **Job runs once:** set `ONBOARDING_REMINDER_RUN_ON_START=true` temporarily (or wait for the hour) with a test candidate;
      Mailpit (SSH tunnel to `127.0.0.1:8025`) shows each reminder **once**, and one node logs `held by another node, skipping`.
- [ ] **Rolling update:** `release.sh be` under a request loop: no 5xx. Then `release.sh rollback`: both back to healthy.
- [ ] **Nothing touched production:** production DB row counts and production mail logs unchanged during the pilot.

## 7. Write-up and clean-up

- [ ] Write the results with `docs/ZONE-B-PILOT-REPORT-TEMPLATE.md` (tables of the tests above, findings, anything surprising) and send them to the HA lead.
- [ ] Clean up: `docker compose ... down -v`, drop `tas_pilot`, delete `/tmp/tas.dump`, the pilot file folder and `/opt/tas-pilot/`, and remove the pilot Redis data.

## Known gaps to raise with others (do not block the pilot)

- [ ] Disaster recovery to an empty database: `prisma migrate deploy` alone cannot build a fresh DB (early migrations assume tables created outside Prisma, and `20251110085045_allow_null_fptk_number` starts with a UTF-8 BOM that Postgres rejects). The pilot restores a production dump so it is unaffected; raise it for R9 (starts from image + env alone).
- [ ] D3 (pilot-tested by PM on 1 Dec): FE reaches the backends through an **internal listener on the ALB** (a port only frontends may use, e.g. 13000) with a BE server group (health `GET /health/ready`, 2 s / 2 s / 2 / 2, draining 30 s, request timeout 120 s, idle 75 s). Infra creates it at ALB onboarding; `BACKEND_SERVERS` then becomes the ALB's Zone A and Zone B addresses on that port. The pilot uses the BE server directly.
- [ ] Security groups (Infra): one dedicated group for the ALB with Allow from each FE server plus a Deny from 0.0.0.0/0 on the internal port; one group per role (FE, BE) with BE ports open only to the ALB's addresses. Do not rely on the shared KPN-EUP group.
- [ ] Bulk uploads: the ALB internal listener times out at 120 s, our nginx allows 300 s for `/api/fptk` and bulk upload. Check the longest bulk upload fits 120 s or ask Infra for a higher timeout.
- [ ] Zone B route to the production Synology (Network) : the pilot uses its own folder.
- [ ] Office route to the Zone B ALB address (172.28.103.207): all of `172.28.96.0/20` through the IPsec tunnel (Network).
- [ ] DWS Hub: register `https://<host>/api/auth/oidc/callback` before turning on SSO in HA.
- [ ] Candidate portal exposure class (public or internal) and its ALB rule.
- [ ] RDS `max_connections` against all apps x 2 nodes.
