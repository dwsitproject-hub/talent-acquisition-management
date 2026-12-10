# Request to Infra: TAS on two frontends and two backends (Zone A Test + Zone B)

Send this before the ALB step. Same structure as the Overtime request. Ports and subnets below are **proposed**: please check them against the register and tell us if any is taken.

## 1. Server group tas-web (frontends)

| Setting | Value |
|---|---|
| Servers | 172.28.96.50:8093 and 172.28.85.50:8093, weight 100 each |
| Health check | HTTP, method HEAD, path /health, timeout 2 s, interval 2 s, healthy threshold 2, unhealthy threshold 2, status codes http_2xx only |
| Connection draining | On, 30 s |
| Session persistence | Off |

## 2. Server group tas-api (backends)

| Setting | Value |
|---|---|
| Servers | 172.28.96.51:13123 and 172.28.85.51:13123, weight 100 each |
| Health check | HTTP, method GET, path /health/ready, timeout 2 s, interval 2 s, thresholds 2 / 2, status codes http_2xx only |
| Connection draining | On, 30 s |
| Session persistence | Off |

## 3. Internal listener for the backends (frontends only)

| Setting | Value |
|---|---|
| Protocol, port | HTTP, port `____` (please assign one for TAS) |
| Name | tas-api-internal |
| Default action | Forward to tas-api |
| Request timeout | 120 s (our longest bulk upload must fit; tell us if you can allow more) |
| Idle timeout | 75 s (longer than the frontend's idle connections, which are 10 s) |
| X-Forwarded-For | Add |

Please send us the listener's two zone addresses and the port. The frontends need them in `BACKEND_SERVERS`. We expect 172.28.92.68 and 172.28.103.207.

## 4. Hostname rule for the test

TAS is a **public** application: its domain is `energi-up.com` (exposure class public, not `kpndomain.com`). The test name is `tas-pilot.energi-up.com`.

On the listener that will carry TAS, add a rule so that host header `tas-pilot.energi-up.com` forwards to `tas-web`. No new DNS record is needed for the test; we map the name in our hosts file to the ALB address. Please tell us:

- Which load balancer and listener carry `energi-up.com` apps: ALB-Local (172.28.92.68 / 172.28.103.207) for the test, or the Internet ALB (172.28.92.71 / 172.28.103.210) with the WAF and HTTPS listener for production (guideline D8 is still open). Please give us the listener IP we should map the name to.
- The production host name (for example `tas.energi-up.com`) so we can set `FRONTEND_URL`, CORS and the SSO redirect once.

The internal listener for the backends (section 3) stays on ALB-Local, frontends only, as for the other apps.

**Public exposure consequences we plan for:** users reach only the frontends; the backend ports are never public; the DWS Hub stays private, so outside users sign in with e-mail and password and SSO works only from the office or VPN; the Cloudflare and WAF path is Infra's (D9, D10).

**Candidate pages.** Candidates open their form links on the same host as the admin site (`https://tas.energi-up.com/candidate-form/...`), so there is no second host name, no candidate-portal container and no second ALB rule.

## 5. Security groups

| Rule | Value |
|---|---|
| Allow ALB to frontends | 172.28.96.50:8093 and 172.28.85.50:8093 |
| Allow ALB to backends | 172.28.96.51:13123 and 172.28.85.51:13123 (health checks and traffic) |
| Allow frontends to the internal listener | 172.28.96.50 and 172.28.85.50 to the listener port, then **Deny** the same port from 0.0.0.0/0 in the ALB's own group (priority below the Allow). Allow rules alone restrict nothing |
| Backends reachable only by the ALB | One security group per role, or the Overtime options A, B or C. We will test with a direct request from each frontend to a backend |
| Mail catcher | TCP 1025 on 172.28.96.51 from 172.28.85.51/32 only |

How we verify: from each frontend a direct request to the backends on 13123 must time out or be refused, the site must still open through the host name, and both `tas-api` members must stay healthy.

## 6. Staging database, Redis, files and mail (confirm only)

| Item | Needed |
|---|---|
| Staging RDS | A new empty database `tas_pilot` with its own user, **or** an agreement to use the existing staging database (see DEPLOY-STEPS.md section 1) |
| Staging RDS whitelist | Both backends (172.28.96.51, 172.28.85.51). Also 172.28.96.51 on the **production** RDS, read-only, for the one-time copy |
| Staging RDS connections | 20 extra connections (10 per backend); `max_connections` checked against all apps |
| Redis | A separate database or instance for the pilot (`/1` or a staging instance); both backends must reach it |
| Synology | A folder `APPs/dev/TAS-PILOT` and an SMB account that can write it, reachable from both backends (172.30.1.94:445) |
| Mail | A test mail catcher runs on 172.28.96.51 (port 1025, rule in section 5). The pilot never uses the real relay, because the copy holds real candidate and employee e-mail addresses |
| Outbound | GitHub and Docker Hub from all four servers |

## 7. Port and subnet register (information only)

| Item | Value |
|---|---|
| Backend port | 13123 |
| Frontend (nginx) port | 8093 |
| Internal listener port | `____` (assigned by Infra) |
| Mail catcher | 1025 (BE Zone B only; web inbox on 127.0.0.1:8025) |
| Docker subnets | 192.168.251.0/24 on the backend servers, 192.168.252.0/24 on the frontend servers |

## 8. For production later

| Item | Note |
|---|---|
| Database TLS | Please provide the ApsaraDB CA file for the production instance |
| Production Synology folder | `APPs/TAS`, mounted on both production backends |
| ALB | The same groups and listener for production, with production IPs, and a host rule for the production name |
| SSO | Register `https://<host>/api/auth/oidc/callback` with the Hub (the backend runs API-only, so the root `/auth/oidc/callback` alias is off) |
| Disaster recovery | `prisma migrate deploy` cannot build an empty database today; we are tracking it for R9 |
