# Deploy steps: two frontends + two backends across Zone A Test and Zone B

Same structure as the Overtime runbook; the TAS differences are the Redis, the Synology files and the shared mail catcher. Candidates use the admin site's own pages on the same host, so there is no candidate portal.
Related documents:

- [INFRA-REQUEST.md](INFRA-REQUEST.md): what to ask Infra for (send it first).
- [TEST-STEPS.md](TEST-STEPS.md): how to test, with what to run and where.
- [PILOT-RESULTS.md](PILOT-RESULTS.md): the results write-up template.
- [../../docs/HA-READINESS.md](../../docs/HA-READINESS.md): what was changed in the code, per guideline rule.

Run every server command on the server named in the step title (PuTTY / SSH). Do Zone B first, then Zone A Test.
Commands for your PC are marked **(PC, PowerShell)**.

## 0. Values for this application

Ports and subnets are proposals until Infra confirms them (INFRA-REQUEST.md section 7).

| Item | TAS |
|---|---|
| App name / folders | `tas`, checkout `/opt/tas-production`, settings `/opt/tas-pilot` |
| Branch | `feat/ha-readiness` |
| BE Zone B / BE Zone A Test | 172.28.96.51 / 172.28.85.51 |
| FE Zone B / FE Zone A Test | 172.28.96.50 / 172.28.85.50 |
| Backend port | 13123 (`BACKEND_HOST_PORT`) |
| Frontend (nginx) port | 8093 (`FRONTEND_HOST_PORT`) |
| ALB internal listener port | `____` (assigned by Infra) |
| ALB internal listener zone addresses | 172.28.92.68 and 172.28.103.207 |
| Docker subnets (BE / FE) | 192.168.251.0/24 / 192.168.252.0/24 (`TAS_SUBNET`) |
| Test host name | `tas-pilot.energi-up.com` (admin site and candidate pages; production `tas.energi-up.com`) |
| Health paths | FE `HEAD /health`, BE `GET /health/ready` |
| Containers | backend `tas-pilot-backend-1`, `tas-pilot-mailpit-1` (BE-B); frontend `tas-fe-nginx-1`, `tas-fe-frontend-1` |
| Pilot database / files / Redis | `tas_pilot` on the staging RDS / `APPs/dev/TAS-PILOT` mounted at `/mnt/tas-pilot-nas` / a separate Redis database |

| Label | Server |
|---|---|
| BE-B | 172.28.96.51 |
| BE-A | 172.28.85.51 |
| FE-B | 172.28.96.50 |
| FE-A | 172.28.85.50 |

The scripts read the settings file from an environment variable. On every server, once per login:

```bash
export BACKEND_ENV_FILE=/opt/tas-pilot/.env.ha.backend     # backend servers
export FRONTEND_ENV_FILE=/opt/tas-pilot/.env.ha.frontend   # frontend servers
```

## 1. Before you start

1. **Send [INFRA-REQUEST.md](INFRA-REQUEST.md)** and wait for the ALB items (server groups, listener port, host rule, security groups).
   You can deploy the servers while you wait. The ALB switch is step 8.
2. **Decide the database.** This runbook uses **a copy of production in its own database `tas_pilot`** on the staging RDS, because TAS holds
   candidate and employee personal data and the pilot must not change it or mail it. Consequences:
   - The copy is real data. Delete the dump and drop the database when the test ends (step 14).
   - Mail goes to the shared Mailpit only, never to the real relay. SSO is off; testers get a local login (step 7).
   - If you use an existing database instead (the choice made for BE-B: `tas_db` as it is), skip the "Test database" step in section 5 and set that URL with `sslmode=disable&connection_limit=10`.
     The preflight then only warns that the name has no "pilot". The pilot tests write to it, and T6 cuts its sessions, so test in a quiet window. If you prefer the staging database as Overtime did, say so: skip step 3 of section 5 and set the staging URL; then no dump is taken, and
     the old staging app must be stopped before BE-B starts, because two apps would run every job twice.
3. **Do not copy settings from Zone A.** Generate new `JWT_SECRET`, `JWT_REFRESH_SECRET` and `ENCRYPTION_KEY` for the pilot (production keeps its own).
4. Whitelists: the staging RDS must allow both backends; the **production** RDS must allow BE-B (read-only, one time, for the copy).

## 2. All four servers: get the code

First time on a server (the folder does not exist):

```bash
sudo mkdir -p /opt/tas-pilot && sudo chmod 700 /opt/tas-pilot
sudo chown -R $USER /opt/tas-pilot
git clone -b feat/ha-readiness <repo url> /opt/tas-production
```

Folder already exists (a clone of an older server):

```bash
cd /opt/tas-production
git status --short          # must print nothing
git fetch origin feat/ha-readiness
git checkout -B feat/ha-readiness origin/feat/ha-readiness
git log --oneline -1
```

Later updates: pass the branch to `release.sh` (it fetches, checks out and prints the commit; it refuses to run on local changes). Settings stay in `/opt/tas-pilot`, outside the checkout.

## 3. Settings file (one file per server: `/opt/tas-pilot/.env.ha.backend` or `.env.ha.frontend`)

### BE-B (172.28.96.51)

```bash
cd /opt/tas-production
cp .env.ha.backend.example /opt/tas-pilot/.env.ha.backend
chmod 600 /opt/tas-pilot/.env.ha.backend
nano /opt/tas-pilot/.env.ha.backend
```

Set:

| Setting | Value |
|---|---|
| `BE_BIND_IP` | this server's own IP (`172.28.96.51`), never `0.0.0.0` |
| `BACKEND_HOST_PORT` | `13123` |
| `TAS_SUBNET` | `192.168.251.0/24` (a free /24; check `ip route \| grep 192.168.251`) |
| `DATABASE_URL` | the `tas_pilot` URL, password percent-encoded (`@` becomes `%40`, `/` becomes `%2F`), keep `connection_limit=10` |
| `REDIS_URL` | `redis://:<password>@r-xxxx.redis.rds.aliyuncs.com:6379/7` (host and password from Infra or the Overtime pilot env; a database number no other app uses) |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | `openssl rand -hex 32` each, **identical on both backends** |
| `ENCRYPTION_KEY` | `openssl rand -hex 16` (32 characters), identical on both |
| `STORAGE_HOST_MOUNT`, `STORAGE_LOCAL_PATH`, `STORAGE_MOUNT_MARKER` | `/mnt/tas-pilot-nas`, `/mnt/tas-pilot-nas`, `.tas-mount` |
| URLs | `FRONTEND_URL` and `API_BASE_URL` = `http://tas-pilot.energi-up.com`; `CORS_ORIGIN` = the same (candidate form links are built from `FRONTEND_URL`) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD` | `172.28.96.51` on both backends when a catcher already listens on BE-B port 1025 (it does when other pilots run there); `mailpit` only if TAS starts its own (`MAILPIT=1`); port `1025`, `false`, empty, empty |
| `OIDC_DISCOVERY_URL`, `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URI` | empty (the Hub only knows production redirect URLs) |
| `STRICT_SECRETS` | `true` |

### BE-A (172.28.85.51)

The same values; only `BE_BIND_IP=172.28.85.51` and `SMTP_HOST=172.28.96.51` differ. Best: copy BE-B's file and change those two lines.

```bash
scp <your-user>@172.28.96.51:/opt/tas-pilot/.env.ha.backend /opt/tas-pilot/.env.ha.backend
chmod 600 /opt/tas-pilot/.env.ha.backend
sed -i 's/^BE_BIND_IP=.*/BE_BIND_IP=172.28.85.51/' /opt/tas-pilot/.env.ha.backend
# only when BE-B uses the shared catcher (SMTP_HOST=172.28.96.51): keep that line as copied. A real relay host is also kept as copied.
# then check what differs per server: TAS_SUBNET free here (docker network ls), STORAGE_* path exists here (same Synology folder)
```

Check the secrets are the same on both backends without showing them. The fingerprints must match:

```bash
grep -c '^JWT_SECRET=' /opt/tas-pilot/.env.ha.backend        # must print 1
grep -E '^(JWT_SECRET|JWT_REFRESH_SECRET|ENCRYPTION_KEY)=' /opt/tas-pilot/.env.ha.backend | sha256sum | cut -c1-12
```

### FE-B (172.28.96.50) and FE-A (172.28.85.50)

```bash
cp .env.ha.frontend.example /opt/tas-pilot/.env.ha.frontend
chmod 600 /opt/tas-pilot/.env.ha.frontend
nano /opt/tas-pilot/.env.ha.frontend
```

`FE_BIND_IP` = this server's IP (a copied value makes the container exit with code 255), `FRONTEND_HOST_PORT=8093`,
`TAS_SUBNET=192.168.252.0/24`, `NEXT_PUBLIC_API_URL=http://tas-pilot.energi-up.com/api`, `NEXT_PUBLIC_OIDC_ENABLED=false`,
`REAL_IP_FROM=172.28.80.0/20,172.28.96.0/20`.
`BACKEND_SERVERS` starts as the two backends (`172.28.85.51:13123,172.28.96.51:13123`), `UPLOADS_PROXY_TARGET=http://172.28.96.51:13123`;
both are switched to the ALB in step 8.

## 4. Clean up what a cloned server carries

**Shared servers:** if other applications already run on the server (other pilots, a production app), skip the table below. Leave their containers, cron jobs, mounts and mail catcher alone;
the preflight only checks our own port, subnet and address. Use `CLONE_CLEANUP=1 bash deploy/zone-b-pilot/preflight.sh be` only for a server cloned from Zone A that must hold nothing else.

Run on every server before the preflight. Look first; remove only what is clearly stopped and not in use. The first command must print the server you meant.

```bash
hostname -I
docker ps -a --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'
systemctl is-active nginx; crontab -l; ls /etc/cron.d; grep -v '^#' /etc/fstab
ss -ltn | grep -E '13123|8093|1025|8025'
ip route | grep -E '192.168.251|192.168.252'
docker network ls
```

| Finding | Action |
|---|---|
| Old `tas-*` or other copied app containers, `Exited` | `docker rm <name>` |
| Containers `Up` that are not ours (a clone starts production containers, host nginx and cron at boot) | With Infra's agreement: `docker update --restart=no <name> && docker stop <name>`. Never run production jobs from a test server |
| Host nginx running | `systemctl disable --now nginx` |
| Crontab entries or `/etc/cron.d` files | Comment out the copied ones |
| `/etc/fstab` with production Synology mounts | Disable them before the next reboot; this pilot uses its own folder (step 5) |
| Port already used by another app | Pick another port in `.env`, tell Infra |
| Subnet already routed | Pick another free /24 in `.env` |
| Docker network inside the VPC or office ranges (for example 172.30.0.0/16 or 172.31.0.0/16) | `docker network rm <name>` once it shows no containers. Do not touch networks of running apps |
| `ip route get 172.30.1.94` or an office laptop shows `dev br-...` or an old gateway | Fix the route and the netplan file (Zone A gateway 172.28.95.253, Zone B 172.28.111.253) |

Anything copied from Zone A (settings files, secrets) is treated as leaked: do not reuse it.
Never on a shared server: `systemctl restart docker`, `daemon.json` edits, `docker system prune`, `netplan apply`, touching another app's container, network, volume or mount.

## 5. Both backends: files, database, then release

### Files on the Synology (BE-B and BE-A, the same path on both)

**If the share is already mounted for another application** (check with `findmnt -t cifs` and `ls <mount>`): do not mount again. Create only our folder under it, then set
`STORAGE_HOST_MOUNT` and `STORAGE_LOCAL_PATH` to `<mount>/TAS-PILOT` (same path on both backends):

```bash
sudo mkdir -p <mount>/TAS-PILOT && sudo touch <mount>/TAS-PILOT/.tas-mount
```

Otherwise mount it as below.

```bash
sudo mkdir -p /mnt/tas-pilot-nas && sudo chattr +i /mnt/tas-pilot-nas
sudo nano /etc/tas-nas.cred          # username=... and password=... typed here, never on a command line
sudo chmod 600 /etc/tas-nas.cred
grep -q tas-pilot-nas /etc/fstab || echo '//172.30.1.94/APPs/dev/TAS-PILOT /mnt/tas-pilot-nas cifs credentials=/etc/tas-nas.cred,uid=0,gid=0,file_mode=0660,dir_mode=0770,vers=3.0,iocharset=utf8,noserverino,_netdev,nofail 0 0' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload && sudo mount /mnt/tas-pilot-nas && findmnt /mnt/tas-pilot-nas
sudo touch /mnt/tas-pilot-nas/.tas-mount     # the readiness marker (once, from either server)
```

`chattr +i` locks the empty local folder so nothing writes to local disk while the share is not mounted; `nofail` keeps the server booting when the Synology is down, and `/health/ready` keeps the backend out of the ALB until it is mounted. Use your container's user id instead of 0 if the image does not run as root. A file created on one server must be listed on the other.

| Mount error | Cause |
|---|---|
| `Permission denied (13)` | Wrong account or password, or no right on that folder |
| `No such file or directory` | Folder name or path wrong (case matters) |
| `Host is down`, `No route to host` | Route to 172.30.1.94 (section 4) |

### Test database (BE-B only, one time)

1. In DMS on the staging RDS, with the privileged account: `CREATE USER tas_pilot WITH PASSWORD 'FILL_PASSWORD'; CREATE DATABASE tas_pilot OWNER tas_pilot;` (password to the vault).
2. Copy production into it. Read-only on production; it refuses unless the destination name contains `pilot` and is empty; it stops on the first real error and deletes the dump:

```bash
cd /opt/tas-production
SRC_DATABASE_URL='<production url>' DEST_DATABASE_URL='<tas_pilot url>' bash deploy/zone-b-pilot/copy-db.sh --yes
```

The script ends with row counts (source and pilot must match) and the "make the copy harmless" check, which must report no outbound tables. Percent-encode the password, or the app fails with `Cannot read properties of undefined (reading 'searchParams')`.

### Preflight and release (BE-B, then BE-A)

Always run the preflight first. `release.sh` does not run it for you.

```bash
cd /opt/tas-production
bash deploy/zone-b-pilot/preflight.sh be                                  # must end with 0 failure(s); warnings need a reason
bash deploy/zone-b-pilot/release.sh be feat/ha-readiness                  # BE-B and BE-A, when a mail catcher already listens on BE-B port 1025
MAILPIT=1 bash deploy/zone-b-pilot/release.sh be feat/ha-readiness        # BE-B only, when nothing listens on 1025 and 8025 yet (also pass MAILPIT=1 to the preflight)
curl -s http://<this BE IP>:13123/health/ready                            # {"status":"ready",...}
curl -s -o /dev/null -w "%{http_code}\n" http://<this BE IP>:13123/       # 404: the backend is API-only
```

`release.sh` refuses on a placeholder or local change, checks out the branch and prints the commit, builds the image, runs the schema migration **once**, and recreates the backend, waiting until it is healthy. Running containers start with `PRISMA_MIGRATE_ON_START=false`. Run BE-B first; on BE-A the migration finds nothing to do.

Mail catcher inbox from your PC: PuTTY tunnel, source port 8025, destination `127.0.0.1:8025` on BE-B, then `http://localhost:8025`.

## 6. FE-B, then FE-A: preflight and release

```bash
cd /opt/tas-production
bash deploy/zone-b-pilot/preflight.sh fe
bash deploy/zone-b-pilot/release.sh fe feat/ha-readiness
curl -sI http://<this FE IP>:8093/health | head -1            # HTTP/1.1 200 OK
curl -s  http://<this FE IP>:8093/api/health/ready; echo      # {"status":"ready",...} through nginx
docker logs tas-fe-nginx-1 2>&1 | grep "HA mode"              # lists both backend addresses
```

Type the IP without a space before the colon. The backends must be up before the frontend preflight, which checks that it can reach them. nginx refuses to start if a `BACKEND_SERVERS` address cannot be resolved at boot.

## 7. Sign-in

SSO is off in the pilot. Give each tester a local login. The script refuses unless the database name contains `pilot` and never prints the password:

```bash
cd /opt/tas-production
docker compose --env-file $BACKEND_ENV_FILE -f docker-compose.ha.backend.yml -p tas-pilot run --rm \
  -e PILOT_EMAIL=<existing user email> -e PILOT_PASSWORD='<12+ characters>' backend node scripts/set-local-password.js
```

## 8. Switch the frontends to the ALB

When Infra has finished the items in INFRA-REQUEST.md, on **both frontends** (FE-B first, test, then FE-A). The listener port is the one Infra assigned:

```bash
cd /opt/tas-production
sed -i 's/^BACKEND_SERVERS=.*/BACKEND_SERVERS=172.28.92.68:<port>,172.28.103.207:<port>/; s|^UPLOADS_PROXY_TARGET=.*|UPLOADS_PROXY_TARGET=http://172.28.92.68:<port>|' /opt/tas-pilot/.env.ha.frontend
bash deploy/zone-b-pilot/preflight.sh fe
bash deploy/zone-b-pilot/release.sh fe feat/ha-readiness
curl -s http://<this FE IP>:8093/api/health/ready
```

A `502` or timeout means the ALB sees no healthy backend; check the `tas-api` server group and the security group.

## 9. Open the test name from your PC

The ALB host rule sends `tas-pilot.energi-up.com` to the frontends. No DNS record exists, so map the name yourself. TAS is a public application (`energi-up.com`); for the test the name is mapped to the ALB address Infra gives you for it (the commands below use ALB-Local's 172.28.92.68; use the address from INFRA-REQUEST.md section 4 if Infra chose another listener).

**(PC, PowerShell) Test without any change.** Use `curl.exe`; plain `curl` in PowerShell is a different command.

```powershell
curl.exe -i --resolve tas-pilot.energi-up.com:80:172.28.92.68 http://tas-pilot.energi-up.com/api/health
```

`200` means host rule, frontend, backend and database all work. `404` means no host rule (another app answers), `502/503` no healthy frontend, a timeout means the address is wrong or blocked. Try the other zone address (`172.28.103.207`) if one does not answer.

**(PC) For the browser, choose one:**

1. Hosts file, in a PowerShell window opened with **Run as administrator**:

   ```powershell
   Add-Content C:\Windows\System32\drivers\etc\hosts "172.28.92.68  tas-pilot.energi-up.com"
   ipconfig /flushdns
   ```

2. If the hosts file is blocked, start a separate Chrome window (close all Chrome windows first); the mapping disappears when you close it:

   ```powershell
   & "C:\Program Files\Google\Chrome\Application\chrome.exe" --host-resolver-rules="MAP tas-pilot.energi-up.com 172.28.92.68" --user-data-dir="$env:TEMP\tas-test" http://tas-pilot.energi-up.com
   ```

Use `http`, not `https`. TLS is on the ALB, not in the app.

## 10. Test

Follow [TEST-STEPS.md](TEST-STEPS.md) and fill [PILOT-RESULTS.md](PILOT-RESULTS.md).

## 11. Day to day

- **Update a node:** drain it in the ALB (weight 0, wait about 30 s), `preflight.sh`, `release.sh be|fe <branch|tag>`, wait for healthy, restore weight 100. One server at a time; backends first, then frontends.
- **After editing a settings file:** a plain restart does not re-read it. Run `release.sh` again, or `docker compose --env-file <file> -f <compose file> -p <project> up -d --force-recreate <service>`.
- **Roll back:** `BACKEND_ENV_FILE=... bash deploy/zone-b-pilot/release.sh rollback`. The migration is not undone, so keep schema changes additive.
- **After an OS patch or reboot:** before restoring the weight, check `findmnt /mnt/tas-pilot-nas`, `ip route get 172.30.1.94` and `docker ps`.
- **Logs:** `docker logs tas-pilot-backend-1 --since 1h`; frontends: `tas-fe-nginx-1`, `tas-fe-frontend-1`.

## 12. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `REFUSED: ... placeholders` or `local changes` from `release.sh` | A `FILL_` / `CHANGE_ME` value is left, or the checkout was edited | Fill the value; `git status`, then commit or discard |
| Preflight: `SMTP_HOST ... looks like a real relay` | The pilot database holds real e-mail addresses | Use the mail catcher (`172.28.96.51`). To send real mail on purpose, run the preflight with `ALLOW_REAL_SMTP=1`; every mail then reaches real people |
| Backend unhealthy, log says storage fails | Synology not mounted, or the `.tas-mount` marker is missing | `findmnt`, `mount /mnt/tas-pilot-nas`, `touch .tas-mount` |
| Backend restart-loops at start-up | `STRICT_SECRETS=true` with a weak or missing `JWT_SECRET`, `JWT_REFRESH_SECRET` or `ENCRYPTION_KEY` | Fill them (same on both backends) and recreate |
| Thrown back to the login page after opening a menu | `JWT_SECRET` differs between the backends | Make them identical; recreate both; sign in again |
| `ha-check`: token from one node rejected by the other | Same | Same |
| `Cannot read properties of undefined (reading 'searchParams')` | Database password not percent-encoded | Encode it |
| `/health/ready` shows a database timeout | Backend IP not on the RDS whitelist | Ask Infra |
| Frontend container exits with code 255 | Bound to another server's IP (a copied value) | `FE_BIND_IP` = this server's IP |
| nginx exits at start: `host not found in upstream` | A `BACKEND_SERVERS` name does not resolve | Fix the name; use IPs for the first test |
| `/api` returns 502 on one frontend only | The ALB security group has no Allow for that frontend | Add its /32 |
| Another app answers the test name | No host rule on the listener | Ask Infra (INFRA-REQUEST.md section 4) |
| `mount: No route to host`; `ip route get 172.30.1.94` shows an old gateway | A static route kept from the old subnet | Fix the route and the netplan file |
| The office cannot open a server directly; the route shows `dev br-...` | A cloned Docker network captures the replies | `docker network rm <name>` |
| `Pool overlaps with other one` | The subnet is taken on that server | Change `TAS_SUBNET` |
| `Bind ... port is already allocated` | Another app uses that port | Change the port in the settings file |
| A command did nothing or something unexpected | Run on the wrong server (prompts look alike) | `hostname -I` first |
| `curl` in PowerShell: positional parameter error | `curl` is an alias | Use `curl.exe` |
| Direct `curl` from a frontend to a backend returns 200 | The security group allows the whole zone subnets | Ask Infra, INFRA-REQUEST.md section 5 |

## 13. Known limits

- A POST in flight at the exact moment a backend is stopped without a drain can return one 502 or 503. Drain first for planned work. nginx retries a failed GET on the other address, not a POST.
- The ALB internal listener times out at 120 s; our nginx allows 300 s for `/api/fptk` and bulk upload. Check the longest bulk upload fits.
- Database TLS: the URL has `sslmode=require` and no CA setting. What Prisma verifies against the ApsaraDB certificate is not tested; production should settle this with the CA file.
- `prisma migrate deploy` cannot build an empty database (early migrations assume tables created outside Prisma, and `20251110085045_allow_null_fptk_number` starts with a UTF-8 BOM). The pilot restores a dump, so it is unaffected; disaster recovery to an empty database (R9) is not solved.
- Servers in the shared KPN-EUP group can still reach each other on any port; the frontends can call the backends directly until Infra splits the groups.
- `runOnboardingReminders.js` (manual script) does not take the job lock; do not run it while a backend is running the hourly job.

## 14. Clean up (when a test ends)

On each server: `docker compose --env-file <file> -f <compose file> -p <project> down -v` (projects `tas-pilot` and `tas-fe`; add `-f docker-compose.ha.mailpit.yml` on BE-B). Then:

- Drop `tas_pilot` on the staging RDS and delete any dump (`/tmp/tas-dump.*`).
- Delete the test Synology folder, and the fstab line and `/etc/tas-nas.cred` on both backends.
- Remove `/opt/tas-pilot/`, the pilot Redis data, the hosts-file line or the test Chrome window.
- Ask Infra to remove the test host rule, the test server groups and the test backend IPs from the RDS whitelists (including BE-B on the production RDS).

## 15. Production later

Same images and settings names, with these differences:

- **Reuse today's `JWT_SECRET` and `JWT_REFRESH_SECRET`** so signed-in users stay signed in (the pilot uses new ones). `ENCRYPTION_KEY` must be the production value, or stored encrypted data cannot be read.
- TAS is public (`energi-up.com`): users arrive through Cloudflare, the WAF and the Internet ALB's HTTPS listener (Infra, D8 to D10), and only reach the frontends. The Hub is private, so outside users sign in with e-mail and password; SSO works only from the office or VPN. Set `FRONTEND_URL`, `API_BASE_URL`, `CORS_ORIGIN` and `NEXT_PUBLIC_API_URL` to the real `https://` host name, and `TRUST_PROXY` to the real hop count.
- Production `DATABASE_URL`, `sslmode` with the ApsaraDB CA, the production Synology folder `APPs/TAS`, the real mail relay, SSO on with `https://<host>/api/auth/oidc/callback` registered in the Hub.
- `TRUST_PROXY` = every hop in front of the backend: the pilot's 2 (frontend nginx and the ALB internal listener), plus one if a WAF or ALB sits in front of the frontend.
- Find where production uploads live today and copy them with `cp -rn` to `APPs/TAS`; repeat until cutover and once more at the switch.
- Build the new containers beside production on new ports, test on the real host name, then switch by changing `proxy_pass` in the host nginx vhost to the ALB and `nginx -t && nginx -s reload`. Rollback is the same reload in reverse. Do not switch with a DNS change.
- After 24 hours with no traffic on the old path, stop the old containers and close the old ports. After two weeks, remove the old compose files, `nginx/nginx.conf` (it still ends TLS on 443; the HA path never does), host cron lines and hard-coded IPs.

## 16. Reusing this for another application

See section 16 of the Overtime runbook; the TAS files to copy are `docker-compose.ha.backend.yml`, `docker-compose.ha.frontend.yml`, `docker-compose.ha.mailpit.yml`, `nginx/` and `deploy/zone-b-pilot/`.
