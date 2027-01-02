prefix := env("PREFIX", "/usr/local")
unitdir := env("UNITDIR", prefix / "lib/systemd/system")
destdir := env("DESTDIR", "")

[group('dev')]
devel-install: build
    mkdir -p ~/.local/share/cockpit
    ln -sfn {{ quote(root / "dist") }} ~/.local/share/cockpit/machined
    ln -sfn {{ quote(root / "dist-storage") }} ~/.local/share/cockpit/storage
    ln -sfn {{ quote(root / "dist-image/extensions") }} ~/.local/share/cockpit/extensions
    ln -sfn {{ quote(root / "dist-image/system-image") }} ~/.local/share/cockpit/system-image
    ln -sfn {{ quote(root / "dist-nftables") }} ~/.local/share/cockpit/nftables

[group('dev')]
devel-uninstall:
    rm -f ~/.local/share/cockpit/{machined,storage,extensions,system-image} ~/.local/share/cockpit/nftables

[group('install')]
install: install-machined install-image install-nftables

[group('install')]
install-machined: (_install "machined" "dist" metainfo_machined) (_install "storage" "dist-storage" metainfo_machined "machined")
    install -D -m 755 bin/cockpit-machined-helper {{ quote(destdir + prefix) }}/libexec/cockpit-machined-helper
    install -D -m 755 packaging/cockpit-machined-vm-stop {{ quote(destdir + prefix) }}/libexec/cockpit-machined-vm-stop
    install -d {{ quote(destdir + unitdir) }}/systemd-vmspawn@.service.d
    sed 's|/usr/libexec|{{ prefix }}/libexec|' packaging/systemd-vmspawn@-cockpit-machined.conf > {{ quote(destdir + unitdir) }}/systemd-vmspawn@.service.d/50-cockpit-machined.conf
    [ "$(uname -m)" = aarch64 ] || sed -i '/^# Only for arm64/,$d' {{ quote(destdir + unitdir) }}/systemd-vmspawn@.service.d/50-cockpit-machined.conf
    install -D -m 644 packaging/cockpit-machined-backup.conf {{ quote(destdir + unitdir) }}/cockpit-machined-backup.service.d/50-cockpit-machined.conf
    install -D -m 644 packaging/systemd-nspawn@-cockpit-machined.conf {{ quote(destdir + unitdir) }}/systemd-nspawn@.service.d/50-cockpit-machined.conf
    install -D -m 644 packaging/cockpit-machined-container-network@.service {{ quote(destdir + unitdir) }}/cockpit-machined-container-network@.service
    install -D -m 644 packaging/cockpit-machined-notify@.service {{ quote(destdir + unitdir) }}/cockpit-machined-notify@.service
    sed -i {{ quote("s|/usr/libexec|" + prefix + "/libexec|") }} {{ quote(destdir + unitdir) }}/{cockpit-machined-backup.service.d/50-cockpit-machined.conf,cockpit-machined-{notify,container-network}@.service}
    for unit in cockpit-machined-backup bootc-fetch-apply-updates systemd-sysupdate podman-auto-update; do \
        install -D -m 644 packaging/cockpit-machined-notify.conf {{ quote(destdir + unitdir) }}/$unit.service.d/50-cockpit-machined-notify.conf; \
    done

[group('install')]
install-image: (_install "extensions" "dist-image/extensions" metainfo_image "image") (_install "system-image" "dist-image/system-image" metainfo_image "image")

[group('install')]
install-nftables: (_install "nftables" "dist-nftables" metainfo_nftables)
    @echo "the unit loads the zones at boot; installing neither enables nor starts it, the page does"
    install -D -m 755 bin/cockpit-nftables-log {{ quote(destdir + prefix) }}/libexec/cockpit-nftables-log
    install -D -m 644 packaging/cockpit-nftables.service {{ quote(destdir + unitdir) }}/cockpit-nftables.service
    install -D -m 644 packaging/nftables-cockpit-nftables.conf {{ quote(destdir + unitdir) }}/nftables.service.d/50-cockpit-nftables.conf

[private]
_install page dir metainfo package=page: (_linguas package)
    #!/usr/bin/env bash
    set -euo pipefail
    [ -f {{ dir }}/manifest.json ] || { echo "{{ dir }}/ is not built: run just build first, as your user" >&2; exit 1; }
    share={{ quote(destdir + prefix) }}/share
    mkdir -p "$share/cockpit/{{ page }}" "$share/metainfo"
    cp -r {{ dir }}/* "$share/cockpit/{{ page }}"
    msgfmt --xml -d po/{{ package }} --template {{ metainfo }} -o "$share/metainfo/{{ metainfo }}"
    if [[ {{ version }} != 0 && -n "{{ release_date }}" ]]; then
        sed -i 's|^</component>|  <releases>\n    <release version="{{ version }}" date="{{ release_date }}"/>\n  </releases>\n</component>|' "$share/metainfo/{{ metainfo }}"
    fi

[private]
_linguas page:
    #!/usr/bin/env bash
    set -euo pipefail
    mkdir -p po/{{ page }}
    shopt -s nullglob
    : > po/{{ page }}/LINGUAS
    for f in po/{{ page }}/*.po; do basename "$f" .po >> po/{{ page }}/LINGUAS; done
