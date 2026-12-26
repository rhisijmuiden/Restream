#!/usr/bin/env bash
# shellcheck disable=SC2034  # MSG_en/MSG_nl are read through a nameref in t().
# Restream appliance installer. Runs on tty1 of the live system that boots from the Restream ISO
# (restream-iso-installer.service, only with "restream.installer" on the kernel command line).
#
# It copies the prepared Debian 13 + Restream system from the ISO to a disk, makes it bootable with
# BIOS and UEFI, sets the network, the host name and the root password, and reboots. On its first start
# the installed system sets Restream up (restream-firstboot.service): database, secrets, administrator,
# HTTPS. Logging in as root then shows the address, user name and password.
#
# Unattended install (automation, tests): add to the kernel command line
#   restream.auto=1 restream.disk=/dev/sda [restream.lang=en|nl] [restream.hostname=restream]
#   [restream.ip=dhcp|192.0.2.10/24 restream.gw=192.0.2.1 restream.dns=192.0.2.1,1.1.1.1]
#   [restream.domain=live.example.com] [restream.email=admin@example.com]
#   [restream.rootpw=...] [restream.finish=reboot|poweroff]
# Without restream.rootpw a random root password is set. It is shown on the console at the end of the
# install and kept in /var/log/restream-iso-install.log (0600) on the installed system.
# restream.rootpw is visible in /proc/cmdline of the live system: use it only for automation and tests.
set -Euo pipefail

SQUASHFS="/run/live/medium/live/filesystem.squashfs"
TARGET="/target"
LOG="/var/log/restream-iso-install.log"
MIN_DISK_GB=16
REC_DISK_GB=75
INFO=$(cat /etc/restream-template.json 2>/dev/null || echo '{}')
VERSION=$(sed -n 's/.*"version":"\([^"]*\)".*/\1/p' <<<"$INFO"); VERSION=${VERSION:-?}
CHANNEL=$(sed -n 's/.*"channel":"\([^"]*\)".*/\1/p' <<<"$INFO"); CHANNEL=${CHANNEL:-production}

# Dark/cyan, the Restream house style (brand/).
export NEWT_COLORS='root=white,black border=cyan,black window=white,black shadow=black,black title=cyan,black
button=black,cyan actbutton=black,brightcyan compactbutton=white,black checkbox=white,black actcheckbox=black,cyan
entry=white,black disentry=gray,black label=white,black listbox=white,black actlistbox=black,cyan
sellistbox=black,cyan actsellistbox=black,brightcyan textbox=white,black acttextbox=black,cyan
emptyscale=,gray fullscale=,cyan helpline=white,black roottext=cyan,black'

# --- Kernel command line ---------------------------------------------------------
declare -A ARG=()
read -ra CMDLINE_WORDS </proc/cmdline
for w in "${CMDLINE_WORDS[@]}"; do
  case "$w" in restream.*=*) k=${w%%=*}; ARG[${k#restream.}]=${w#*=} ;; esac
done
AUTO=0; [[ "${ARG[auto]:-0}" == 1 ]] && AUTO=1

# --- Texts (English and Dutch) ---------------------------------------------------
declare -A MSG_en=(
  [backtitle]="Restream appliance installer"
  [lang_text]="Choose the language of the installer.\nKies de taal van de installer."
  [welcome_title]="Welcome"
  [welcome_text]="This installs the Restream appliance %s (%s channel) on this machine: Debian 13 with Restream, PostgreSQL, nginx, FFmpeg and MediaMTX, ready to go.\n\nMachine: %s CPU cores, %s GB RAM.\nRecommended: 4 vCPU, 8 GB RAM, 80 GB disk.\n\nThe disk you choose is erased completely. You can cancel with Esc."
  [low]="\n\nNote: this machine is below the recommendation. One 1080p50 stream to several platforms may not run smoothly."
  [disk_title]="Disk"
  [disk_text]="On which disk should Restream be installed? Everything on it is erased."
  [disk_none]="No usable disk of at least %s GB was found. Add a disk to this machine and start the installer again."
  [disk_small]="This disk is %s GB. At least %s GB is recommended for recordings and backups.\n\nUse it anyway?"
  [net_title]="Network"
  [net_text]="How does this machine get its IP address?"
  [net_dhcp]="Automatically (DHCP)"
  [net_static]="Fixed IP address"
  [nic_text]="Which network card should get the fixed address?"
  [ip_text]="IP address with prefix length, for example 192.168.1.50/24:"
  [ip_bad]="That is not an IPv4 address with a prefix length (for example 192.168.1.50/24)."
  [gw_text]="Gateway (router), for example 192.168.1.1:"
  [dns_text]="DNS servers, separated by commas:"
  [bad_value]="That value is not valid. Try again."
  [host_title]="Host name"
  [host_text]="Host name of this machine (letters, digits and hyphens):"
  [domain_title]="Domain name"
  [domain_text]="Public domain name for Restream, for example restream.example.com. With a domain, Restream requests a Let's Encrypt certificate on its first start (point an A record at this machine and keep port 80 reachable).\n\nLeave empty to use the IP address with a self-signed certificate. You can add a domain later with restream-setup."
  [email_title]="Administrator"
  [email_text]="Email address of the first administrator. You sign in to Restream with it."
  [email_bad]="That is not a valid email address."
  [pw_title]="Root password"
  [pw_text]="Password for the root account of this machine (console and maintenance). At least 8 characters."
  [pw_again]="Type the root password again."
  [pw_short]="The password must be at least 8 characters."
  [pw_differ]="The passwords do not match."
  [sum_title]="Ready to install"
  [sum_text]="Restream %s will be installed like this:\n\n  Disk:        %s\n  Network:     %s\n  Host name:   %s\n  Address:     %s\n  Administrator: %s\n\nALL DATA ON %s WILL BE ERASED.\n\nStart the installation?"
  [addr_ip]="https://<IP address> (self-signed)"
  [progress_title]="Installing"
  [p_disk]="Partitioning the disk..."
  [p_copy]="Copying the system (this takes a few minutes)..."
  [p_conf]="Setting network, host name and root password..."
  [p_boot]="Installing the boot loader (BIOS and UEFI)..."
  [p_done]="Finishing..."
  [done_title]="Installed"
  [done_text]="Restream has been installed on %s.\n\nRemove the installation medium and press Enter to restart.\n\nOn its first start Restream sets itself up (about two minutes). Then log in as root on the console: it shows the web address, user name and password."
  [failed_title]="Installation failed"
  [failed_text]="The installation stopped: %s\n\nThe details are in %s. Choose what to do next."
  [menu_title]="Restream installer"
  [menu_text]="What do you want to do?"
  [m_install]="Install Restream"
  [m_shell]="Open a shell (for experts)"
  [m_reboot]="Restart"
  [m_poweroff]="Power off"
  [shell_hint]="Type exit to return to the installer."
)
declare -A MSG_nl=(
  [backtitle]="Restream appliance-installer"
  [lang_text]="Choose the language of the installer.\nKies de taal van de installer."
  [welcome_title]="Welkom"
  [welcome_text]="Hiermee installeer je de Restream-appliance %s (kanaal %s) op deze machine: Debian 13 met Restream, PostgreSQL, nginx, FFmpeg en MediaMTX, direct klaar voor gebruik.\n\nMachine: %s CPU-kernen, %s GB RAM.\nAanbevolen: 4 vCPU, 8 GB RAM, 80 GB schijf.\n\nDe schijf die je kiest wordt volledig gewist. Annuleren kan met Esc."
  [low]="\n\nLet op: deze machine zit onder de aanbeveling. Eén 1080p50-stream naar meerdere platforms loopt dan misschien niet soepel."
  [disk_title]="Schijf"
  [disk_text]="Op welke schijf moet Restream komen? Alles wat erop staat wordt gewist."
  [disk_none]="Er is geen bruikbare schijf van minstens %s GB gevonden. Voeg een schijf toe aan deze machine en start de installer opnieuw."
  [disk_small]="Deze schijf is %s GB. Voor opnames en backups wordt minstens %s GB aangeraden.\n\nToch gebruiken?"
  [net_title]="Netwerk"
  [net_text]="Hoe krijgt deze machine zijn IP-adres?"
  [net_dhcp]="Automatisch (DHCP)"
  [net_static]="Vast IP-adres"
  [nic_text]="Welke netwerkkaart krijgt het vaste adres?"
  [ip_text]="IP-adres met prefixlengte, bijvoorbeeld 192.168.1.50/24:"
  [ip_bad]="Dat is geen IPv4-adres met prefixlengte (bijvoorbeeld 192.168.1.50/24)."
  [gw_text]="Gateway (router), bijvoorbeeld 192.168.1.1:"
  [dns_text]="DNS-servers, gescheiden door komma's:"
  [bad_value]="Die waarde klopt niet. Probeer het opnieuw."
  [host_title]="Hostnaam"
  [host_text]="Hostnaam van deze machine (letters, cijfers en streepjes):"
  [domain_title]="Domeinnaam"
  [domain_text]="Publieke domeinnaam voor Restream, bijvoorbeeld restream.voorbeeld.nl. Met een domein vraagt Restream bij de eerste start een Let's Encrypt-certificaat aan (laat een A-record naar deze machine wijzen en houd poort 80 bereikbaar).\n\nLaat leeg om het IP-adres te gebruiken met een zelfondertekend certificaat. Een domein toevoegen kan later met restream-setup."
  [email_title]="Beheerder"
  [email_text]="E-mailadres van de eerste beheerder. Daarmee log je in op Restream."
  [email_bad]="Dat is geen geldig e-mailadres."
  [pw_title]="Root-wachtwoord"
  [pw_text]="Wachtwoord voor het root-account van deze machine (console en onderhoud). Minstens 8 tekens."
  [pw_again]="Typ het root-wachtwoord nog een keer."
  [pw_short]="Het wachtwoord moet minstens 8 tekens hebben."
  [pw_differ]="De wachtwoorden zijn niet gelijk."
  [sum_title]="Klaar om te installeren"
  [sum_text]="Restream %s wordt zo geïnstalleerd:\n\n  Schijf:      %s\n  Netwerk:     %s\n  Hostnaam:    %s\n  Adres:       %s\n  Beheerder:   %s\n\nALLE GEGEVENS OP %s WORDEN GEWIST.\n\nInstallatie starten?"
  [addr_ip]="https://<IP-adres> (zelfondertekend)"
  [progress_title]="Bezig met installeren"
  [p_disk]="Schijf indelen..."
  [p_copy]="Systeem kopiëren (dit duurt een paar minuten)..."
  [p_conf]="Netwerk, hostnaam en root-wachtwoord instellen..."
  [p_boot]="Bootloader installeren (BIOS en UEFI)..."
  [p_done]="Afronden..."
  [done_title]="Geïnstalleerd"
  [done_text]="Restream is geïnstalleerd op %s.\n\nHaal het installatiemedium eruit en druk op Enter om opnieuw te starten.\n\nBij de eerste start richt Restream zichzelf in (ongeveer twee minuten). Log daarna op de console in als root: je ziet dan het webadres, de gebruikersnaam en het wachtwoord."
  [failed_title]="Installatie mislukt"
  [failed_text]="De installatie is gestopt: %s\n\nDe details staan in %s. Kies wat je wilt doen."
  [menu_title]="Restream-installer"
  [menu_text]="Wat wil je doen?"
  [m_install]="Restream installeren"
  [m_shell]="Shell openen (voor experts)"
  [m_reboot]="Opnieuw starten"
  [m_poweroff]="Uitschakelen"
  [shell_hint]="Typ exit om terug te gaan naar de installer."
)
UI_LANG=${ARG[lang]:-en}; [[ "$UI_LANG" == nl ]] || UI_LANG=en
t() {
  local -n m="MSG_$UI_LANG"
  local fmt=${m[$1]:-$1}; shift
  # shellcheck disable=SC2059
  printf "$fmt" "$@"
}

log() { printf '%s %s\n' "$(date -u +%T)" "$*" >> "$LOG"; [[ $AUTO -eq 1 ]] && printf '==> %s\n' "$*"; return 0; }
run() { log "+ $*"; "$@" >> "$LOG" 2>&1; }
wt() { whiptail --backtitle "$(t backtitle) · $VERSION ($CHANNEL)" "$@" 3>&1 1>&2 2>&3; }
msg() { wt --title "$1" --msgbox "$2" 16 76; }

valid_ipcidr() {
  [[ "$1" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$ ]] || return 1
  local i; for i in 1 2 3 4; do (( BASH_REMATCH[i] <= 255 )) || return 1; done
  (( BASH_REMATCH[5] >= 1 && BASH_REMATCH[5] <= 32 ))
}
valid_ip() { valid_ipcidr "$1/32"; }
valid_dns() { local d; IFS=',' read -ra d <<<"$1"; (( ${#d[@]} )) || return 1; for x in "${d[@]}"; do valid_ip "$x" || return 1; done; }
valid_host() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]; }
valid_domain() { [[ -z "$1" || "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$ ]]; }
valid_email() { [[ "$1" =~ ^[^@[:space:]\"\'\\]+@[^@[:space:]\"\'\\]+$ ]]; }

# --- Hardware ----------------------------------------------------------------------
# The disk the live system was started from (a USB stick or the CD drive): never offered as a target.
boot_disk() {
  local src parent
  src=$(findmnt -no SOURCE /run/live/medium 2>/dev/null || true)
  [[ -n "$src" ]] || return 0
  parent=$(lsblk -no PKNAME "$src" 2>/dev/null | head -1)
  if [[ -n "$parent" ]]; then echo "/dev/$parent"; else echo "$src"; fi
}
# Prints "path size_gb description" for every disk that can take the system.
list_disks() {
  local boot name size type ro model tran gb
  boot=$(boot_disk)
  while read -r name size type ro tran model; do
    [[ "$type" == disk && "$ro" == 0 ]] || continue
    [[ "$name" == "$boot" || "$name" == /dev/zram* ]] && continue
    gb=$(( size / 1000000000 ))
    (( gb >= MIN_DISK_GB )) || continue
    printf '%s %s %s\n' "$name" "$gb" "${model:-disk}${tran:+ ($tran)}"
  done < <(lsblk -dbnpo NAME,SIZE,TYPE,RO,TRAN,MODEL 2>/dev/null)
}
list_nics() {
  local n
  for n in /sys/class/net/*; do
    n=${n##*/}
    [[ "$n" == lo || -e /sys/class/net/$n/wireless || ! -e /sys/class/net/$n/device ]] && continue
    printf '%s %s\n' "$n" "$(cat "/sys/class/net/$n/address")"
  done
}
part_of() { lsblk -lnpo NAME,TYPE "$1" | awk '$2 == "part" {print $1}' | sed -n "${2}p"; }

# --- Answers -------------------------------------------------------------------------
DISK=""; NET="dhcp"; NIC=""; NIC_MAC=""; IP=""; GW=""; DNS=""; HOST="restream"; DOMAIN=""; EMAIL=""; ROOTPW=""; RANDOM_PW=0

ask_interactive() {
  local cpus mem low="" items=() d rest
  UI_LANG=$(wt --title "Language / Taal" --notags --default-item "$UI_LANG" --menu "$(t lang_text)" 14 60 2 en English nl Nederlands) || return 1
  cpus=$(nproc); mem=$(awk '/MemTotal/ {printf "%d", ($2/1024/1024)+0.5}' /proc/meminfo)
  (( cpus >= 4 && mem >= 7 )) || low=$(t low)
  wt --title "$(t welcome_title)" --yes-button OK --no-button Esc --yesno "$(t welcome_text "$VERSION" "$CHANNEL" "$cpus" "$mem")$low" 18 76 || return 1

  local gb
  while read -r d gb rest; do [[ -n "$d" ]] && items+=("$d" "${gb} GB  ${rest}"); done < <(list_disks)
  if (( ${#items[@]} == 0 )); then msg "$(t disk_title)" "$(t disk_none "$MIN_DISK_GB")"; return 1; fi
  while true; do
    DISK=$(wt --title "$(t disk_title)" --menu "$(t disk_text)" 18 76 8 "${items[@]}") || return 1
    gb=$(list_disks | awk -v d="$DISK" '$1 == d {print $2}')
    (( gb >= REC_DISK_GB )) && break
    wt --title "$(t disk_title)" --defaultno --yesno "$(t disk_small "$gb" "$REC_DISK_GB")" 12 76 && break
  done

  NET=$(wt --title "$(t net_title)" --notags --menu "$(t net_text)" 14 70 2 dhcp "$(t net_dhcp)" static "$(t net_static)") || return 1
  if [[ "$NET" == static ]]; then
    items=(); while read -r d rest; do items+=("$d" "$rest"); done < <(list_nics)
    if (( ${#items[@]} > 2 )); then NIC=$(wt --title "$(t net_title)" --menu "$(t nic_text)" 16 70 6 "${items[@]}") || return 1; else NIC=${items[0]:-}; fi
    NIC_MAC=$(cat "/sys/class/net/$NIC/address" 2>/dev/null || true)
    while true; do IP=$(wt --title "$(t net_title)" --inputbox "$(t ip_text)" 10 70 "$IP") || return 1; valid_ipcidr "$IP" && break; msg "$(t net_title)" "$(t ip_bad)"; done
    while true; do GW=$(wt --title "$(t net_title)" --inputbox "$(t gw_text)" 10 70 "${GW:-${IP%.*}.1}") || return 1; valid_ip "$GW" && break; msg "$(t net_title)" "$(t bad_value)"; done
    while true; do DNS=$(wt --title "$(t net_title)" --inputbox "$(t dns_text)" 10 70 "${DNS:-$GW,1.1.1.1}") || return 1; DNS=${DNS// /}; valid_dns "$DNS" && break; msg "$(t net_title)" "$(t bad_value)"; done
  fi

  while true; do HOST=$(wt --title "$(t host_title)" --inputbox "$(t host_text)" 10 70 "$HOST") || return 1; valid_host "$HOST" && break; msg "$(t host_title)" "$(t bad_value)"; done
  while true; do DOMAIN=$(wt --title "$(t domain_title)" --inputbox "$(t domain_text)" 16 76 "$DOMAIN") || return 1; DOMAIN=${DOMAIN,,}; valid_domain "$DOMAIN" && break; msg "$(t domain_title)" "$(t bad_value)"; done
  EMAIL=${EMAIL:-admin@${DOMAIN:-restream.local}}
  while true; do EMAIL=$(wt --title "$(t email_title)" --inputbox "$(t email_text)" 10 76 "$EMAIL") || return 1; valid_email "$EMAIL" && break; msg "$(t email_title)" "$(t email_bad)"; done

  local p1 p2
  while true; do
    p1=$(wt --title "$(t pw_title)" --passwordbox "$(t pw_text)" 10 76) || return 1
    (( ${#p1} >= 8 )) || { msg "$(t pw_title)" "$(t pw_short)"; continue; }
    p2=$(wt --title "$(t pw_title)" --passwordbox "$(t pw_again)" 10 76) || return 1
    [[ "$p1" == "$p2" ]] && break
    msg "$(t pw_title)" "$(t pw_differ)"
  done
  ROOTPW=$p1

  local net_sum addr
  if [[ "$NET" == dhcp ]]; then net_sum=$(t net_dhcp); else net_sum="$IP via $GW ($NIC)"; fi
  if [[ -n "$DOMAIN" ]]; then addr="https://$DOMAIN"; else addr=$(t addr_ip); fi
  wt --title "$(t sum_title)" --defaultno --yesno \
    "$(t sum_text "$VERSION" "$DISK ($(list_disks | awk -v d="$DISK" '$1 == d {print $2}') GB)" "$net_sum" "$HOST" "$addr" "$EMAIL" "$DISK")" 22 76
}

ask_auto() {
  local disks
  DISK=${ARG[disk]:-}
  if [[ -z "$DISK" ]]; then
    disks=$(list_disks | awk '{print $1}')
    [[ $(wc -l <<<"$disks") -eq 1 && -n "$disks" ]] || { echo "restream.auto needs restream.disk when there is not exactly one disk" >&2; return 1; }
    DISK=$disks
  fi
  list_disks | awk '{print $1}' | grep -qxF "$DISK" || { echo "restream.disk=$DISK is not a usable disk of at least $MIN_DISK_GB GB" >&2; return 1; }
  IP=${ARG[ip]:-dhcp}
  if [[ "$IP" != dhcp ]]; then
    NET=static; GW=${ARG[gw]:-}; DNS=${ARG[dns]:-${GW}}
    valid_ipcidr "$IP" && valid_ip "$GW" && valid_dns "$DNS" || { echo "invalid restream.ip/gw/dns" >&2; return 1; }
    NIC=$(list_nics | head -1 | awk '{print $1}'); NIC_MAC=$(list_nics | head -1 | awk '{print $2}')
  fi
  HOST=${ARG[hostname]:-restream}; valid_host "$HOST" || { echo "invalid restream.hostname" >&2; return 1; }
  DOMAIN=${ARG[domain]:-}; DOMAIN=${DOMAIN,,}; valid_domain "$DOMAIN" || { echo "invalid restream.domain" >&2; return 1; }
  EMAIL=${ARG[email]:-admin@${DOMAIN:-restream.local}}; valid_email "$EMAIL" || { echo "invalid restream.email" >&2; return 1; }
  ROOTPW=${ARG[rootpw]:-}
  if [[ -z "$ROOTPW" ]]; then ROOTPW=$(tr -dc 'A-Za-z0-9' </dev/urandom | head -c 20); RANDOM_PW=1; fi
}

# --- Installation ----------------------------------------------------------------------
cleanup_mounts() {
  local m
  for m in sys/firmware/efi/efivars sys proc dev/pts dev run boot/efi ""; do
    mountpoint -q "$TARGET/$m" 2>/dev/null && umount -l "$TARGET/$m"
  done
  return 0
}

# progress <percent> <text>: feeds the whiptail gauge (interactive) or the console (auto).
progress() { log "$2"; if [[ $AUTO -eq 0 ]]; then printf 'XXX\n%s\n%s\nXXX\n' "$1" "$2"; fi; }

FAIL_REASON=""
fail() { FAIL_REASON=$1; log "FAILED: $1"; return 1; }

do_install() {
  local esp root root_uuid esp_uuid efi=0
  [[ -f "$SQUASHFS" ]] || { fail "$SQUASHFS not found"; return 1; }
  [[ -d /sys/firmware/efi ]] && efi=1
  cleanup_mounts

  progress 2 "$(t p_disk)"
  run wipefs -a "$DISK" || true
  # GPT that boots both ways: a 1 MiB BIOS boot partition for GRUB, a 512 MiB EFI system partition, the rest root.
  run sfdisk --wipe always --wipe-partitions always "$DISK" <<'EOF' || { fail "sfdisk $DISK"; return 1; }
label: gpt
size=1MiB, type=21686148-6449-6E6F-744E-656564454649, name="bios"
size=512MiB, type=C12A7328-F81F-11D2-BA4B-00A0C93EC93B, name="EFI"
type=0FC63DAF-8483-4772-8E79-3D69D8477DE4, name="restream-root"
EOF
  run partprobe "$DISK" 2>/dev/null || run blockdev --rereadpt "$DISK" || true
  udevadm settle
  esp=$(part_of "$DISK" 2); root=$(part_of "$DISK" 3)
  [[ -b "$esp" && -b "$root" ]] || { fail "partitions of $DISK not found"; return 1; }
  run mkfs.vfat -F 32 -n EFI "$esp" || { fail "mkfs.vfat $esp"; return 1; }
  run mkfs.ext4 -q -F -L restream-root "$root" || { fail "mkfs.ext4 $root"; return 1; }
  mkdir -p "$TARGET"
  run mount "$root" "$TARGET" || { fail "mount $root"; return 1; }

  progress 8 "$(t p_copy)"
  log "+ unsquashfs $SQUASHFS"
  # -percentage prints one number per line: scale it to 8-80 % of the gauge.
  unsquashfs -f -percentage -d "$TARGET" "$SQUASHFS" 2>>"$LOG" | while read -r p; do
    [[ "$p" =~ ^[0-9]+$ ]] && [[ $AUTO -eq 0 ]] && printf 'XXX\n%s\n%s\nXXX\n' $(( 8 + p * 72 / 100 )) "$(t p_copy) $p%"
  done
  [[ ${PIPESTATUS[0]} -eq 0 ]] || { fail "copying the system"; return 1; }
  mkdir -p "$TARGET/boot/efi"
  run mount "$esp" "$TARGET/boot/efi" || { fail "mount $esp"; return 1; }

  progress 82 "$(t p_conf)"
  root_uuid=$(blkid -s UUID -o value "$root"); esp_uuid=$(blkid -s UUID -o value "$esp")
  cat > "$TARGET/etc/fstab" <<EOF
# Written by the Restream appliance installer.
UUID=$root_uuid  /          ext4  errors=remount-ro  0 1
UUID=$esp_uuid   /boot/efi  vfat  umask=0077         0 2
EOF
  echo "$HOST" > "$TARGET/etc/hostname"
  printf '127.0.0.1\tlocalhost\n127.0.1.1\t%s%s\n::1\t\tlocalhost ip6-localhost ip6-loopback\n' \
    "${DOMAIN:+$DOMAIN }" "$HOST" > "$TARGET/etc/hosts"

  install -d -m 0755 "$TARGET/etc/systemd/network"
  if [[ "$NET" == dhcp ]]; then
    cat > "$TARGET/etc/systemd/network/20-restream.network" <<'EOF'
# Written by the Restream appliance installer: DHCP on every wired network card.
[Match]
Type=ether
Name=en* eth*

[Network]
DHCP=yes
IPv6AcceptRA=yes
EOF
  else
    { echo "# Written by the Restream appliance installer."
      echo "[Match]"
      echo "MACAddress=$NIC_MAC"
      echo
      echo "[Network]"
      echo "Address=$IP"
      echo "Gateway=$GW"
      local d; IFS=',' read -ra dns <<<"$DNS"; for d in "${dns[@]}"; do echo "DNS=$d"; done
      echo "IPv6AcceptRA=yes"
    } > "$TARGET/etc/systemd/network/20-restream.network"
  fi

  # Answers for the first start (read by install.sh --firstboot; only known keys, never executed).
  install -d -m 0750 "$TARGET/etc/restream"
  { echo "# Written by the Restream appliance installer."
    [[ -n "$DOMAIN" ]] && echo "DOMAIN=$DOMAIN"
    echo "ADMIN_EMAIL=$EMAIL"
    echo "LANGUAGE=$UI_LANG"
  } > "$TARGET/etc/restream/firstboot.conf"
  chmod 0600 "$TARGET/etc/restream/firstboot.conf"

  # The installer itself does not belong on the installed system.
  rm -f "$TARGET/etc/systemd/system/restream-iso-installer.service" "$TARGET/etc/systemd/system/restream-installer.target" \
        "$TARGET/usr/local/sbin/restream-iso-install"

  for m in dev dev/pts proc sys run; do mkdir -p "$TARGET/$m"; done
  run mount --bind /dev "$TARGET/dev"; run mount --bind /dev/pts "$TARGET/dev/pts"
  run mount -t proc proc "$TARGET/proc"; run mount -t sysfs sys "$TARGET/sys"; run mount -t tmpfs tmpfs "$TARGET/run"
  if [[ $efi -eq 1 ]]; then run mount -t efivarfs efivarfs "$TARGET/sys/firmware/efi/efivars" || true; fi
  printf 'root:%s\n' "$ROOTPW" | chroot "$TARGET" chpasswd 2>>"$LOG" || { fail "setting the root password"; return 1; }
  # A generated password was shown on the console (and may sit in a serial-console log): it must be changed at first login.
  if [[ $RANDOM_PW -eq 1 ]]; then run chroot "$TARGET" chage -d 0 root || true; fi
  # Debian makes one "snakeoil" key pair when the image is built; give every machine its own.
  if [[ -x "$TARGET/usr/sbin/make-ssl-cert" ]]; then
    run chroot "$TARGET" make-ssl-cert generate-default-snakeoil --force-overwrite || log "could not renew the snakeoil certificate"
  fi

  progress 88 "$(t p_boot)"
  run chroot "$TARGET" grub-install --target=i386-pc "$DISK" || { fail "grub-install (BIOS)"; return 1; }
  # The removable path (EFI/BOOT/BOOTX64.EFI) boots without an NVRAM entry, also after moving the disk.
  run chroot "$TARGET" grub-install --target=x86_64-efi --efi-directory=/boot/efi --removable --no-nvram || { fail "grub-install (UEFI)"; return 1; }
  if [[ $efi -eq 1 ]]; then
    run chroot "$TARGET" grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=restream || log "no NVRAM entry; the removable path is used"
  fi
  run chroot "$TARGET" update-grub || { fail "update-grub"; return 1; }

  progress 96 "$(t p_done)"
  { echo "installed $(date -u +%FT%TZ) from $VERSION ($CHANNEL) on $DISK"
    [[ $RANDOM_PW -eq 1 ]] && echo "random root password (must be changed at first login): $ROOTPW"
  } >> "$LOG"
  install -m 0600 "$LOG" "$TARGET/var/log/restream-iso-install.log"
  sync
  cleanup_mounts
  progress 100 "$(t p_done)"
  return 0
}

finish() {
  case "$1" in
    poweroff) systemctl poweroff ;;
    *) systemctl reboot ;;
  esac
  sleep infinity
}

# --- Main ---------------------------------------------------------------------------------
: > "$LOG"; chmod 0600 "$LOG"
setterm --blank 0 --powersave off 2>/dev/null || true
dmesg -n 1 2>/dev/null || true

if [[ $AUTO -eq 1 ]]; then
  exec > >(tee -a /dev/console) 2>&1
  log "Restream appliance installer $VERSION ($CHANNEL), unattended"
  if ask_auto && do_install; then
    [[ $RANDOM_PW -eq 1 ]] && echo "Root password: $ROOTPW"
    echo "RESTREAM-INSTALL-OK $DISK"
    finish "${ARG[finish]:-reboot}"
  fi
  echo "RESTREAM-INSTALL-FAILED ${FAIL_REASON:-invalid settings}"
  tail -n 40 "$LOG"
  sleep infinity
fi

while true; do
  choice=$(wt --title "$(t menu_title)" --notags --menu "$(t menu_text)" 15 60 4 \
    install "$(t m_install)" shell "$(t m_shell)" reboot "$(t m_reboot)" poweroff "$(t m_poweroff)") || choice=install
  case "$choice" in
    shell) clear; echo "$(t shell_hint)"; /bin/bash -l; continue ;;
    reboot) finish reboot ;;
    poweroff) finish poweroff ;;
  esac
  ask_interactive || continue
  ( do_install; echo $? > /run/restream-install.rc ) | whiptail --backtitle "$(t backtitle)" --title "$(t progress_title)" --gauge "$(t p_disk)" 8 76 0
  if [[ "$(cat /run/restream-install.rc 2>/dev/null)" == 0 ]]; then
    wt --title "$(t done_title)" --msgbox "$(t done_text "$DISK")" 16 76
    finish reboot
  fi
  reason=$(sed -n 's/.*FAILED: //p' "$LOG" | tail -1)
  msg "$(t failed_title)" "$(t failed_text "${reason:-?}" "$LOG")"
  cleanup_mounts
done
