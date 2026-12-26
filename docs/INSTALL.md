# Installing Restream

*Nederlands: [INSTALL.nl.md](INSTALL.nl.md)*

Restream installs in one of three ways. All end the same way: you see **the address, the user name and the password** of the first administrator, and nothing else. At first sign-in you choose your own password and set up two-factor authentication.

| | Debian 13 server | Proxmox LXC container | Appliance ISO |
| --- | --- | --- | --- |
| For | A VPS or a bare metal server | A Proxmox VE 8.4 or 9 host | Any VM (Proxmox, VMware, Hyper-V, VirtualBox) or a physical server |
| How | `install.sh`, a guided setup | CT template via **Download from URL**, or the helper script | Boot the ISO, answer a few questions, done; no internet needed during the install |
| Updates and channel switch | In the console (Info › Updates) | The same: the container is an ordinary Restream installation | The same |

Recommended for one 1080p50 stream to several platforms: 4 vCPU, 8 GB RAM, 80 GB disk, 100 Mbps upload or more.

## 1. Debian 13 server

As root on a fresh Debian 13 (trixie):

```bash
curl -fsSL https://raw.githubusercontent.com/rhisijmuiden/restream/main/deploy/install.sh | bash
```

For the test channel before it is on `main`, fetch the script from the `test` branch: `.../restream/test/deploy/install.sh`.

The wizard asks, in English or Dutch:

1. **Language** of the installer.
2. **Domain name**, for example `restream.example.com`. Point an A record at the server first; with Cloudflare set it to *DNS only* (grey cloud), because its proxy does not pass RTMP, SRT or WebRTC. Leave it empty to use the IP address.
3. **HTTPS**: Let's Encrypt (port 80 must be reachable) or a self-signed certificate. Without a domain it is always self-signed; the browser warns once.
4. **Administrator**: email address (the user name) and display name.
5. **Channel**: production (`main`) or test (`test`). You can switch later in the console.
6. **Ports**: the standard media ports (RTMP 1935/tcp, SRT 8890/udp, WebRTC 8189/udp+tcp) or your own. The console always uses 80 and 443.
7. **Firewall**: an active ufw or firewalld gets the ports added; otherwise you can turn on the Restream firewall (nftables, only SSH, web and the media ports open).
8. A **summary** to confirm.

Then it installs PostgreSQL, nginx, Node.js 26, FFmpeg and MediaMTX as native services, builds Restream, and shows:

```
Restream is installed

  Open:            https://restream.example.com
  Username:        you@example.com
  Password:        Kx7…
```

The same three lines are saved in `/root/restream-credentials.txt` (root only) and shown at every root login until you delete that file.

### Without questions

Every answer is also an option; `-y` asks nothing and uses defaults for the rest:

```bash
curl -fsSL https://raw.githubusercontent.com/rhisijmuiden/restream/main/deploy/install.sh | bash -s -- -y \
  --domain restream.example.com --email you@example.com --channel production --firewall
```

| Option | Meaning |
| --- | --- |
| `--domain <name>` | Public host name (empty: the IP address) |
| `--email <address>`, `--admin-name <name>` | First administrator |
| `--tls auto\|letsencrypt\|self-signed` | Certificate (auto: Let's Encrypt with a domain) |
| `--channel production\|test` | Release channel |
| `--rtmp-port`, `--srt-port`, `--webrtc-port` | Public media ports |
| `--firewall` | Turn on the Restream firewall (replaces an active ufw or firewalld) |
| `--lang en\|nl` | Language of the installer |
| `--skip-checks` | Install below the recommendation or on another OS |

### Later changes

`restream-setup` runs the wizard again: change the domain, switch from self-signed to Let's Encrypt, change ports or channel. It keeps the database, secrets and users.

## 2. Proxmox VE: LXC container

There is a ready CT template per channel, rebuilt for every release:

| Channel | URL for "Download from URL" |
| --- | --- |
| Production | `https://github.com/rhisijmuiden/restream/releases/download/lxc-production/restream-production-debian-13-amd64.tar.zst` |
| Test | `https://github.com/rhisijmuiden/restream/releases/download/lxc-test/restream-test-debian-13-amd64.tar.zst` |

The checksum is next to it (`….tar.zst.sha256`). The template contains Debian 13 with everything installed and built, but no secrets: the database password, the app key, the administrator and the certificate are created on the first start of each container.

### a. With the Proxmox GUI

1. Datacenter › your node › storage `local` › **CT Templates** › **Download from URL**. Paste the URL, click **Query URL**, then **Download**.
2. **Create CT**: keep **Unprivileged container** and **Nesting** on (Debian 13's systemd needs nesting), set a root password, choose the template, 80 GB disk, 4 cores, 8192 MB memory, and a network (DHCP or static).
3. Start the container. On its first start it sets itself up (about two minutes; log: `/var/log/restream-firstboot.log`).
4. Open the **Console** and log in as root. You see:

```
Restream
  Open:            https://192.168.1.50
  Username:        admin@restream.local
  Password:        Kx7…
```

Without the helper, the administrator is `admin@restream.local` and the address is the container's IP address. Run `restream-setup` in the container to set a domain, Let's Encrypt, other ports or another administrator email.

### b. With the helper script

On the Proxmox host, as root:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/rhisijmuiden/restream/main/deploy/proxmox/restream-ct.sh)"
```

It asks for language, channel, container ID, host name, cores, memory, disk, storage, bridge, DHCP or a static address, VLAN, an optional domain, the administrator email and the container's root password. It downloads the template into CT Templates (or reuses it when the checksum matches), creates an unprivileged container with nesting that starts at boot, waits for the first start and shows the address, user name and password.

### Reaching the container from outside

For streaming from the internet, forward to the container: TCP 80 and 443 (console, Let's Encrypt), TCP 1935 (RTMP), UDP 8890 (SRT) and UDP+TCP 8189 (WebRTC), or the ports you chose.

## 3. Appliance ISO: a VM or a physical server

A Debian 13 installer with Restream already installed. Download it:

```
https://github.com/rhisijmuiden/restream/releases/download/iso-production/restream-production-debian-13-amd64.iso
https://github.com/rhisijmuiden/restream/releases/download/iso-test/restream-test-debian-13-amd64.iso
```

Check it with the `.sha256` next to it. Then:

- **VM**: attach the ISO as CD and give the VM a disk of 80 GB (at least 16 GB), 4 vCPU and 8 GB RAM. In Proxmox: upload the ISO to *ISO Images* (or *Download from URL*), create a VM with that ISO, OS type Linux, SCSI or VirtIO disk, VirtIO network; tick *QEMU Agent*, the ISO installs `qemu-guest-agent`.
- **Physical server**: write the ISO to a USB stick (`dd if=restream-…iso of=/dev/sdX bs=4M status=progress`, Rufus in DD mode, or balenaEtcher) and boot from it.

It boots with BIOS and with UEFI. **Secure Boot must be off** (the boot loader is not signed yet). The menu starts *Install Restream* after 8 seconds; *safe graphics* helps on screens that stay black.

The installer (English or Dutch) asks for:

1. the **disk**: it is erased completely. The USB stick you booted from is never offered;
2. the **network**: DHCP, or a fixed IP address with gateway and DNS;
3. the **host name** and an optional **domain** (with a domain Restream requests a Let's Encrypt certificate on its first start; without one it uses the IP address with a self-signed certificate);
4. the **administrator's email** and the **root password** of the machine;
5. a summary that says which disk will be erased. Only after *Yes* it starts.

Copying takes a few minutes. Remove the medium and restart. On its first start the machine sets Restream up in about two minutes (its own database password, app key, administrator and certificate; nothing is shared between machines from the same ISO). The console then shows the address; **log in as root** to see the address, user name and password.

The machine is an ordinary Restream installation: `restream-setup` changes domain, HTTPS, channel and ports later, and updates work from the console. Network settings are in `/etc/systemd/network/20-restream.network` (`networkctl` shows the state). SSH is on, root logs in with a key only (Debian's default): put your key in `/root/.ssh/authorized_keys` from the console. For streaming from the internet, open or forward TCP 80, 443, 1935, UDP 8890 and UDP+TCP 8189.

### Unattended (automation)

Kernel options do the whole install without questions, for example from PXE or a test pipeline (press `e` in the boot menu to add them):

```
restream.auto=1 restream.disk=/dev/sda restream.lang=en restream.hostname=restream
restream.ip=192.0.2.10/24 restream.gw=192.0.2.1 restream.dns=192.0.2.1,1.1.1.1   (or restream.ip=dhcp, the default)
restream.domain=live.example.com restream.email=admin@example.com
restream.rootpw=… restream.finish=reboot|poweroff
```

`restream.disk` may be left out when the machine has exactly one disk. Without `restream.rootpw` a random root password is set, shown on the console and must be changed at the first login; `restream.rootpw` is visible to anyone on the live system, so use it only in closed networks.

## Updates and the production/test channel

All three install Restream as a git checkout in `/opt/restream` with the same updater. **Info › Updates** in the console checks for updates, installs them and switches between production (`main`) and test (`test`); a failed update is rolled back. From the shell: `restream-update [--channel production|test]`. A container made from the test template is on the test channel; switch in the console like on any server.

## System updates, security scan and firewall

The console also looks after the machine itself. The app never runs privileged commands: it drops a request that a
small root helper (`restream-ops.path` → `restream-ops.service`, code in `deploy/ops/`) checks and runs.

- **Info › Updates › System**: list of Debian package updates (security updates marked), *Update system packages*
  (non-interactive `apt-get full-upgrade` that keeps changed config files; services whose libraries changed are
  restarted with needrestart), reboot, and automatic updates (unattended-upgrades: security only or everything,
  optional reboot time). *Update everything* updates the system packages and then Restream. In an LXC container the
  kernel belongs to the Proxmox host, so kernel updates there never ask for a reboot of the container.
- **Info › Updates › Security**: known vulnerabilities (CVEs) in the installed packages, from `debsecan`, with the
  ones an update fixes first. **Components** shows the versions of Node.js, MediaMTX, FFmpeg, PostgreSQL and nginx.
- **Administration › Firewall**: the Restream firewall (nftables, its own table `inet restream`). Choose who may
  reach SSH (with brute-force protection) and the console, whether RTMP and SRT are open to everyone or only to
  **trusted sources** (your encoders' addresses), whether WebRTC viewers can connect, blocked addresses and your
  own allow/deny rules. Applying starts a 60-second safety timer: when the console cannot confirm the change (you
  locked yourself out), the previous rules come back by themselves. Trusted sources are also checked by Restream
  itself, so they work where nftables is not allowed. Turning the firewall on stops an active ufw or firewalld
  (disabled for good only once you confirm, so a reboot within the 60 seconds brings it back; on again when you turn
  the Restream firewall off).
- From the shell: `restream-cli firewall-enable` and `restream-cli firewall-disable` (no safety timer). If you lock
  yourself out, use the Proxmox console or your provider's console and run `restream-cli firewall-disable`, or
  `nft delete table inet restream`.

## Building the template yourself

The GitHub workflow `LXC template` builds it on every push to `main` and `test` and boots it once in systemd-nspawn to check the first start. By hand, on Debian or Ubuntu as root:

```bash
apt install debootstrap debian-archive-keyring zstd git curl
deploy/lxc/build-template.sh --channel test --out dist/
deploy/lxc/test-template.sh dist/restream-test-debian-13-amd64.tar.zst   # needs systemd-container
```

The appliance ISO is built the same way by the workflow `Appliance ISO`, which also installs it unattended in QEMU and boots the result with BIOS and UEFI:

```bash
apt install debootstrap debian-archive-keyring zstd git curl squashfs-tools xorriso mtools grub-pc-bin grub-efi-amd64-bin
deploy/iso/build-iso.sh --channel test --out dist/
deploy/iso/test-iso.sh dist/restream-test-debian-13-amd64.iso   # needs qemu-system-x86, qemu-utils, ovmf
```
