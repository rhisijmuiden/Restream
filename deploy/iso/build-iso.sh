#!/usr/bin/env bash
# Builds the Restream appliance ISO: a bootable Debian 13 installer with Restream already installed.
#
#   sudo deploy/iso/build-iso.sh --channel test --out dist/
#
# The ISO boots (BIOS and UEFI, CD or USB stick) into a small live system that runs a guided installer
# (English/Dutch). The installer copies the prepared system to a disk; it needs no internet connection.
# The system on the ISO is the same root file system as the Proxmox CT template (deploy/lxc/build-template.sh)
# plus a kernel, GRUB and network configuration for a VM or a physical server. Like the template it holds no
# secrets: database password, APP_KEY, administrator and certificate are made on the first start
# (restream-firstboot.service), so two machines from one ISO never share them.
#
# Needs: debootstrap, debian-archive-keyring, zstd, git, curl, squashfs-tools, xorriso, mtools,
# grub-pc-bin, grub-efi-amd64-bin. Runs on Debian or Ubuntu, as root.
set -Eeuo pipefail

CHANNEL="production"
OUT_DIR="dist"
MIRROR="http://deb.debian.org/debian"
WORK=""
KEEP=0
SRC_DIR=$(cd "$(dirname "$0")/../.." && pwd)

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel) CHANNEL="${2:-}"; shift 2 ;;
    --out) OUT_DIR="${2:-}"; shift 2 ;;
    --mirror) MIRROR="${2:-}"; shift 2 ;;
    --work) WORK="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }
[[ "$CHANNEL" == "production" || "$CHANNEL" == "test" ]] || { echo "--channel must be production or test" >&2; exit 2; }
for tool in debootstrap mksquashfs xorriso grub-mkrescue mformat; do
  command -v "$tool" >/dev/null || { echo "missing $tool (see the header of this script)" >&2; exit 1; }
done
VERSION=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$SRC_DIR/package.json" | head -1)
NAME="restream-${CHANNEL}-debian-13-amd64"
WORK=${WORK:-$(mktemp -d /var/tmp/restream-iso.XXXXXX)}
ROOTFS="$WORK/rootfs"
ISO_DIR="$WORK/iso"
mkdir -p "$OUT_DIR"; OUT_DIR=$(cd "$OUT_DIR" && pwd)
rm -rf "$ROOTFS" "$ISO_DIR"; mkdir -p "$ROOTFS" "$ISO_DIR/live" "$ISO_DIR/boot/grub"

log() { printf '\n\e[36m==>\e[0m \e[1m%s\e[0m\n' "$*"; }
unmount_all() {
  local m
  for m in dev/pts dev proc sys run; do mountpoint -q "$ROOTFS/$m" && umount -l "$ROOTFS/$m"; done
  return 0
}
cleanup() { unmount_all; if [[ $KEEP -eq 0 ]]; then rm -rf "$WORK"; fi; }
trap cleanup EXIT
in_root() {
  chroot "$ROOTFS" /usr/bin/env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    LANG=C.UTF-8 TERM=dumb DEBIAN_FRONTEND=noninteractive "$@"
}

# 1. The same system as the CT template: Debian 13 + Restream, built and without secrets.
log "Building the Restream system ($CHANNEL, v$VERSION)"
"$SRC_DIR/deploy/lxc/build-template.sh" --channel "$CHANNEL" --mirror "$MIRROR" --rootfs "$ROOTFS" --no-pack

# 2. What a VM or a physical server needs on top of a container.
log "Adding kernel, boot loader and network for a VM or server"
cp -L /etc/resolv.conf "$ROOTFS/etc/resolv.conf"
printf '#!/bin/sh\nexit 101\n' > "$ROOTFS/usr/sbin/policy-rc.d"; chmod 0755 "$ROOTFS/usr/sbin/policy-rc.d"
mount -t proc proc "$ROOTFS/proc"
mount -t sysfs sys "$ROOTFS/sys"
mount --bind /dev "$ROOTFS/dev"
mount --bind /dev/pts "$ROOTFS/dev/pts"
mount -t tmpfs tmpfs "$ROOTFS/run"
# Firmware for common network cards of physical servers comes from non-free-firmware, as on Debian's own images.
sed -i 's/ main$/ main non-free-firmware/' "$ROOTFS/etc/apt/sources.list"
# grub-pc-bin and grub-efi-amd64-bin side by side (not grub-pc/grub-efi-amd64, which exclude each other),
# so one disk boots with BIOS and with UEFI.
ISO_PACKAGES=(
  linux-image-amd64 initramfs-tools
  grub-pc-bin grub-efi-amd64-bin grub2-common efibootmgr
  systemd-resolved systemd-timesyncd
  fdisk dosfstools e2fsprogs squashfs-tools
  qemu-guest-agent
  firmware-linux-free firmware-realtek firmware-bnx2 firmware-bnx2x
  live-boot live-boot-initramfs-tools
)
in_root apt-get update -qq
in_root apt-get install -y -qq --no-install-recommends "${ISO_PACKAGES[@]}" >/dev/null
# The kernel and the console: serial too, so headless VMs and IPMI/iLO show the boot and the login.
cat > "$ROOTFS/etc/default/grub" <<'EOF'
# Restream appliance
GRUB_DEFAULT=0
GRUB_TIMEOUT=3
GRUB_DISTRIBUTOR="Restream (Debian 13)"
GRUB_CMDLINE_LINUX_DEFAULT="quiet"
GRUB_CMDLINE_LINUX="console=ttyS0,115200n8 console=tty0"
GRUB_TERMINAL="console serial"
GRUB_SERIAL_COMMAND="serial --speed=115200"
GRUB_DISABLE_OS_PROBER=true
EOF
# Network: systemd-networkd (the installer writes /etc/systemd/network/20-restream.network); ifupdown stays
# for compatibility but has only the loopback interface.
printf 'auto lo\niface lo inet loopback\n' > "$ROOTFS/etc/network/interfaces"
in_root systemctl disable networking.service >/dev/null 2>&1 || true
in_root systemctl enable systemd-networkd.service systemd-resolved.service systemd-timesyncd.service >/dev/null
# The empty machine-id makes the first start a systemd "first boot"; it must not stop to ask for a locale or keymap.
ln -sf /dev/null "$ROOTFS/etc/systemd/system/systemd-firstboot.service"
install -d -m 0755 "$ROOTFS/etc/systemd/system/systemd-networkd-wait-online.service.d"
cat > "$ROOTFS/etc/systemd/system/systemd-networkd-wait-online.service.d/restream.conf" <<'EOF'
# One connected network card is enough (a server may have unused ports).
[Service]
ExecStart=
ExecStart=/usr/lib/systemd/systemd-networkd-wait-online --any --timeout=120
EOF
# The installer (only active in the live system, see restream-installer.target).
install -m 0755 "$SRC_DIR/deploy/iso/restream-iso-install.sh" "$ROOTFS/usr/local/sbin/restream-iso-install"
install -m 0644 "$SRC_DIR/deploy/iso/restream-iso-installer.service" "$SRC_DIR/deploy/iso/restream-installer.target" \
  "$ROOTFS/etc/systemd/system/"
printf 'Restream %s: being set up on this first start. Log in as root to see the address, user name and password.\nConsole: \\l   IP address: \\4\n\n' "$VERSION" \
  > "$ROOTFS/etc/issue.d/restream.issue"
sed -i 's/}$/,"kind":"appliance-iso"}/' "$ROOTFS/etc/restream-template.json"

# 3. Kernel and initrd for the live system (with live-boot), then a normal initrd for the installed system.
log "Kernel and initrd"
in_root update-initramfs -u -k all >/dev/null
KVER=$(ls "$ROOTFS/lib/modules" | sort -V | tail -1)
cp "$ROOTFS/boot/vmlinuz-$KVER" "$ISO_DIR/live/vmlinuz"
cp "$ROOTFS/boot/initrd.img-$KVER" "$ISO_DIR/live/initrd.img"
in_root apt-get purge -y -qq live-boot live-boot-initramfs-tools >/dev/null
in_root apt-get autoremove -y -qq --purge >/dev/null
in_root update-initramfs -u -k all >/dev/null
if lsinitramfs "$ROOTFS/boot/initrd.img-$KVER" | grep -q 'live/boot'; then echo "installed initrd still has live-boot" >&2; exit 1; fi

log "Cleaning up"
in_root apt-get clean
rm -rf "$ROOTFS"/var/lib/apt/lists/* "$ROOTFS"/tmp/* "$ROOTFS"/var/tmp/*
rm -f "$ROOTFS/usr/sbin/policy-rc.d" "$ROOTFS"/etc/ssh/ssh_host_*
# The snakeoil key pair from the build would be shared by every machine; the installer makes a new one.
rm -f "$ROOTFS/etc/ssl/private/ssl-cert-snakeoil.key" "$ROOTFS/etc/ssl/certs/ssl-cert-snakeoil.pem"
rm -f "$ROOTFS/etc/resolv.conf"; ln -s ../run/systemd/resolve/stub-resolv.conf "$ROOTFS/etc/resolv.conf"
: > "$ROOTFS/etc/machine-id"; rm -f "$ROOTFS/var/lib/dbus/machine-id"
: > "$ROOTFS/etc/fstab"
find "$ROOTFS/var/log" -type f -exec truncate -c -s 0 {} + || true
unmount_all

# 4. The ISO: GRUB for BIOS and UEFI (grub-mkrescue makes a hybrid image that also works from a USB stick).
log "Packing the system (squashfs)"
mksquashfs "$ROOTFS" "$ISO_DIR/live/filesystem.squashfs" -noappend -comp xz -Xbcj x86 -b 1M -quiet \
  -wildcards -e 'proc/*' 'sys/*' 'dev/*' 'run/*' 'tmp/*' 'boot/efi/*'
sed -e "s/@VERSION@/$VERSION/g" -e "s/@CHANNEL@/$CHANNEL/g" "$SRC_DIR/deploy/iso/grub.cfg" > "$ISO_DIR/boot/grub/grub.cfg"
cp "$ROOTFS/etc/restream-template.json" "$ISO_DIR/restream.json"

log "Writing $NAME.iso"
grub-mkrescue -o "$OUT_DIR/$NAME.iso" "$ISO_DIR" -- -volid "RESTREAM" 2>&1 | grep -v '^xorriso : UPDATE' || true
[[ -s "$OUT_DIR/$NAME.iso" ]] || { echo "grub-mkrescue made no ISO" >&2; exit 1; }
(cd "$OUT_DIR" && sha256sum "$NAME.iso" > "$NAME.iso.sha256")
ls -lh "$OUT_DIR/$NAME.iso"
cat "$OUT_DIR/$NAME.iso.sha256"
