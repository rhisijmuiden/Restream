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
  `/usr/bin/node /run/restream-ops/restream-ops.mjs` (a copy of `deploy/ops/restream-ops.mjs` and its modules in
  `deploy/ops/lib/`, so a code update cannot change it mid-run). The helper validates **everything** itself (it never
  trusts the app): at most 64 KB, read with `O_NOFOLLOW`, known actions and fields only. It deletes the request.
- One action at a time (lock file `/run/restream-ops.lock`). While a firewall change waits for its confirmation,
  the app refuses all other helper actions with 409 `ops_busy`.
- Status and data: the helper writes into `$OPS_STATUS_DIR` (default `/var/lib/restream-ops`, `0750 root:restream`,
  files `0640 root:restream`), the app only reads:
  - `status.json`: `{ "id", "action", "state": "running"|"success"|"failed", "step", "startedAt", "finishedAt", "message" }`
  - `ops.log`: log of the last action (last 200 lines are served)
  - `os.json`: result of the last `os-check` (see `GET /api/system/os`)
  - `cves.json`: result of the last `security-scan`
  - `firewall.json`: firewall runtime state (see `GET /api/firewall/status`), plus `ports` (SSH ports from
    `sshd -T`, which only root can read, and the media ports) and `updatedAt`. Rewritten after every helper action.
- Env: `OPS_ENABLED` (default false; the installer sets `true`), `OPS_REQUEST_DIR`, `OPS_STATUS_DIR`.

Helper actions: `os-check`, `os-upgrade`, `reboot`, `auto-updates`, `security-scan`, `firewall-apply`,
`firewall-confirm`, `firewall-disable`, `upgrade-all`.

Every POST/PUT that writes a helper request answers `{ "ok": true, "id": "<request id>" }`; `status.json` carries
that `id`, so the console can tell when *its* request finished. 409 `ops_unavailable` when `OPS_ENABLED` is false,
409 `ops_busy` while another helper action is queued or running.

`restream-ops.mjs --refresh` (run by install.sh and update.sh) rewrites `os.json` and `firewall.json` without
`apt-get update`, so the console has data before the first check.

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
In a container `rebootRequired` is only true when `/run/reboot-required.pkgs` lists non-kernel packages
(`linux-image-*`, `linux-headers-*`, `linux-modules-*` are left out of `rebootPackages`). In a VM or on bare metal a
newer installed kernel (needrestart) also sets it.

Before the first check `os` falls back to what Node sees (`virtualization: null`), `checkedAt` is null and the lists
are empty. `components[].version` is null when a tool is missing; `latest` is only known for `mediamtx` (the version
this build pins in `deploy/lib/media.sh`), `restream.latest` is null (the Restream tab has the update check).
`status.startedAt` of a queued request is its `requestedAt`.

### POST /api/system/os/check → `{ "ok": true, "id" }`
Runs `apt-get update` and refreshes `os.json`. 409 `ops_unavailable` when `OPS_ENABLED` is false,
409 `ops_busy` while another helper action is queued or running.

### POST /api/system/os/upgrade → `{ "ok": true, "id" }`
Body: `{ "securityOnly": false }`. Runs a non-interactive `apt-get full-upgrade` (keeps changed config files),
then `os-check`. Restream and the media server keep running; services whose libraries changed are restarted
(`needrestart -r a` when installed). Same 409s. Unknown body fields: 400 `validation`.
`securityOnly: true` upgrades exactly the packages whose candidate comes from a security origin
(`apt-get install --only-upgrade <those packages>`; apt has no security-only mode).

### POST /api/system/upgrade-all → `{ "ok": true, "id" }`
Body: `{ "channel": "production" | "test" }`. "Update everything": helper action `upgrade-all` runs `os-upgrade`
(everything) and then starts the Restream update by writing the updater's request file
(`/var/lib/restream/update-request/request.json`, same format as `server/src/lib/updates.ts`, owned by `restream`).
The app update then shows up in `GET /api/system/update/status` as usual. 409 `updater_unavailable`,
409 `update_in_progress` (updater queued or running), 409 `ops_unavailable` / `ops_busy`. Audit: `system.upgrade_all`.

### POST /api/system/os/reboot → `{ "ok": true, "id" }`
Body: `{ "confirm": "reboot" }` (400 `confirm_required` otherwise). Reboots the container/VM after 5 seconds.

### PUT /api/system/os/auto-updates → `{ "ok": true, "id" }`
Body: `{ "enabled": true, "securityOnly": true, "rebootTime": "04:00" | null }`. Configures unattended-upgrades
through the drop-in `/etc/apt/apt.conf.d/52restream-unattended` (sorts after Debian's own files, clears and sets the
origins list). The new values show up in `os.json` `autoUpdates` once the helper ran.

## Security scan ("Updates › Security")

### POST /api/system/security/scan → `{ "ok": true, "id" }`
Runs `debsecan --suite <VERSION_CODENAME>` (default "summary" output, one line per CVE and binary package, e.g.
`CVE-2025-1234 libssl3t64 (fixed, remotely exploitable, high urgency)`) and stores the result. Installs debsecan
when missing. 409s as above.

### GET /api/system/security
```json
{
  "scannedAt": "2026-12-26T10:00:00Z",              // null when never scanned
  "os": {
    "total": 41, "fixable": 3,
    "items": [ { "cve": "CVE-2026-1234", "package": "openssl", "fixed": true, "severity": "high", "remote": true } ]
  },
  "app": { "node": "26.15.1", "dependencies": "audited_at_build", "advisories": [] },
  "status": { "...": "status.json, as in GET /api/system/os" }
}
```
`app.dependencies` is a code (`audited_at_build`) for the console to translate. `os.total`/`os.fixable` count distinct
CVE ids; `items` has one entry per CVE and package. `unimportant` urgency maps to `low`.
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
  "web":    { "sources": [] },                                   // 443; 80 always stays open (Let's Encrypt HTTP-01, redirect)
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
/128; stored normalised and lower case); max 256 entries per list; `id`s are UUIDs (the server adds one to entries
sent without `id`); rule `enabled` defaults to true; ports 1-65535, a range `a-b` with a ≤ b; names ≤ 64 chars; notes ≤ 200 chars.
Ports used by the system itself (SSH, 80, 443, RTMP/SRT/WebRTC ports) cannot be the target of a `deny` rule:
400 `port_reserved`. Unknown fields are rejected.

### GET /api/firewall
`{ "config": <config>, "ports": { "ssh": [22], "http": 80, "https": 443, "rtmp": 1935, "srt": 8890, "webrtc": 8189 }, "clientIp": "198.51.100.7" }`
`clientIp` is the admin's own address as the server sees it (for the lock-out warning, and for a hint when it is not
in `ssh.sources`: the console cannot know the SSH client's address).

### PUT /api/firewall
Body: full config without `enabled` (`enabled` may be sent and is ignored). Saves only; nothing changes on the
machine until `apply`. Returns `{ "config": <config> }`.
400 `invalid_config` with `{ error, issues: [{ path, message }] }` on validation errors; `path` is dotted, e.g.
`trusted.0.cidr`. 400 `port_reserved` with `detail: "<port>"` (the system port the deny rule would cover).
400 `trusted_empty` when `ingest.rtmp` or `ingest.srt` is `trusted` while `trusted` is empty: the auth hook applies
trusted-only ingest as soon as it is saved (also with the firewall off), so that would refuse every encoder.
`ports.ssh` comes from the helper (`firewall.json`); it is `[22]` until the helper ran once.

### POST /api/firewall/apply
Body: `{ "enabled": true, "force": false }`.
- If `enabled` and `web.sources` is not empty and `clientIp` is not in it: 409 `would_lock_out` unless `force`.
- Writes the request; the helper checks the ruleset (`nft -c`), loads it and starts a **rollback timer of 60 s**
  (transient systemd timer `restream-firewall-rollback`).
- Returns `{ "ok": true, "id", "confirmBefore": "<iso>" | null }`. `confirmBefore` is an estimate (now + 60 s); the
  exact deadline is in `GET /api/firewall/status` `pending.confirmBefore` once the rules are loaded.
- `enabled: false` turns the firewall off (helper action `firewall-disable`): no rollback timer, `confirmBefore: null`.
- 409 `firewall_unsupported` when `enabled` and the helper reported `supported: false`.
- The config is saved with the new `enabled` before the request is written.
The console then calls `confirm` as soon as it can reach the server again (that request passing through the new
rules is the proof the admin is not locked out). Without a confirm, the helper restores the previous ruleset
(and ufw/firewalld state) by itself.

### POST /api/firewall/confirm → `{ "ok": true, "id" }`
Keeps the applied ruleset (makes it persistent for boot: `/etc/restream-firewall/ruleset.nft`, loaded by
`restream-firewall.service`). 409 `not_loaded_yet` while the apply is still queued or running (the console retries),
409 `nothing_to_confirm` when no apply is pending (or its deadline passed).

### GET /api/firewall/status
```json
{
  "opsEnabled": true,
  "supported": true,                     // false when nft is missing or not allowed (e.g. a restricted container); null = helper never ran
  "active": true,                        // the Restream table is loaded
  "pending": { "confirmBefore": "<iso>", "loadedAt": "<iso>" | null } | null,  // loadedAt null = not loaded yet
  "appliedAt": "<iso>" | null,
  "appliedHash": "sha256 of the config that is loaded",   // null when not active
  "configHash": "sha256 of the saved config",   // differs from appliedHash => "unapplied changes"
  "otherFirewall": "ufw" | "firewalld" | null,  // active firewall that would be turned off
  "counters": { "dropped": 1234 },              // packets dropped by the Restream table, null when unknown
  "message": ""
}
```

Hashes are sha256 over the canonical JSON (keys sorted at every level) of the config **without `enabled`**, so
compare them only while `active`. Rollback restores the last confirmed ruleset (or no Restream table) and turns a
ufw/firewalld that the apply turned off on again. Until the confirmation that ufw/firewalld is only stopped
(`systemctl stop ufw|firewalld`: its rules are gone, the unit stays enabled), so a reboot or crash within the waiting
time brings it back together with the last confirmed Restream rules (the pending state lives in `/run`). The
confirmation disables it for good (`ufw --force disable`, `systemctl disable --now firewalld`); the shell path
(`--stdin`, no timer) does that right away. `otherFirewall` counts ufw only while `ufw.service` is active.

### Ruleset (deploy/ops/lib/firewall.mjs)
Order in `chain input` (policy drop): loopback → blocked (drop, before established, so open connections are cut too)
→ SSH and 443 from sources outside `ssh.sources` / `web.sources` (drop, only when the list is not empty; a family
without entries is closed on that port) → established/related → invalid drop → ICMPv6 neighbour discovery and packet-too-big plus DHCPv6 replies (always,
IPv6 breaks without them) → ICMP/ICMPv6 echo and errors (when `icmp`, rate limited) → custom deny rules → SSH
brute-force limit (more than 10 new connections a minute per address) → SSH → 80 (everyone) → 443 → RTMP/SRT (any or trusted)
→ WebRTC (udp+tcp) → custom allow rules → `counter name "dropped" drop`. IPv4 and IPv6 use separate named interval
sets. `restream-cli firewall-enable` / `firewall-disable` (as root) apply without rollback timer: the wrapper runs the app
as `restream` (`cli.js firewall-enable` saves the setting and prints the request as one line of JSON) and pipes that
into `node deploy/ops/restream-ops.mjs --stdin`, which only root can start and which accepts only `firewall-apply`
and `firewall-disable` (anything else exits 2). A request file never skips the timer
(`params.noRollback` is refused as an unknown field), whoever owns it.

### Ingest refused by trusted sources
When `ingest.rtmp` or `ingest.srt` is `trusted` and the publisher's IP is not in `trusted`, the auth hook refuses
(401) and logs `ingest refused: source not trusted` with the IP. The Health page/monitor is not changed.
The hook also allows MediaMTX's own `api` and `metrics` actions from loopback (MediaMTX 1.23 deprecates
`authHTTPExclude`; the config keeps it for now).

## Console

- Updates page (`/admin/updates`) gets tabs: **Restream** (existing content), **System** (packages, auto updates,
  reboot), **Security** (CVE list), **Components** (versions). An "Update everything" button runs the system
  upgrade and then the Restream update.
- New page **Firewall** at `/admin/firewall`, in the left menu under Administration, after Backups.
- All text through i18n keys in `web/src/i18n/en.json` and `nl.json` (namespaces `system.*`, `security.*`, `firewall.*`).
