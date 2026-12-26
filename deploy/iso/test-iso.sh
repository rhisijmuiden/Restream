#!/usr/bin/env bash
# Tests a built Restream appliance ISO end to end in QEMU, as CI does:
#   1. boots the ISO and installs unattended on an empty 20 GB disk (BIOS);
#   2. boots the installed disk with BIOS: the first start must set Restream up and serve HTTPS;
#   3. boots the same disk with UEFI (OVMF) and checks HTTPS again;
#   4. checks the disk: sign-in details (only URL, user name, password), no installer left behind.
#
#   sudo deploy/iso/test-iso.sh dist/restream-test-debian-13-amd64.iso
#
# Needs qemu-system-x86, qemu-utils, ovmf, xorriso, curl. Uses KVM when /dev/kvm exists (much faster).
set -Eeuo pipefail
ISO=$(realpath "$1")
DIR=$(mktemp -d /var/tmp/restream-iso-test.XXXXXX)
DISK="$DIR/disk.raw"
PORT=8443
QEMU_PID=""
LOOP=""
cleanup() {
  [[ -n "$QEMU_PID" ]] && kill "$QEMU_PID" 2>/dev/null || true
  mountpoint -q "$DIR/mnt" && umount -R "$DIR/mnt"
  [[ -n "$LOOP" ]] && losetup -d "$LOOP" 2>/dev/null || true
  rm -rf "$DIR"
}
trap cleanup EXIT

ACCEL=(-machine accel=tcg); [[ -e /dev/kvm ]] && ACCEL=(-enable-kvm -cpu host)
echo "QEMU acceleration: ${ACCEL[*]}"
QEMU=(qemu-system-x86_64 "${ACCEL[@]}" -m 4096 -smp 2 -display none -no-reboot
      -monitor "unix:$DIR/mon.sock,server,nowait"
      -drive "file=$DISK,format=raw,if=virtio" -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$PORT-:443")

truncate -s 20G "$DISK"
xorriso -osirrox on -indev "$ISO" -extract /live/vmlinuz "$DIR/vmlinuz" -extract /live/initrd.img "$DIR/initrd.img" >/dev/null 2>&1
xorriso -osirrox on -indev "$ISO" -extract /boot/grub/grub.cfg "$DIR/grub.cfg" >/dev/null 2>&1
# The kernel options of the ISO's own menu, plus the unattended answers.
CMDLINE=$(sed -n 's#^ *linux /live/vmlinuz ##p' "$DIR/grub.cfg" | head -1 | sed 's/ quiet loglevel=3//')
CMDLINE="$CMDLINE console=tty0 console=ttyS0,115200n8 restream.auto=1 restream.disk=/dev/vda restream.rootpw=ci-Restream-1 restream.email=ci@restream.local restream.finish=poweroff"

wait_log() { # wait_log <file> <pattern> <fail-pattern> <seconds>
  local i
  for ((i = 0; i < $4; i += 5)); do
    grep -aq "$2" "$1" 2>/dev/null && return 0
    grep -aq "$3" "$1" 2>/dev/null && return 1
    kill -0 "$QEMU_PID" 2>/dev/null || { grep -aq "$2" "$1"; return; }
    sleep 5
  done
  return 1
}
https_ok() { # https_ok <seconds>
  local i
  for ((i = 0; i < $1; i += 5)); do
    if curl -kfsS --max-time 5 "https://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then return 0; fi
    kill -0 "$QEMU_PID" 2>/dev/null || return 1
    sleep 5
  done
  return 1
}
# A clean ACPI shutdown, so the guest writes everything to the disk before it is checked.
stop_vm() {
  local i
  python3 -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1]); s.sendall(b"system_powerdown\n")' "$DIR/mon.sock" || true
  for ((i = 0; i < 180; i++)); do kill -0 "$QEMU_PID" 2>/dev/null || break; sleep 1; done
  kill "$QEMU_PID" 2>/dev/null || true
  wait "$QEMU_PID" 2>/dev/null || true
  QEMU_PID=""
}

echo "== 1. Unattended install from the ISO"
"${QEMU[@]}" -cdrom "$ISO" -kernel "$DIR/vmlinuz" -initrd "$DIR/initrd.img" -append "$CMDLINE" \
  -serial "file:$DIR/install.log" &
QEMU_PID=$!
if ! wait_log "$DIR/install.log" 'RESTREAM-INSTALL-OK' 'RESTREAM-INSTALL-FAILED' 2400; then
  tail -n 120 "$DIR/install.log" | sed 's/\x1b\[[0-9;]*[a-zA-Z]//g'; echo "install failed"; exit 1
fi
wait "$QEMU_PID" 2>/dev/null || true; QEMU_PID=""
grep -a '==>' "$DIR/install.log" | sed 's/\x1b\[[0-9;]*[a-zA-Z]//g'

echo "== 2. First start of the installed disk (BIOS)"
"${QEMU[@]}" -serial "file:$DIR/boot-bios.log" &
QEMU_PID=$!
if ! https_ok 1500; then
  tail -n 150 "$DIR/boot-bios.log" | sed 's/\x1b\[[0-9;]*[a-zA-Z]//g'; echo "no HTTPS after the first start (BIOS)"; exit 1
fi
curl -kfsS "https://127.0.0.1:$PORT/api/health"; echo
curl -kfsS -o /dev/null -w 'HTTPS / %{http_code}\n' "https://127.0.0.1:$PORT/"
sleep 30  # let the first start finish its last steps
stop_vm

echo "== 3. Boot with UEFI (OVMF)"
first_file() { local f; for f in "$@"; do [[ -f "$f" ]] && { echo "$f"; return 0; }; done; echo "none of: $*" >&2; return 1; }
OVMF_CODE=$(first_file /usr/share/OVMF/OVMF_CODE_4M.fd /usr/share/OVMF/OVMF_CODE.fd)
OVMF_VARS_SRC=$(first_file /usr/share/OVMF/OVMF_VARS_4M.fd /usr/share/OVMF/OVMF_VARS.fd)
cp "$OVMF_VARS_SRC" "$DIR/vars.fd"
"${QEMU[@]}" -drive "if=pflash,format=raw,readonly=on,file=$OVMF_CODE" -drive "if=pflash,format=raw,file=$DIR/vars.fd" \
  -serial "file:$DIR/boot-uefi.log" &
QEMU_PID=$!
if ! https_ok 900; then
  tail -n 150 "$DIR/boot-uefi.log" | sed 's/\x1b\[[0-9;]*[a-zA-Z]//g'; echo "no HTTPS with UEFI"; exit 1
fi
echo "UEFI boot serves HTTPS"
stop_vm

echo "== 4. The installed disk"
LOOP=$(losetup -fP --show "$DISK")
mkdir -p "$DIR/mnt"
mount -o ro "${LOOP}p3" "$DIR/mnt"
M="$DIR/mnt"
echo "Sign-in details (test machine only):"; cat "$M/root/restream-credentials.txt"
[[ $(wc -l < "$M/root/restream-credentials.txt") -eq 3 ]] || { echo "expected exactly URL, username and password"; exit 1; }
grep -q 'ci@restream.local' "$M/root/restream-credentials.txt"
check() { local what=$1; shift; if "$@"; then echo "ok: $what"; else echo "FAILED: $what"; exit 1; fi; }
check "first start finished" test ! -e "$M/etc/restream/firstboot-pending"
check "installer removed" test ! -e "$M/usr/local/sbin/restream-iso-install"
check "installer unit removed" test ! -e "$M/etc/systemd/system/restream-iso-installer.service"
check "machine-id made" test -s "$M/etc/machine-id"
check "network configured" test -f "$M/etc/systemd/network/20-restream.network"
check "root password set" grep -q '^root:\$' "$M/etc/shadow"
check "install log is root-only" test "$(stat -c %a "$M/var/log/restream-iso-install.log")" = 600
check "SSH host keys made" compgen -G "$M/etc/ssh/ssh_host_*_key"
check "own snakeoil key" test -s "$M/etc/ssl/private/ssl-cert-snakeoil.key"
mount -o ro "${LOOP}p2" "$M/boot/efi"
check "UEFI fallback loader" test -f "$M/boot/efi/EFI/BOOT/BOOTX64.EFI"
umount "$M/boot/efi"
echo "Appliance ISO installs, boots with BIOS and UEFI and sets itself up."
