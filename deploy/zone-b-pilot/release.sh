#!/usr/bin/env bash
# Rolling release for a TAS node. Run on the server, from the repo checkout.
#   BACKEND_ENV_FILE=/opt/tas-pilot/.env.ha.backend   deploy/zone-b-pilot/release.sh be [branch|tag|commit]  # build, migrate once, roll backends
#   BACKEND_ENV_FILE=...                              deploy/zone-b-pilot/release.sh rollback               # back to the previous image
#   FRONTEND_ENV_FILE=/opt/tas-pilot/.env.ha.frontend deploy/zone-b-pilot/release.sh fe [branch|tag|commit]
# With a ref the script fetches and checks out exactly that commit and prints it. It always refuses to run when the
# settings file still holds a FILL_/CHANGE_ME placeholder or the checkout has local changes.
# MAILPIT=1 adds docker-compose.ha.mailpit.yml (shared test mail catcher; BE Zone B only, started before the migration).
# PILOT=1 adds docker-compose.ha.pilot.yml (a second backend container on this server; not used in the v4 layout).
# Each backend container is replaced only after the previous one is healthy (/health/ready), so users see no gap.
set -euo pipefail
cd "$(dirname "$0")/../.."
ACTION="${1:-}"
REF="${2:-}"
PROJECT="${PROJECT:-tas-pilot}"
IMAGE="${BACKEND_IMAGE:-tas-backend:ha}"
PREV="${IMAGE%%:*}:prev"
WAIT="${HEALTH_WAIT_SECONDS:-120}"

be_compose() {
  local files=(-f docker-compose.ha.backend.yml); [ "${PILOT:-0}" = "1" ] && files+=(-f docker-compose.ha.pilot.yml); [ "${MAILPIT:-0}" = "1" ] && files+=(-f docker-compose.ha.mailpit.yml)
  docker compose --env-file "$BACKEND_ENV_FILE" "${files[@]}" -p "$PROJECT" "$@"
}
fe_compose() { docker compose --env-file "$FRONTEND_ENV_FILE" -f docker-compose.ha.frontend.yml -p "${FE_PROJECT:-tas-fe}" "$@"; }

wait_healthy() { # $1 = compose service name
  local cid st t=0
  cid="$(be_compose ps -q "$1")"; [ -n "$cid" ] || { echo "no container for $1"; return 1; }
  while [ "$t" -lt "$WAIT" ]; do
    st="$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo none)"
    [ "$st" = "healthy" ] && { echo "  $1 healthy after ${t}s"; return 0; }
    sleep 3; t=$((t+3))
  done
  echo "  $1 NOT healthy after ${WAIT}s (status: $st)"; docker logs --tail 30 "$cid" 2>&1 | sed 's/^/    /'; return 1
}

guard_and_checkout() { # $1 = env file
  if grep -qE 'FILL_|CHANGE_?ME' "$1"; then echo "REFUSED: $1 still has FILL_/CHANGE_ME placeholders"; exit 1; fi
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then echo "REFUSED: the checkout has local changes; commit or discard them first"; git status --short; exit 1; fi
  if [ -n "$REF" ]; then
    git fetch --tags --prune origin
    git checkout --quiet "$REF"
    # a branch name moves with the remote; a tag or commit is already exact
    git rev-parse --verify --quiet "origin/$REF" >/dev/null && git merge --ff-only --quiet "origin/$REF"
  fi
  echo "== code: $(git rev-parse --short HEAD) $(git log -1 --format=%s)"
}

services() { echo backend; [ "${PILOT:-0}" = "1" ] && echo backend2; true; }

case "$ACTION" in
  be)
    : "${BACKEND_ENV_FILE:?set BACKEND_ENV_FILE}"
    guard_and_checkout "$BACKEND_ENV_FILE"
    echo "== keep the current image as $PREV"
    # Only a HEALTHY running image becomes the rollback target; a failed release must not overwrite it on a retry.
    cur="$(be_compose ps -q backend 2>/dev/null | head -1)"
    cur_state="$([ -n "$cur" ] && docker inspect -f '{{.State.Health.Status}}' "$cur" 2>/dev/null || echo none)"
    if docker image inspect "$IMAGE" >/dev/null 2>&1 && { [ "$cur_state" = "healthy" ] || ! docker image inspect "$PREV" >/dev/null 2>&1; }; then
      docker tag "$IMAGE" "$PREV"
    else
      echo "  (running backend is $cur_state: keeping the existing $PREV)"
    fi
    [ "${MAILPIT:-0}" = "1" ] && { echo "== mail catcher"; be_compose up -d mailpit; }
    echo "== build"
    be_compose build backend
    echo "== migrate once (backward-compatible migrations only: expand now, contract in a later release)"
    be_compose --profile migrate run --rm migrate
    for svc in $(services); do
      echo "== roll $svc"
      be_compose up -d --no-deps --force-recreate "$svc"
      if ! wait_healthy "$svc"; then
        echo "ABORTED: $svc is not healthy. Other containers were not touched. Roll back with: $0 rollback"
        exit 1
      fi
    done
    echo "release done"; be_compose ps
    ;;
  rollback)
    : "${BACKEND_ENV_FILE:?set BACKEND_ENV_FILE}"
    docker image inspect "$PREV" >/dev/null 2>&1 || { echo "no $PREV image to roll back to"; exit 1; }
    docker tag "$PREV" "$IMAGE"
    for svc in $(services); do
      echo "== roll back $svc"; be_compose up -d --no-deps --force-recreate --no-build "$svc"; wait_healthy "$svc" || exit 1
    done
    echo "rolled back to $PREV. If a migration ran, it must be backward-compatible with the old code (expand, then contract)."
    ;;
  fe)
    : "${FRONTEND_ENV_FILE:?set FRONTEND_ENV_FILE}"
    guard_and_checkout "$FRONTEND_ENV_FILE"
    fe_compose up -d --build
    sleep 5; fe_compose ps
    ;;
  *) echo "usage: release.sh be|fe [branch|tag|commit] | rollback"; exit 2 ;;
esac
