tarfile := name + "-" + version + ".tar.xz"
node_cache := name + "-node-" + version + ".tar.xz"

[group('package')]
spec:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ -s runtime-npm-modules.txt && -s runtime-npm-modules-nftables.txt && -s runtime-npm-modules-image.txt ]] || { echo "build first: just build" >&2; exit 1; }
    provides=$(awk '{print "Provides: bundled(npm(" $1 ")) = " $2}' runtime-npm-modules.txt)
    provides_nftables=$(awk '{print "Provides: bundled(npm(" $1 ")) = " $2}' runtime-npm-modules-nftables.txt)
    provides_image=$(awk '{print "Provides: bundled(npm(" $1 ")) = " $2}' runtime-npm-modules-image.txt)
    awk -v p="$provides" -v n="$provides_nftables" -v i="$provides_image" \
        '{gsub(/%{VERSION}/, "{{ version }}"); gsub(/%{NPM_PROVIDES}/, p); gsub(/%{NPM_PROVIDES_NFTABLES}/, n); gsub(/%{NPM_PROVIDES_IMAGE}/, i)}1' \
        packaging/{{ spec }}.in > {{ spec }}

[group('package')]
dist: (build "production") spec node-cache
    #!/usr/bin/env bash
    set -euo pipefail
    ! type appstream-util >/dev/null 2>&1 || appstream-util validate-relax --nonet *.metainfo.xml
    printf '%s\n%s\n' {{ quote(version) }} {{ quote(release_date) }} > .release
    tar --xz --sort=name --mtime "@$(git show --no-patch --format=%at)" --mode=go=rX,u+rw,a-s \
        --numeric-owner --owner=0 --group=0 -cf {{ tarfile }} --transform 's,^,{{ name }}/,' \
        --exclude '*.in' --exclude test/browser \
        $(git ls-files | grep -v node_modules) \
        {{ cockpit_files }} runtime-npm-modules.txt runtime-npm-modules-nftables.txt runtime-npm-modules-image.txt {{ spec }} \
        dist/ dist-nftables/ dist-image/ dist-storage/ .release
    ls -1 {{ tarfile }} {{ node_cache }}

[group('package')]
node-cache: deps cockpit-lib
    @echo "node-archive does not write over an older {{ node_cache }}"
    rm -f {{ node_cache }}
    XZ_OPT="${XZ_OPT--e}" tools/node-archive --check-arch-independent --xz -o {{ node_cache }}

[group('package')]
rpm: dist
    #!/usr/bin/env bash
    set -euo pipefail
    trap 'rm -rf rpmbuild output build' EXIT
    mkdir -p output rpmbuild
    rpmbuild -bb --target x86_64,aarch64 --define "_sourcedir $PWD" --define "_specdir $PWD" --define "_builddir $PWD/rpmbuild" \
        --define "_srcrpmdir $PWD" --define "_rpmdir $PWD/output" --define "_buildrootdir $PWD/build" {{ spec }}
    find output -name '*.rpm' -printf '%f\n' -exec mv {} . \;

[group('package')]
sysext *rpms:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "a systemd-sysext image of each RPM for x86_64 or any architecture, with the SELinux labels Fedora gives its files"
    shopt -s failglob
    (( $# )) || set -- {{ name }}-{{ version }}-1.*.x86_64.rpm cockpit-nftables-{{ version }}-1.*.x86_64.rpm cockpit-image-{{ version }}-1.*.noarch.rpm
    shopt -u failglob
    d=$({{ just_executable() }} --justfile {{ justfile() }} _actions)
    for rpm in "$@"; do
        [[ "${rpm##*/}" =~ ^(.+)-([^-]+)-[^-]+\.fc([0-9]+)\.(noarch|x86_64)\.rpm$ ]] || { echo "$rpm is not a noarch or x86_64 RPM for Fedora" >&2; exit 1; }
        reload=1 restart= arch=
        [[ ${BASH_REMATCH[4]} == noarch ]] || arch=x86-64
        [[ ${BASH_REMATCH[1]} != cockpit-image ]] || reload=
        [[ ${BASH_REMATCH[1]} != cockpit-nftables ]] || restart=cockpit-nftables.service
        SYSEXT_RELOAD_MANAGER=$reload SYSEXT_RESTART_UNITS=$restart SYSEXT_NAME=${BASH_REMATCH[1]} SYSEXT_VERSION=${BASH_REMATCH[2]} SYSEXT_ID=fedora SYSEXT_VERSION_ID=${BASH_REMATCH[3]} SYSEXT_ARCH=$arch SYSEXT_RPMS=$rpm \
            {{ just_executable() }} --justfile "$d/just/shared.just" --working-directory . sysext .
    done
