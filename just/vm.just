playwright_image := "mcr.microsoft.com/playwright:v1.49.1-noble"
harness := env("CMTEST_HARNESS", root / "test/browser")

_qemu := '''
out=$1
[ "${2:-}" = keep ] && snapshot= || snapshot=-snapshot
[ -e "$out/vars.fd" ] || cp /usr/share/edk2/ovmf/OVMF_VARS.fd "$out/vars.fd"
exec qemu-kvm -name cmtest-host -machine q35,accel=kvm -cpu "${CMTEST_CPU:-host}" -smp 2 -m 2048 $snapshot \
    -drive if=pflash,format=raw,readonly=on,file=/usr/share/edk2/ovmf/OVMF_CODE.fd \
    -drive if=pflash,format=raw,file="$out/vars.fd" \
    -drive if=virtio,format=raw,file="$out/disk.raw" \
    -netdev user,id=n0,hostfwd=tcp:127.0.0.1:29090-:9090,hostfwd=tcp:127.0.0.1:29022-:22 \
    -device virtio-net-pci,netdev=n0 \
    -netdev user,id=n1,net=10.0.3.0/24,hostfwd=tcp:127.0.0.1:29122-:22 -device virtio-net-pci,netdev=n1 \
    -device qemu-xhci,id=usb \
    -drive if=none,id=usb1,driver=null-co,read-zeroes=on,size=1M -device usb-storage,bus=usb.0,port=1,drive=usb1,serial=cmtest1 \
    -drive if=none,id=usb2,driver=null-co,read-zeroes=on,size=1M -device usb-storage,bus=usb.0,port=2,drive=usb2,serial=cmtest2 \
    -display none -serial file:"$out/console.log" -monitor none
'''

[group('vm')]
vm-build rpmdir outdir key variant="networkd":
    #!/usr/bin/env bash
    set -euo pipefail
    echo "the test host as a disk image from the RPMs in $1, root logs in with $3; the variant $4 is networkd, or nm"
    echo "with NetworkManager and firewalld (see test/vm/Containerfile); give each variant an outdir of its own, and"
    echo "some 5 GB of /var while it is built"
    cd {{ quote(invocation_directory()) }}
    rpm=$(realpath "$1") out=$(realpath -m "$2") key=$(realpath "$3") variant=$4
    sudo=(); (( EUID == 0 )) || sudo=(sudo)
    ctx=$(mktemp -d)
    trap 'rm -rf "$ctx"' EXIT
    cp {{ quote(root / "test/vm/Containerfile") }} "$rpm"/*.{noarch,"$(uname -m)"}.rpm "$ctx/"
    "${sudo[@]}" podman build --build-arg VARIANT="$variant" -t localhost/cmtest-host:"$variant" "$ctx"
    "${sudo[@]}" mkdir -p "$out"
    "${sudo[@]}" cp "$key" "$out/root.pub"
    "${sudo[@]}" rm -f "$out/disk.raw"
    "${sudo[@]}" truncate -s 12G "$out/disk.raw"
    "${sudo[@]}" podman run --rm --privileged --pid=host --security-opt label=type:unconfined_t \
        -v /dev:/dev -v /var/lib/containers:/var/lib/containers -v "$out":/output \
        localhost/cmtest-host:"$variant" \
        bootc install to-disk --generic-image --via-loopback --filesystem xfs --wipe \
            --karg console=ttyS0,115200 --root-ssh-authorized-keys /output/root.pub /output/disk.raw
    "${sudo[@]}" chown -R "$(id -u):$(id -g)" "$out"

[group('vm')]
vm-run outdir keep="":
    #!/usr/bin/env bash
    set -euo pipefail
    echo "the test host with 2 GiB: Cockpit on 127.0.0.1:29090, SSH on 127.0.0.1:29022, and SSH on 127.0.0.1:29122 through a"
    echo "second card, to look at it when a test has cut the first one off; nothing is written to the disk image, each"
    echo "start is from the image as vm-build made it, unless keep=keep"
    cd {{ quote(invocation_directory()) }}
    exec sh -c {{ quote(_qemu) }} sh "$(realpath "$1")" "$2"

[group('vm')]
vm-deploy key:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "dist/, dist-storage/, dist-image/ and dist-nftables/ on the test host, before the installed packages: in ~/.local/share/cockpit of root and of every user"
    key=$(cd {{ quote(invocation_directory()) }} && realpath "$1")
    for pair in dist:machined dist-storage:storage dist-image/extensions:extensions dist-image/system-image:system-image dist-nftables:nftables; do
        name=${pair##*:}
        tar -C "${pair%%:*}" -c . | ssh -q -i "$key" -p 29022 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes root@127.0.0.1 "
            set -e
            rm -rf /root/.local/share/cockpit/$name && mkdir -p /root/.local/share/cockpit/$name && tar -C /root/.local/share/cockpit/$name -x
            for home in /home/*; do
                [ -d \"\$home\" ] || continue
                mkdir -p \"\$home/.local/share/cockpit\"
                rm -rf \"\$home/.local/share/cockpit/$name\"
                cp -r /root/.local/share/cockpit/$name \"\$home/.local/share/cockpit/$name\"
                chown -R --reference=\"\$home\" \"\$home/.local\"
            done"
    done

[group('vm')]
vm-ci rpmdir workdir *groups:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "what CI runs: the test host from the RPMs in $1, booted with the QEMU of Fedora in a container, and vm-check on it"
    echo "(all groups for the networkd test host unless some are named); needs KVM, podman and sudo without a password"
    cd {{ quote(invocation_directory()) }}
    rpms=$(realpath "$1")
    mkdir -p "$2"
    work=$(realpath "$2")
    shift 2
    groups=${*:-firewall network containers vms extensions units sysimage sysupdate guests limited reboot}
    cd {{ quote(root) }}
    [ -w /dev/kvm ] || { echo "/dev/kvm is not there, or not for $(id -un)" >&2; exit 2; }
    sudo -n true 2>/dev/null || { echo "sudo has to work without asking for a password" >&2; exit 2; }
    [ -e "$work/key" ] || ssh-keygen -q -t ed25519 -N "" -f "$work/key"
    image=nocloud_alpine-3.22.0-x86_64-uefi-cloudinit-r0.qcow2
    sha512=2ebfc0d515dee0b8a0732d77c99f050bf2a413a5d6bc3634ac94cb48f7b31a3e59431f732810edccf4b39cc0045275a947496aff534804f2cac6e7e9d63c7c74
    if ! echo "$sha512  $work/alpine-cloud.qcow2" | sha512sum -c --status 2>/dev/null; then
        curl -fsSL --retry 3 -o "$work/alpine-cloud.qcow2" "https://dl-cdn.alpinelinux.org/alpine/v3.22/releases/cloud/$image"
        echo "$sha512  $work/alpine-cloud.qcow2" | sha512sum -c --quiet
    fi
    (cd "$work" && sha256sum alpine-cloud.qcow2 > SHA256SUMS)

    echo "== building the test host"
    just vm-build "$rpms" "$work/vm" "$work/key.pub"

    echo "== starting the test host"
    podman rm -f cmtest-qemu >/dev/null 2>&1 || true
    trap 'podman logs cmtest-qemu > "$work/qemu.log" 2>&1; podman rm -f cmtest-qemu >/dev/null 2>&1' EXIT
    trap 'exit 130' INT TERM
    guest_cpu=host
    if grep -qw hypervisor /proc/cpuinfo; then
        echo "KVM in the test host hangs now and then on a runner that is a VM itself, so the VMs in the test host are emulated"
        guest_cpu=host,-svm,-vmx
    fi
    podman run -d --name cmtest-qemu --network host --device /dev/kvm -e CMTEST_CPU=$guest_cpu --security-opt label=disable \
        -v "$work/vm:/vm" registry.fedoraproject.org/fedora:45 \
        sh -c 'dnf -y -q install qemu-kvm-core edk2-ovmf >/dev/null && exec sh -c "$1" sh /vm' sh {{ quote(_qemu) }} >/dev/null
    ssh="ssh -q -i $work/key -p 29022 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o ConnectTimeout=5 root@127.0.0.1"
    up=
    for i in $(seq 180); do
        if $ssh true < /dev/null 2>/dev/null; then up=yes; break; fi
        [ "$(podman inspect -f '{{{{.State.Running}}' cmtest-qemu 2>/dev/null)" = true ] || break
        sleep 5
    done
    [ -n "$up" ] || { echo "the test host did not come up:" >&2; podman logs cmtest-qemu >&2; tail -40 "$work/vm/console.log" >&2; exit 1; }
    cpu=$(sed -n 's/^model name[[:space:]]*: //p' /proc/cpuinfo | head -1)
    nested=$($ssh 'if [ -c /dev/kvm ] && grep -qwE "vmx|svm" /proc/cpuinfo; then echo yes; else echo no; fi' < /dev/null)
    echo "the runner has $(nproc) $cpu; KVM for the VMs in the test host: $nested"

    echo "== the browser"
    (cd {{ quote(harness) }} && npm ci --no-audit --no-fund)
    podman pull -q {{ playwright_image }} >/dev/null
    CMTEST_IMAGE_FILE="$work/alpine-cloud.qcow2" just vm-check -n "$work/key" $groups

[group('browser')]
pw-vm script:
    #!/usr/bin/env bash
    set -euo pipefail
    cd {{ quote(harness) }}
    modules=$(realpath node_modules)
    run=$(mktemp -d)
    relay='const n=require("net"),[from,to]=process.argv.slice(1).map(a=>/^[0-9]+$/.test(a)?{port:+a,host:"127.0.0.1"}:{path:a});n.createServer(c=>{const u=n.connect(to);c.pipe(u);u.pipe(c);c.on("error",()=>u.destroy());u.on("error",()=>c.destroy());c.on("close",()=>u.destroy());u.on("close",()=>c.destroy())}).listen(from)'
    node -e "$relay" "$run/ck.sock" 29090 &
    relay_pid=$!
    trap 'kill $relay_pid 2>/dev/null; rm -rf "$run"' EXIT
    for i in $(seq 50); do [ ! -S "$run/ck.sock" ] || break; sleep 0.1; done
    podman run --pull=never --rm --name cmtest-pw --network=none --userns=keep-id --security-opt label=disable \
        -e CMTEST_URL=https://127.0.0.1:29090 -e CMTEST_USER -e CMTEST_PASSWORD -e CMTEST_BRIDGE -e CMTEST_STEPS \
        -e CMTEST_IMAGE_URL -e CMTEST_IMAGE -e CMTEST_ISO -e CMTEST_SSH_KEY -e CMTEST_MACHINES \
        -v "$run/ck.sock:/ck.sock" -v "$PWD":/w -v "$modules":"$modules":ro -w /w {{ playwright_image }} \
        sh -c 'node -e "$1" 29090 /ck.sock & shift; sleep 0.5; exec node "$@"' sh "$relay" /w/"$1"

[group('browser')]
pw-local script:
    #!/usr/bin/env bash
    set -uo pipefail
    cd {{ quote(harness) }}
    modules=$(realpath node_modules)
    systemctl --user stop cmtest-cockpit 2>/dev/null; sleep .5
    systemd-run --user -q --unit=cmtest-cockpit --collect systemd-socket-activate -E XDG_RUNTIME_DIR -E DBUS_SESSION_BUS_ADDRESS \
        -E HOME -E USER -E PATH -E LANG -l "$XDG_RUNTIME_DIR/cmtest-cockpit.sock" /usr/libexec/cockpit-ws --no-tls --local-session=cockpit-bridge
    sleep 1
    proxy='const n=require("net");n.createServer(c=>{const u=n.connect("/ck.sock");c.pipe(u);u.pipe(c);c.on("error",()=>u.destroy());u.on("error",()=>c.destroy())}).listen(9999,"127.0.0.1")'
    podman run --pull=never --rm --name cmtest-pw --network=none --userns=keep-id --security-opt label=disable \
        -e CMTEST_LIVE_HOST -e CMTEST_STEPS -v "$XDG_RUNTIME_DIR/cmtest-cockpit.sock:/ck.sock" -v "$PWD":/w \
        -v "$modules":"$modules":ro -w /w {{ playwright_image }} sh -c 'node -e "$1" & shift; exec node "$@"' sh "$proxy" /w/"$1"
    rc=$?
    systemctl --user stop cmtest-cockpit 2>/dev/null
    exit $rc

[group('vm')]
vm-check *args:
    #!/bin/sh
    set -u

    top={{ quote(root) }}
    cd {{ quote(invocation_directory()) }}
    deploy=yes
    if [ "${1:-}" = -n ]; then deploy=no; shift; fi
    if [ $# -lt 1 ] || [ ! -r "$1" ]; then
        cat >&2 <<'USAGE'
    usage: just vm-check [-n] KEY [GROUP...]
      KEY    the private key for root on the test host, as given to vm-build
      GROUP  firewall, network (both when none is named), containers, vms, extensions, units, sysimage, sysupdate, guests, limited, reboot, foreign, or clean to
             only remove what tests left behind.  containers needs the test host to reach docker.io.  vms serves a disk
             image to the test host from here: CMTEST_IMAGE_FILE, by default alpine-cloud.qcow2 next to KEY, an
             Alpine cloud image with cloud-init (see vm-ci).  limited looks at every page as "viewer", who has no
             administrative access.  foreign is for the nm test host (vm-build VARIANT), where NetworkManager and
             firewalld run; the other groups are for the networkd one.
      -n     do not put the builds of dist/, dist-storage/, dist-image/ and dist-nftables/ on the test host first
    The pages are used as the ordinary user "admin", who asks for administrative access, when the test host has
    that user, and as root on a test host from before there was one.  CMTEST_USER and CMTEST_PASSWORD name
    someone else.
    USAGE
        exit 2
    fi
    key=$(realpath "$1"); shift
    cd "$top"
    groups=${*:-firewall network}
    harness=${CMTEST_HARNESS:-$top/test/browser}
    URL=https://127.0.0.1:29090
    image_file=${CMTEST_IMAGE_FILE:-$(dirname "$key")/alpine-cloud.qcow2}
    image_port=8008
    image_pid=/tmp/cmtest-image-server.$(id -u).pid

    vmport() { port=$1; shift; ssh -q -i "$key" -p "$port" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o IdentitiesOnly=yes -o ConnectTimeout=5 root@127.0.0.1 "$@"; }
    vm() { vmport 29022 "$@"; }
    vm2() { vmport 29122 "$@"; }

    die() { echo "FAIL  $*" >&2; exit 1; }
    note() { echo; echo "== $*"; }

    page() {
        note "$1: ${2:-}"
        CMTEST_STEPS="${2:-}" just pw-vm "$1" < /dev/null || die "$1 ${2:-}"
    }

    host() {
        what=$1; shift
        if vm "$@" < /dev/null; then echo "ok        $what"; else die "$what"; fi
    }

    soon() {
        what=$1; shift
        for i in $(seq 60); do
            if vm "$@" < /dev/null 2>/dev/null; then echo "ok        $what"; return; fi
            sleep 0.5
        done
        die "$what"
    }

    web() {
        for i in $(seq 60); do
            if curl -ksS -m 5 -o /dev/null "$URL/" 2>/dev/null; then echo "ok        Cockpit answers"; return; fi
            sleep 0.5
        done
        die "Cockpit does not answer on $URL"
    }

    traffic() {
        vm sh /run/cmtest/fwnet2.sh expect || die "traffic is not filtered as it should be"
    }

    rules() { vm 'nft -s list table inet cockpit_nftables 2>&1' < /dev/null; }

    undone() {
        vm2 systemctl -q is-active "$1.timer" < /dev/null || die "the undo is not armed: $1.timer"
        echo "ok        the undo is armed"
        for i in $(seq 90); do
            if ! vm2 systemctl -q is-active "$1.timer" "$1.service" < /dev/null; then
                vm2 "! systemctl -q is-failed $1.service" < /dev/null || die "the undo failed: $(vm2 journalctl -n 20 --no-pager -o cat -u "$1.service" < /dev/null)"
                vm2 test ! -e "$2" < /dev/null || die "the undo left $2 behind"
                echo "ok        the host has undone the change"
                return
            fi
            sleep 0.5
        done
        die "the undo did not run: $1"
    }

    cleanup() {
        trap - EXIT INT TERM
        note "cleaning up"
        podman kill cmtest-pw >/dev/null 2>&1
        [ ! -r "$image_pid" ] || { kill "$(cat "$image_pid")" 2>/dev/null; rm -f "$image_pid"; }
        for port in 29122 29022; do
            vmport $port sh -s <<'EOF' && return 0
    systemctl stop 'cockpit-*-rollback.timer' 'cockpit-*-rollback.service' 2>/dev/null
    ! findmnt -n -S transient /etc >/dev/null || umount -l /etc
    rm -rf /run/confexts/cmtest-full /run/cockpit-nftables/zones-rollback* /run/cockpit-machined/net-rollback*
    [ ! -e /run/cmtest/fwnet2.sh ] || sh /run/cmtest/fwnet2.sh down
    [ ! -e /run/cmtest/forget.sh ] || sh /run/cmtest/forget.sh < /dev/null
    nft delete table inet cockpit_nftables 2>/dev/null
    nft delete table ip cmtest_log 2>/dev/null
    systemctl stop cockpit-nftables.service 2>/dev/null
    systemctl disable cockpit-nftables.service 2>/dev/null
    rm -f /etc/nftables/cockpit-nftables.nft /run/cockpit-nftables/zones.nft /run/cockpit-nftables/zones.check /etc/systemd/system/cockpit-nftables.service
    systemctl daemon-reload
    rm -rf /etc/systemd/network/*cmtest* /run/systemd/network/*cmtest* /etc/systemd/network/*-cockpit-enp0s* /run/systemd/network/*-cockpit-enp0s* \
        /usr/lib/systemd/network/*cmtest* 2>/dev/null
    if systemctl -q is-active NetworkManager; then
        rm -f /usr/lib/NetworkManager/system-connections/cmtest-* /etc/NetworkManager/system-connections/cmtest-* \
            /etc/NetworkManager/system-connections/cockpit-cmtest-* /run/NetworkManager/system-connections/cockpit-cmtest-* \
            /etc/NetworkManager/system-connections/5e1f3c2a-7d4b-4c1e-9a6f-0c0de0000001.nmmeta
        nmcli connection reload
        nmcli -t -f NAME connection show | grep -E '^(cockpit-)?cmtest-' | while read -r c; do nmcli connection delete "$c" >/dev/null 2>&1; done
        for dev in enp0s2 enp0s3; do
            c=$(nmcli -g GENERAL.CONNECTION device show "$dev" 2>/dev/null)
            [ -z "$c" ] || nmcli connection modify --temporary "$c" ipv4.method auto ipv4.addresses "" ipv4.gateway "" ipv4.routes "" ipv6.method auto ipv6.routes "" 2>/dev/null
            nmcli device reapply "$dev" >/dev/null 2>&1
        done
    fi
    ip rule del priority 100 2>/dev/null
    systemctl unmask --runtime systemd-networkd.service systemd-networkd.socket systemd-networkd-varlink.socket systemd-networkd-varlink-metrics.socket systemd-networkd-resolve-hook.socket 2>/dev/null
    systemctl start systemd-networkd.service 2>/dev/null
    for link in $(ip -o link | sed -n 's/^[0-9]*: \(cmtest-[^:@]*\).*/\1/p'); do ip link del "$link" 2>/dev/null; done
    for ns in $(ip netns | sed -n 's/^\(cmtest-[^ ]*\).*/\1/p'); do ip netns del "$ns"; done
    networkctl reload
    systemctl stop 'cmtest-*' 2>/dev/null
    for p in /usr/bin/bootc /usr/bin/skopeo /sysroot/ostree/deploy /usr/lib/os-release; do ! findmnt -n $p >/dev/null || umount $p; done
    if [ -d /var/tmp/cmtest-sysupdate ]; then
        rm -f /etc/sysupdate.d/cmtest-*.transfer
        rmdir /etc/sysupdate.d 2>/dev/null
        /usr/lib/systemd/systemd-sysupdate cleanup 2>/dev/null
        losetup -j /var/tmp/cmtest-sysupdate/disk.img | cut -d: -f1 | while read -r loop; do losetup -d "$loop"; done
    fi
    ! mountpoint -q /var/tmp/cmtest-storage/at || umount -l /var/tmp/cmtest-storage/at
    rm -f /usr/local/bin/smartctl
    losetup -j /var/tmp/cmtest-storage/idle.raw 2>/dev/null | cut -d: -f1 | while read -r loop; do losetup -d "$loop"; done
    rm -rf /etc/cmtest /etc/ssh/ssh_host_cmtest_key
    rm -rf /etc/systemd/system/cmtest-* /etc/systemd/system/systemd-timedated.service.d/cmtest.conf
    rmdir /etc/systemd/system/systemd-timedated.service.d 2>/dev/null
    if ls -d /var/lib/confexts/cmtest-* >/dev/null 2>&1 || systemd-confext status --json=short | grep -q cmtest-; then
        systemd-confext unmerge 2>/dev/null
        rm -rf /var/lib/confexts/cmtest-* /run/confexts/cmtest-* /etc/systemd/confext.conf.d/cmtest.conf
        [ ! -e /var/lib/extensions.mutable/cmtest ] || rm -rf /var/lib/extensions.mutable
        systemd-confext refresh 2>/dev/null
        networkctl reload
    fi
    if ls -d /var/lib/extensions/cmtest-* >/dev/null 2>&1 || systemd-sysext status --json=short | grep -q cmtest-; then
        rm -rf /etc/extensions/cmtest-* /run/extensions/cmtest-* /var/lib/extensions/cmtest-* /var/lib/extensions.d/cmtest-* /etc/sysupdate.cmtest.d
        systemd-sysext refresh 2>/dev/null
    fi
    systemctl kill -s KILL 'systemd-vmspawn@cmtest-*' 2>/dev/null
    for m in $(machinectl list --no-legend 2>/dev/null | awk '$1 ~ /^cmtest-/ {print $1}'); do machinectl terminate "$m" 2>/dev/null; done
    systemctl stop 'systemd-nspawn@cmtest-*' 'systemd-vmspawn@cmtest-*' 2>/dev/null
    systemctl disable 'systemd-nspawn@cmtest-*' 'systemd-vmspawn@cmtest-*' 2>/dev/null
    ! mountpoint -q /var/lib/cockpit-machined/disks/cmtest-full || umount -l /var/lib/cockpit-machined/disks/cmtest-full
    ! mountpoint -q /var/tmp/cmtest-used || umount -l /var/tmp/cmtest-used
    ! mountpoint -q /var/lib/cockpit-machined/snapshots/cmtest-alp || umount -l /var/lib/cockpit-machined/snapshots/cmtest-alp
    [ -e /sys/bus/usb/drivers/hub/2-0:1.0 ] || echo 2-0:1.0 2>/dev/null > /sys/bus/usb/drivers/hub/bind
    for f in /var/lib/machines/cmtest-* /var/lib/machines/.#cmtest-*; do [ ! -e "$f" ] || { chattr -i "$f" 2>/dev/null; rm -rf -- "$f"; }; done
    rm -rf /etc/systemd/nspawn/cmtest-*.nspawn /etc/systemd/system/systemd-nspawn@cmtest-*.service.d /etc/systemd/system/systemd-vmspawn@cmtest-*.service.d \
        /var/lib/cockpit-machined/images/cmtest-* /var/lib/cockpit-machined/creating/cmtest-* /var/lib/cockpit-machined/disks/cmtest-* /var/lib/cockpit-machined/snapshots/cmtest-*
    if grep -qs cmtest /var/lib/cockpit-machined/backup/config.json; then /usr/libexec/cockpit-machined-helper backup off; fi
    rm -rf /var/tmp/cmtest-*
    systemctl daemon-reload
    systemctl reset-failed 'cmtest-*' 'cockpit-*-rollback.*' 'systemd-nspawn@cmtest-*' 'systemd-vmspawn@cmtest-*' 2>/dev/null
    for d in /run/cockpit-machined/downloads/cmtest-*; do [ -d "$d" ] && systemctl stop "$(cat "$d/unit")" 2>/dev/null; rm -rf "$d"; done
    rm -rf /run/cmtest /run/cmtest-fwnet2 /var/lib/cockpit-machined/notify.json /etc/pki/rpm-gpg/RPM-GPG-KEY-fedora-99-primary
    [ ! -e /etc/pki/ca-trust/source/anchors/cmtest.pem ] || { rm /etc/pki/ca-trust/source/anchors/cmtest.pem; update-ca-trust; }
    true
    EOF
        done
        echo "FAIL  the test host could not be cleaned up: it does not answer on either card" >&2
        return 1
    }

    leftovers() {
        vm sh -s <<'EOF'
    links=$(ip -o link) && namespaces=$(ip netns) && tables=$(nft list tables) &&
        units=$(systemctl list-units --all --no-legend --plain 'cmtest-*' 'cockpit-*-rollback.*') || exit 3
    {
        printf '%s\n' "$links" | sed -n 's/^[0-9]*: \(cmtest-[^:@]*\).*/interface \1/p'
        printf '%s\n' "$namespaces" | sed -n 's/^\(cmtest-[^ ]*\).*/namespace \1/p'
        printf '%s\n' "$tables" | sed -n 's/^table inet cockpit_nftables$/the firewall/p; s/^table ip cmtest_log$/&/p'
        ls -d /etc/nftables/cockpit-nftables.nft /run/cockpit-nftables/zones.nft /etc/systemd/system/cockpit-nftables.service \
            /etc/systemd/network/*cmtest* /run/systemd/network/*cmtest* /etc/systemd/network/*-cockpit-enp0s* /run/systemd/network/*-cockpit-enp0s* \
            /run/cockpit-nftables/zones-rollback /run/cockpit-machined/net-rollback /run/cmtest /run/cmtest-fwnet2 \
            /var/lib/machines/cmtest-* /var/lib/machines/.#cmtest-* /etc/systemd/nspawn/cmtest-* /etc/systemd/system/systemd-nspawn@cmtest-* \
            /etc/systemd/system/systemd-vmspawn@cmtest-* /var/lib/cockpit-machined/images/cmtest-* /var/lib/cockpit-machined/disks/cmtest-* \
            /var/lib/cockpit-machined/snapshots/cmtest-* /var/lib/cockpit-machined/backup /var/tmp/cmtest-* /run/cockpit-machined/downloads/cmtest-* /etc/extensions/cmtest-* /run/extensions/cmtest-* \
            /etc/containers/systemd/cmtest-* /var/home/admin/cmtest-* /var/home/admin/.config/containers/systemd/cmtest-* \
            /var/lib/extensions/cmtest-* /var/lib/extensions.d/cmtest-* /etc/sysupdate.cmtest.d /etc/sysupdate.d/cmtest-* /usr/share/cmtest \
            /var/lib/confexts/cmtest-* /run/confexts/cmtest-* /etc/systemd/confext.conf.d/cmtest.conf /var/lib/extensions.mutable/cmtest /etc/cmtest \
            /etc/systemd/system/cmtest-* /etc/systemd/system/systemd-timedated.service.d/cmtest.conf \
            /etc/pki/rpm-gpg/RPM-GPG-KEY-fedora-99-primary /etc/pki/ca-trust/source/anchors/cmtest.pem 2>/dev/null
        machinectl list --no-legend 2>/dev/null | awk '$1 ~ /^cmtest-/ {print "machine " $1}'
        printf '%s\n' "$units" | sed '/^$/d; s/ .*//'
        ! systemctl -q is-active cockpit-nftables.service || echo "cockpit-nftables.service, which is active"
    } | sed 's/^/    /'
    EOF
    }

    firewall() {
        set -e
        note "the kernel soon forgets closed connections, as one that gets the port of one of them while the firewall is off is invalid to it later"
        vm 'modprobe -a nf_conntrack nf_log_syslog && sysctl -q -w net.netfilter.nf_conntrack_tcp_timeout_time_wait=1 net.netfilter.nf_conntrack_log_invalid=255' < /dev/null
        note "namespaces a and b behind the host, and listeners"
        vm 'mkdir -p /run/cmtest && cat > /run/cmtest/fwnet2.sh' <<'FWNET2'
    #!/bin/sh
    set -u

    LISTEN='
    import socket, sys
    s = socket.socket()
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind(("0.0.0.0", int(sys.argv[1])))
    s.listen(16)
    while True:
        c, peer = s.accept()
        try:
            c.sendall((peer[0] + "\n").encode())
        except OSError:
            pass
        c.close()
    '

    PROBE='
    import socket, sys
    try:
        c = socket.create_connection((sys.argv[1], int(sys.argv[2])), timeout=3)
    except OSError:
        print("closed")
        sys.exit(0)
    if len(sys.argv) > 3:
        c.settimeout(3)
        try:
            print("from=" + c.makefile().readline().strip())
        except OSError:
            print("from=")
    else:
        print("open")
    '

    state=/run/cmtest-fwnet2

    case "$1" in
    up)
        mkdir -p $state
        sysctl -n net.ipv4.ip_forward > $state/ip_forward
        sysctl -q -w net.ipv4.ip_forward=1
        for n in a b; do
            [ $n = a ] && net=248 || net=247
            ip netns add cmtest-ns$n
            ip link add cmtest-v${n}0 type veth peer name eth0 netns cmtest-ns$n
            ip addr add 172.31.$net.1/24 dev cmtest-v${n}0
            ip link set cmtest-v${n}0 up
            ip -n cmtest-ns$n addr add 172.31.$net.2/24 dev eth0
            ip -n cmtest-ns$n link set eth0 up
            ip -n cmtest-ns$n link set lo up
            ip -n cmtest-ns$n route add default via 172.31.$net.1
            systemd-run --quiet --collect --unit=cmtest-listen-$n -p NetworkNamespacePath=/run/netns/cmtest-ns$n python3 -c "$LISTEN" 8081
        done
        systemd-run --quiet --collect --unit=cmtest-listen-host python3 -c "$LISTEN" 8080
        for i in $(seq 50); do
            if ss -Hltn 'sport = :8080' | grep -q . &&
               ip netns exec cmtest-nsa ss -Hltn 'sport = :8081' | grep -q . &&
               ip netns exec cmtest-nsb ss -Hltn 'sport = :8081' | grep -q .; then exit 0; fi
            sleep 0.1
        done
        echo "the listeners did not start" >&2
        exit 1
        ;;
    down)
        systemctl stop cmtest-listen-a cmtest-listen-b cmtest-listen-host 2>/dev/null
        for n in a b; do ip link del cmtest-v${n}0 2>/dev/null; ip netns del cmtest-ns$n 2>/dev/null; done
        if [ -e $state/ip_forward ]; then sysctl -q -w net.ipv4.ip_forward="$(cat $state/ip_forward)"; fi
        rm -rf $state
        ;;
    a|b)
        n=$1; shift
        ip netns exec cmtest-ns$n "$@"
        ;;
    expect)
        rc=0
        while read -r from to port want; do
            case "$from" in ''|'#'*) continue;; esac
            case "$to" in
            host) [ $from = a ] && addr=172.31.248.1 || addr=172.31.247.1;;
            a) addr=172.31.248.2;;
            b) addr=172.31.247.2;;
            *) addr=$to;;
            esac
            case "$want" in from=*) peer=peer;; *) peer=;; esac
            got=$(ip netns exec cmtest-ns$from python3 -c "$PROBE" $addr $port $peer < /dev/null)
            if [ "$got" = "$want" ]; then
                echo "ok        $from -> $to:$port $got"
            else
                echo "MISMATCH  $from -> $to:$port is $got, and should be $want"
                rc=1
            fi
        done
        exit $rc
        ;;
    *)
        echo "usage: sh fwnet2.sh up|down|a CMD...|b CMD...|expect" >&2
        exit 2
        ;;
    esac
    FWNET2
        vm sh /run/cmtest/fwnet2.sh up < /dev/null
        all_open() {
            traffic <<'EOF'
    a host 22 open
    a host 8080 from=172.31.248.2
    b host 8080 from=172.31.247.2
    a b 8081 from=172.31.248.2
    b a 8081 from=172.31.247.2
    EOF
        }
        no_firewall() {
            host "the firewall is not loaded" '! nft list table inet cockpit_nftables 2>/dev/null'
            host "the unit that loads the firewall at boot is not active" '! systemctl -q is-active cockpit-nftables.service'
            host "no file of the firewall is left" '! ls /etc/nftables/cockpit-nftables.nft /run/cockpit-nftables/zones.nft /etc/systemd/system/cockpit-nftables.service 2>/dev/null'
            all_open
        }
        refused() {
            before=$(rules)
            page "$1" "$2"
            [ "$(rules)" = "$before" ] || die "the change that was refused changed the rules"
            echo "ok        the rules are as they were"
        }
        all_open

        page tfw.mjs block
        traffic <<'EOF'
    a host 22 closed
    a host 8080 closed
    b host 8080 open
    a b 8081 open
    EOF
        page tfw.mjs allow
        traffic <<'EOF'
    a host 22 open
    a host 8080 open
    a host 9090 closed
    b host 9090 open
    EOF
        page tfw.mjs perm
        host "the firewall is kept for good" 'test -s /etc/nftables/cockpit-nftables.nft && test ! -e /run/cockpit-nftables/zones.nft && systemctl -q is-enabled cockpit-nftables.service && systemctl -q is-active cockpit-nftables.service'
        traffic <<'EOF'
    a host 22 open
    a host 8080 open
    a host 9090 closed
    b host 9090 open
    EOF
        refused tfw.mjs lock
        web
        page tfw.mjs delete
        no_firewall

        page tfw.mjs abandon
        host "the abandoned change is on the host" 'grep -q cmtest_gone /etc/nftables/cockpit-nftables.nft && nft list table inet cockpit_nftables >/dev/null'
        undone cockpit-nftables-zones-rollback /run/cockpit-nftables/zones-rollback
        no_firewall
        web

        page tfwd.mjs ab
        traffic <<'EOF'
    a b 8081 from=172.31.248.2
    b a 8081 closed
    a host 8080 open
    EOF
        page tfwd.mjs nat
        traffic <<'EOF'
    a b 8081 from=172.31.247.1
    b a 8081 closed
    EOF
        page tfwd.mjs port
        traffic <<'EOF'
    a host 8088 from=172.31.247.1
    b host 8088 closed
    EOF
        page tfwd.mjs both
        traffic <<'EOF'
    a b 8081 from=172.31.247.1
    b a 8081 from=172.31.247.2
    EOF
        page tfwd.mjs set
        traffic <<'EOF'
    a b 8081 closed
    b a 8081 from=172.31.247.2
    EOF
        refused tfwd.mjs lock
        web
        page tfwd.mjs clean
        no_firewall

        page tfwr.mjs preset
        web
        traffic <<'EOF'
    a host 22 open
    a host 9090 open
    a host 8080 closed
    a b 8081 open
    EOF
        page tfwr.mjs open
        traffic <<'EOF'
    a host 8080 open
    b host 8080 closed
    EOF
        page tfwr.mjs order
        traffic <<'EOF'
    a host 8080 closed
    a host 22 open
    EOF
        refused tfwr.mjs restlock
        page tfwr.mjs own
        web
        traffic <<'EOF'
    a host 22 closed
    b host 22 open
    EOF
        page tfwr.mjs clean
        no_firewall

        page tfwlog.mjs rule
        traffic <<'EOF'
    a host 8080 closed
    b host 8080 open
    EOF
        vm systemctl stop cockpit-nftables.service < /dev/null
        soon "the kernel module for logged packets is unloaded" 'modprobe -r nfnetlink_log && test ! -e /sys/module/nfnetlink_log'
        vm systemctl start cockpit-nftables.service < /dev/null
        host "the unit loads rules that log, and the module comes with them" 'nft list table inet cockpit_nftables | grep -q "group 9090" && test -e /sys/module/nfnetlink_log'
        page tfwlog.mjs policy
        page tfwlog.mjs other
        soon "nothing reads logged packets once the page is closed" 'test -e /proc/net/netfilter/nfnetlink_log && ! grep -qE "^ *(7|9090) " /proc/net/netfilter/nfnetlink_log'
        page tfwlog.mjs clean
        no_firewall

        note "the zones of an earlier version"
        vm 'mkdir -p /etc/nftables && cat > /etc/nftables/cockpit-nftables.nft && systemctl enable --now cockpit-nftables.service' < test/vm/zones.nft
        zones_hold() {
            traffic <<'EOF'
    a host 8080 open
    a host 22 closed
    b host 22 open
    b host 8080 closed
    a b 8081 from=172.31.247.1
    b a 8081 closed
    EOF
        }
        zones_hold
        page tfwr.mjs convert
        host "the file has chains now" 'head -n 1 /etc/nftables/cockpit-nftables.nft | grep -q "\"version\":2" && systemctl -q is-active cockpit-nftables.service'
        zones_hold
        web
        page tfwr.mjs clean
        no_firewall
        page tfwlook.mjs look
        vm sh /run/cmtest/fwnet2.sh down < /dev/null
    }

    network() {
        set -e
        files() { vm 'ls /etc/systemd/network /run/systemd/network' < /dev/null; }
        before=$(files)
        page tnet.mjs look

        page tnetw.mjs add
        soon "cmtest-br1 has its address" 'ip -br addr show cmtest-br1 | grep -q 172.31.251.1/24'
        host "cmtest-br1 is there until the next boot" 'ls /run/systemd/network/*cmtest-br1.netdev >/dev/null && ! ls /etc/systemd/network/*cmtest-br1.* 2>/dev/null'
        page tnetw.mjs edit
        soon "cmtest-br1 has the new address and MTU" 'ip -br addr show cmtest-br1 | grep -q 172.31.252.1/24 && ip link show cmtest-br1 | grep -q "mtu 1400"'
        page tnetw.mjs "dup vlan bond look"
        soon "the VLAN and the bond are there" 'ip -d link show cmtest-v10 | grep -q "vlan.* id 10" && ip -d link show cmtest-bd0 | grep -q bond'
        page tnetw.mjs perm
        host "cmtest-br1 is kept for good" 'ls /etc/systemd/network/*cmtest-br1.netdev /etc/systemd/network/*cmtest-br1.network >/dev/null && ! ls /run/systemd/network/*cmtest-br1.netdev /run/systemd/network/*cmtest-br1.network 2>/dev/null'
        page tnetw.mjs "delmore file"
        soon "the VLAN and the bond are gone, and the interface of the file is there" '! ip link show cmtest-v10 2>/dev/null && ! ip link show cmtest-bd0 2>/dev/null && ip link show cmtest-dm0 >/dev/null'
        page tnetw.mjs "delfile delete"
        soon "no interface of the tests is left" '! ip -o link | grep cmtest-'
        [ "$(files)" = "$before" ] || die "files of the tests are left: $(files)"
        echo "ok        the files of systemd-networkd are as they were"

        vm 'ip link add cmtest-p0 type dummy' < /dev/null
        page tnetw.mjs vlans
        carries() { echo "bridge -j vlan show dev $1 | jq -e '.[0].vlans == [{vlan:1,flags:[\"PVID\",\"Egress Untagged\"]},$2]'"; }
        soon "cmtest-br3 keeps VLANs apart" 'ip -d link show cmtest-br3 | grep -q "vlan_filtering 1"'
        soon "its port carries the VLANs with their tags" "$(carries cmtest-p0 '{vlan:10},{vlan:20},{vlan:21},{vlan:22}')"
        soon "so does the bridge itself" "$(carries cmtest-br3 '{vlan:10},{vlan:20},{vlan:21},{vlan:22}')"
        page tnetw.mjs vlansoff
        soon "cmtest-br3 does not keep VLANs apart any more" 'ip -d link show cmtest-br3 | grep -q "vlan_filtering 0"'
        page tnetw.mjs vlanson
        soon "cmtest-br3 keeps VLANs apart again, with one tag" "ip -d link show cmtest-br3 | grep -q 'vlan_filtering 1' && $(carries cmtest-p0 '{vlan:10}')"
        vm 'rm -f /run/systemd/network/40-cockpit-cmtest-br3*; networkctl delete cmtest-br3 cmtest-p0; networkctl reload' < /dev/null

        vm 'bootc usr-overlay >/dev/null 2>&1 || true
            printf "[NetDev]\nName=cmtest-im0\nKind=dummy\n" > /usr/lib/systemd/network/10-cmtest-img.netdev
            printf "[Match]\nName=cmtest-im0\n\n[Network]\nAddress=172.31.230.1/24\n\n[Route]\nDestination=10.126.0.0/16\nGateway=172.31.230.254\n" > /usr/lib/systemd/network/10-cmtest-img.network
            networkctl reload' < /dev/null
        soon "cmtest-im0 of the image is there" 'ip route show 10.126.0.0/16 | grep -q 172.31.230.254'
        page tnetw.mjs dropin
        soon "the route is added in a drop-in for the file of the image, beside its own" 'ip route show 10.125.0.0/16 | grep -q "via 172.31.230.254 .*metric 7" && ip route show 10.126.0.0/16 | grep -q 172.31.230.254 && grep -q "Metric=7" /etc/systemd/network/10-cmtest-img.network.d/50-cockpit-routes.conf'
        page tnetw.mjs dropclear
        soon "the drop-in is gone with its route, the route of the image stays" '! ip route show 10.125.0.0/16 | grep -q . && ! ls -d /etc/systemd/network/10-cmtest-img.network.d 2>/dev/null | grep . && ip route show 10.126.0.0/16 | grep -q 172.31.230.254'
        vm 'mv /usr/lib/systemd/network/10-cmtest-img.network /usr/lib/systemd/network/60-cmtest-img.network && printf "\nIPv6AcceptRA=no\n" | sed "s/^IPv6/[Network]\nIPv6/" >> /usr/lib/systemd/network/60-cmtest-img.network && networkctl reload' < /dev/null
        soon "cmtest-im0 uses a file that comes after those of the page" 'networkctl status cmtest-im0 | grep -q 60-cmtest-img.network'
        page tnetw.mjs addroute
        soon "a route alone goes into a drop-in, and the file of the image stays in use" 'ip route show 10.127.0.0/16 | grep -q "via 172.31.230.254 .*metric 9" && networkctl status cmtest-im0 | grep -q 60-cmtest-img.network && ls /etc/systemd/network/60-cmtest-img.network.d/50-cockpit-routes.conf >/dev/null && ! ls /etc/systemd/network/50-cockpit-cmtest-im0.network 2>/dev/null'
        page tnetw.mjs replace
        soon "with another change it has a file of its own, with all routes, and no drop-in is left" 'ip link show cmtest-im0 | grep -q "mtu 1400" && ip route show 10.127.0.0/16 | grep -q "metric 9" && ip route show 10.126.0.0/16 | grep -q 172.31.230.254 && ls /etc/systemd/network/50-cockpit-cmtest-im0.network >/dev/null && ! ls -d /etc/systemd/network/60-cmtest-img.network.d 2>/dev/null | grep .'
        soon "it has a gateway for IPv4 and one for IPv6" 'ip route show default dev cmtest-im0 | grep -q 172.31.230.254 && ip -6 route show default dev cmtest-im0 | grep -q fd00:cafe:2::fe'
        vm 'rm -f /etc/systemd/network/50-cockpit-cmtest-im0.network; printf "[Match]\nName=cmtest-im*\n\n[Network]\nAddress=172.31.230.1/24\n" > /usr/lib/systemd/network/10-cmtest-img.network; networkctl reload' < /dev/null
        soon "cmtest-im0 uses a file for several interfaces" 'networkctl status cmtest-im0 | grep -q 10-cmtest-img.network'
        page tnetw.mjs sharedfile
        host "no routes were added for all interfaces of that file" '! ls -d /etc/systemd/network/10-cmtest-img.network.d 2>/dev/null | grep .'
        vm 'rm -f /usr/lib/systemd/network/*cmtest-img.*; networkctl reload; ip link del cmtest-im0' < /dev/null
        [ "$(files)" = "$before" ] || die "files of the tests are left: $(files)"

        page tnetw.mjs abandon
        host "the abandoned change is on the host" 'ip link show cmtest-br2 >/dev/null'
        undone cockpit-machined-net-rollback /run/cockpit-machined/net-rollback
        soon "the abandoned bridge is gone" '! ip link show cmtest-br2 2>/dev/null'
        [ "$(files)" = "$before" ] || die "files of the abandoned change are left: $(files)"
        web

        page tvparent.mjs refused
        host "a VLAN that every en* interface would ask for was not made" '! ip link show cmtest-v12 2>/dev/null'
        page tvparent.mjs "parent vlan"
        soon "the VLAN is on enp0s3 and nowhere else" 'ip -d link show cmtest-v12 | grep -q "vlan.* id 12" && ip -o link show cmtest-v12 | grep -q "cmtest-v12@enp0s3:"'
        page tvparent.mjs clean
        soon "the VLAN is gone and enp0s3 has its address" '! ip link show cmtest-v12 2>/dev/null && ip -br -4 addr show enp0s3 | grep -q 10.0.3.15/24'
        [ "$(files)" = "$before" ] || die "files of the tests are left: $(files)"

        vm 'ip link add cmtest-tk0 type dummy && ip link set cmtest-tk0 up &&
            ip addr add 172.31.241.1/24 dev cmtest-tk0 && ip addr add fd00:cafe::1/64 dev cmtest-tk0 nodad &&
            ip route add 198.51.100.0/24 via 172.31.241.254 dev cmtest-tk0 &&
            ip route add 203.0.113.0/24 dev cmtest-tk0 table 100 && ip -6 route add fd00:beef::/64 dev cmtest-tk0 table 100' < /dev/null ||
            die "cmtest-tk0 could not be set up"
        held() {
            vm 'ip -o addr show dev cmtest-tk0 scope global | awk "{print \$3, \$4}"; ip route show table all type unicast dev cmtest-tk0
                ip -6 route show table all type unicast dev cmtest-tk0 | grep -v "^fe80"' < /dev/null
        }
        had=$(held)
        page ttake.mjs take
        host "systemd-networkd has taken cmtest-tk0 over" 'ip -br addr show cmtest-tk0 | grep -q 172.31.242.1/24 && ! ip -br addr show cmtest-tk0 | grep -q 172.31.241.1/24'
        undone cockpit-machined-net-rollback /run/cockpit-machined/net-rollback
        for i in $(seq 30); do [ "$(held)" = "$had" ] && break; sleep 1; done
        [ "$(held)" = "$had" ] || die "cmtest-tk0 did not get back what it had: $had -- now: $(held)"
        echo "ok        cmtest-tk0 has its addresses and its routes back, in every table"
        [ "$(files)" = "$before" ] || die "files of the takeover are left: $(files)"
        vm 'ip link del cmtest-tk0' < /dev/null
        web

        page ttake.mjs dhcp
        host "a bridge without ports of its own does not hold up systemd-networkd-wait-online" \
            '/usr/lib/systemd/systemd-networkd-wait-online --timeout=30'
        vm 'mkdir -p /run/cmtest && cat > /run/cmtest/dhcp-dns.py' <<'DHCPDNS'
    """Ask the DHCP server on the other side of an interface for an address, and print the DNS servers of its offer,
    one to a line.  For vm-check, in a network namespace: python3 dhcp-dns.py INTERFACE"""
    import random
    import socket
    import struct
    import sys

    ifname = sys.argv[1]
    with open("/sys/class/net/%s/address" % ifname) as f:
        mac = bytes.fromhex(f.read().strip().replace(":", ""))
    xid = random.getrandbits(32)
    packet = struct.pack("!BBBBIHH4s4s4s4s16s64s128s", 1, 1, 6, 0, xid, 0, 0x8000,
                         bytes(4), bytes(4), bytes(4), bytes(4), mac + bytes(10), bytes(64), bytes(128))
    packet += b"\x63\x82\x53\x63" + bytes([53, 1, 1, 55, 2, 1, 6, 255])

    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, ifname.encode())
    s.bind(("0.0.0.0", 68))
    s.settimeout(2)
    for attempt in range(10):
        s.sendto(packet, ("255.255.255.255", 67))
        try:
            while True:
                reply = s.recv(4096)
                if len(reply) < 240 or struct.unpack("!I", reply[4:8])[0] != xid:
                    continue
                options = reply[240:]
                i = 0
                while i < len(options) and options[i] != 255:
                    if options[i] == 0:
                        i += 1
                        continue
                    code, size = options[i], options[i + 1]
                    if code == 6:
                        value = options[i + 2:i + 2 + size]
                        for j in range(0, size, 4):
                            print(".".join(str(b) for b in value[j:j + 4]))
                        sys.exit(0)
                    i += 2 + size
                print("no DNS servers in the offer", file=sys.stderr)
                sys.exit(1)
        except socket.timeout:
            pass
    print("no offer", file=sys.stderr)
    sys.exit(1)
    DHCPDNS
        vm 'ip netns add cmtest-dh && ip link add cmtest-q0 type veth peer name cmtest-qc netns cmtest-dh &&
            ip link set cmtest-q0 up && ip -n cmtest-dh link set lo up && ip -n cmtest-dh link set cmtest-qc up &&
            ip -n cmtest-dh route add default dev cmtest-qc' < /dev/null
        soon "cmtest-q0 is a port of cmtest-br4" '[ "$(basename "$(readlink /sys/class/net/cmtest-q0/master)")" = cmtest-br4 ]'
        soon "the bridge hands out the DNS servers that it was given" \
            '[ "$(ip netns exec cmtest-dh python3 /run/cmtest/dhcp-dns.py cmtest-qc | tr "\n" " ")" = "192.0.2.53 192.0.2.54 " ]'
        page ttake.mjs nodns
        soon "without DNS servers of its own it hands out those of the host" \
            'd=$(ip netns exec cmtest-dh python3 /run/cmtest/dhcp-dns.py cmtest-qc | head -n 1); [ -n "$d" ] && [ "$d" != 192.0.2.53 ] && resolvectl dns | grep -qw "$d"'
        page ttake.mjs clean
        vm 'ip link del cmtest-q0; ip netns del cmtest-dh' < /dev/null
        soon "cmtest-br4 is gone" '! ip link show cmtest-br4 2>/dev/null'
        [ "$(files)" = "$before" ] || die "files of the bridge are left: $(files)"

        address=$(vm 'ip -br -4 addr show enp0s2' < /dev/null)
        note "tcut.mjs: cut"
        CMTEST_STEPS=cut just pw-vm tcut.mjs < /dev/null & cut=$!
        for i in $(seq 120); do
            if vm2 'ip -br -4 addr show enp0s2 | grep -q 10.0.2.99/24' < /dev/null; then break; fi
            sleep 0.25
        done
        vm2 'ip -br -4 addr show enp0s2 | grep -q 10.0.2.99/24' < /dev/null || die "the change of tcut.mjs did not reach the host"
        echo "ok        the host is cut off on enp0s2"
        undone cockpit-machined-net-rollback /run/cockpit-machined/net-rollback
        wait $cut || die "tcut.mjs cut"
        for i in $(seq 60); do
            if [ "$(vm2 'ip -br -4 addr show enp0s2' < /dev/null)" = "$address" ]; then break; fi
            sleep 0.5
        done
        [ "$(vm2 'ip -br -4 addr show enp0s2' < /dev/null)" = "$address" ] || die "enp0s2 did not get its address back: $(vm2 'ip -br -4 addr show enp0s2' < /dev/null)"
        echo "ok        enp0s2 has its address back"
        [ "$(files)" = "$before" ] || die "files of the change are left: $(files)"
        web
        page tnet.mjs look
    }

    backup_containers() {
        note "backup: containers"
        vm 'mkdir -p /run/cmtest && cat > /run/cmtest/backup.sh && bash /run/cmtest/backup.sh' <<'EOF' || die "the containers for the backup do not run"
    set -euo pipefail
    cat > /run/cmtest/forget.sh <<'SH'
    admin() { systemd-run --user -M admin@ --pipe --wait --collect --quiet "$@"; }
    systemctl stop systemd-nspawn@cmtest-bkn cmtest-bkp
    systemctl --user -M admin@ stop cmtest-bku
    rm -rf /etc/containers/systemd/cmtest-* /var/home/admin/.config/containers/systemd/cmtest-* /var/home/admin/cmtest-* /var/tmp/cmtest-* \
        /var/lib/machines/cmtest-bkn.* /etc/systemd/nspawn/cmtest-bkn.nspawn* /etc/systemd/system/systemd-nspawn@cmtest-bkn.service.d
    systemctl daemon-reload
    systemctl --user -M admin@ daemon-reload
    podman rmi -f localhost/cmtest-bk
    admin podman rmi -f localhost/cmtest-bk
    loginctl disable-linger admin
    rm /run/cmtest/forget.sh
    SH
    date '+%F %T' > /run/cmtest/since
    admin() { systemd-run --user -M admin@ --pipe --wait --collect --quiet "$@"; }
    loginctl enable-linger admin
    systemctl start user@$(id -u admin)
    machines=/var/lib/machines home=/var/home/admin

    tar -C /proc/$(machinectl show cmtest-c1 -p Leader --value)/root --one-file-system -cf /var/tmp/cmtest-bk.tar .
    podman import -q /var/tmp/cmtest-bk.tar localhost/cmtest-bk
    admin podman import -q /var/tmp/cmtest-bk.tar localhost/cmtest-bk

    admin mkdir -p $home/cmtest-bku $home/.config/containers/systemd
    mkdir -p /var/tmp/cmtest-bkn /var/tmp/cmtest-bkp /var/tmp/cmtest-out /etc/containers/systemd /etc/systemd/nspawn /etc/systemd/system/systemd-nspawn@cmtest-bkn.service.d
    chcon -t container_file_t /var/tmp/cmtest-bkn
    for d in /var/tmp/cmtest-bkn /var/tmp/cmtest-bkp $home/cmtest-bku; do
        cat > $d/count <<'SH'
    trap 'exit 0' TERM
    cd /data
    touch owned; chown 5:6 owned; chmod 4750 owned
    i=0
    while :; do
        i=$((i + 1))
        for f in a b; do echo $i > $f.new; mv $f.new $f; done
        sleep 0.01
    done
    SH
    done
    chown admin: $home/cmtest-bku/count

    mkdir $machines/cmtest-bkn.mstack
    cp -a $machines/cmtest-alpine.mstack/layer@* $machines/cmtest-bkn.mstack/
    mkdir $machines/cmtest-bkn.mstack/rw
    printf '# Written by cockpit-machined\n# cockpit-machined-image=cmtest-alpine\n\n[Exec]\nBoot=no\nPrivateUsers=no\nKillSignal=SIGTERM\nParameters=/bin/sh /data/count\n\n[Files]\nBind=/var/tmp/cmtest-bkn:/data\n\n[Network]\nVirtualEthernet=yes\n' > /etc/systemd/nspawn/cmtest-bkn.nspawn
    chmod 600 /etc/systemd/nspawn/cmtest-bkn.nspawn
    printf '# Written by cockpit-machined\n[Service]\nTimeoutStopSec=10s\n' > /etc/systemd/system/systemd-nspawn@cmtest-bkn.service.d/50-cockpit.conf
    quadlet='[Container]\nImage=localhost/cmtest-bk\nPull=never\nNetwork=none\nExec=sh /data/count\n'
    printf "${quadlet}Volume=/var/tmp/cmtest-bkp:/data:Z\nVolume=/var/tmp/cmtest-out:/out:Z\n" > /etc/containers/systemd/cmtest-bkp.container
    printf "${quadlet}Volume=$home/cmtest-bku:/data:Z\n" | admin tee $home/.config/containers/systemd/cmtest-bku.container
    systemctl daemon-reload
    systemctl --user -M admin@ daemon-reload
    systemctl start systemd-nspawn@cmtest-bkn cmtest-bkp
    systemctl --user -M admin@ start cmtest-bku
    for d in /var/tmp/cmtest-bkn /var/tmp/cmtest-bkp $home/cmtest-bku; do timeout 30 sh -c "until [ -s $d/b ]; do sleep 0.5; done"; done

    mkdir /var/tmp/cmtest-backup
    b="/usr/libexec/cockpit-machined-helper backup"
    $b setup <<< '{"repository":"/var/tmp/cmtest-backup","host":"cmtest","env":[],"exclude":[],"schedule":null,"keep":{"last":3,"daily":0,"weekly":0,"monthly":0},"password":"cmtest-pw","create":true}'
    $b status | jq -e '(.config | has("containers") | not) and .guests == []'
    EOF
        page tbackups.mjs "containers beside"
        vm 'cat > /run/cmtest/backup.sh && bash /run/cmtest/backup.sh' <<'EOF' || die "containers are not backed up and restored as they should be"
    set -euo pipefail
    b="/usr/libexec/cockpit-machined-helper backup" state=/var/lib/cockpit-machined/backup/state.json
    fail() { echo "backup: $*" >&2; jq 'del(.seen)' $state >&2; exit 1; }
    jq -e '.problem == null and (.guests | length == 4 and all(.code == null and .how == "paused" and .leftOut == []))' $state || fail "not backed up"
    ! ls /run/cockpit-machined/backup/held-* 2>/dev/null && [ ! -e /run/cockpit-machined/backup/stage ] || fail "something is left"
    ! grep cockpit-machined/backup /proc/self/mounts || fail "something is left mounted"

    same_moment() { a=$(cat $1/a) z=$(cat $1/b); echo "$1: $a $z"; [ $a -eq $z ] || [ $a -eq $((z + 1)) ] || fail "$1 is not of one moment"; }
    files() { find $1 ! -name '*.new' -printf '%P %y %U:%G %m %Z\n' | sort; }
    counts() { n=$(cat $1/b); for i in $(seq 40); do [ "$(cat $1/b)" = "$n" ] || return 0; sleep 0.25; done; fail "$1 does not count"; }
    check() {
        tag=$1 unit=$2 dir=$3 settings=$4; shift 4
        counts $dir
        id=$($b list | jq -r --arg tag $tag 'map(select(.guest == $tag)) | max_by(.time).id')
        beside=$dir.restored-${id:0:8}
        [ -d $beside ] || $b restore $id
        same_moment $beside
        diff <(files $dir) <(files $beside) || fail "$beside has other owners, modes or labels"
        ls -Z $dir

        "$@" stop $unit
        rm -rf $beside /var/lib/machines/cmtest-bkn.mstack.restored-*
        mv $dir $dir.old
        mv $settings $settings.old
        [ $tag != ct-cmtest-bkn ] || mv /var/lib/machines/cmtest-bkn.mstack /var/tmp/cmtest-bkn.tree
        $b show $id | jq -e --arg dir $dir --arg settings $settings '(.paths | any(.path == $dir and .target == $dir)) and [.paths[] | select(.kind == "settings" and .target).path] == [$settings]'
        $b restore $id
        same_moment $dir
        diff <(files $dir.old) <(files $dir) || fail "$dir has other owners, modes or labels"
        cmp $settings $settings.old && [ "$(stat -c '%u:%g %a %C' $settings)" = "$(stat -c '%u:%g %a %C' $settings.old)" ] || fail "$settings is another"
        [ "$("$@" show -P ActiveState $unit)" != active ] || fail "$unit was started"
        "$@" start $unit
        counts $dir
    }
    check ct-cmtest-bkn systemd-nspawn@cmtest-bkn.service /var/tmp/cmtest-bkn /etc/systemd/nspawn/cmtest-bkn.nspawn systemctl
    check podman-cmtest-bkp cmtest-bkp.service /var/tmp/cmtest-bkp /etc/containers/systemd/cmtest-bkp.container systemctl
    check podman-cmtest-bku@admin cmtest-bku.service /var/home/admin/cmtest-bku /var/home/admin/.config/containers/systemd/cmtest-bku.container systemctl --user -M admin@
    ! ls -d /var/tmp/cmtest-out.restored-* 2>/dev/null | grep . || fail "a directory that was left out is restored"
    ! journalctl -q --no-pager -o cat --since="$(cat /run/cmtest/since)" | grep 'avc:  denied' || fail "SELinux refused something"
    $b off
    sh /run/cmtest/forget.sh
    EOF
        echo "ok        containers are backed up while they run, each at one moment, and restored"
    }

    containers() {
        set -e
        page tcont.mjs "fetch pull create details"
        page tkeys.mjs container
        host "cmtest-c1 runs" 'machinectl show cmtest-c1 -p State --value | grep -qx running'
        host "its settings are only for root" '[ "$(stat -c %a /etc/systemd/nspawn/cmtest-c1.nspawn)" = 600 ]'
        host "the shell of the console has the system call filters of the container" \
            'l=$(machinectl show cmtest-c1 -p Leader --value); grep -q "^Seccomp:[[:space:]]*2" /proc/$l/status && [ "$(grep ^Seccomp /proc/$l/status)" = "$(cat /proc/$l/root/cmtest-seccomp)" ]'
        backup_containers
        vm sh -s <<'EOF' || die "cmtest-ctbr could not be made"
    set -e
    mkdir -p /run/systemd/network
    printf '[NetDev]\nName=cmtest-ctbr\nKind=bridge\n' > /run/systemd/network/10-cmtest-ctbr.netdev
    printf '[Match]\nName=cmtest-ctbr\n\n[Link]\nRequiredForOnline=no\n\n[Network]\nAddress=10.67.0.1/24\nConfigureWithoutCarrier=yes\nDHCPServer=yes\n\n[DHCPServer]\nDNS=10.67.0.53\n' > /run/systemd/network/10-cmtest-ctbr.network
    networkctl reload
    for i in $(seq 40); do ip link show cmtest-ctbr >/dev/null 2>&1 && exit 0; sleep 0.25; done
    exit 1
    EOF
        page tcont.mjs "netbridge restart"
        soon "cmtest-c1 is on cmtest-ctbr after the restart" 'ip -j link show master cmtest-ctbr | grep -q "\"vb-cmtest-c1\""'
        host "its settings are still only for root, with the bridge in them" \
            '[ "$(stat -c %a /etc/systemd/nspawn/cmtest-c1.nspawn)" = 600 ] && grep -qx Bridge=cmtest-ctbr /etc/systemd/nspawn/cmtest-c1.nspawn'
        net='l=$(machinectl show cmtest-c1 -p Leader --value); nsenter -t $l -n ip -4 -o addr show dev host0'
        soon "cmtest-c1 has an address of that network, though it only runs a program" "$net | grep -q 'inet 10\\.67\\.0\\.'"
        soon "and its DNS server" 'l=$(machinectl show cmtest-c1 -p Leader --value); [ "$(cat /proc/$l/root/etc/resolv.conf)" = "nameserver 10.67.0.53" ]'
        page tcont.mjs address
        vm 'kill -9 $(systemctl show -P MainPID cockpit-machined-container-network@cmtest-c1)' < /dev/null
        soon "its network service comes back" "systemctl -q is-active cockpit-machined-container-network@cmtest-c1 && $net | grep -q 'inet 10\\.67\\.0\\.'"
        host "the networkd of the host is not disturbed" '[ "$(busctl status org.freedesktop.network1 | sed -n s/^Unit=//p)" = systemd-networkd.service ] && networkctl --no-pager status cmtest-ctbr | grep -q configured'
        page tcont.mjs fixed
        soon "cmtest-c1 has its fixed address, gateway and DNS server, and no other" \
            'l=$(machinectl show cmtest-c1 -p Leader --value); [ "$(nsenter -t $l -n ip -4 -o addr show dev host0 | grep -c inet)" = 1 ] && nsenter -t $l -n ip -4 -o addr show dev host0 | grep -q "inet 10\.67\.0\.7/24" && nsenter -t $l -n ip route show default | grep -q "via 10\.67\.0\.1 " && [ "$(cat /proc/$l/root/etc/resolv.conf)" = "nameserver 10.67.0.54" ]'
        page tcont.mjs netveth
        host "and back to a link of its own" '! grep -q ^Bridge= /etc/systemd/nspawn/cmtest-c1.nspawn && grep -qx VirtualEthernet=yes /etc/systemd/nspawn/cmtest-c1.nspawn'
        vm sh -s <<'EOF' || die "cmtest-alpine could not get another layer"
    set -e
    cd /var/lib/machines
    mkdir -m 755 .oci-sha256:cmtest-v2
    echo 2 > .oci-sha256:cmtest-v2/cmtest-v2
    last=$(ls cmtest-alpine.mstack | grep '^layer@' | sort -t@ -k2 -n | tail -n 1)
    ln -s ../.oci-sha256:cmtest-v2 "cmtest-alpine.mstack/layer@$((${last#layer@} + 1))"
    EOF
        page tcont.mjs update
        host "cmtest-c1 has the new layer, and none of its data from before" \
            'l=$(machinectl show cmtest-c1 -p Leader --value) && test -e /proc/$l/root/cmtest-v2 && ! test -e /proc/$l/root/cmtest-seccomp && test -e /proc/$l/root/host-os-release'
        soon "the update has finished" '! systemctl -q is-active cockpit-machined-update-cmtest-c1.service'
        page tcont.mjs back
        host "cmtest-c1 is as it was before the update" \
            'l=$(machinectl show cmtest-c1 -p Leader --value) && ! test -e /proc/$l/root/cmtest-v2 && test -e /proc/$l/root/cmtest-seccomp'
        vm 'rm -rf /var/lib/machines/.oci-sha256:cmtest-v2/* && mkdir -p /var/lib/machines/.oci-sha256:cmtest-v2/bin && echo broken > /var/lib/machines/.oci-sha256:cmtest-v2/bin/sh && chmod 755 /var/lib/machines/.oci-sha256:cmtest-v2/bin/sh' < /dev/null
        soon "the update has finished" '! systemctl -q is-active cockpit-machined-update-cmtest-c1.service'
        page tcont.mjs updatebad
        host "an update that does not run was undone" \
            'l=$(machinectl show cmtest-c1 -p Leader --value) && test -e /proc/$l/root/cmtest-seccomp && test -d /var/lib/machines/.cockpit-previous/cmtest-c1.mstack'
        page tcont.mjs forget
        host "nothing is left of the previous version" '! ls -A /var/lib/machines/.cockpit-previous | grep -q .'
        page tcont.mjs "stop rename start restart env forcestop"
        page tcont.mjs "fail delbad delete"
        host "the containers are gone with their settings" '! ls -d /var/lib/machines/cmtest-c1* /var/lib/machines/cmtest-bad* /etc/systemd/nspawn/cmtest-c1.nspawn /etc/systemd/system/systemd-nspawn@cmtest-c1.service.d 2>/dev/null | grep .'
        vm 'rm -f /run/systemd/network/10-cmtest-ctbr.* && networkctl reload && ip link del cmtest-ctbr' < /dev/null
        page tcont.mjs "repull imgdelete"
        host "the image is gone" '! ls -d /var/lib/machines/cmtest-alpine* /var/lib/cockpit-machined/images/cmtest-alpine 2>/dev/null | grep .'

        page tboot.mjs "pull create look"
        host "cmtest-b1 boots and starts at boot" 'machinectl show cmtest-b1 -p State --value | grep -qx running && systemctl -q is-enabled systemd-nspawn@cmtest-b1.service'
        page tforce.mjs
        host "cmtest-b1 is gone" '! ls -d /var/lib/machines/cmtest-b1* /etc/systemd/nspawn/cmtest-b1.nspawn 2>/dev/null | grep . && ! systemctl -q is-enabled systemd-nspawn@cmtest-b1.service 2>/dev/null'
        page tcontclean.mjs clean

        vm 'systemd-run --quiet --unit=cmtest-lock flock /var/lib/machines/.cockpit-machined.lock sleep 600' < /dev/null
        soon "the host holds the lock of downloads" 'systemctl -q is-active cmtest-lock && ! flock -n /var/lib/machines/.cockpit-machined.lock true'
        page tpullbg.mjs start
        host "both downloads wait in scopes of their own, with the page closed" \
            'for n in cmtest-bg cmtest-slow; do systemctl -q is-active "$(cat /run/cockpit-machined/downloads/$n/unit)" || exit 1; done; ! machinectl show-image cmtest-bg 2>/dev/null'
        page tpullbg.mjs "waiting cancel"
        soon "the cancelled download left nothing" '! ls -d /run/cockpit-machined/downloads/cmtest-slow /var/lib/machines/cmtest-slow* 2>/dev/null | grep . && ! systemctl list-units --no-legend "cockpit-machined-download-cmtest-slow-*" | grep -q .'
        vm 'systemctl stop cmtest-lock' < /dev/null
        for i in $(seq 120); do vm 'machinectl show-image cmtest-bg' < /dev/null >/dev/null 2>&1 && break; sleep 1; done
        host "cmtest-bg came while no page was open, and where it came from is kept" \
            'machinectl show-image cmtest-bg >/dev/null && [ "$(head -n 1 /var/lib/cockpit-machined/images/cmtest-bg)" = docker.io/library/alpine:latest ]'
        page tpullbg.mjs "look delete"
        host "cmtest-bg is gone, and its download is off the list" '! machinectl show-image cmtest-bg 2>/dev/null && ! ls -d /run/cockpit-machined/downloads/cmtest-* 2>/dev/null | grep .'
    }

    backup() {
        local n=${2:-cmtest-alp}
        note "backup: $n, $1"
        vm bash -s "$1" "$n" "${3:-disk1.raw}" <<'EOF' || die "$n is not backed up and restored as it should be"
    set -euo pipefail
    fail() { echo "backup: $*" >&2; cat /var/lib/cockpit-machined/backup/state.json >&2; exit 1; }
    b="/usr/libexec/cockpit-machined-helper backup" n=$2 disk=$3 since=$(date '+%F %T')
    state=$(systemctl is-active systemd-vmspawn@$n || true)
    if [ ! -d /var/tmp/cmtest-backup ]; then
        mkdir /var/tmp/cmtest-backup
        $b setup <<< '{"repository":"/var/tmp/cmtest-backup","host":"cmtest","env":[],"exclude":[],"schedule":null,"keep":{"last":3,"daily":0,"weekly":0,"monthly":0},"password":"cmtest-pw","create":true}'
    fi
    $b start vm-$n
    while [ "$(systemctl show -P ActiveState cockpit-machined-backup.service)" = activating ]; do sleep 1; done
    jq -e --arg how "$1" --arg n "vm-$n" '.problem == null and (.guests[$n] | .code == null and .how == $how and .leftOut == [])' /var/lib/cockpit-machined/backup/state.json || fail "not backed up"
    [ "$(systemctl is-active systemd-vmspawn@$n || true)" = "$state" ] || fail "$n was $state before"
    ! grep cockpit-machined/backup /proc/self/mounts || fail "something is left mounted"
    ! ls -d /run/cockpit-machined/backup/{stage,export} /var/lib/cockpit-machined/backup/cow 2>/dev/null || fail "something is left"
    ! journalctl -q --no-pager -o cat --since="$since" | grep 'avc:  denied' || fail "SELinux refused something"
    rm -rf /var/lib/machines/cmtest-rst.raw* /var/lib/cockpit-machined/disks/cmtest-rst
    $b restore "$($b list | jq -r 'max_by(.time).id')" cmtest-rst
    cmp /var/lib/cockpit-machined/disks/{$n,cmtest-rst}/$disk
    if [ "$1" = off ]; then
        cmp /var/lib/machines/$n.raw /var/lib/machines/cmtest-rst.raw
        $b off
        rm -rf /var/lib/machines/cmtest-rst.raw* /var/lib/cockpit-machined/disks/cmtest-rst /var/tmp/cmtest-backup
        ! ls /etc/systemd/system/cockpit-machined-backup.* 2>/dev/null || fail "units are left"
    else
        # as after a power cut: complete once the journal is replayed
        l=$(losetup -fP --show /var/lib/machines/cmtest-rst.raw); udevadm settle
        r=0; e2fsck -fp $(blkid -t TYPE=ext4 -o device ${l}p*) || r=$?
        losetup -d $l
        [ $r -le 1 ] || fail "e2fsck: $r"
    fi
    EOF
        echo "ok        $n is backed up while it is $1, and restored"
    }

    serve() {
        [ -r "$image_file" ] || die "no disk image to serve: $image_file (CMTEST_IMAGE_FILE)"
        python3 -m http.server "$image_port" --bind 127.0.0.1 --directory "$(dirname "$image_file")" >/dev/null 2>&1 &
        echo $! > "$image_pid"
        export CMTEST_IMAGE_URL="http://10.0.2.2:$image_port/$(basename "$image_file")"
        for i in $(seq 40); do vm "curl -fsI -o /dev/null $CMTEST_IMAGE_URL" < /dev/null && break; sleep 0.25; done
        host "the test host can download the image" "curl -fsI -o /dev/null $CMTEST_IMAGE_URL"
    }

    vms() {
        set -e
        serve

        page talp.mjs "create look"
        host "cmtest-alp runs from its own disk" 'machinectl show cmtest-alp -p State --value | grep -qx running && test -f /var/lib/machines/cmtest-alp.raw'
        vm sh -s <<'EOF' || die "cmtest-vmbr could not be made"
    set -e
    mkdir -p /run/systemd/network
    printf '[NetDev]\nName=cmtest-vmbr\nKind=bridge\n' > /run/systemd/network/10-cmtest-vmbr.netdev
    printf '[Match]\nName=cmtest-vmbr\n\n[Link]\nRequiredForOnline=no\n\n[Network]\nAddress=10.66.0.1/24\nDHCPServer=yes\nConfigureWithoutCarrier=yes\n' > /run/systemd/network/10-cmtest-vmbr.network
    printf '[Match]\nName=vt-*\n\n[Link]\nUnmanaged=yes\n' > /run/systemd/network/50-vm-vt-unmanaged.network
    networkctl reload
    for i in $(seq 40); do ip link show cmtest-vmbr >/dev/null 2>&1 && exit 0; sleep 0.25; done
    exit 1
    EOF
        vm 'truncate -s 1M /var/tmp/cmtest-1.iso /var/tmp/cmtest-2.iso' < /dev/null
        page tdev.mjs "off adddisk addbad rmdisk netuser nettap netbridge insertcd changecd run ejectcd lease"
        host "cmtest-alp started with the CD that was changed, and has none from its next start on" \
            'u=systemd-vmspawn@cmtest-alp; c=$(tr "\0" " " < /proc/$(systemctl show -P MainPID $u)/cmdline) && grep -q scsi-cd:/var/tmp/cmtest-2.iso <<< "$c" && ! grep -q cmtest-1.iso <<< "$c" && ! grep scsi-cd /etc/systemd/system/$u.service.d/50-cockpit.conf && rm /var/tmp/cmtest-1.iso /var/tmp/cmtest-2.iso'
        host "the tap interface of cmtest-alp is in cmtest-vmbr, although the interfaces of VMs are left alone" \
            'test -f /etc/systemd/network/50-cockpit-vm-cmtest-alp.network && ip -j link show master cmtest-vmbr | grep -q "\"vt-cmtest-alp\""'
        soon "cmtest-alp got its address from the DHCP server of cmtest-vmbr" \
            'networkctl status cmtest-vmbr --no-pager | grep -q "10\.66\.0\.[0-9]* (to "'
        first=$(vm 'systemctl show -P InvocationID systemd-vmspawn@cmtest-alp' < /dev/null)
        page talp2.mjs "serial reboot"
        host "the reboot stopped and started cmtest-alp, and its guest had shut down by itself" \
            "test \"\$(systemctl show -P InvocationID systemd-vmspawn@cmtest-alp)\" != $first && ! journalctl -a -u systemd-vmspawn@cmtest-alp -o cat --no-pager | grep -q 'Trying to halt qemu'"
        host "cmtest-alp shuts down when its unit is stopped" \
            'u=systemd-vmspawn@cmtest-alp; systemctl stop $u && test "$(systemctl show -P Result $u)" = success && ! journalctl -a -u $u -o cat --no-pager | grep -q "Trying to halt qemu" && systemctl start $u'
        page talp2.mjs shut-down
        page tdev.mjs adddisk
        vm 'echo snapshot-1 | dd of=/var/lib/cockpit-machined/disks/cmtest-alp/disk1.raw conv=notrunc status=none' < /dev/null
        page tsnap.mjs create
        host "the snapshot has the image and the disk of cmtest-alp" \
            's=$(echo /var/lib/cockpit-machined/snapshots/cmtest-alp/*Z) && cmp "$s/image" /var/lib/machines/cmtest-alp.raw && cmp "$s/disks/disk1.raw" /var/lib/cockpit-machined/disks/cmtest-alp/disk1.raw'
        vm 'echo changed-2 | dd of=/var/lib/cockpit-machined/disks/cmtest-alp/disk1.raw conv=notrunc status=none' < /dev/null
        page tdev.mjs run
        backup running
        page talp2.mjs serial
        moment=$(vm 'date +%s' < /dev/null)
        page tsnap.mjs "running create-running grow-running"
        vm bash -s "$moment" <<'EOF' || die "cmtest-alp has no good snapshot from while it ran, or its disk is not larger"
    set -euo pipefail
    fail() { echo "snapshot: $*" >&2; ls -lRa $s >&2; exit 1; }
    s=/var/lib/cockpit-machined/snapshots/cmtest-alp since=$1
    trap '! mountpoint -q $s || umount $s; rm -f /var/tmp/cmtest-snap.*' EXIT
    check() {
        [ "$(systemctl is-active systemd-vmspawn@cmtest-alp)" = active ] || fail "cmtest-alp does not run"
        [ ! -e $s/.0 ] || fail "something is left"
        ! journalctl -q --no-pager -o cat --since="@$since" | grep 'avc:  denied' || fail "SELinux refused something"
        cp $(ls -d $s/*Z | tail -n 1)/image /var/tmp/cmtest-snap.raw
        l=$(losetup -fP --show /var/tmp/cmtest-snap.raw); udevadm settle
        r=0; e2fsck -fp $(blkid -t TYPE=ext4 -o device ${l}p*) || r=$?
        losetup -d $l
        [ $r -le 1 ] || fail "e2fsck: $r"
    }
    [ "$(stat -c %s /var/lib/cockpit-machined/disks/cmtest-alp/disk1.raw)" = 2147483648 ] || fail "disk1.raw is not larger"
    check
    truncate -s 3G /var/tmp/cmtest-snap.img
    mkfs.ext4 -q -m 0 /var/tmp/cmtest-snap.img
    mount -o loop /var/tmp/cmtest-snap.img $s
    restorecon $s
    /usr/libexec/cockpit-machined-helper backup snapshot cmtest-alp x
    check
    EOF
        echo "ok        cmtest-alp has snapshots from while it ran, on both kinds of file systems, and a larger disk"
        page talp2.mjs shut-down
        page tsnap.mjs remove
        backup off
        vm 'systemctl -q enable systemd-vmspawn@cmtest-alp' < /dev/null
        page tbackups.mjs "setup missing run restore"
        host "cmtest-rst starts at boot, as chosen" 'systemctl -q is-enabled systemd-vmspawn@cmtest-rst && systemctl -q disable systemd-vmspawn@cmtest-alp systemd-vmspawn@cmtest-rst'
        host "cmtest-rst has the disks and the settings of cmtest-alp" 'cd /var/lib && cmp machines/cmtest-alp.raw machines/cmtest-rst.raw && cmp cockpit-machined/disks/cmtest-{alp,rst}/disk1.raw && d=/etc/systemd/system/systemd-vmspawn@cmtest &&
            diff <(sed "s/cmtest-alp/cmtest-rst/g; /^Environment=SYSTEMD_VMSPAWN_NETWORK_MAC/d" $d-alp.service.d/50-cockpit.conf) <(sed "/^Environment=SYSTEMD_VMSPAWN_NETWORK_MAC/d" $d-rst.service.d/50-cockpit.conf)'
        vm bash -s <<'EOF' || die "failed and good backups are not reported as they should be"
    set -euo pipefail
    b="/usr/libexec/cockpit-machined-helper backup" n="/usr/libexec/cockpit-machined-helper notify" log=/run/cmtest/notify.log since=$(date '+%F %T')
    fail() { echo "notify: $*" >&2; cat $log >&2; exit 1; }
    mkdir -p /run/cmtest; : > $log
    cat > /run/cmtest/listener.py <<'PY'
    from http.server import BaseHTTPRequestHandler, HTTPServer
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
            with open("/run/cmtest/notify.log", "a") as log:
                print(self.command, self.path, self.headers.get("Authorization"), self.headers.get("Title"), body, sep="|", file=log)
            self.send_response(200)
            self.end_headers()
        do_POST = do_GET
        log_message = lambda *_: None
    HTTPServer(("127.0.0.1", 8009), Handler).serve_forever()
    PY
    systemd-run --quiet --unit=cmtest-listener python3 /run/cmtest/listener.py
    $n setup <<< '{"address":"http://127.0.0.1:8009/cmtest-topic","token":"cmtest-token","good":"http://127.0.0.1:8009/cmtest-ping"}'
    backup() { $b start; while [ "$(systemctl show -P ActiveState cockpit-machined-backup.service)" = activating ]; do sleep 1; done; }
    arrives() { for i in $(seq 60); do ! grep -q "$1" $log || return 0; sleep 1; done; fail "no $1"; }
    mv /var/tmp/cmtest-backup /var/tmp/cmtest-gone
    backup
    arrives "^POST|/cmtest-topic|Bearer cmtest-token|$(hostname): cockpit-machined-backup.service failed|.*exit-code"
    ! grep -q "^GET" $log || fail "a failed backup was reported as good"
    mv /var/tmp/cmtest-gone /var/tmp/cmtest-backup
    backup
    arrives "^GET|/cmtest-ping|None|"
    [ "$(wc -l < $log)" = 2 ] || fail "more than two calls"
    ! journalctl -b --no-pager | grep -v listener | grep -E "cmtest-(topic|token|ping)" || fail "the journal has an address or the token"
    ! journalctl -q --no-pager -o cat --since="$since" | grep 'avc:  denied' || fail "SELinux refused something"
    $n off
    systemctl stop cmtest-listener
    EOF
        echo "ok        a failed backup sends a message, and a good one calls the other address"
        page tbackups.mjs "delete off"
        host "the backups stay when they are turned off" 'test -d /var/tmp/cmtest-backup/snapshots && ! ls -d /var/lib/cockpit-machined/backup /etc/systemd/system/cockpit-machined-backup.* 2>/dev/null | grep .'
        vm 'rm -rf /var/tmp/cmtest-backup /var/lib/machines/cmtest-rst.raw* /var/lib/cockpit-machined/disks/cmtest-rst /etc/systemd/system/systemd-vmspawn@cmtest-rst.service.d /etc/systemd/network/50-cockpit-vm-cmtest-rst*; systemctl daemon-reload' < /dev/null
        host "cmtest-alp wrote to its image after the snapshot" '! cmp -s /var/lib/cockpit-machined/snapshots/cmtest-alp/*Z/image /var/lib/machines/cmtest-alp.raw'
        page tsnap.mjs restore
        host "the image and the disk are those of the snapshot again, and nothing is left over" \
            's=$(echo /var/lib/cockpit-machined/snapshots/cmtest-alp/*Z) && cmp "$s/image" /var/lib/machines/cmtest-alp.raw && head -c 10 /var/lib/cockpit-machined/disks/cmtest-alp/disk1.raw | grep -qx snapshot-1 && ! ls -d /var/lib/machines/.cmtest-alp* /run/systemd/system/systemd-vmspawn@cmtest-alp.service.d 2>/dev/null | grep -q .'
        page tsnap.mjs "remove grow create"
        host "the image of cmtest-alp is larger" 'test "$(stat -c %s /var/lib/machines/cmtest-alp.raw)" = 5368709120'
        vm bash -s <<'EOF' || die "the unit for the disk of cmtest-alp could not be made"
    printf '[Service]\nType=exec\nDelegate=yes\nKillMode=mixed\nTimeoutStopSec=60\nRestart=always\nExecStart=/usr/bin/systemd-vmspawn --machine=cmtest-galp --image=/var/lib/machines/cmtest-alp.raw --ram=512M --keep-unit --tpm=no --secure-boot=no --pass-ssh-key=no --console=read-only\n' \
        > /etc/systemd/system/cmtest-g-alp.service && systemctl daemon-reload
    EOF
        page tguests.mjs alp-start
        first=$(vm 'systemctl show -P InvocationID cmtest-g-alp' < /dev/null)
        page tguests.mjs alp-reboot
        host "cmtest-galp was started again after its guest had shut down" \
            "test \"\$(systemctl show -P InvocationID cmtest-g-alp)\" != $first && ! journalctl -a -u cmtest-g-alp -o cat --no-pager | grep -q 'Trying to halt qemu'"
        first=$(vm 'systemctl show -P InvocationID cmtest-g-alp' < /dev/null)
        page tguests.mjs alp-leave
        host "the reboot was finished without the page" \
            "for i in \$(seq 180); do if test \"\$(systemctl show -P InvocationID cmtest-g-alp)\" != $first && systemctl -q is-active cmtest-g-alp && ! systemctl -q is-active cockpit-machined-power-cmtest-galp.service; then ! journalctl -a -u cmtest-g-alp -o cat --no-pager | grep -q 'Trying to halt qemu'; exit; fi; sleep 1; done; exit 1"
        page tguests.mjs alp-off
        host "cmtest-galp stays off although its unit always restarts it, without a power cut" \
            'test "$(systemctl show -P ActiveState cmtest-g-alp)" = inactive && l=$(losetup -rfP --show /var/lib/machines/cmtest-alp.raw) && udevadm settle && e=$(dumpe2fs -h $(blkid -t TYPE=ext4 -o device ${l}p*) 2>/dev/null); losetup -d $l; grep -q "^Filesystem state: *clean" <<< "$e" && ! grep -q needs_recovery <<< "$e"'
        vm 'rm -f /etc/systemd/system/cmtest-g-alp.service && systemctl daemon-reload' < /dev/null
        page talp2.mjs delete
        host "cmtest-alp is gone with its disks and settings" '! ls -d /var/lib/machines/cmtest-alp* /var/lib/cockpit-machined/snapshots/cmtest-alp /etc/systemd/system/systemd-vmspawn@cmtest-alp.service.d /etc/systemd/network/50-cockpit-vm-cmtest-alp.network 2>/dev/null | grep .'
        vm 'rm -f /run/systemd/network/10-cmtest-vmbr.* /run/systemd/network/50-vm-vt-unmanaged.network && networkctl reload && ip link del cmtest-vmbr' < /dev/null

        vm 'mkdir -p /run/cmtest && rm -f /run/cmtest/fu-key* && ssh-keygen -q -t ed25519 -N "" -f /run/cmtest/fu-key' < /dev/null
        CMTEST_SSH_KEY=$(vm cat /run/cmtest/fu-key.pub < /dev/null)
        export CMTEST_SSH_KEY
        rm -f "$harness/first-ip.txt"
        page tfirst.mjs "refused create"
        vm sh -s <<'EOF' || die "the seed of cmtest-fu is not as it should be"
    set -e
    f=/var/lib/cockpit-machined/disks/cmtest-fu/cloud-init-seed.img
    [ "$(stat -c %a "$f")" = 600 ]
    [ "$(blkid -s LABEL -o value "$f")" = CIDATA ]
    grep -qF "extra-drive=raw:$f" /etc/systemd/system/systemd-vmspawn@cmtest-fu.service.d/50-cockpit.conf
    d=$(mktemp -d)
    trap 'rmdir "$d"; rm -f "$d.out"' EXIT
    unshare -m sh -ec 'mount -o loop,ro "$1" "$2"; cat "$2/meta-data" "$2/user-data"' sh "$f" "$d" > "$d.out"
    grep -qx 'local-hostname: "cmtest-fu"' "$d.out"
    grep -qx '  - name: "anna"' "$d.out"
    grep -qE '^    hashed_passwd: "\$6\$[^"]+"$' "$d.out"
    ! grep -q cmtest-pw "$d.out"
    EOF
        echo "ok        cmtest-fu has a seed for root only, called CIDATA, with anna and the hash of her password"
        page tfirst.mjs address
        ssh="ssh -q -i /run/cmtest/fu-key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o BatchMode=yes -o ConnectTimeout=5"
        login() {
            for i in $(seq 60); do
                for a in $(cat "$harness/first-ip.txt") $(vm 'networkctl status vt-cmtest-fu --no-pager 2>/dev/null' < /dev/null | sed -n 's/.* \([0-9][0-9.]*\) (to .*/\1/p'); do
                    if vm "$ssh anna@$a true" < /dev/null; then address=$a; return; fi
                done
                sleep 3
            done
            (page tfirst.mjs console) || true
            vm 'journalctl -q --no-pager -n 60 -u systemd-vmspawn@cmtest-fu; ls -la /var/lib/machines; ip -br neigh show dev vt-cmtest-fu' < /dev/null || true
            die "anna cannot log into cmtest-fu with her key"
        }
        login
        echo "ok        anna logs into cmtest-fu with her key"
        page tfirst.mjs address
        [ "$(cat "$harness/first-ip.txt")" = "$address" ] || die "the page shows $(cat "$harness/first-ip.txt") for cmtest-fu, which is at $address"
        echo "ok        the page shows the address of cmtest-fu"
        host "anna has the password that was given" \
            "(sleep 2; echo cmtest-pw; sleep 3) | timeout 20 $ssh -tt anna@$address \"su anna -c 'echo the-password-is-right'\" | grep -q the-password-is-right"
        page tkeys.mjs vm
        [ "$(vm "$ssh anna@$address cat Keys" < /dev/null)" = Key_c ] || die "the keys for touch screens do not reach cmtest-fu"
        echo "ok        the keys for touch screens reach cmtest-fu"
        page tcards.mjs "bad first add restart look"
        soon "the interfaces of the added cards are on the host" 'ip link show vt-cmtest-fu+2 >/dev/null && ip link show vt-cmtest-fu+3 >/dev/null'
        guest() {
            login
            macs=$(vm "$ssh anna@$address 'cd /sys/class/net && for d in eth*; do echo \$d \$(cat \$d/address); done'" < /dev/null | tr '\n' ' ')
            [ "$macs" = "$1" ] || die "the guest has these cards: $macs"
            echo "ok        the guest has these cards: $macs"
        }
        guest "eth0 52:54:00:aa:00:01 eth1 52:54:00:aa:00:02 eth2 52:54:00:aa:00:03 "
        vm 'printf "[NetDev]\nName=cmtest-br3\nKind=bridge\n\n[Bridge]\nVLANFiltering=yes\n" > /run/systemd/network/10-cmtest-br3.netdev
            printf "[Match]\nName=cmtest-br3\n\n[Network]\nConfigureWithoutCarrier=yes\nLinkLocalAddressing=no\n" > /run/systemd/network/10-cmtest-br3.network
            networkctl reload; ip link add cmtest-br4 type bridge' < /dev/null
        page tcards.mjs vlan
        soon "the third card is on VLAN 10 of the bridge, without a tag, and on no other" \
            'test "$(bridge -j vlan show dev vt-cmtest-fu+3 | jq -c ".[0].vlans")" = "[{\"vlan\":10,\"flags\":[\"PVID\",\"Egress Untagged\"]}]"'
        page tcards.mjs trunk
        soon "the third card has all VLANs with their tags" \
            'bridge -j vlan show dev vt-cmtest-fu+3 | jq -e ".[0].vlans | length == 4094 and .[0] == {vlan:1,flags:[\"PVID\",\"Egress Untagged\"]} and .[4093] == {vlan:4094}"'
        page tcards.mjs untagged
        soon "the third card has no VLAN with a tag any more" \
            'ip link show vt-cmtest-fu+3 | grep -q "master cmtest-br3" && bridge -j vlan show dev vt-cmtest-fu+3 | jq -e ".[0].vlans == [{vlan:1,flags:[\"PVID\",\"Egress Untagged\"]}]"'
        page tcards.mjs "remove restart"
        vm 'rm /run/systemd/network/10-cmtest-br3.*; networkctl reload; ip link delete cmtest-br4; ip link delete cmtest-br3' < /dev/null
        guest "eth0 52:54:00:aa:00:01 eth1 52:54:00:aa:00:03 "
        host "the interface of the removed card is gone" '! ip link show vt-cmtest-fu+2 2>/dev/null && ip link show vt-cmtest-fu+3 >/dev/null'
        vm 'mkdir -p /var/tmp/cmtest-share /var/tmp/cmtest-share-ro && echo from-the-host | tee /var/tmp/cmtest-share/a > /var/tmp/cmtest-share-ro/b' < /dev/null
        page tshares.mjs "bad add twice restart look"
        login
        inguest() { vm "(sleep 2; echo cmtest-pw; sleep 5) | timeout 30 $ssh -tt anna@$address \"if command -v sudo >/dev/null; then sudo sh -c '$1'; else doas sh -c '$1'; fi\"" < /dev/null; }
        out=$(inguest 'mkdir -p /mnt/a /mnt/b; mount -t virtiofs mnt0 /mnt/a; mount -t virtiofs mnt1 /mnt/b; cat /mnt/a/a /mnt/b/b && echo from-the-guest > /mnt/a/c && ! touch /mnt/b/c && echo the-guest-is-done' 2>&1) || true
        echo "$out" | grep -q the-guest-is-done || die "the directories are not shared as they should be: $out"
        host "the guest wrote to the directory that is writeable, and could not write to the other" \
            'grep -qx from-the-guest /var/tmp/cmtest-share/c && test "$(ls /var/tmp/cmtest-share-ro)" = b'
        host "cmtest-fu has mounts of its own, for its read-only directory" \
            'test "$(readlink /proc/$(systemctl show -P MainPID systemd-vmspawn@cmtest-fu)/ns/mnt)" != "$(readlink /proc/1/ns/mnt)"'
        host "the QEMU of cmtest-fu waits without io_uring" \
            'q=$(pgrep -P $(systemctl show -P MainPID systemd-vmspawn@cmtest-fu) qemu) && f=$(ls -l /proc/$q/fd) && grep -q eventpoll <<< "$f" && ! grep -q io_uring <<< "$f"'
        backup running cmtest-fu cloud-init-seed.img
        vm '/usr/libexec/cockpit-machined-helper backup off; rm -rf /var/tmp/cmtest-backup /var/lib/machines/cmtest-rst.raw* /var/lib/cockpit-machined/disks/cmtest-rst' < /dev/null
        page tshares.mjs remove
        page tusb.mjs add
        vm 'echo 2-0:1.0 > /sys/bus/usb/drivers/hub/unbind' < /dev/null
        page tusb.mjs restart
        login
        vm 'echo 2-0:1.0 > /sys/bus/usb/drivers/hub/bind' < /dev/null
        driver='driver() { basename "$(readlink /sys/bus/usb/devices/$1:1.0/driver)"; };'
        soon "cmtest-fu got the USB stick in its port when it was plugged in, and the host has the other" \
            "$driver"' test "$(driver 2-2)" = usbfs && test "$(driver 2-1)" = usb-storage'
        page tusb.mjs remove
        soon "the host has the USB stick again" "$driver"' test "$(driver 2-2)" = usb-storage'
        host "cmtest-fu has no USB devices any more" '! grep usb-host /etc/systemd/system/systemd-vmspawn@cmtest-fu.service.d/50-cockpit.conf'
        page tsecboot.mjs on
        for i in $(seq 25); do
            ! vm "$ssh anna@$address true" < /dev/null || die "an image that is not signed starts with Secure Boot"
            sleep 3
        done
        host "with Secure Boot cmtest-fu runs, but its image is not started" 'systemctl is-active systemd-vmspawn@cmtest-fu'
        page tsecboot.mjs off
        login
        echo "ok        without Secure Boot the image starts again"
        unset CMTEST_SSH_KEY
        page tfirst.mjs delete
        vm '! test -e /sys/class/net/cmtest-br3 || networkctl delete cmtest-br3' < /dev/null
        host "the shared directories are left alone" 'test -s /var/tmp/cmtest-share/a && test -s /var/tmp/cmtest-share-ro/b && rm -r /var/tmp/cmtest-share /var/tmp/cmtest-share-ro'
        host "cmtest-fu is gone with its seed" '! ls -d /var/lib/machines/cmtest-fu* /var/lib/cockpit-machined/disks/cmtest-fu /etc/systemd/system/systemd-vmspawn@cmtest-fu.service.d 2>/dev/null | grep .'

        vm sh -s <<'EOF' || die "the images for the start order could not be made"
    set -e
    for n in cmtest-ord1 cmtest-ord2; do
        truncate -s 64M /var/lib/machines/$n.raw
        mkdir -p /etc/systemd/system/systemd-vmspawn@$n.service.d
        printf '[Service]\nExecStart=\nExecStart=systemd-vmspawn --quiet --register=yes --keep-unit --machine=%%i --ram=256M\n' > /etc/systemd/system/systemd-vmspawn@$n.service.d/10-cmtest.conf
    done
    systemctl daemon-reload
    EOF
        page torder.mjs "set circle autostart"
        cut() { vm 'systemctl kill -s KILL "systemd-vmspawn@cmtest-ord*"; systemctl stop machines.target "systemd-vmspawn@cmtest-ord*"' < /dev/null; }
        cut
        vm 'systemctl start machines.target' < /dev/null
        host "as at boot, cmtest-ord2 starts 20 seconds after cmtest-ord1" \
            't() { systemctl show -P $2TimestampMonotonic systemd-vmspawn@cmtest-$1; }; up=$(t ord1 ActiveEnter) && test $((up - $(t ord1 ExecMainStart))) -ge 20000000 && test "$(t ord2 ExecMainStart)" -ge "$up" && systemctl is-active systemd-vmspawn@cmtest-ord1 systemd-vmspawn@cmtest-ord2'
        cut
        host "the delay ends when cmtest-ord1 is off" \
            'systemctl start --no-block machines.target && sleep 6 && test "$(systemctl show -P SubState systemd-vmspawn@cmtest-ord1)" = start-post && systemctl kill --kill-whom=main -s KILL systemd-vmspawn@cmtest-ord1 && timeout 10 sh -c "while systemctl show -P Job machines.target | grep -q .; do sleep 0.5; done"'
        host "by hand, cmtest-ord1 starts without the delay" \
            'u=systemd-vmspawn@cmtest-ord1; systemctl restart $u && test $(($(systemctl show -P ActiveEnterTimestampMonotonic $u) - $(systemctl show -P ExecMainStartTimestampMonotonic $u))) -lt 20000000'
        cut
        host "by hand, cmtest-ord2 starts without cmtest-ord1" \
            'systemctl start systemd-vmspawn@cmtest-ord2 && ! systemctl -q is-active systemd-vmspawn@cmtest-ord1'
        vm 'systemctl start systemd-vmspawn@cmtest-ord1' < /dev/null
        page tcrash.mjs on
        vm 'kill -9 $(machinectl show cmtest-ord1 -p Leader --value)' < /dev/null
        soon "cmtest-ord1 starts again after a crash" \
            'u=systemd-vmspawn@cmtest-ord1; test "$(systemctl show -P NRestarts $u)" = 1 && systemctl -q is-active $u'
        vm 'pkill -STOP -P $(systemctl show -P MainPID systemd-vmspawn@cmtest-ord1) swtpm' < /dev/null || die "swtpm of cmtest-ord1 could not be halted"
        page tcrash.mjs force
        host "cmtest-ord1 stays off after it was forced off" 'sleep 15; test "$(systemctl is-active systemd-vmspawn@cmtest-ord1)" = inactive'
        vm 'cd /var/tmp && truncate -s 64M cmtest-used.img && mkfs.ext4 -q cmtest-used.img && mkdir cmtest-used && mount -o loop cmtest-used.img cmtest-used' < /dev/null ||
            die "the disk that is in use could not be made"
        page tcrash.mjs used
        vm 'umount /var/tmp/cmtest-used' < /dev/null
        soon "the host does not use the disk any more" 'test -z "$(losetup -j /var/tmp/cmtest-used.img)"'
        page tcrash.mjs disk
        page torder.mjs first
        cut
        host "cmtest-ord2 starts although cmtest-ord1 is gone" 'systemctl start systemd-vmspawn@cmtest-ord2'
        page torder.mjs "none second"
        vm 'rm -rf /etc/systemd/system/systemd-vmspawn@cmtest-ord[12].service.d /var/tmp/cmtest-used* && systemctl daemon-reload' < /dev/null

        vm 'curl -fsS -o /var/tmp/cmtest-image.qcow2 '"$CMTEST_IMAGE_URL" < /dev/null
        vm sh -s <<'EOF' || die "cmtest-full could not be started"
    set -e
    d=/var/lib/cockpit-machined/disks/cmtest-full
    truncate -s 600M /var/tmp/cmtest-full.img
    mkfs.ext4 -q -m 0 /var/tmp/cmtest-full.img
    mkdir -p $d
    mount -o loop /var/tmp/cmtest-full.img $d
    /usr/lib/systemd/systemd-import --class=machine raw /var/tmp/cmtest-image.qcow2 cmtest-full
    mv /var/lib/machines/cmtest-full.raw $d/disk.raw
    dd if=/dev/zero of=$d/filler bs=64k status=none 2>/dev/null || true
    sync
    restorecon -R $d
    systemd-run --quiet --unit=cmtest-full systemd-vmspawn --quiet --machine=cmtest-full --image=$d/disk.raw --efi-nvram-state=off --ram=512M --keep-unit --tpm=no --secure-boot=no --pass-ssh-key=no --console=read-only
    EOF
        page tfull.mjs stopped
        vm 'rm /var/lib/cockpit-machined/disks/cmtest-full/filler' < /dev/null
        page tfull.mjs resume
        host "cmtest-full goes on without an error" 'sleep 20; systemctl -q is-active cmtest-full && ! journalctl -a -u cmtest-full -o cat --no-pager | grep -iE "I/O error|remounting.*read-only"'
        vm 'systemctl kill -s KILL cmtest-full; systemctl stop cmtest-full; umount /var/lib/cockpit-machined/disks/cmtest-full && rmdir /var/lib/cockpit-machined/disks/cmtest-full && rm /var/tmp/cmtest-full.img; systemctl reset-failed cmtest-full' < /dev/null
        vm sh -s <<'EOF' || die "the signed image could not be made"
    set -e
    d=/var/tmp/cmtest-fedora
    rm -rf $d && mkdir -p $d /run/cmtest /etc/pki/rpm-gpg && cd $d
    ln ../cmtest-image.qcow2 Fedora-Cloud-Base-Generic-99-1.1.x86_64.qcow2
    echo wrong > Fedora-Cloud-Base-Wrong-99-1.1.x86_64.qcow2
    sum=$(sha256sum < Fedora-Cloud-Base-Generic-99-1.1.x86_64.qcow2)
    export GNUPGHOME=/run/cmtest/gpg
    rm -rf $GNUPGHOME && mkdir -m 700 $GNUPGHOME
    gpg --batch --quiet --passphrase '' --quick-gen-key cmtest ed25519 sign never
    gpg --armor --export > /etc/pki/rpm-gpg/RPM-GPG-KEY-fedora-99-primary
    for v in Generic Wrong; do echo "SHA256 (Fedora-Cloud-Base-$v-99-1.1.x86_64.qcow2) = ${sum%% *}"; done | gpg --batch --clearsign > Fedora-Cloud-99-1.1-x86_64-CHECKSUM
    gpgconf --kill all
    openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout /run/cmtest/tls.key -out /etc/pki/ca-trust/source/anchors/cmtest.pem 2>/dev/null
    update-ca-trust
    systemd-run --quiet --unit=cmtest-fedora --working-directory=$d python3 -c '
    import http.server, ssl
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 8443), http.server.SimpleHTTPRequestHandler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain("/etc/pki/ca-trust/source/anchors/cmtest.pem", "/run/cmtest/tls.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    server.serve_forever()'
    for i in $(seq 40); do curl -fsS -o /dev/null https://localhost:8443/Fedora-Cloud-99-1.1-x86_64-CHECKSUM 2>/dev/null && exit 0; sleep 0.25; done
    exit 1
    EOF
        page tfedora.mjs "hint nokey wrong"
        host "an image with another checksum than the signed one left nothing behind" \
            '! ls -d /var/lib/machines/cmtest-fed* /var/lib/machines/.#raw* /var/lib/machines/.raw-*Fedora* /etc/systemd/system/systemd-vmspawn@cmtest-fed.service.d 2>/dev/null | grep -q .'
        page tfedora.mjs create
        host "the image with the signed checksum is there, as a raw one" 'test -s /var/lib/machines/cmtest-fed.raw && test "$(head -c 3 /var/lib/machines/cmtest-fed.raw)" != QFI'
        page tfedora.mjs delete
        vm 'systemctl stop cmtest-fedora; rm -rf /var/tmp/cmtest-fedora /etc/pki/rpm-gpg/RPM-GPG-KEY-fedora-99-primary /etc/pki/ca-trust/source/anchors/cmtest.pem; update-ca-trust' < /dev/null
        export CMTEST_IMAGE=/var/tmp/cmtest-image.qcow2
        page t6.mjs "cancel-import import-edit import-runs force-off-delete"
        host "cmtest-imp is gone, and so is what the cancelled import began, with its settings" \
            '! ls -d /var/lib/machines/cmtest-imp* /var/lib/machines/cmtest-can2* /etc/systemd/system/systemd-vmspawn@cmtest-can2.service.d /etc/systemd/system/systemd-vmspawn@cmtest-imp.service.d 2>/dev/null | grep .'
        page t7.mjs delete
    }

    extensions() {
        set -e
        note "extensions that fit and that do not, an update and a download"
        vm bash -s <<'EOF' || die "the extensions could not be made"
    set -e
    mk() {
        mkdir -p "$1/usr/lib/extension-release.d" "$1/usr/share/cmtest"
        echo "$3" > "$1/usr/share/cmtest/$2"
        printf 'ID=fedora\nVERSION_ID=%s\n' "$4" > "$1/usr/lib/extension-release.d/extension-release.$2"
    }
    image() { mk "/run/cmtest/ext/$2" "$2" "$3" "$4"; truncate -s 4M "$1"; mkfs.ext4 -q -d "/run/cmtest/ext/$2" "$1"; }
    version=$(. /etc/os-release && echo "$VERSION_ID")
    mkdir -p /var/lib/extensions /var/lib/extensions.d /var/tmp/cmtest-src /etc/sysupdate.cmtest.d
    mk /var/lib/extensions/cmtest-good cmtest-good good "$version"
    mk /var/lib/extensions/cmtest-old cmtest-old old 1
    image /var/lib/extensions.d/cmtest-up_1.raw cmtest-up 1 "$version"
    ln -s ../extensions.d/cmtest-up_1.raw /var/lib/extensions/cmtest-up.raw
    image /var/tmp/cmtest-src/cmtest-up_2.raw cmtest-up 2 "$version"
    image /var/tmp/cmtest-src/cmtest-web-1.0.raw cmtest-web web "$version"
    (cd /var/tmp/cmtest-src && sha256sum cmtest-web-1.0.raw > SHA256SUMS)
    printf '[Transfer]\nVerify=no\n\n[Source]\nType=regular-file\nPath=/var/tmp/cmtest-src\nMatchPattern=cmtest-up_@v.raw\n\n[Target]\nType=regular-file\nPath=/var/lib/extensions.d\nMatchPattern=cmtest-up_@v.raw\nCurrentSymlink=/var/lib/extensions/cmtest-up.raw\nInstancesMax=2\n' > /etc/sysupdate.cmtest.d/up.transfer
    systemd-run --quiet --collect --unit=cmtest-www python3 -m http.server -b 127.0.0.1 -d /var/tmp/cmtest-src 8099
    systemd-sysext refresh
    EOF
        merged() { host "$1" "grep -qx '$3' /usr/share/cmtest/$2"; }
        absent() { host "$1" "! ls -d $2 2>/dev/null | grep ."; }
        merged "cmtest-good is merged" cmtest-good good
        absent "cmtest-old is not" /usr/share/cmtest/cmtest-old
        page text.mjs "look off"
        absent "the files of cmtest-good are gone from the system" /usr/share/cmtest/cmtest-good
        host "it is off for good, and its image is still there" 'test -d /etc/extensions/cmtest-good && test -d /var/lib/extensions/cmtest-good'
        page text.mjs "on boot"
        host "it is off until the next boot" 'test ! -e /etc/extensions/cmtest-good && test -d /run/extensions/cmtest-good && test ! -e /usr/share/cmtest/cmtest-good'
        page text.mjs "on run0"
        merged "and on again" cmtest-good good
        absent "with no mask left" "/etc/extensions/cmtest-good /run/extensions/cmtest-good"

        vm 'd=/var/lib/extensions/cmtest-late; mkdir -p $d/usr/lib/extension-release.d $d/usr/share/cmtest; echo late > $d/usr/share/cmtest/cmtest-late; echo ID=_any > $d/usr/lib/extension-release.d/extension-release.cmtest-late' < /dev/null
        page text.mjs merge
        merged "what was put there by hand is merged" cmtest-late late
        page text.mjs remove
        absent "and gone once it is removed" "/usr/share/cmtest/cmtest-late /var/lib/extensions/cmtest-late"

        page text.mjs check
        merged "a check changes nothing" cmtest-up 1
        page text.mjs update
        merged "the update is merged" cmtest-up 2
        page text.mjs add
        merged "a download with a checksum is merged" cmtest-web web
        web

        vm 'd=/run/confexts/cmtest-full/etc/extension-release.d; mkdir -p $d /run/cmtest/full && echo ID=_any > $d/extension-release.cmtest-full && mount -t overlay -o ro,lowerdir=/run/cmtest/full:/etc transient /etc' < /dev/null || die "/etc could not be covered"
        page text.mjs blocked
        host "/etc is as it was" 'umount -l /etc && rm -r /run/confexts/cmtest-full && ! findmnt -n -S transient'

        note "a configuration extension, and the files that the host has in place of its own"
        vm bash -s <<'EOF' || die "the configuration extension could not be made"
    set -e
    [ ! -e /var/lib/extensions.mutable ] || { echo "this host has a writable layer already" >&2; exit 1; }
    d=/run/cmtest/ext/cmtest-conf/etc
    mkdir -p $d/extension-release.d $d/cmtest/gone $d/cmtest/again $d/systemd/network /var/lib/confexts /var/lib/extensions.mutable/etc /etc/systemd/confext.conf.d
    touch /var/lib/extensions.mutable/cmtest
    echo ID=_any > $d/extension-release.d/extension-release.cmtest-conf
    for f in kept changed deleted gone/one gone/two again/one; do echo "shipped $f" > $d/cmtest/$f; done
    printf '[Match]\nName=cmtest-cx0\n\n[Network]\nAddress=172.31.229.1/24\n' > $d/systemd/network/30-cmtest-cx.network
    chcon -R --reference=/etc/systemd ${d%/etc}
    chcon --reference=/etc $d /var/lib/extensions.mutable/etc
    truncate -s 4M /var/lib/confexts/cmtest-conf.raw
    mkfs.ext4 -q -d ${d%/etc} /var/lib/confexts/cmtest-conf.raw
    printf '[ConfExt]\nMutable=auto\n' > /etc/systemd/confext.conf.d/cmtest.conf
    systemd-confext refresh
    echo "local changed" > /etc/cmtest/changed
    rm -r /etc/cmtest/deleted /etc/cmtest/gone /etc/cmtest/again
    mkdir /etc/cmtest/again
    networkctl reload
    ip link add cmtest-cx0 type dummy
    ip link set cmtest-cx0 up
    EOF
        soon "cmtest-cx0 uses the file of the extension" 'networkctl status cmtest-cx0 | grep -q /etc/systemd/network/30-cmtest-cx.network'
        page text.mjs "conffiles confback"
        host "the file of the extension is back, and the others are as they were" \
            'grep -qx "shipped changed" /etc/cmtest/changed && ! ls /var/lib/extensions.mutable/etc/cmtest/changed 2>/dev/null && ! ls /etc/cmtest/deleted 2>/dev/null && ! ls /etc/cmtest/gone 2>/dev/null && grep -qx "local changed" /root/changed && rm /root/changed'
        page text.mjs confdir
        host "a deleted directory is back as a whole" 'grep -qx "shipped gone/one" /etc/cmtest/gone/one && grep -qx "shipped gone/two" /etc/cmtest/gone/two'
        absent "nothing is left of the work" "/var/lib/extensions.mutable/.cockpit-machined* /run/cockpit-machined-diff*"
        page tnetw.mjs shippedfile
        soon "a drop-in goes beside the file of the extension, which stays in use" \
            'ip -br addr show cmtest-cx0 | grep 172.31.229.1/24 | grep -q 172.31.228.1/24 && ls /etc/systemd/network/30-cmtest-cx.network.d/50-local.conf >/dev/null && ! ls /var/lib/extensions.mutable/etc/systemd/network/30-cmtest-cx.network 2>/dev/null'
        vm 'echo "# local" >> /etc/systemd/network/30-cmtest-cx.network' < /dev/null
        page tnetw.mjs changedfile
        vm 'ip link del cmtest-cx0; systemd-sysext unmerge' < /dev/null
    }

    units() {
        set -e
        note "units that were added, extended and masked"
        vm bash -s <<'EOF' || die "the units could not be made"
    cd /etc/systemd/system
    printf '[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=true\n' | tee cmtest-added.service > cmtest-t@.service
    printf '[Service]\nType=oneshot\nExecStart=false\n' > cmtest-failed.service
    ln -s /dev/null cmtest-masked.service
    mkdir -p systemd-timedated.service.d
    printf '[Service]\nEnvironment=CMTEST=extended\n' > systemd-timedated.service.d/cmtest.conf
    systemctl daemon-reload
    systemctl start cmtest-added.service cmtest-t@1.service
    systemctl start cmtest-failed.service 2>/dev/null
    systemd-run --quiet --collect --unit=cmtest-run sleep 600
    EOF
        page tunits.mjs

        note "the disks, with one that fails, an image that is mounted and one that nothing uses"
        vm bash -s <<'EOF' || die "the images could not be attached"
    set -e
    d=/var/tmp/cmtest-storage
    mkdir -p $d/at
    truncate -s 64M $d/mounted.raw $d/idle.raw
    mkfs.ext4 -q -L cmtest-fs $d/mounted.raw
    mount -o loop $d/mounted.raw $d/at
    head -c 30M /dev/zero > $d/at/zeros
    sync -f $d/at
    losetup -f $d/idle.raw
    udevadm settle
    cat > /usr/local/bin/smartctl <<'STUB'
    #!/bin/sh
    [ "$4" = /dev/vda ] && passed=false || passed=true
    echo '{"device":{"name":"'$4'"},"smart_status":{"passed":'$passed'}}'
    exit 8
    STUB
    chmod 755 /usr/local/bin/smartctl
    EOF
        page tstorage.mjs
    }

    sysimage() {
        set -e
        note "the system image, with stand-ins for bootc and skopeo"
        vm bash -s <<'EOF' || die "the stand-ins could not be put in place"
    set -e
    d=/var/tmp/cmtest-sysimage
    mkdir -p $d
    cat > $d/bootc <<'STUB'
    #!/bin/bash
    d=/var/tmp/cmtest-sysimage
    entry() { echo '{"downloadOnly":false,"pinned":false,"ostree":{"stateroot":"cmtest","checksum":"v'$1'","deploySerial":0},"image":{"architecture":"amd64","version":"'$1'.0","timestamp":"2026-12-0'$1'T10:00:00Z","imageDigest":"sha256:'$(sha256sum < $d/manifest-$1 | cut -d' ' -f1)'","image":{"image":"registry.example.org/os:45","transport":"registry"}}}'; }
    case "$1" in
    status)
        staged=null rollback=null
        [ ! -s $d/staged ] || staged=$(entry $(cat $d/staged))
        [ ! -s $d/rollback ] || rollback=$(entry $(cat $d/rollback))
        [ -e $d/queued ] && queued=true || queued=false
        echo '{"status":{"booted":'$(entry $(cat $d/booted))',"staged":'$staged',"rollback":'$rollback',"rollbackQueued":'$queued'}}' ;;
    rollback) rm -f $d/staged; if [ -e $d/queued ]; then rm $d/queued; else touch $d/queued; fi ;;
    upgrade)
        cp $d/latest $d/staged ;;
    esac
    STUB
    printf '#!/bin/sh\nd=/var/tmp/cmtest-sysimage\n[ ! -e $d/offline ] || { echo "connection refused" >&2; exit 1; }\ncat "$d/manifest-$(cat $d/latest)"\n' > $d/skopeo
    chmod 755 $d/bootc $d/skopeo
    for v in 1 2 3; do echo '{"layers":['$v']}' > $d/manifest-$v; done
    echo 2 > $d/booted; echo 1 > $d/rollback; echo 2 > $d/latest
    for v in 1 2 3; do
        v=$d/deploy/cmtest/deploy/v$v.0
        mkdir -p $v/usr/etc/cmtest $v/etc/cmtest
        echo "from image ${v: -3:1}" > $v/usr/etc/cmtest/dogfood
        echo mine > $v/etc/cmtest/dogfood
        echo "from image 1" | tee $v/usr/etc/cmtest/later > $v/usr/etc/cmtest/removed
        install -m 0600 /dev/null $v/usr/etc/cmtest/secret
    done
    cp -a /etc/. $d/deploy/cmtest/deploy/v2.0/usr/etc
    mkdir -m 0700 -p /etc/cmtest/private
    chmod 0755 /etc/cmtest
    for f in dogfood later added; do echo mine > /etc/cmtest/$f; done
    echo "do not show this" | tee /etc/cmtest/private/file > /etc/cmtest/secret
    chmod 0600 /etc/cmtest/secret
    echo key > /etc/ssh/ssh_host_cmtest_key
    echo "from image 3" > $d/deploy/cmtest/deploy/v3.0/usr/etc/cmtest/later
    mount --bind $d/deploy /sysroot/ostree/deploy
    for p in bootc skopeo; do
        chcon --reference=/usr/bin/$p $d/$p
        mount --bind $d/$p /usr/bin/$p
    done
    EOF
        page tsysimage.mjs "look fs etc current"
        vm 'touch /var/tmp/cmtest-sysimage/offline'
        page tsysimage.mjs error
        vm 'rm /var/tmp/cmtest-sysimage/offline; echo 3 > /var/tmp/cmtest-sysimage/latest'
        page tsysimage.mjs "update etcnext restart rollback stay"
        vm 'echo 3 > /var/tmp/cmtest-sysimage/rollback'
        page tsysimage.mjs previous
        page tsysimage.mjs auto
        CMTEST_USER=viewer page tsysimage.mjs limited
        host "the stand-ins are gone" 'umount /usr/bin/bootc /usr/bin/skopeo /sysroot/ostree/deploy && bootc --version | grep -q "^bootc "'
    }

    sysupdate() {
        set -e
        note "a system that systemd-sysupdate updates: two partitions on a loop device, and a file with a boot counter"
        vm bash -s <<'EOF' || die "the system could not be made"
    set -e
    [ ! -e /etc/sysupdate.d ] || { echo "this host has definitions already" >&2; exit 1; }
    d=/var/tmp/cmtest-sysupdate
    mkdir -p $d/all $d/src $d/boot /etc/sysupdate.d
    for v in 1 2 3; do head -c 3M /dev/urandom > $d/all/os_$v.raw; echo $v > $d/all/os_$v.efi; done
    cat > $d/publish <<'PUBLISH'
    #!/bin/sh
    cd /var/tmp/cmtest-sysupdate/src && cp ../all/os_$1.* . && sha256sum os_* > SHA256SUMS
    PUBLISH
    sh $d/publish 1
    cp $d/all/os_1.efi $d/boot
    truncate -s 64M $d/disk.img
    printf 'label: gpt\nsize=8M, type=linux-usr-x86-64, name="os_1"\nsize=8M, type=linux-usr-x86-64, name="_empty"\n' | sfdisk -q $d/disk.img
    loop=$(losetup -P --show -f $d/disk.img)
    cat $d/all/os_1.raw > ${loop}p1
    source='[Transfer]\nVerify=no\nProtectVersion=%%A\n\n[Source]\nType=url-file\nPath=http://127.0.0.1:8098/\n'
    printf "$source"'MatchPattern=os_@v.raw\n\n[Target]\nType=partition\nPath=%s\nMatchPattern=os_@v\nMatchPartitionType=usr\nInstancesMax=2\n' "$loop" > /etc/sysupdate.d/cmtest-10-usr.transfer
    printf "$source"'MatchPattern=os_@v.efi\n\n[Target]\nType=regular-file\nPath=%s\nMatchPattern=os_@v+@l-@d.efi os_@v+@l.efi os_@v.efi\nTriesLeft=3\nTriesDone=0\nInstancesMax=2\n' $d/boot > /etc/sysupdate.d/cmtest-20-boot.transfer
    { grep -v ^IMAGE_VERSION= /usr/lib/os-release; echo IMAGE_VERSION=1; } > $d/os-release
    chcon --reference=/usr/lib/os-release $d/os-release
    mount --bind $d/os-release /usr/lib/os-release
    systemd-run --quiet --collect --unit=cmtest-sysupdate-www python3 -m http.server -b 127.0.0.1 -d $d/src 8098
    EOF
        d=/var/tmp/cmtest-sysupdate
        page tsysupdate.mjs "look current"
        vm "sh $d/publish 2; mv $d/src/SHA256SUMS $d/away" < /dev/null
        page tsysupdate.mjs error
        vm "mv $d/away $d/src/SHA256SUMS" < /dev/null
        page tsysupdate.mjs "update restart"
        host "the new version is in the other partition, and has its file" "cmp -n 3145728 -i 9437184:0 $d/disk.img $d/all/os_2.raw && sfdisk --part-label $d/disk.img 2 | grep -qx os_2 && test -e $d/boot/os_2+3-0.efi"
        vm "sh $d/publish 3; echo broken >> $d/src/os_3.raw" < /dev/null
        host "an update that fails says so" "! /usr/lib/systemd/systemd-sysupdate update"
        host "a failed update leaves the version that runs alone" "cmp -n 3145728 -i 1048576:0 $d/disk.img $d/all/os_1.raw"
        vm "sh $d/publish 3" < /dev/null
        page tsysupdate.mjs again
        vm "mv $d/boot/os_3+3-0.efi $d/boot/os_3+0-3.efi" < /dev/null
        page tsysupdate.mjs notstarted
        vm 'mount --bind /dev/null /usr/bin/bootc' < /dev/null
        page tsysupdate.mjs only
        CMTEST_USER=viewer page tsysupdate.mjs limited
        vm "mv /etc/sysupdate.d/cmtest-*.transfer $d" < /dev/null
        page tsysupdate.mjs none
        host "the stand-ins are gone" 'umount /usr/bin/bootc /usr/lib/os-release'
    }

    guests() {
        set -e
        note "guests in the units of somebody else"
        vm bash -s <<'EOF' || die "the units with guests could not be made"
    set -e
    mkdir -p /var/tmp/cmtest-guests
    truncate -s 64M /var/tmp/cmtest-guests/vm.raw /var/tmp/cmtest-guests/scope.raw
    cd /etc/systemd/system
    unit() {
        printf '[Unit]\nDescription=%s\nDocumentation=file:///etc/cmtest.toml\n\n[Service]\nType=exec\nDelegate=yes\nKillMode=mixed\nTimeoutStopSec=10\nRestart=always\nRestartSec=1\nExecStart=%s\n' "$2" "$3" > "$1"
    }
    unit cmtest-g-ct.service "The database of cmtest" \
        "/usr/bin/systemd-nspawn --quiet --keep-unit --machine=cmtest-gct --directory=/ --volatile=yes --as-pid2 -- /usr/bin/sleep infinity"
    unit cmtest-g-vm.service "The web server of cmtest" \
        "/usr/bin/timeout --foreground --kill-after=60 1d /usr/bin/systemd-vmspawn --machine=cmtest-gvm --image=/var/tmp/cmtest-guests/vm.raw --cpus=1 --ram=256M --keep-unit --tpm=no --secure-boot=no --pass-ssh-key=no --console=read-only"
    unit cmtest-g-scope.service "The mail server of cmtest" \
        "/usr/bin/systemd-vmspawn -M cmtest-gsc --image=/var/tmp/cmtest-guests/scope.raw --ram=256M --tpm=no --secure-boot=no --pass-ssh-key=no --console=read-only"
    sed -i '/^ExecStart=/a ExecStop=/bin/kill -TERM $MAINPID' cmtest-g-vm.service
    systemctl daemon-reload
    EOF
        inactive() { host "$1 is stopped and has not failed" "test \"\$(systemctl show -P ActiveState $1)\" = inactive && ! machinectl list --no-legend | grep -q $2"; }
        page tguests.mjs "ct-listed ct-start"
        host "the unit of the container was started" 'systemctl -q is-active cmtest-g-ct && test "$(machinectl show cmtest-gct -P Unit --value)" = cmtest-g-ct.service'
        page tguests.mjs "ct-restart ct-stop ct-force"
        inactive cmtest-g-ct cmtest-gct
        page tguests.mjs "vm-listed vm-start"
        host "the unit of the virtual machine was started" 'systemctl -q is-active cmtest-g-vm && test "$(machinectl show cmtest-gvm -P Unit --value)" = cmtest-g-vm.service'
        first=$(vm 'systemctl show -P InvocationID cmtest-g-vm' < /dev/null)
        page tguests.mjs "vm-open vm-pause vm-reboot"
        host "the reboot stopped and started the unit" "test \"\$(systemctl show -P InvocationID cmtest-g-vm)\" != $first"
        page tguests.mjs "vm-open vm-off vm-force vm-again vm-end"
        host "force left nothing of the virtual machine behind" 'test ! -e /run/systemd/vmspawn/cmtest-gvm && test "$(systemctl show -P NRestarts cmtest-g-vm)" = 0'
        inactive cmtest-g-vm cmtest-gvm
        page tguests.mjs vm-scope
        page tguests.mjs vm-cancel
        inactive cmtest-g-scope cmtest-gsc
        host "nothing is left that would start it again" '! systemctl -q is-active cockpit-machined-power-cmtest-gsc.service'
    }

    reboot() {
        cleanup || die "the test host could not be cleaned up"
        set -e
        serve
        page tfwr.mjs presetkeep
        vm sh -s "$CMTEST_IMAGE_URL" <<'EOF' || die "the test host could not be prepared"
    set -e
    curl -fsS -o /var/tmp/cmtest-image.qcow2 "$1"
    /usr/lib/systemd/systemd-import --class=machine raw /var/tmp/cmtest-image.qcow2 cmtest-rb1
    cp --reflink=auto /var/lib/machines/cmtest-rb1.raw /var/lib/machines/cmtest-rb2.raw
    for n in 1 2; do
        mkdir -p /etc/systemd/system/systemd-vmspawn@cmtest-rb$n.service.d
        printf '[Service]\nRuntimeDirectory=cockpit-vm-%%i\nRuntimeDirectoryMode=0700\nEnvironment="SYSTEMD_VMSPAWN_QEMU_EXTRA=-qmp unix:/run/cockpit-vm-%%i/qmp,server=on,wait=off"\nDeviceAllow=/dev/fuse rw\nExecStart=\nExecStart=systemd-vmspawn --quiet --register=yes --keep-unit --machine=%%i --ram=256M --console=headless --notify-ready=no\n' > /etc/systemd/system/systemd-vmspawn@cmtest-rb$n.service.d/10-cmtest.conf
    done
    printf '[Unit]\nAfter=systemd-vmspawn@cmtest-rb1.service\n' > /etc/systemd/system/systemd-vmspawn@cmtest-rb2.service.d/20-cmtest.conf
    printf '[NetDev]\nName=cmtest-rbbr\nKind=bridge\n' > /etc/systemd/network/10-cmtest-rbbr.netdev
    systemctl daemon-reload
    systemctl start systemd-vmspawn@cmtest-rb1 systemd-vmspawn@cmtest-rb2
    EOF
        CMTEST_MACHINES="cmtest-rb1 cmtest-rb2" page tauto.mjs on
        soon "both guests have booted and are idle" \
            'use() { systemctl show -P CPUUsageNSec systemd-vmspawn@cmtest-rb1 systemd-vmspawn@cmtest-rb2 | grep . | paste -sd " "; }; read a b <<< "$(use)"; sleep 10; read c d <<< "$(use)"; [ $((c - a)) -lt 1000000000 ] && [ $((d - b)) -lt 1000000000 ]'
        vm bash -s <<'EOF' || die "the backup could not be set up"
    mkdir /var/tmp/cmtest-backup
    /usr/libexec/cockpit-machined-helper backup setup <<< '{"repository":"/var/tmp/cmtest-backup","host":"cmtest","env":[],"exclude":[],"schedule":{"time":"'"$(date -d '+6 minutes' +%H:%M)"'","days":["Mon","Tue","Wed","Thu","Fri","Sat","Sun"]},"keep":{"last":3,"daily":0,"weekly":0,"monthly":0},"password":"cmtest-pw","create":true}'
    EOF

        note "restarting the test host"
        boot=$(vm 'cat /proc/sys/kernel/random/boot_id' < /dev/null)
        vm 'systemctl reboot' < /dev/null || true
        for i in $(seq 180); do
            now=$(vm 'cat /proc/sys/kernel/random/boot_id' < /dev/null 2>/dev/null) && [ "$now" != "$boot" ] && break
            sleep 3
        done
        [ -n "$now" ] && [ "$now" != "$boot" ] || die "the test host did not come back"
        echo "ok        the test host is back"
        host "both guests had shut down by themselves, cmtest-rb2 first" \
            'j() { journalctl -b -1 -o short-monotonic --no-pager -u "systemd-vmspawn@cmtest-rb*"; }; ! j | grep -E "Trying to halt qemu|did not shut down" && j | grep "Deactivated successfully" | grep -o "cmtest-rb[12]" | uniq | tr "\n" " " | grep -qx "cmtest-rb2 cmtest-rb1 "'
        host "the firewall is loaded" 'nft list chain inet cockpit_nftables input | grep -q "policy drop"'
        web
        host "the bridge is there" 'ip link show cmtest-rbbr'
        soon "both guests run again, cmtest-rb1 first" \
            't() { systemctl show -P $2TimestampMonotonic systemd-vmspawn@cmtest-$1; }; systemctl -q is-active systemd-vmspawn@cmtest-rb1 && systemctl -q is-active systemd-vmspawn@cmtest-rb2 && test "$(t rb2 ExecMainStart)" -ge "$(t rb1 ActiveEnter)"'
        for i in $(seq 200); do
            vm 'jq -e ".problem == null and ([.guests[\"vm-cmtest-rb1\", \"vm-cmtest-rb2\"].good] | all)" /var/lib/cockpit-machined/backup/state.json' < /dev/null >/dev/null 2>&1 && break
            sleep 3
        done
        host "the backup that was due after the restart was made" 'jq -e ".problem == null and ([.guests[\"vm-cmtest-rb1\", \"vm-cmtest-rb2\"].good] | all)" /var/lib/cockpit-machined/backup/state.json || { cat /var/lib/cockpit-machined/backup/state.json; false; }'
    }

    limited() {
        set -e
        if ! vm id viewer < /dev/null >/dev/null 2>&1; then
            vm 'useradd -M -d /var/home/viewer viewer && echo viewer:cmtest | chpasswd 2>/dev/null && install -d -m 0700 -o viewer -g viewer /var/home/viewer' < /dev/null
            [ $deploy = no ] || just vm-deploy "$key"
        fi
        state() { vm 'exec 2>&1; nft -s list ruleset; ls /etc/systemd/network /run/systemd/network /etc/systemd/nspawn /var/lib/machines; machinectl list --no-legend' < /dev/null; }
        before=$(state)
        CMTEST_USER=viewer CMTEST_PASSWORD=cmtest page tlimited.mjs
        after=$(state)
        [ "$after" = "$before" ] || { printf 'before:\n%s\nafter:\n%s\n' "$before" "$after"; die "the host changed while somebody without administrative access looked"; }
        echo "ok        the host is as it was"
    }

    foreign() {
        set -e
        host "NetworkManager and firewalld run on this test host (the nm VARIANT of vm-build)" 'systemctl -q is-active NetworkManager firewalld'
        vm 'ip link add cmtest-va0 type dummy && ip link set cmtest-va0 up' < /dev/null
        page tforeign.mjs fw
        page tforeign.mjs rule
        host "the rule is loaded beside firewalld" 'nft list table inet cockpit_nftables >/dev/null && nft list table inet firewalld >/dev/null && systemctl -q is-active firewalld'
        page tforeign.mjs clean
        host "the rules are gone and firewalld filters as before" '! nft list table inet cockpit_nftables 2>/dev/null && nft list table inet firewalld >/dev/null && systemctl -q is-active firewalld'
        page tforeign.mjs net
        host "NetworkManager still has enp0s2, and systemd-networkd no file for it" 'nmcli -t -f DEVICE,STATE device | grep -qx enp0s2:connected && ! ls /etc/systemd/network/*enp0s2* /run/systemd/network/*enp0s2* 2>/dev/null'
        page tforeign.mjs route
        sleep 35
        host "the route is there, with its metric, and only until the next boot" 'ip route show 10.123.0.0/16 | grep -q "via 10.0.2.2 .*metric 50" && nmcli -g GENERAL.STATE connection show "Wired connection 1" | grep -q activated'
        # two ends of veth pairs as network cards: NetworkManager leaves veth alone unless told otherwise.  p0 has a
        # connection of its own, which it has to get back
        vm 'for i in 0 1; do ip link add cmtest-p$i type veth peer name cmtest-q$i && ip link set cmtest-q$i up && nmcli device set cmtest-p$i managed yes; done; nmcli connection add type ethernet con-name cmtest-p0 ifname cmtest-p0 ipv4.method manual ipv4.addresses 198.51.100.5/24 ipv6.method disabled >/dev/null && nmcli --wait 10 connection up cmtest-p0 >/dev/null' < /dev/null
        page tforeign.mjs bridge
        host "the bridge has its port and its address, and connections for good" 'ip -4 address show cmtest-br0 | grep -q 172.31.251.1/24 && ip link show cmtest-p0 | grep -q "master cmtest-br0" && test -e /etc/NetworkManager/system-connections/cockpit-cmtest-br0-cmtest-p0.nmconnection && ! ls /etc/systemd/network/*cmtest* 2>/dev/null'
        page tforeign.mjs ports
        soon "the port that left has its own address again, and the other one joined" 'ip -4 address show cmtest-p0 | grep -q 198.51.100.5/24 && ip link show cmtest-p1 | grep -q "master cmtest-br0"'
        host "the bridge still has both gateways" '[ "$(nmcli -e no -g ipv4.gateway,ipv6.gateway connection show cockpit-cmtest-br0 | xargs)" = "172.31.251.254 fd00:cafe:1::fe" ] && ip route show default dev cmtest-br0 | grep -q 172.31.251.254 && ip -6 route show default dev cmtest-br0 | grep -q fd00:cafe:1::fe'
        page tforeign.mjs vlan
        host "the VLAN is on the bridge, until the next boot" 'ip -d link show cmtest-v10 | grep -q "vlan protocol 802.1Q id 10" && ip -4 address show cmtest-v10 | grep -q 172.31.240.1/24 && test ! -e /etc/NetworkManager/system-connections/cockpit-cmtest-v10.nmconnection'
        page tforeign.mjs bond
        host "the bond has its port" 'ip link show cmtest-p0 | grep -q "master cmtest-bd0" && ip -d link show cmtest-bd0 | grep -q "mode active-backup"'
        page tforeign.mjs delete
        soon "all of them are gone, and the port has its own address again" '! ls -d /sys/class/net/cmtest-br0 /sys/class/net/cmtest-bd0 /sys/class/net/cmtest-v10 2>/dev/null && ! nmcli -t -f NAME connection | grep ^cockpit-cmtest- && ip -4 address show cmtest-p0 | grep -q 198.51.100.5/24'
        (page tforeign.mjs bridgecut) || true
        soon "NetworkManager undid the bridge that cut the page off" 'ip -4 address show enp0s2 | grep -q 10.0.2.15 && test ! -e /sys/class/net/cmtest-br1 && ! nmcli -t -f NAME connection | grep ^cockpit-cmtest-'
        vm 'nmcli connection delete cmtest-p0 >/dev/null; ip link del cmtest-p0; ip link del cmtest-p1' < /dev/null
        vm 'bootc usr-overlay >/dev/null 2>&1 || true; mkdir -p /usr/lib/NetworkManager/system-connections && printf "[connection]\nid=cmtest-nm0\nuuid=5e1f3c2a-7d4b-4c1e-9a6f-0c0de0000001\ntype=dummy\ninterface-name=cmtest-nm0\n\n[ipv4]\nmethod=manual\naddress1=10.99.0.5/24\n\n[ipv6]\nmethod=disabled\n" > /usr/lib/NetworkManager/system-connections/cmtest-nm0.nmconnection && chmod 600 /usr/lib/NetworkManager/system-connections/cmtest-nm0.nmconnection && nmcli connection reload && nmcli connection up cmtest-nm0 >/dev/null' < /dev/null
        page tforeign.mjs image
        host "the route of the image connection is in table 112, and nothing was written to /etc" 'ip route show table 112 | grep -q "10.124.0.0/16 via 10.99.0.1" && ! ls /etc/NetworkManager/system-connections/*cmtest-nm0* 2>/dev/null'
        vm 'ip rule add from 192.0.2.12 to 203.0.113.0/24 table 112 priority 100' < /dev/null
        page tforeign.mjs rules
        vm 'ip rule del priority 100; systemctl mask --runtime --now systemd-networkd.service systemd-networkd.socket systemd-networkd-varlink.socket systemd-networkd-varlink-metrics.socket systemd-networkd-resolve-hook.socket' < /dev/null
        host "systemd-networkd does not run" '! systemctl -q is-active systemd-networkd.service'
        page tforeign.mjs alone
        host "systemd-networkd still does not run" '! systemctl -q is-active systemd-networkd.service'
        vm 'systemctl unmask --runtime systemd-networkd.service systemd-networkd.socket systemd-networkd-varlink.socket systemd-networkd-varlink-metrics.socket systemd-networkd-resolve-hook.socket && systemctl start systemd-networkd.service' < /dev/null
        (page tforeign.mjs cut) || true
        soon "NetworkManager undid the change that cut the page off" 'ip -4 address show enp0s2 | grep -q 10.0.2.15 && nmcli -t -f DEVICE,STATE device | grep -qx enp0s2:connected'
        vm 'rm -f /usr/lib/NetworkManager/system-connections/cmtest-nm0.nmconnection && nmcli connection reload && nmcli connection up "Wired connection 1" >/dev/null' < /dev/null
        vm 'ip link del cmtest-va0' < /dev/null
    }

    command -v podman >/dev/null && command -v curl >/dev/null || { echo "podman and curl are needed" >&2; exit 2; }
    [ -d "$harness/node_modules/playwright-core" ] || { echo "run npm ci in $harness first" >&2; exit 2; }
    vm true < /dev/null || { echo "the test host does not answer on port 29022: start it with just vm-run" >&2; exit 2; }

    if [ "$groups" = clean ]; then
        cleanup || exit 1
        left=$(leftovers) || { echo "FAIL  the test host could not be checked" >&2; exit 1; }
        [ -z "$left" ] || { echo "still there:"; echo "$left"; exit 1; }
        exit 0
    fi

    if [ -z "${CMTEST_USER:-}" ] && vm id -u admin < /dev/null >/dev/null 2>&1; then CMTEST_USER=admin; fi
    export CMTEST_USER="${CMTEST_USER:-root}"
    echo "The pages are used as $CMTEST_USER"

    if ! left=$(leftovers); then
        echo "The test host could not be checked for things of an earlier run" >&2
        exit 2
    fi
    if [ -n "$left" ]; then
        echo "The test host has things of an earlier run:" >&2
        echo "$left" >&2
        echo "Remove them with: just vm-check $key clean" >&2
        exit 2
    fi

    if [ $deploy = yes ]; then
        [ -e "$top/dist/manifest.json" ] && [ -e "$top/dist-storage/manifest.json" ] && [ -e "$top/dist-image/extensions/manifest.json" ] && [ -e "$top/dist-nftables/manifest.json" ] || { echo "build first: just build production" >&2; exit 2; }
        note "deploying the builds"
        just vm-deploy "$key" || exit 1
    fi

    trap cleanup EXIT
    trap 'exit 1' INT TERM
    failed=
    for group in $groups; do
        case "$group" in
        firewall|network|containers|vms|extensions|units|sysimage|sysupdate|guests|limited|reboot|foreign)
            since=$(vm 'date +%s' < /dev/null 2>/dev/null)
            ($group)
            if [ $? -ne 0 ]; then
                failed="$failed $group"
                echo "--- the journal of the test host during $group"
                vm "journalctl -q --no-pager -o short-precise --since=@${since:-0} | grep -vE ' audit|gnutls_handshake|sshd-session|systemd-logind|session-[0-9]+' | tail -n 200" < /dev/null
                echo "---"
                cleanup
                trap cleanup EXIT
                trap 'exit 1' INT TERM
            fi
            ;;
        *) echo "no group called $group" >&2; failed="$failed $group";;
        esac
    done
    cleanup || failed="$failed cleanup"
    if ! left=$(leftovers); then
        echo "FAIL  the test host could not be checked for what the tests left behind"
        failed="$failed leftovers"
    elif [ -n "$left" ]; then
        echo "FAIL  left on the test host:"
        echo "$left"
        failed="$failed leftovers"
    fi
    echo
    if [ -n "$failed" ]; then
        echo "FAILED:$failed"
        exit 1
    fi
    echo "PASSED: $groups"

[group('vm')]
vm-check-test:
    #!/bin/sh
    set -u
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/cmtest-check-XXXXXX")
    trap 'rm -rf "$tmp"' EXIT

    mkdir -p "$tmp/harness/node_modules/playwright-core" "$tmp/bin"
    touch "$tmp/key"

    cat > "$tmp/bin/ssh" <<'EOF'
    #!/bin/sh
    calls=$(cat "$STATE/calls" 2>/dev/null || echo 0)
    echo $((calls + 1)) > "$STATE/calls"
    script=$(cat)
    case "$*" in *" sh -s") scripted=yes ;; *) scripted=no ;; esac
    case $HOST in
    gone) [ "$calls" -eq 0 ] || exit 255 ;;
    dirty) case $script in *list-units*) echo "    interface cmtest-br1" ;; esac ;;
    blind) case $script in *list-units*) exit 3 ;; esac ;;
    late) [ ! -e "$STATE/paged" ] || [ $scripted = no ] || exit 255 ;;
    lateblind) [ ! -e "$STATE/paged" ] || case $script in *list-units*) exit 3 ;; esac ;;
    esac
    case "$*" in *"is-active "*.timer" "*.service) exit 1 ;; esac
    exit 0
    EOF
    printf '#!/bin/sh\n[ "$1" != run ] || touch "$STATE/paged"\nexit 0\n' > "$tmp/bin/podman"
    printf '#!/bin/sh\nexit 0\n' > "$tmp/bin/curl"
    chmod +x "$tmp/bin/ssh" "$tmp/bin/podman" "$tmp/bin/curl"

    failed=0
    run() {
        rm -f "$tmp/calls" "$tmp/paged"
        HOST=$1 STATE=$tmp PATH="$tmp/bin:$PATH" CMTEST_HARNESS=$tmp/harness just vm-check -n "$tmp/key" "$2" > "$tmp/out" 2>&1
    }
    expect() {
        want=$1; host=$2; group=$3
        run "$host" "$group"
        status=$?
        if [ "$status" = "$want" ]; then
            echo "ok    $group on a $host host exits with $status"
        else
            echo "FAIL  $group on a $host host exits with $status, not $want:"
            sed 's/^/      /' "$tmp/out"
            failed=1
        fi
    }

    expect 0 clean clean
    expect 1 dirty clean
    expect 1 gone clean
    expect 1 blind clean
    expect 2 gone network
    expect 2 blind network
    expect 2 dirty network
    expect 0 clean network
    expect 1 late network
    expect 1 lateblind network
    exit $failed
