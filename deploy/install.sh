#!/bin/sh
# Suparagent on a Linux VPS: runs preflight checks and installs Suparagent + Caddy HTTPS (always-on 24/7).
# Running it again repairs or updates configuration without touching existing data or encryption keys.
#
#   curl -fsSL https://raw.githubusercontent.com/Anil-matcha/suparagent/main/deploy/install.sh | sudo sh -s -- --domain agents.example.com
#   (The script builds and runs whatever repository it installs from, as root. Read it before piping it to sh,
#    or set INSTALL_REPO_URL to a repository you trust.)
#   ... | sudo sh -s -- --check --domain agents.example.com
#   ... | sudo sh -s -- --uninstall
set -eu

INSTALL_DIR="${INSTALL_DIR:-/opt/suparagent}"
REPO_URL="${INSTALL_REPO_URL:-https://github.com/Anil-matcha/suparagent.git}"
BRANCH="${INSTALL_BRANCH:-main}"
MIN_CPUS=2
MIN_MEMORY_MB=3500
MIN_DISK_GB=20
HEALTH_WAIT_S="${INSTALL_HEALTH_WAIT_S:-180}"

MODE="install"
DOMAIN=""
CLOUD_HOME=0
INSTALL_DOCKER=0
SKIP_DNS="${INSTALL_SKIP_DNS:-0}"
ENGINES="${SUPARAGENT_ENGINES:-@anthropic-ai/claude-code @openai/codex}"
FAILED=0

say() { printf '%s\n' "$*"; }
ok() { printf '  ok    %s\n' "$*"; }
note() { printf '  note  %s\n' "$*"; }
fix() {
  printf '  FIX   %s\n' "$*"
  FAILED=$((FAILED + 1))
}
fail() {
  printf '\n%s\n' "$*" >&2
  exit 1
}

usage() {
  say "Usage: sudo sh install.sh --domain <hostname> [options]"
  say "       sudo sh install.sh --check --domain <hostname>"
  say "       sudo sh install.sh --uninstall"
  say ""
  say "Options:"
  say "  --domain NAME       Domain name pointing at this VPS (required unless --uninstall)"
  say "  --dir PATH          Installation directory (default: /opt/suparagent)"
  say "  --check             Run server preflight checks only; make no changes"
  say "  --install-docker    Install Docker Engine + Compose plugin if missing"
  say "  --cloud-home        Enable always-on cloud-home runtime with built-in Chromium"
  say "  --engines PACKAGES  Space-separated engine npm packages to install"
  say "  --skip-dns          Skip DNS A/AAAA check (e.g. behind load balancer or Cloudflare proxy)"
  say "  --uninstall         Stop containers without deleting /opt/suparagent data"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain)
      [ "$#" -ge 2 ] || fail "--domain requires a hostname."
      DOMAIN="$2"
      shift 2
      ;;
    --dir)
      [ "$#" -ge 2 ] || fail "--dir requires a path."
      INSTALL_DIR="$2"
      shift 2
      ;;
    --engines)
      [ "$#" -ge 2 ] || fail "--engines requires a value."
      ENGINES="$2"
      shift 2
      ;;
    --check) MODE="check"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    --cloud-home) CLOUD_HOME=1; shift ;;
    --install-docker) INSTALL_DOCKER=1; shift ;;
    --skip-dns) SKIP_DNS=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fail "Unknown option: $1" ;;
  esac
done

# Everything below is written into suparagent.env and the Caddy config, so only plain values get through.
validate_domain() {
  [ -n "$DOMAIN" ] || return 0
  case "$DOMAIN" in
    *[!A-Za-z0-9.-]*) fail "--domain may only contain letters, digits, dots and hyphens (got an unsafe value)." ;;
    .*|*.|-*|*-|*..*|*.-*|*-.*) fail "--domain is not a valid hostname: $DOMAIN" ;;
    *.*) ;;
    *) fail "--domain must be a full hostname such as agents.example.com (got: $DOMAIN)." ;;
  esac
  [ "${#DOMAIN}" -le 253 ] || fail "--domain is too long."
}
validate_engines() {
  case "$ENGINES" in
    *[!A-Za-z0-9@/._:=~^\ -]*) fail "--engines may only contain npm package names separated by spaces." ;;
  esac
}
validate_install_dir() {
  case "$INSTALL_DIR" in
    /*) ;;
    *) fail "--dir must be an absolute path." ;;
  esac
  case "$INSTALL_DIR" in
    *[!A-Za-z0-9/._-]*) fail "--dir may only contain letters, digits and / . _ -" ;;
  esac
}
validate_source() {
  case "$REPO_URL" in
    https://*) ;;
    *) fail "INSTALL_REPO_URL must be an https:// URL (got: $REPO_URL)." ;;
  esac
  case "$BRANCH" in
    ""|-*|*[!A-Za-z0-9/._-]*) fail "INSTALL_BRANCH is not a plain branch name (got: $BRANCH)." ;;
  esac
  if [ -n "${INSTALL_REPO_URL:-}" ] || [ -n "${INSTALL_BRANCH:-}" ]; then
    note "Installing from $REPO_URL (branch $BRANCH), set by INSTALL_REPO_URL / INSTALL_BRANCH. Only continue if you trust it: it builds and runs as root."
  else
    note "Installing from $REPO_URL (branch $BRANCH). Check this is the repository you intend to run as root."
  fi
}
validate_domain
validate_engines
validate_install_dir

check_host() {
  say "Checking server readiness for Suparagent..."
  if [ "$(id -u)" -ne 0 ]; then
    fix "Run this script as root (for example with sudo)."
  else
    ok "Running as root"
  fi

  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    case "${ID:-}:${VERSION_ID:-}" in
      ubuntu:22.04|ubuntu:24.04|debian:12) ok "OS ${PRETTY_NAME:-$ID $VERSION_ID}" ;;
      *) note "OS ${PRETTY_NAME:-unknown} (tested primarily on Ubuntu 22.04/24.04 and Debian 12)" ;;
    esac
  fi

  CPUS=$(nproc 2>/dev/null || echo 1)
  if [ "$CPUS" -ge "$MIN_CPUS" ]; then
    ok "CPUs: $CPUS"
  else
    fix "Need at least $MIN_CPUS CPUs (found $CPUS)."
  fi

  MEM_MB=$(awk '/MemTotal:/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 0)
  if [ "$MEM_MB" -ge "$MIN_MEMORY_MB" ]; then
    ok "Memory: ${MEM_MB} MB"
  else
    fix "Need at least ${MIN_MEMORY_MB} MB RAM (found ${MEM_MB} MB)."
  fi

  DISK_PARENT=$(dirname "$INSTALL_DIR")
  [ -d "$DISK_PARENT" ] || DISK_PARENT="/"
  DISK_GB=$(df -BG "$DISK_PARENT" 2>/dev/null | awk 'NR==2 { gsub(/G/, "", $4); print $4 }' || echo 0)
  if [ "${DISK_GB:-0}" -ge "$MIN_DISK_GB" ]; then
    ok "Free disk: ${DISK_GB} GB"
  else
    fix "Need at least ${MIN_DISK_GB} GB free disk under $DISK_PARENT (found ${DISK_GB} GB)."
  fi

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    ok "Docker and Docker Compose available"
  elif [ "$INSTALL_DOCKER" -eq 1 ] && [ "$MODE" = "install" ]; then
    note "Docker missing; will install via get.docker.com"
  else
    fix "Docker Engine 24+ with the Compose plugin is required (pass --install-docker to install automatically)."
  fi

  if command -v ss >/dev/null 2>&1; then
    if ss -tln 2>/dev/null | grep -qE ':(80|443)\s'; then
      fix "Ports 80 and 443 must be free for Caddy HTTPS."
    else
      ok "Ports 80 and 443 are free"
    fi
  fi

  if [ -z "$DOMAIN" ]; then
    fix "Pass --domain <your-hostname>."
  elif [ "$SKIP_DNS" = "1" ]; then
    note "DNS check skipped (--skip-dns / INSTALL_SKIP_DNS=1)"
  elif command -v getent >/dev/null 2>&1; then
    RESOLVED=$(getent hosts "$DOMAIN" 2>/dev/null | awk '{print $1}' | head -n 1 || true)
    if [ -n "$RESOLVED" ]; then
      ok "DNS resolves $DOMAIN -> $RESOLVED"
    else
      fix "Domain $DOMAIN does not resolve yet."
    fi
  fi
}

if [ "$MODE" = "uninstall" ]; then
  [ "$(id -u)" -eq 0 ] || fail "Run as root."
  if [ -d "$INSTALL_DIR" ] && [ -f "$INSTALL_DIR/compose.yaml" ]; then
    say "Stopping Suparagent containers in $INSTALL_DIR (data preserved)..."
    cd "$INSTALL_DIR"
    docker compose -f compose.yaml -f deploy/proxy/compose.caddy.yaml down
  else
    say "No Suparagent installation found at $INSTALL_DIR."
  fi
  exit 0
fi

validate_source
check_host
if [ "$MODE" = "check" ]; then
  [ "$FAILED" -eq 0 ] && say "All preflight checks passed." && exit 0
  fail "$FAILED check(s) failed."
fi
[ "$FAILED" -eq 0 ] || fail "Fix the $FAILED check(s) above before installing."

if ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

command -v git >/dev/null 2>&1 || {
  apt-get update && apt-get install -y --no-install-recommends git
}

mkdir -p "$INSTALL_DIR"
if [ ! -d "$INSTALL_DIR/.git" ]; then
  say "Cloning Suparagent into $INSTALL_DIR..."
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$INSTALL_DIR"
else
  CURRENT_ORIGIN=$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)
  [ "$CURRENT_ORIGIN" = "$REPO_URL" ] || fail "$INSTALL_DIR tracks '$CURRENT_ORIGIN', not '$REPO_URL'. Refusing to switch repositories silently; fix the remote or set INSTALL_REPO_URL."
  say "Updating existing repository in $INSTALL_DIR..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH" --depth 1
  git -C "$INSTALL_DIR" checkout -B "$BRANCH" "origin/$BRANCH"
fi

ENV_FILE="$INSTALL_DIR/suparagent.env"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"

if ! grep -q '^TOKEN_ENCRYPTION_KEYS=' "$ENV_FILE"; then
  say "Generating TOKEN_ENCRYPTION_KEYS..."
  KEY=$(docker run --rm python:3.14-slim-bookworm sh -c "pip install -q cryptography && python -c 'from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())'")
  [ -n "$KEY" ] || fail "Could not generate TOKEN_ENCRYPTION_KEYS; nothing was written."
  printf 'TOKEN_ENCRYPTION_KEYS=%s\n' "$KEY" >> "$ENV_FILE"
fi

# Replace or append KEY=VALUE without ever truncating the file that holds the encryption keys:
# build the new file beside it, check each step, and only then rename it into place.
upsert_env() {
  key="$1"
  val="$2"
  case "$val" in
    *[![:print:]]*) fail "Refusing to write a value with control characters to $ENV_FILE ($key)." ;;
  esac
  tmp=$(umask 077 && mktemp "${ENV_FILE}.XXXXXX") || fail "Could not create a temporary file next to $ENV_FILE."
  if ! awk -v k="$key" 'index($0, k "=") != 1' "$ENV_FILE" > "$tmp"; then
    rm -f "$tmp"
    fail "Could not rewrite $ENV_FILE; it was left unchanged."
  fi
  if ! printf '%s=%s\n' "$key" "$val" >> "$tmp"; then
    rm -f "$tmp"
    fail "Could not rewrite $ENV_FILE; it was left unchanged."
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE" || { rm -f "$tmp"; fail "Could not replace $ENV_FILE."; }
}

upsert_env "SUPARAGENT_DOMAIN" "$DOMAIN"
upsert_env "SUPARAGENT_PUBLIC_URL" "https://$DOMAIN"
upsert_env "LOCAL_EXECUTION_ENABLED" "true"
upsert_env "LOCAL_TOOLS_ENABLED" "true"
upsert_env "SUPARAGENT_ENGINES" "$ENGINES"
if [ "$CLOUD_HOME" -eq 1 ]; then
  upsert_env "SUPARAGENT_CLOUD_HOME" "true"
  upsert_env "LOCAL_BROWSER_ENABLED" "true"
fi

cd "$INSTALL_DIR"
export SUPARAGENT_DOMAIN="$DOMAIN"
export SUPARAGENT_ENGINES="$ENGINES"

say "Building and starting Suparagent containers..."
docker compose --env-file "$ENV_FILE" -f compose.yaml -f deploy/proxy/compose.caddy.yaml build --pull
docker compose --env-file "$ENV_FILE" -f compose.yaml -f deploy/proxy/compose.caddy.yaml up -d

say "Waiting for health check..."
ELAPSED=0
while [ "$ELAPSED" -lt "$HEALTH_WAIT_S" ]; do
  if docker compose --env-file "$ENV_FILE" -f compose.yaml -f deploy/proxy/compose.caddy.yaml exec -T suparagent \
    python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health', timeout=3)" >/dev/null 2>&1; then
    ok "Suparagent backend is healthy"
    break
  fi
  sleep 3
  ELAPSED=$((ELAPSED + 3))
done
[ "$ELAPSED" -lt "$HEALTH_WAIT_S" ] || fail "Suparagent did not become healthy within ${HEALTH_WAIT_S}s."

say ""
say "Installation complete! Next steps:"
say "  1. Set your owner passphrase:"
say "     cd $INSTALL_DIR && sudo docker compose exec suparagent python -m app.auth.cli set-passphrase"
say "  2. Run diagnostics:"
say "     cd $INSTALL_DIR && sudo docker compose exec suparagent python -m app.server doctor"
say "  3. Open https://$DOMAIN/login/ or pair from Suparagent Desktop (Settings -> Account -> Connected workspaces)."
