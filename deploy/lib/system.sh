# shellcheck shell=bash
# System pieces shared by install.sh and update.sh (both run as root): Node.js from NodeSource and the ops helper.

NODE_MAJOR=${NODE_MAJOR:-26}
OPS_REQUEST_DIR="/var/lib/restream/ops-request"
OPS_STATUS_DIR="/var/lib/restream-ops"
# Packages the ops helper uses (firewall, security scan, automatic updates, service restarts after upgrades).
OPS_PACKAGES=(nftables debsecan unattended-upgrades needrestart)

system_log() { if declare -F log >/dev/null; then log "$@"; else echo "$@"; fi; }

# ensure_node: installs or upgrades Node.js to NODE_MAJOR from NodeSource (also moves an older repo to this major).
ensure_node() {
  local have="" list=/etc/apt/sources.list.d/nodesource.list
  local line="deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main"
  command -v node >/dev/null && have=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
  if [[ "$have" == "$NODE_MAJOR" ]] && grep -qF "node_${NODE_MAJOR}.x" "$list" 2>/dev/null; then return 0; fi
  if [[ -n "$have" && "$have" -gt "$NODE_MAJOR" ]]; then return 0; fi
  system_log "Node.js ${have:-none} -> ${NODE_MAJOR} (NodeSource)"
  install -d -m 0755 /etc/apt/keyrings
  if [[ ! -s /etc/apt/keyrings/nodesource.gpg ]]; then
    curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg || return 1
  fi
  printf '%s\n' "$line" > "$list"
  apt-get update -qq -o Dir::Etc::sourcelist="$list" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0 || apt-get update -qq || return 1
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nodejs >/dev/null || return 1
}

# env_put <file> <key> <value>: replaces or appends a line in restream.env.
env_put() {
  if grep -q "^$2=" "$1"; then sed -i "s#^$2=.*#$2=$3#" "$1"; else printf '%s=%s\n' "$2" "$3" >> "$1"; fi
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
  install -d -m 0750 -o restream -g restream "$OPS_REQUEST_DIR"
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
}

# ops_refresh: writes the helper's os.json and firewall.json once, so the console has data before the first check.
ops_refresh() {
  local app_dir=$1
  ENV_FILE=/etc/restream/restream.env OPS_STATUS_DIR="$OPS_STATUS_DIR" timeout 300 /usr/bin/node "$app_dir/deploy/ops/restream-ops.mjs" --refresh >/dev/null 2>&1 || true
}
