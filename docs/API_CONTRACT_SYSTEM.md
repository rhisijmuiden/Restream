# Contract: system packages, security scan and firewall (v1.10.0)

Shared agreement between the backend (server/, deploy/) and the console (web/). All endpoints are admin-only
(`requireAuth('admin')`), JSON, and use the existing error shape `{ error: "<code>" }` with `HttpError`.
Every state-changing call writes an audit entry (`audit(sql, req, '<action>', details)`).

## How privileged work is done

The app runs as the unprivileged `restream` user and never runs privileged commands. Like the updater, it
drops a request file that a root-owned helper picks up:

- Request: the app writes `$OPS_REQUEST_DIR/request.json` (default `/var/lib/restream/ops-request/request.json`)
  atomically (write `.request.tmp`, rename). Shape: `{ "id": "<uuid>", "action": "<action>", "requestedBy": "<email>", "requestedAt": "<iso>", "params": { ... } }`.
- `restream-ops.path` (systemd `PathExists=`) starts `restream-ops.service`, which runs
  `/usr/bin/node /run/restream-ops.mjs` (a copy of `deploy/ops/restream-ops.mjs`, so a code update cannot
  change it mid-run). The helper validates **everything** itself (it never trusts the app) and deletes the request.
- Status and data: the helper writes into `$OPS_STATUS_DIR` (default `/var/lib/restream-ops`, `0750 root:restream`,
  files `0640 root:restream`), the app only reads:
  - `status.json`: `{ "id", "action", "state": "running"|"success"|"failed", "step", "startedAt", "finishedAt", "message" }`
  - `ops.log`: log of the last action (last 200 lines are served)
  - `os.json`: result of the last `os-check` (see `GET /api/system/os`)
  - `cves.json`: result of the last `security-scan`
  - `firewall.json`: firewall runtime state (see `GET /api/firewall/status`)
- Env: `OPS_ENABLED` (default false; the installer sets `true`), `OPS_REQUEST_DIR`, `OPS_STATUS_DIR`.

Helper actions: `os-check`, `os-upgrade`, `reboot`, `auto-updates`, `security-scan`, `firewall-apply`,
`firewall-confirm`, `firewall-disable`.

## System packages ("Updates › System")

### GET /api/system/os
```json
{
  "opsEnabled": true,
  "os": { "name": "Debian GNU/Linux 13 (trixie)", "kernel": "6.12.48-1-amd64", "virtualization": "lxc", "arch": "amd64" },
  "checkedAt": "2026-12-26T10:00:00Z",            // null when never checked
  "packages": [
    { "name": "openssl", "current": "3.5.1-1", "candidate": "3.5.1-1+deb13u1", "security": true, "origin": "Debian-Security" }
  ],
  "securityCount": 3,
  "rebootRequired": true,
  "rebootPackages": ["linux-image-amd64"],
  "autoUpdates": { "enabled": true, "securityOnly": true, "rebootTime": null },   // rebootTime "HH:MM" or null = never reboot by itself
  "components": [                                     // what the console shows under "Components"
    { "id": "restream",  "version": "1.10.0", "latest": "1.10.0" },
    { "id": "node",      "version": "26.15.1", "latest": null },
    { "id": "mediamtx",  "version": "v1.23.0", "latest": "v1.23.0" },   // latest = version pinned by this Restream build
    { "id": "ffmpeg",    "version": "7.1.2",   "latest": null },
    { "id": "postgres",  "version": "17.7",    "latest": null },
    { "id": "nginx",     "version": "1.26.3",  "latest": null }
  ],
  "status": { "...": "status.json, see above, or { state: 'idle' }" },
  "log": "last 200 lines of ops.log"
}
```
`virtualization`: `lxc`, `kvm`, `none` (bare metal), … (output of `systemd-detect-virt`). In an LXC container the
kernel belongs to the Proxmox host: the console says so and offers no kernel/reboot-for-kernel hint.

### POST /api/system/os/check → `{ "ok": true }`
Runs `apt-get update` and refreshes `os.json`. 409 `ops_unavailable` when `OPS_ENABLED` is false,
409 `ops_busy` while another helper action is queued or running.

### POST /api/system/os/upgrade → `{ "ok": true }`
Body: `{ "securityOnly": false }`. Runs a non-interactive `apt-get full-upgrade` (keeps changed config files),
then `os-check`. Restream and the media server keep running; services whose libraries changed are restarted
(`needrestart -r a` when installed). Same 409s.

### POST /api/system/os/reboot → `{ "ok": true }`
Body: `{ "confirm": "reboot" }` (400 otherwise). Reboots the container/VM after 5 seconds.

### PUT /api/system/os/auto-updates → `{ "ok": true }`
Body: `{ "enabled": true, "securityOnly": true, "rebootTime": "04:00" | null }`. Configures unattended-upgrades.

## Security scan ("Updates › Security")

### POST /api/system/security/scan → `{ "ok": true }`
Runs `debsecan` for OS packages and stores the result. 409s as above.

### GET /api/system/security
```json
{
  "scannedAt": "2026-12-26T10:00:00Z",              // null when never scanned
  "os": {
    "total": 41, "fixable": 3,
    "items": [ { "cve": "CVE-2026-1234", "package": "openssl", "fixed": true, "severity": "high", "remote": true } ]
  },
  "app": { "node": "26.15.1", "dependencies": "audited at build time", "advisories": [] }
}
```
`severity`: `low` | `medium` | `high` | `unknown` (debsecan's urgency). `fixed: true` = an update is available,
so "Update system packages" fixes it. The list is sorted fixable first, then by severity.

## Firewall ("Administration › Firewall")

nftables, in its own table `inet restream`, loaded at boot by `restream-firewall.service`. When the Restream
firewall is turned on, an active ufw or firewalld is turned off (and turned on again on rollback/disable).
The app also checks trusted sources itself for RTMP/SRT publishing (in `/api/internal/mediamtx/auth`), so the
trusted-servers list works even where nftables is not available.

### Config (stored in the database, `settings` key `firewall`)
```json
{
  "enabled": false,
  "ssh":    { "sources": [], "bruteForceProtection": true },     // sources: [] = from anywhere
  "web":    { "sources": [] },                                   // 80 + 443
  "ingest": { "rtmp": "any" | "trusted", "srt": "any" | "trusted" },
  "webrtc": { "open": true },                                    // viewers of the hotlink/embed (WebRTC media port)
  "icmp": true,
  "trusted": [ { "id": "uuid", "name": "Studio encoder", "cidr": "203.0.113.10/32", "note": "" } ],
  "blocked": [ { "id": "uuid", "cidr": "198.51.100.0/24", "note": "" } ],
  "rules":   [ { "id": "uuid", "name": "Monitoring", "action": "allow" | "deny", "protocol": "tcp" | "udp" | "both",
                 "ports": "9100" | "9100-9110", "sources": ["10.0.0.0/8"], "enabled": true } ]
}
```
Validation: `cidr`/`sources` entries are IPv4 or IPv6 addresses or CIDR prefixes (a bare address becomes /32 or
/128); max 256 entries per list; ports 1-65535, a range `a-b` with a ≤ b; names ≤ 64 chars; notes ≤ 200 chars.
Ports used by the system itself (SSH, 80, 443, RTMP/SRT/WebRTC ports) cannot be the target of a `deny` rule:
400 `port_reserved`. Unknown fields are rejected.

### GET /api/firewall
`{ "config": <config>, "ports": { "ssh": [22], "http": 80, "https": 443, "rtmp": 1935, "srt": 8890, "webrtc": 8189 }, "clientIp": "198.51.100.7" }`
`clientIp` is the admin's own address as the server sees it (for the lock-out warning).

### PUT /api/firewall
Body: full config without `enabled`. Saves only; nothing changes on the machine until `apply`. Returns `{ "config": <config> }`.
400 `invalid_config` with `{ error, issues: [{ path, message }] }` on validation errors.

### POST /api/firewall/apply
Body: `{ "enabled": true, "force": false }`.
- If `enabled` and `web.sources` is not empty and `clientIp` is not in it: 409 `would_lock_out` unless `force`.
- Writes the request; the helper checks the ruleset (`nft -c`), loads it and starts a **rollback timer of 60 s**.
- Returns `{ "ok": true, "confirmBefore": "<iso>" }`.
The console then calls `confirm` as soon as it can reach the server again (that request passing through the new
rules is the proof the admin is not locked out). Without a confirm, the helper restores the previous ruleset
(and ufw/firewalld state) by itself.

### POST /api/firewall/confirm → `{ "ok": true }`
Keeps the applied ruleset (makes it persistent for boot). 409 `nothing_to_confirm` when no apply is pending.

### GET /api/firewall/status
```json
{
  "opsEnabled": true,
  "supported": true,                     // false when nft is missing or not allowed (e.g. a restricted container)
  "active": true,                        // the Restream table is loaded
  "pending": { "confirmBefore": "<iso>" } | null,
  "appliedAt": "<iso>" | null,
  "appliedHash": "sha256 of the config that is loaded",
  "configHash": "sha256 of the saved config",   // differs from appliedHash => "unapplied changes"
  "otherFirewall": "ufw" | "firewalld" | null,  // active firewall that would be turned off
  "counters": { "dropped": 1234 },              // packets dropped by the Restream table, null when unknown
  "message": ""
}
```

### Ingest refused by trusted sources
When `ingest.rtmp` or `ingest.srt` is `trusted` and the publisher's IP is not in `trusted`, the auth hook refuses
(401) and logs `ingest refused: source not trusted` with the IP. The Health page/monitor is not changed.

## Console

- Updates page (`/admin/updates`) gets tabs: **Restream** (existing content), **System** (packages, auto updates,
  reboot), **Security** (CVE list), **Components** (versions). An "Update everything" button runs the system
  upgrade and then the Restream update.
- New page **Firewall** at `/admin/firewall`, in the left menu under Administration, after Backups.
- All text through i18n keys in `web/src/i18n/en.json` and `nl.json` (namespaces `system.*`, `security.*`, `firewall.*`).
