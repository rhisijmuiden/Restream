#!/usr/bin/env bash
# Restream updater. Runs as root, started by restream-updater.service when the web console
# drops a request file, or by hand: restream-update [--channel production|test]
#
# Steps: fetch branch -> install dependencies -> build -> migrate -> restart -> health check.
# If anything fails after the code changed, the previous commit is restored and rebuilt.
set -Euo pipefail

APP_DIR="/opt/restream"
DATA_DIR="/var/lib/restream"
REQUEST="$DATA_DIR/update-request/request.json"
STATUS_DIR="/var/lib/restream-updater"
STATUS="$STATUS_DIR/status.json"
LOG="$STATUS_DIR/update.log"
CHANNEL=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-request) shift ;;
    --channel) CHANNEL="${2:-}"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done

install -d -m 0750 -o root -g restream "$STATUS_DIR"

if [[ -z "$CHANNEL" && -f "$REQUEST" ]]; then
  # The request file is written by the unprivileged app: read at most 1 KB and accept only known values.
  CHANNEL=$(head -c 1024 "$REQUEST" | grep -oE '"channel":"(production|test)"' | head -1 | cut -d'"' -f4 || true)
  REQUESTED_BY=$(head -c 1024 "$REQUEST" | grep -oE '"requestedBy":"[^"]{1,254}"' | head -1 | cut -d'"' -f4 | tr -cd '[:alnum:]@._+-' || true)
  rm -f "$REQUEST"
fi
if [[ -z "$CHANNEL" ]]; then
  CURRENT=$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo main)
  CHANNEL=$([[ "$CURRENT" == "main" ]] && echo production || echo test)
fi
[[ "$CHANNEL" == "production" || "$CHANNEL" == "test" ]] || { echo "invalid channel" >&2; exit 2; }
BRANCH=$([[ "$CHANNEL" == "production" ]] && echo main || echo test)

STARTED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
FROM=$(git -C "$APP_DIR" rev-parse HEAD)
FROM_BRANCH=$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)
TO=""

json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\n\r'; }
status() { # status <state> <step> [message]
  local tmp="$STATUS.tmp"
  printf '{"state":"%s","step":"%s","channel":"%s","from":"%s","to":"%s","startedAt":"%s","finishedAt":"%s","message":"%s"}\n' \
    "$1" "$2" "$CHANNEL" "$FROM" "$TO" "$STARTED" \
    "$([[ "$1" == running ]] || date -u +%Y-%m-%dT%H:%M:%SZ)" "$(json_escape "${3:-}")" > "$tmp"
  chmod 0640 "$tmp"; chown root:restream "$tmp"; mv -f "$tmp" "$STATUS"
}
log() { printf '[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }

: > "$LOG"; chmod 0640 "$LOG"; chown root:restream "$LOG"
exec >>"$LOG" 2>&1

build() {
  cd "$APP_DIR" || return 1
  if [[ -f deploy/lib/system.sh ]]; then
    # shellcheck source=lib/system.sh
    . deploy/lib/system.sh
    ensure_node || return 1
  fi
  log "npm ci"; npm ci --no-audit --no-fund --loglevel=error || return 1
  log "build"; npm run build --silent || return 1
  # Test-only packages are not needed to run; the next update's npm ci installs them again for its build.
  log "npm prune"; npm prune --omit=dev --no-audit --no-fund --loglevel=error || return 1
  printf '{"version":"%s","commit":"%s","branch":"%s","builtAt":"%s"}\n' \
    "$(node -p "require('./package.json').version")" "$(git rev-parse HEAD)" "$BRANCH" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > build-info.json
}

# Units of the checked-out version, installed before the restart so the health check also covers them (hardening
# a container cannot apply would show there), and again from the old checkout on a rollback.
install_units() {
  install -m 0644 "$APP_DIR"/deploy/systemd/restream*.service "$APP_DIR"/deploy/systemd/restream-updater.path /etc/systemd/system/ \
    && systemctl daemon-reload
}

healthy() {
  for _ in $(seq 1 45); do
    curl -fsS http://127.0.0.1:8080/api/health >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}

rollback() {
  log "FAILED: $1. Rolling back to ${FROM:0:7}."
  status running "rollback" "$1"
  BRANCH="$FROM_BRANCH"
  git -C "$APP_DIR" checkout -f -B "$FROM_BRANCH" "$FROM" && build && { install_units || true; } && systemctl restart restream && healthy \
    && { status rolled_back "done" "$1"; log "Previous version restored."; exit 1; }
  status failed "rollback" "$1; rollback also failed, see journalctl -u restream"
  log "Rollback failed."
  exit 1
}

log "Update to channel $CHANNEL (branch $BRANCH) requested${REQUESTED_BY:+ by $REQUESTED_BY}. Current commit ${FROM:0:7}."
status running "fetch"
if ! git -C "$APP_DIR" fetch --prune origin "$BRANCH"; then
  status failed "fetch" "Could not reach the git repository"; log "fetch failed"; exit 1
fi
TO=$(git -C "$APP_DIR" rev-parse "origin/$BRANCH")
if [[ "$TO" == "$FROM" && "$FROM_BRANCH" == "$BRANCH" ]]; then
  log "Already on the latest commit."
  # Still check the media server, so an update also repairs a missing or stopped MediaMTX.
  if [[ -f "$APP_DIR/deploy/lib/media.sh" ]]; then
    status running "media"
    # shellcheck source=lib/media.sh
    . "$APP_DIR/deploy/lib/media.sh"
    ensure_media "$APP_DIR" /etc/restream || { status failed "media" "Media server setup failed, see the updater log"; exit 1; }
  fi
  status success "done" "Already up to date"
  exit 0
fi

log "Checking out ${TO:0:7}"
status running "checkout"
git -C "$APP_DIR" checkout -f -B "$BRANCH" "origin/$BRANCH" || rollback "checkout failed"

status running "media"
log "media server"
# shellcheck source=lib/media.sh
. "$APP_DIR/deploy/lib/media.sh" && ensure_media "$APP_DIR" /etc/restream || rollback "media server setup failed"

status running "build"
build || rollback "build failed"

status running "migrate"
log "migrate"
/usr/local/bin/restream-cli migrate || rollback "database migration failed"

status running "restart"
log "restart"
install_units || rollback "installing the service units failed"
systemctl restart restream
healthy || rollback "the new version did not start"

if [[ -f "$APP_DIR/deploy/lib/system.sh" ]]; then
  # shellcheck source=lib/system.sh
  . "$APP_DIR/deploy/lib/system.sh"
  ensure_ops "$APP_DIR" /etc/restream/restream.env || log "ops helper setup failed (the console's system tools stay unavailable)"
  ops_refresh "$APP_DIR"
fi

# Login message and the setup wizard command (added in 1.8.0) for installations made before.
[[ -f "$APP_DIR/deploy/welcome.sh" ]] && install -m 0644 "$APP_DIR/deploy/welcome.sh" /etc/profile.d/zz-restream-welcome.sh
if [[ ! -e /usr/local/sbin/restream-setup && -f "$APP_DIR/deploy/install.sh" ]]; then
  printf '#!/bin/sh\n# Run the Restream setup wizard again (domain, HTTPS, channel, ports, firewall). Keeps data and users.\nexec /bin/bash /opt/restream/deploy/install.sh "$@"\n' > /usr/local/sbin/restream-setup
  chmod 0755 /usr/local/sbin/restream-setup
fi

log "Done: now on ${TO:0:7} ($CHANNEL)."
status success "done" ""
