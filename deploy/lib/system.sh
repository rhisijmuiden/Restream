# shellcheck shell=bash
# System pieces shared by install.sh and update.sh (both run as root): Node.js from NodeSource and the ops helper.

NODE_MAJOR=${NODE_MAJOR:-26}
OPS_REQUEST_DIR="/var/lib/restream/ops-request"
OPS_STATUS_DIR="/var/lib/restream-ops"
# Packages the ops helper uses (firewall, security scan, automatic updates, service restarts after upgrades).
OPS_PACKAGES=(nftables debsecan unattended-upgrades needrestart)

system_log() { if declare -F log >/dev/null; then log "$@"; else echo "$@"; fi; }

# Primary key fingerprint of NodeSource's apt signing key (https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key).
# A key with another fingerprint, or more than one key, is refused.
NODESOURCE_KEY_FPR=${NODESOURCE_KEY_FPR:-6F71F525282841EEDAF851B42F59B5F99B1BE0B4}
NODESOURCE_KEYRING=/etc/apt/keyrings/nodesource.gpg

# key_fingerprint <file>: the primary fingerprint of the only key in an armored or binary key file (empty when the
# file holds no key or more than one). Uses a throwaway GnuPG home, so nothing is imported anywhere.
key_fingerprint() {
  local home out
  home=$(mktemp -d)
  out=$(gpg --homedir "$home" --batch --quiet --with-colons --show-keys "$1" 2>/dev/null \
    | awk -F: '$1 == "pub" { n++; want = 1; next } $1 == "fpr" && want { fpr = $10; want = 0 } END { if (n == 1) print fpr }')
  rm -rf "$home"
  printf '%s' "$out"
}

# ensure_nodesource_key: the NodeSource keyring, checked against NODESOURCE_KEY_FPR (also an existing one).
ensure_nodesource_key() {
  local tmp fpr
  if [[ -s "$NODESOURCE_KEYRING" && "$(key_fingerprint "$NODESOURCE_KEYRING")" == "$NODESOURCE_KEY_FPR" ]]; then return 0; fi
  tmp=$(mktemp -d)
  if ! curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key -o "$tmp/key.asc"; then
    rm -rf "$tmp"; system_log "Could not download the NodeSource signing key"; return 1
  fi
  fpr=$(key_fingerprint "$tmp/key.asc")
  if [[ "$fpr" != "$NODESOURCE_KEY_FPR" ]]; then
    rm -rf "$tmp"
    system_log "NodeSource signing key refused: fingerprint ${fpr:-unreadable} is not the pinned ${NODESOURCE_KEY_FPR}"
    return 1
  fi
  gpg --dearmor --yes -o "$tmp/nodesource.gpg" "$tmp/key.asc" && install -m 0644 "$tmp/nodesource.gpg" "$NODESOURCE_KEYRING"
  local rc=$?
  rm -rf "$tmp"
  return $rc
}

# ensure_node: installs or upgrades Node.js to NODE_MAJOR from NodeSource (also moves an older repo to this major).
ensure_node() {
  local have="" list=/etc/apt/sources.list.d/nodesource.list
  local line="deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main"
  command -v node >/dev/null && have=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
  if [[ "$have" == "$NODE_MAJOR" ]] && grep -qF "node_${NODE_MAJOR}.x" "$list" 2>/dev/null; then return 0; fi
  if [[ -n "$have" && "$have" -gt "$NODE_MAJOR" ]]; then return 0; fi
  system_log "Node.js ${have:-none} -> ${NODE_MAJOR} (NodeSource)"
  install -d -m 0755 /etc/apt/keyrings
  ensure_nodesource_key || return 1
  printf '%s\n' "$line" > "$list"
  apt-get update -qq -o Dir::Etc::sourcelist="$list" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 || apt-get update -qq || return 1
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null || return 1
}

# env_put <file> <key> <value>: replaces or appends a line in restream.env.
env_put() {
  if grep -q "^$2=" "$1"; then sed -i "s#^$2=.*#$2=$3#" "$1"; else printf '%s=%s\n' "$2" "$3" >> "$1"; fi
}

# restream_dir <dir>: a directory of the restream user inside /var/lib/restream, which restream owns, so it may have
# put a link there. Made by restream itself: root's `install -d -o -m` follows a link and would hand its target
# (/etc/systemd/system, /opt/restream/deploy/ops, ...) to restream.
restream_dir() {
  if [[ -L "$1" ]]; then rm -f "$1"; fi
  runuser -u restream -- install -d -m 0750 "$1"
}

# ensure_ops <app_dir> [env_file]: packages, directories, env settings and units of the ops helper.
# Without an env file (image build) only packages, units and directories are set up.
ensure_ops() {
  local app_dir=$1 env=${2:-/etc/restream/restream.env} p missing=()
  for p in "${OPS_PACKAGES[@]}"; do dpkg -s "$p" >/dev/null 2>&1 || missing+=("$p"); done
  if (( ${#missing[@]} )); then
    system_log "Installing ${missing[*]}"
    # debsecan would otherwise mail a daily report to root; the console shows the scan instead.
    echo 'debsecan debsecan/report boolean false' | debconf-set-selections 2>/dev/null || true
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}" >/dev/null || return 1
  fi
  restream_dir "$OPS_REQUEST_DIR"
  install -d -m 0750 -o root -g restream "$OPS_STATUS_DIR"
  install -d -m 0700 /etc/restream-firewall
  install -d -m 0755 /etc/needrestart/conf.d
  install -m 0644 "$app_dir/deploy/ops/needrestart.conf" /etc/needrestart/conf.d/restream.conf
  install -m 0644 "$app_dir/deploy/systemd/restream-ops.path" "$app_dir/deploy/systemd/restream-ops.service" \
    "$app_dir/deploy/systemd/restream-firewall.service" /etc/systemd/system/
  if [[ -f "$env" ]]; then
    env_put "$env" OPS_ENABLED true
    env_put "$env" OPS_REQUEST_DIR "$OPS_REQUEST_DIR"
    env_put "$env" OPS_STATUS_DIR "$OPS_STATUS_DIR"
  fi
  systemctl daemon-reload 2>/dev/null || true
  systemctl enable restream-ops.path >/dev/null 2>&1 || true
  # Outside an image build (where systemctl start is ignored) the watcher runs from now on.
  systemctl start restream-ops.path >/dev/null 2>&1 || true
  install_cli || true
  ensure_tuning "$app_dir" || true
}

# ops_refresh: writes the helper's os.json and firewall.json once, so the console has data before the first check.
ops_refresh() {
  local app_dir=$1
  ENV_FILE=/etc/restream/restream.env OPS_STATUS_DIR="$OPS_STATUS_DIR" timeout 300 /usr/bin/node "$app_dir/deploy/ops/restream-ops.mjs" --refresh >/dev/null 2>&1 || true
}

# --- Shell wrapper ---------------------------------------------------------------------------------------------

# install_cli: /usr/local/bin/restream-cli. Everything runs as the restream user; for firewall-enable/-disable the
# app saves the setting and prints the helper request, which root hands to the ops helper on stdin (applied at once,
# without the console's rollback timer; see deploy/ops/restream-ops.mjs --stdin).
install_cli() {
  local tmp
  tmp=$(mktemp)
  cat > "$tmp" <<'CLI'
#!/bin/sh
# Restream maintenance: create-admin, reset-password, reset-2fa, migrate, backup, backups, restore,
# firewall-enable, firewall-disable
set -a; . /etc/restream/restream.env; set +a
case "$1" in
  firewall-enable|firewall-disable)
    [ "$(id -u)" -eq 0 ] || { echo "error: run restream-cli $1 as root" >&2; exit 1; }
    req=$(runuser -u restream -- /usr/bin/node /opt/restream/server/dist/cli.js "$1") || exit 1
    printf '%s\n' "$req" | /usr/bin/node /opt/restream/deploy/ops/restream-ops.mjs --stdin
    exit $?
    ;;
esac
exec runuser -u restream -- /usr/bin/node /opt/restream/server/dist/cli.js "$@"
CLI
  if ! cmp -s "$tmp" /usr/local/bin/restream-cli; then install -m 0755 "$tmp" /usr/local/bin/restream-cli; fi
  rm -f "$tmp"
}

# --- Machine tuning (idempotent; never fails the install: containers refuse many of these) ----------------------

TUNING_MARK="# Managed by Restream (deploy/lib/system.sh)."

# put_if_changed <file> <mode> <content>: writes the file when its content differs; returns 0 when it changed.
put_if_changed() {
  local file=$1 mode=$2 tmp
  tmp=$(mktemp)
  printf '%s\n' "$3" > "$tmp"
  if cmp -s "$tmp" "$file"; then rm -f "$tmp"; return 1; fi
  install -D -m "$mode" "$tmp" "$file"
  rm -f "$tmp"
}

# ensure_sysctl: network buffers for SRT/WebRTC (UDP), BBR with fq when the kernel has it, and the usual hardening.
# In an unprivileged LXC container the host owns most net.core values: those are skipped without an error.
ensure_sysctl() {
  local cc="" conf=/etc/sysctl.d/90-restream.conf live=0
  # Only on a running system: an image build runs in a chroot with the build host's /proc, which must stay as it is
  # (the first start of the container writes the file again for its own kernel).
  [[ -d /run/systemd/system ]] && live=1
  if (( live )) && ! grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
    modprobe -q tcp_bbr 2>/dev/null || true
  fi
  if grep -qw bbr /proc/sys/net/ipv4/tcp_available_congestion_control 2>/dev/null; then
    cc=$'\n# BBR keeps outgoing RTMP steady on lossy uplinks (needs the fq qdisc for pacing).\nnet.core.default_qdisc = fq\nnet.ipv4.tcp_congestion_control = bbr'
  fi
  put_if_changed "$conf" 0644 "$TUNING_MARK
# SRT ingest and WebRTC media are UDP: larger socket buffers avoid drops at high bitrates.
net.core.rmem_max = 16777216
net.core.wmem_max = 16777216
net.core.rmem_default = 1048576
net.core.netdev_max_backlog = 5000
net.core.somaxconn = 4096
net.ipv4.tcp_fastopen = 3
net.ipv4.tcp_syncookies = 1
# Loose reverse path filtering (strict mode breaks hosts with more than one route back).
net.ipv4.conf.all.rp_filter = 2
net.ipv4.conf.default.rp_filter = 2
# No ICMP redirects and no source routing: a server is not a router.
net.ipv4.conf.all.accept_redirects = 0
net.ipv4.conf.default.accept_redirects = 0
net.ipv4.conf.all.secure_redirects = 0
net.ipv4.conf.default.secure_redirects = 0
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.accept_source_route = 0
net.ipv4.conf.default.accept_source_route = 0
net.ipv6.conf.all.accept_redirects = 0
net.ipv6.conf.default.accept_redirects = 0
net.ipv6.conf.all.accept_source_route = 0
net.ipv6.conf.default.accept_source_route = 0
net.ipv4.icmp_echo_ignore_broadcasts = 1${cc}" || return 0
  # -e skips unknown keys; read-only keys (containers) print an error that is not ours to fix.
  (( live )) || return 0
  sysctl -e -q -p "$conf" >/dev/null 2>&1 || true
}

# ensure_journald: caps the journal (FFmpeg and MediaMTX log a lot over weeks of streaming).
ensure_journald() {
  put_if_changed /etc/systemd/journald.conf.d/90-restream.conf 0644 "$TUNING_MARK
[Journal]
SystemMaxUse=500M" || return 0
  systemctl try-restart systemd-journald >/dev/null 2>&1 || true
}

# pg_tuning <mem_mb>: conf.d drop-in for PostgreSQL sized for the machine. The database is small; most memory is
# for FFmpeg, so shared_buffers is a quarter of RAM with a ceiling of 1 GB.
pg_tuning() {
  local mem=$1 sb ecs
  sb=$(( mem / 4 )); (( sb > 1024 )) && sb=1024; (( sb < 128 )) && sb=128
  ecs=$(( mem / 2 )); (( ecs < 256 )) && ecs=256
  printf '%s\n%s\nshared_buffers = %dMB\neffective_cache_size = %dMB\nwork_mem = 8MB\nmaintenance_work_mem = 64MB\n' \
    "$TUNING_MARK" "# Sized for ${mem} MB RAM; rewritten when that changes. Remove the first line to keep your own values." "$sb" "$ecs"
}

# ensure_postgres_tuning: writes the drop-in only when it is missing or ours. Reloads; restarts PostgreSQL only
# while Restream is not running (a fresh install), so an update or a re-run setup causes no extra downtime: a new
# shared_buffers then waits for the next restart.
ensure_postgres_tuning() {
  local dir mem file content
  dir=$(find /etc/postgresql -mindepth 2 -maxdepth 2 -type d -name main 2>/dev/null | sort -V | tail -1)
  [[ -n "$dir" ]] || return 0
  mem=$(awk '/^MemTotal:/ {printf "%d", $2/1024}' /proc/meminfo)
  [[ "$mem" =~ ^[0-9]+$ ]] && (( mem > 0 )) || return 0
  file="$dir/conf.d/90-restream.conf"
  if [[ -e "$file" ]] && ! head -1 "$file" | grep -qF "$TUNING_MARK"; then return 0; fi
  content=$(pg_tuning "$mem")
  install -d -m 0755 -o postgres -g postgres "$dir/conf.d" 2>/dev/null || install -d -m 0755 "$dir/conf.d"
  put_if_changed "$file" 0644 "$content" || return 0
  systemctl is-active --quiet postgresql 2>/dev/null || return 0
  if systemctl is-active --quiet restream.service 2>/dev/null; then
    systemctl reload postgresql >/dev/null 2>&1 || true
  else
    systemctl restart postgresql >/dev/null 2>&1 || true
    for _ in $(seq 1 30); do runuser -u postgres -- psql -tAc 'SELECT 1' >/dev/null 2>&1 && break; sleep 1; done
  fi
}

# sandbox_works: whether systemd can start a unit with the namespace-based sandbox options of
# deploy/systemd/restream-sandbox.conf (an unprivileged container without nesting cannot).
sandbox_works() {
  command -v systemd-run >/dev/null && [[ -d /run/systemd/system ]] || return 1
  timeout 30 systemd-run --quiet --wait --collect --pipe -p PrivateDevices=yes -p ProtectClock=yes -p ProtectHostname=yes \
    -p ProtectKernelLogs=yes -p PrivateTmp=yes -p ProtectSystem=strict /bin/true </dev/null >/dev/null 2>&1
}

# ensure_sandbox <app_dir>: installs the extra sandbox drop-in for restream.service and restream-media.service
# where systemd can apply it, and removes it where it cannot (so a service never fails to start because of it).
ensure_sandbox() {
  local app_dir=$1 unit dst changed=0 ok=0
  local src="$app_dir/deploy/systemd/restream-sandbox.conf"
  [[ -f "$src" ]] || return 0
  sandbox_works && ok=1
  [[ -d /run/systemd/system ]] || return 0   # image build: decided at first boot
  for unit in restream restream-media; do
    dst="/etc/systemd/system/${unit}.service.d/sandbox.conf"
    if (( ok )); then
      if ! cmp -s "$src" "$dst"; then install -D -m 0644 "$src" "$dst"; changed=1; fi
    elif [[ -e "$dst" ]]; then
      rm -f "$dst"; changed=1
    fi
  done
  (( changed )) || return 0
  # shellcheck disable=SC2034  # read by ensure_media (deploy/lib/media.sh)
  SANDBOX_CHANGED=1
  systemctl daemon-reload 2>/dev/null || true
  # restream.service picks it up at its next (re)start, which install and update do anyway. ensure_media restarts
  # the media server itself (once, together with its other changes).
  [[ "${MEDIA_RESTART_DEFERRED:-0}" == 1 ]] || systemctl try-restart restream-media.service >/dev/null 2>&1 || true
}

# ensure_tuning <app_dir>: all of the above; each part is best effort.
ensure_tuning() {
  local app_dir=$1
  ensure_sysctl || true
  ensure_journald || true
  ensure_postgres_tuning || true
  ensure_sandbox "$app_dir" || true
  ensure_nginx_site "$app_dir" || true
}

# --- nginx site ----------------------------------------------------------------------------------------------

NGINX_SITE=/etc/nginx/sites-available/restream.conf

# render_site <app_dir> <server_name> <cert> <key> <out>: the site from deploy/nginx/restream.conf.
render_site() {
  sed -e "s#__SERVER_NAME__#$2#g" -e "s#__CERT__#$3#g" -e "s#__KEY__#$4#g" "$1/deploy/nginx/restream.conf" > "$5"
}

# ensure_nginx_site <app_dir>: brings an installed site up to date with this version's template (TLS settings,
# caching, compression), keeping its host name and certificate. Restores the old files when nginx refuses the new.
ensure_nginx_site() {
  local app_dir=$1 name cert key tmp map=/etc/nginx/conf.d/restream-upgrade-map.conf old_map="" old_site=""
  [[ -f "$NGINX_SITE" ]] && grep -q 'Managed by the Restream installer' "$NGINX_SITE" && command -v nginx >/dev/null || return 0
  name=$(sed -n 's/^ *server_name \([^;]*\);.*/\1/p' "$NGINX_SITE" | head -1)
  cert=$(sed -n 's/^ *ssl_certificate  *\([^;]*\);.*/\1/p' "$NGINX_SITE" | head -1)
  key=$(sed -n 's/^ *ssl_certificate_key  *\([^;]*\);.*/\1/p' "$NGINX_SITE" | head -1)
  [[ -n "$name" && -n "$cert" && -n "$key" ]] || return 0
  tmp=$(mktemp)
  render_site "$app_dir" "$name" "$cert" "$key" "$tmp"
  if cmp -s "$tmp" "$NGINX_SITE" && cmp -s "$app_dir/deploy/nginx/restream-upgrade-map.conf" "$map"; then rm -f "$tmp"; return 0; fi
  old_site=$(mktemp); cp -p "$NGINX_SITE" "$old_site"
  [[ -f "$map" ]] && { old_map=$(mktemp); cp -p "$map" "$old_map"; }
  install -m 0644 "$app_dir/deploy/nginx/restream-upgrade-map.conf" "$map"
  install -m 0644 "$tmp" "$NGINX_SITE"
  rm -f "$tmp"
  if nginx -t -q 2>/dev/null; then
    systemctl reload nginx >/dev/null 2>&1 || true
  else
    system_log "nginx refused the new site configuration; keeping the previous one"
    install -m 0644 "$old_site" "$NGINX_SITE"
    if [[ -n "$old_map" ]]; then install -m 0644 "$old_map" "$map"; else rm -f "$map"; fi
  fi
  rm -f "$old_site" "$old_map"
}
