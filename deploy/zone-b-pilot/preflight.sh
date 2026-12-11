#!/usr/bin/env bash
# Pre-flight for the Zone B pilot. Run on the server BEFORE starting containers.
#   BACKEND_ENV_FILE=/opt/tas-pilot/.env.ha.backend   deploy/zone-b-pilot/preflight.sh be
#   FRONTEND_ENV_FILE=/opt/tas-pilot/.env.ha.frontend deploy/zone-b-pilot/preflight.sh fe
# Fails (exit 1) on unfilled values, placeholders, taken ports, a Docker subnet that clashes with a route,
# missing DB / Redis / backend reachability, a missing file share, and leftovers of the Zone A clone.
set -u
ROLE="${1:-}"
FAIL=0
WARN=0
# colours only on a terminal (NO_COLOR=1 turns them off)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then G=$'\033[32m'; R=$'\033[31m'; Y=$'\033[33m'; N=$'\033[0m'; else G=; R=; Y=; N=; fi
ok()   { echo "${G}PASS${N}  $*"; }
bad()  { echo "${R}FAIL${N}  $*"; FAIL=$((FAIL+1)); }
warn() { echo "${Y}WARN${N}  $*"; WARN=$((WARN+1)); }

case "$ROLE" in
  be) ENV_FILE="${BACKEND_ENV_FILE:-}" ;;
  fe) ENV_FILE="${FRONTEND_ENV_FILE:-}" ;;
  *) echo "usage: preflight.sh be|fe   (with BACKEND_ENV_FILE / FRONTEND_ENV_FILE set)"; exit 2 ;;
esac
[ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ] || { echo "FAIL  env file not found (set BACKEND_ENV_FILE / FRONTEND_ENV_FILE)"; exit 1; }

# Read KEY=VALUE without sourcing (values may contain & ? # etc.)
getv() { grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed -e 's/[[:space:]]#.*$//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//'; }
need() { local v; v="$(getv "$1")"; if [ -z "$v" ]; then bad "$1 is empty"; elif [ "${v#"$1"=}" != "$v" ]; then bad "$1 line is malformed: the value starts with \"$1=\" (key written twice); fix the line in the env file"; elif echo "$v" | grep -qiE 'change_?me|<[^>]+>|^xxx'; then bad "$1 still holds a placeholder"; else ok "$1 set"; fi; }
tcp()  { timeout 3 bash -c "</dev/tcp/$1/$2" 2>/dev/null; }
has()  { command -v "$1" >/dev/null 2>&1; }

echo "== env file: $ENV_FILE"
perm="$(stat -c %a "$ENV_FILE" 2>/dev/null || echo '?')"
[ "$perm" = "600" ] && ok "file mode 600" || warn "file mode is $perm, run: chmod 600 $ENV_FILE"
case "$ENV_FILE" in /opt/tas-production/*) bad "env file is inside the git checkout; keep it in /opt/tas-pilot/" ;; esac

# Shared servers (other apps' containers, cron jobs) are normal for the pilot: only our own ports and subnet matter.
# Set CLONE_CLEANUP=1 on a server that was cloned from Zone A and must be emptied first (DEPLOY-STEPS.md section 4).
if [ "${CLONE_CLEANUP:-0}" = "1" ]; then
  echo "== clone leftovers (CLONE_CLEANUP=1: this server must hold nothing else)"
  if has docker; then
    others="$(docker ps --format '{{.Names}}' 2>/dev/null | grep -vE '^(tas-|tas_pilot|tas-pilot|tas-fe|tas-be)' || true)"
    [ -z "$others" ] && ok "no unrelated containers running" || bad "unrelated containers running (stop them, see DEPLOY-STEPS.md section 4): $(echo $others | tr '\n' ' ')"
  else bad "docker not installed"; fi
  if has systemctl && systemctl is-active --quiet nginx 2>/dev/null; then bad "host nginx is running (stop and disable it)"; else ok "host nginx not running"; fi
  if has crontab; then
    n="$(crontab -l 2>/dev/null | grep -vE '^\s*(#|$)' | wc -l)"
    [ "$n" -eq 0 ] && ok "crontab empty" || bad "crontab has $n active line(s): remove them"
  fi
else
  echo "== shared server (other apps are left alone; CLONE_CLEANUP=1 to require an empty server)"
  has docker && ok "docker present ($(docker ps -q 2>/dev/null | wc -l) containers running, not ours to touch)" || bad "docker not installed"
fi

port_free() { # $1 ip $2 port
  if ! has ss; then warn "ss not available, cannot check port $2"; return; fi
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "(^|:)$2$"; then
    # our own running container (a re-run of the preflight after a release) is not a clash
    if has docker && docker ps --format '{{.Names}} {{.Ports}}' 2>/dev/null | grep -E '^(tas-pilot|tas-fe|tas-)' | grep -qE ":$2->"; then ok "port $2 is held by our own TAS container (already running)"
    else bad "port $2 is already in use by something else (see: ss -ltnp | grep :$2)"; fi
  else ok "port $2 is free"; fi
}
ip_here() { if has ip; then ip -o addr 2>/dev/null | grep -qE "inet $1/"; else return 0; fi; }

check_subnet() {
  local s; s="$(getv TAS_SUBNET)"
  if [ -z "$s" ]; then warn "TAS_SUBNET not set (default 192.168.251.0/24 will be used)"; s="192.168.251.0/24"; fi
  case "$s" in 172.1[6-9].*|172.2[0-9].*|172.3[0-1].*|10.*) bad "TAS_SUBNET $s is inside a VPC/office range; pin it outside 172.16.0.0/12 and 10.0.0.0/8" ;; *) ok "TAS_SUBNET $s outside 172.16.0.0/12" ;; esac
  if has ip; then
    net="${s%/*}"; pfx="$(echo "$net" | cut -d. -f1-3)."
    if ip route 2>/dev/null | grep -F "$pfx" | grep -vq "docker\|br-"; then bad "a route already covers $pfx*: $(ip route | grep -F "$pfx" | head -1)"; else ok "no route clashes with $s"; fi
    if has docker && docker network ls -q 2>/dev/null | xargs -r docker network inspect --format '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null | grep -qF "$net"; then warn "a Docker network already uses $s (is it from a previous run of this stack?)"; fi
  fi
}

if [ "$ROLE" = "be" ]; then
  echo "== backend values"
  for k in BE_BIND_IP DATABASE_URL REDIS_URL JWT_SECRET JWT_REFRESH_SECRET ENCRYPTION_KEY STORAGE_HOST_MOUNT STORAGE_LOCAL_PATH CORS_ORIGIN FRONTEND_URL; do need "$k"; done
  [ "$(getv STRICT_SECRETS)" = "true" ] && ok "STRICT_SECRETS=true" || warn "STRICT_SECRETS is not true"
  js="$(getv JWT_SECRET)"; [ "${#js}" -ge 32 ] && ok "JWT_SECRET length ok" || bad "JWT_SECRET shorter than 32"
  ek="$(getv ENCRYPTION_KEY)"; [ "${#ek}" -eq 32 ] && ok "ENCRYPTION_KEY is 32 characters" || bad "ENCRYPTION_KEY must be exactly 32 characters (is ${#ek})"
  [ "$(getv JWT_SECRET)" = "$(getv JWT_REFRESH_SECRET)" ] && bad "JWT_SECRET and JWT_REFRESH_SECRET are identical"
  db="$(getv DATABASE_URL | sed -E 's#^[a-z]+://[^/]*/([^?]*).*#\1#')"
  case "$db" in *://*|*@*|"") warn "cannot read the database name from DATABASE_URL" ;; *) echo "$db" | grep -qi pilot && ok "database name '$db' looks like a pilot DB" || warn "database name '$db' does not contain 'pilot'; make sure it is NOT production" ;; esac
  getv DATABASE_URL | grep -q 'sslmode=' || warn "DATABASE_URL has no sslmode"
  getv DATABASE_URL | grep -q 'connection_limit=' || warn "DATABASE_URL has no connection_limit (2 BE containers double the connections)"
  smtp="$(getv SMTP_HOST)"
  case "$smtp" in
    mailpit|172.2[0-9].*|172.3[01].*|10.*|192.168.*|127.*) ok "SMTP_HOST '$smtp' is a mail catcher / private address" ;;
    "") warn "SMTP_HOST empty: no mail will be sent (fine for a smoke test, not for the 'one e-mail per event' test)" ;;
    *) if [ "${ALLOW_REAL_SMTP:-0}" = "1" ]; then warn "SMTP_HOST '$smtp' is a real relay (ALLOW_REAL_SMTP=1): every mail the pilot sends reaches real people if the database holds real addresses"; else bad "SMTP_HOST '$smtp' looks like a real relay; the pilot database holds real e-mail addresses. Use the mail catcher, or run with ALLOW_REAL_SMTP=1 if you accept that real people get the mail."; fi ;;
  esac
  [ -n "$(getv OIDC_CLIENT_ID)" ] && warn "OIDC_CLIENT_ID is set; the Hub only knows production redirect URLs (pilot should have SSO off)"

  echo "== this server"
  bip="$(getv BE_BIND_IP)"; ip_here "$bip" && ok "BE_BIND_IP $bip is on this server" || bad "BE_BIND_IP $bip is not an address of this server"
  port_free "$bip" "$(getv BACKEND_HOST_PORT)"
  [ -n "$(getv BACKEND2_HOST_PORT)" ] && port_free "$bip" "$(getv BACKEND2_HOST_PORT)"
  if [ "${MAILPIT:-0}" = "1" ]; then port_free 127.0.0.1 8025; port_free "$bip" 1025; fi
  check_subnet

  echo "== reachability"
  hp() { echo "$1" | sed -E 's#^[a-z]+://([^@/]*@)?([^/:?]+)(:([0-9]+))?.*#\2 \4#'; }
  # never print a value that did not parse as a URL (it may hold a password)
  chk() { # $1 label  $2 url  $3 default port
    local h p; read -r h p <<<"$(hp "$2")"
    case "$h" in ""|*[!A-Za-z0-9.-]*) bad "$1 URL could not be read (fix the env file line)"; return ;; esac
    tcp "$h" "${p:-$3}" && ok "$1 $h:${p:-$3} reachable" || bad "cannot reach $1 $h:${p:-$3}"
  }
  chk database "$(getv DATABASE_URL)" 5432
  chk redis "$(getv REDIS_URL)" 6379
  has curl && { curl -sI --max-time 5 https://github.com >/dev/null 2>&1 && ok "Internet (github.com) reachable" || bad "no Internet access (NAT/SNAT for the Zone B vSwitch?)"; }

  echo "== file store"
  sm="$(getv STORAGE_HOST_MOUNT)"; mk="$(getv STORAGE_MOUNT_MARKER)"
  if [ -d "$sm" ] && [ -w "$sm" ]; then ok "$sm exists and is writable"; else bad "$sm missing or not writable"; fi
  [ -z "$mk" ] || { [ -e "$sm/$mk" ] && ok "marker $mk present" || bad "marker $sm/$mk missing (touch it, or the share is not mounted)"; }
else
  echo "== frontend values"
  for k in FE_BIND_IP FRONTEND_HOST_PORT NEXT_PUBLIC_API_URL BACKEND_SERVERS UPLOADS_PROXY_TARGET REAL_IP_FROM; do need "$k"; done
  fip="$(getv FE_BIND_IP)"; ip_here "$fip" && ok "FE_BIND_IP $fip is on this server" || bad "FE_BIND_IP $fip is not an address of this server"
  port_free "$fip" "$(getv FRONTEND_HOST_PORT)"
  check_subnet
  echo "== backends reachable from here"
  for s in $(getv BACKEND_SERVERS | tr ',' ' '); do
    h="${s%:*}"; p="${s##*:}"; tcp "$h" "$p" && ok "backend $s reachable" || bad "cannot reach backend $s (start the BE first, or check the security group)"
  done
  has curl && { curl -sI --max-time 5 https://github.com >/dev/null 2>&1 && ok "Internet (github.com) reachable" || bad "no Internet access (NAT/SNAT?)"; }
fi

echo
echo "$FAIL failure(s), $WARN warning(s)"
[ "$FAIL" -eq 0 ]
