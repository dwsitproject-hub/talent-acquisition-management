#!/usr/bin/env bash
# Copy the production database into the empty PILOT database (staging RDS). Read-only on the source.
#   SRC_DATABASE_URL='postgresql://user:pw@prod-host:5432/tas_db?sslmode=require' \
#   DEST_DATABASE_URL='postgresql://user:pw@staging-host:5432/tas_pilot?sslmode=require' \
#   deploy/zone-b-pilot/copy-db.sh --yes
#
# Guards: the destination database name must contain "pilot"; the destination must be empty; it stops on the first real
# restore error; the dump is deleted afterwards (KEEP_DUMP=1 to keep). No password is ever printed.
# The pg client runs in a container, so nothing needs installing. PG_IMAGE must be at least the server's major version.
set -euo pipefail

[ "${1:-}" = "--yes" ] || { echo "Add --yes to confirm: this restores a copy of production data into the pilot DB."; exit 2; }
: "${SRC_DATABASE_URL:?set SRC_DATABASE_URL}"
: "${DEST_DATABASE_URL:?set DEST_DATABASE_URL}"
PG_IMAGE="${PG_IMAGE:-postgres:18-alpine}"

parse() { echo "$1" | sed -E 's#^[a-z]+://([^@/]*@)?([^/:?]+)(:([0-9]+))?/([^?]*).*#\2 \5#'; }
read -r SRC_HOST SRC_DB <<<"$(parse "$SRC_DATABASE_URL")"
read -r DST_HOST DST_DB <<<"$(parse "$DEST_DATABASE_URL")"
echo "source:      $SRC_HOST / $SRC_DB (read only)"
echo "destination: $DST_HOST / $DST_DB"

echo "$DST_DB" | grep -qi pilot || { echo "REFUSED: destination database '$DST_DB' does not contain 'pilot'."; exit 1; }
if [ "$SRC_HOST" = "$DST_HOST" ] && [ "$SRC_DB" = "$DST_DB" ]; then echo "REFUSED: source and destination are the same database."; exit 1; fi

# libpq URLs do not accept Prisma-only parameters
clean() { echo "$1" | sed -E 's/[?&](schema|connection_limit|pool_timeout)=[^&]*//g; s/\?&/?/; s/\?$//'; }
SRC_URL="$(clean "$SRC_DATABASE_URL")"; DST_URL="$(clean "$DEST_DATABASE_URL")"

pg() { docker run --rm ${PG_DOCKER_ARGS:---network host} -e PGCONNECT_TIMEOUT=10 -v "$DUMP_DIR:/dump" "$PG_IMAGE" "$@"; }
DUMP_DIR="$(mktemp -d "${DUMP_BASE:-/tmp}/tas-dump.XXXXXX")"; chmod 700 "$DUMP_DIR"
cleanup() { [ "${KEEP_DUMP:-0}" = "1" ] && echo "dump kept in $DUMP_DIR" || rm -rf "$DUMP_DIR"; }
trap cleanup EXIT

echo "== destination must be empty"
tables="$(pg psql "$DST_URL" -Atc "select count(*) from information_schema.tables where table_schema='public'")"
[ "$tables" = "0" ] || { echo "REFUSED: destination already has $tables table(s). Drop and recreate the empty pilot database first."; exit 1; }

echo "== dump source"
pg pg_dump "$SRC_URL" -Fc --no-owner --no-privileges -f /dump/tas.dump
ls -lh "$DUMP_DIR/tas.dump" | awk '{print "dump size: " $5}'

echo "== restore into pilot (stops on the first error)"
pg pg_restore --no-owner --no-privileges --exit-on-error -d "$DST_URL" /dump/tas.dump

echo "== make the copy harmless"
# TAS sends mail only through SMTP (backend/src/services/emailService.js) and has no mail queue, webhook or API-client
# table, so there is nothing to empty. What keeps the copy from mailing real people is the pilot env: SMTP_HOST must be
# the mail catcher (preflight.sh checks it) and OIDC_* empty. This step proves the schema still has no such table.
extra="$(pg psql "$DST_URL" -Atc "select table_name from information_schema.tables where table_schema='public' and table_name ~* '(outbox|email_?queue|mail_?queue|webhook|api_?client|api_?key)'")"
if [ -n "$extra" ]; then echo "WARNING: tables that may drive outbound traffic exist, empty or disable them before the pilot:"; echo "$extra" | sed 's/^/  /'; else echo "  no outbound queue, webhook or API-client tables"; fi
# The copy also holds real candidate and employee e-mail addresses: the onboarding reminder job would mail them on a real relay.
echo "  reminder: keep SMTP_HOST on Mailpit and ONBOARDING_REMINDER_RUN_ON_START off until preflight passes"

echo "== verify"
for t in users candidates fptk applications; do
  s="$(pg psql "$SRC_URL" -Atc "select count(*) from \"$t\"" 2>/dev/null || echo '?')"
  d="$(pg psql "$DST_URL" -Atc "select count(*) from \"$t\"" 2>/dev/null || echo '?')"
  echo "  $t: source=$s pilot=$d"
done
echo "done. Next: run the migrate service, then create a local sign-in (backend/scripts/set-local-password.js)."
