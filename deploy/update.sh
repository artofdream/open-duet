#!/bin/sh
# Backup-first, health-verified updater for a Docker Compose Suparagent VPS installation.
# A failed backup stops the update: set UPDATE_SKIP_BACKUP=1 to go ahead without one (not recommended).
set -eu

INSTALL_DIR="${INSTALL_DIR:-/opt/suparagent}"
ENV_FILE="${INSTALL_DIR}/suparagent.env"
BRANCH="${INSTALL_BRANCH:-main}"
HEALTH_WAIT_S="${INSTALL_HEALTH_WAIT_S:-180}"

[ "$(id -u)" -eq 0 ] || { echo "Run as root (with sudo)." >&2; exit 1; }
[ -d "$INSTALL_DIR/.git" ] && [ -f "$ENV_FILE" ] || { echo "Missing installation in $INSTALL_DIR." >&2; exit 1; }
case "$BRANCH" in
  ""|-*|*[!A-Za-z0-9/._-]*) echo "INSTALL_BRANCH is not a plain branch name (got: $BRANCH)." >&2; exit 1 ;;
esac

cd "$INSTALL_DIR"
dc() { docker compose --env-file "$ENV_FILE" -f compose.yaml -f deploy/proxy/compose.caddy.yaml "$@"; }

ORIGIN=$(git remote get-url origin 2>/dev/null || echo unknown)
echo "Updating from $ORIGIN (branch $BRANCH). It builds and runs as root, so only continue if you trust it."
[ -z "${INSTALL_BRANCH:-}" ] || echo "Note: branch set by INSTALL_BRANCH." >&2

PREV_SHA=$(git rev-parse HEAD)
STAMP=$(date -u +%Y%m%d-%H%M%S)
BACKUP_DIR="${INSTALL_DIR}/backups"
mkdir -p "$BACKUP_DIR"

# Every step must succeed, and the copied archive must be non-empty, before the backup counts.
backup() {
  dc exec -T suparagent sh -c 'rm -rf /tmp/suparagent-backup && mkdir -p /tmp/suparagent-backup' || return 1
  dc exec -T suparagent python -m app.server backup --out /tmp/suparagent-backup || return 1
  BACKUP_FILE=$(dc exec -T suparagent sh -c 'ls -1t /tmp/suparagent-backup/*.tar.gz 2>/dev/null | head -n 1' | tr -d '\r') || return 1
  [ -n "$BACKUP_FILE" ] || return 1
  CONTAINER=$(dc ps -q suparagent) || return 1
  [ -n "$CONTAINER" ] || return 1
  docker cp "${CONTAINER}:${BACKUP_FILE}" "${BACKUP_DIR}/backup-${STAMP}.tar.gz" || return 1
  [ -s "${BACKUP_DIR}/backup-${STAMP}.tar.gz" ] || return 1
}

echo "Backing up Suparagent data to $BACKUP_DIR/backup-${STAMP}.tar.gz..."
if backup; then
  echo "Backup saved."
else
  rm -f "${BACKUP_DIR}/backup-${STAMP}.tar.gz"
  if [ "${UPDATE_SKIP_BACKUP:-0}" = "1" ]; then
    echo "WARNING: backup failed; continuing because UPDATE_SKIP_BACKUP=1." >&2
  else
    echo "Backup failed; not updating. Fix it, or set UPDATE_SKIP_BACKUP=1 to update without a backup." >&2
    exit 1
  fi
fi

echo "Pulling latest code ($BRANCH)..."
git fetch origin "$BRANCH" --depth 1
git checkout -B "$BRANCH" "origin/$BRANCH"

echo "Rebuilding and restarting..."
dc build
dc up -d

ELAPSED=0
HEALTHY=0
while [ "$ELAPSED" -lt "$HEALTH_WAIT_S" ]; do
  if dc exec -T suparagent \
    python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health', timeout=3)" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 3
  ELAPSED=$((ELAPSED + 3))
done

if [ "$HEALTHY" -eq 1 ]; then
  echo "Update succeeded cleanly at $(git rev-parse --short HEAD)."
  exit 0
fi

echo "Health check failed after update; rolling back to $PREV_SHA..." >&2
git checkout "$PREV_SHA"
dc build
dc up -d
exit 1
