_release_lib := '''
root=$PWD
name=cockpit-machined
check_tag() {
    [[ "$1" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { echo "tag '$1' is not vMAJOR.MINOR.PATCH" >&2; exit 1; }
}
build_image() {
    local file=$root/packaging/Containerfile image context
    image=localhost/$name-build:$(sha256sum < "$file" | cut -c1-16)
    if ! podman image exists "$image"; then
        context=$(mktemp -d)
        podman build --target build -t "$image" -f "$file" "$context" >&2
        rmdir "$context"
    fi
    printf %s "$image"
}
volumes() {
    local common
    common=$(git -C "$root" rev-parse --path-format=absolute --git-common-dir)
    printf '%s\n' -v "$root:$root$1"
    [[ "$common" == "$root/.git" ]] || printf '%s\n' -v "$common:$common$1"
}
in_build() {
    local image run
    image=$(build_image)
    mapfile -t run < <(volumes "")
    (( $(id -u) == 0 )) || run+=(--userns=keep-id)
    podman run --rm --security-opt label=disable -e HOME=/tmp \
        -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
        "${run[@]}" -w "$root" "$image" "$@"
}
'''

[group('release')]
check:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    echo "what a pull request and a release have to pass, apart from the packages, in the build image"
    in_build bash -euo pipefail -c '
        step() { printf "\n== %s\n" "$*"; "$@"; }
        step just cockpit-lib
        step npm ci --ignore-scripts
        step npm run eslint
        step npm run stylelint
        step test/common/typecheck
        step env CMTEST_REQUIRE_NFT=1 just unit
        step sh -c "git ls-files -z | xargs -0 codespell"
        step env NODE_ENV=production ./build.js
        for f in dist/manifest.json dist/index.js.gz dist/containers.js.gz dist/network.js.gz dist/units.js.gz dist/backups.js.gz \
            dist-image/extensions/manifest.json dist-image/extensions/extensions.js.gz \
            dist-image/system-image/manifest.json dist-image/system-image/system-image.js.gz \
            dist-nftables/manifest.json dist-nftables/nftables.js.gz; do
            [[ -s "$f" ]] || { echo "the build did not make $f" >&2; exit 1; }
        done
        printf "\ncheck: passed\n"'

[group('release')]
next:
    #!/usr/bin/env bash
    set -euo pipefail
    d=$({{ just_executable() }} --justfile {{ justfile() }} _actions)
    exec {{ just_executable() }} --justfile "$d/just/shared.just" --working-directory . release-next

[group('release')]
assets tag out:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    echo "the two tarballs of the spec's Source0 and Source1, the RPMs and a sysext image of each"
    tag=$1 out=$2
    check_tag "$tag"
    version=${tag#v}
    if [[ -e "$out" ]] && [[ -n "$(ls -A "$out")" ]]; then echo "$out is not empty; give a new or empty directory" >&2; exit 1; fi
    mkdir -p "$out"
    out=$(realpath "$out")
    rm -f -- {"$name",cockpit-image,cockpit-nftables}-"$version"{-1.*.noarch.rpm,*.raw}
    in_build just clean
    in_build just version="$version" rpm
    shopt -s failglob
    rpms=("$name-$version"-1.*.noarch.rpm "cockpit-image-$version"-1.*.noarch.rpm "cockpit-nftables-$version"-1.*.noarch.rpm)
    shopt -u failglob
    just sysext "${rpms[@]}"
    [[ "${rpms[0]}" =~ \.fc([0-9]+)\.noarch\.rpm$ ]] || { echo "${rpms[0]} is not an RPM for Fedora" >&2; exit 1; }
    fedora=${BASH_REMATCH[1]}
    raws=()
    for package in "$name" cockpit-image cockpit-nftables; do
        mv -- "$package-$version.raw" "$package-$version-fc$fedora.raw"
        raws+=("$package-$version-fc$fedora.raw")
    done
    cp -- "$name-$version.tar.xz" "$name-node-$version.tar.xz" "${rpms[@]}" "${raws[@]}" "$out/"
    just rpm-check "$out"

[group('release')]
rpm-check dir:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    echo "each RPM holds its own pages and nothing of the others', what it needs is all in Fedora, and cockpit-nftables"
    echo "has the unit of packaging/, which installing it does not enable and removing it disables"
    dir=$(realpath "$1")
    podman run --rm --security-opt label=disable -v "$dir:/rpms:ro" \
        -v "$root/packaging/cockpit-nftables.service:/cockpit-nftables.service:ro" "$(build_image)" bash -euo pipefail -c '
        shopt -s failglob
        fail() { echo "rpm-check: $1" >&2; exit 1; }
        unit=/usr/lib/systemd/system/cockpit-nftables.service
        dropin=/usr/lib/systemd/system/nftables.service.d/50-cockpit-nftables.conf
        machined=$(printf "%s\n" /usr/libexec/cockpit-machined-{backup,notify,vm-stop} /usr/lib/systemd/system/cockpit-machined-notify@.service \
            /usr/lib/systemd/system/{cockpit-machined-backup,bootc-fetch-apply-updates,systemd-sysupdate,podman-auto-update}.service.d{,/50-cockpit-machined-notify.conf} \
            /usr/lib/systemd/system/systemd-vmspawn@.service.d{,/50-cockpit-machined.conf})
        wanted=/etc/systemd/system/sysinit.target.wants/cockpit-nftables.service
        check_files() {
            local package=$1 metainfo=${1#cockpit-} page=$2 files more f
            shift 2
            files=$(rpm -qpl --nosignature /rpms/"$package"-[0-9]*.noarch.rpm)
            more=$(grep -Evx "/usr/share/cockpit/($page)(/.*)?|/usr/share/(doc|licenses)/$package(/.*)?|/usr/share/metainfo/io\.github\.defrostediceman\.cockpit_$metainfo\.metainfo\.xml" <<<"$files" || true)
            [[ "$package" != cockpit-nftables ]] || more=$(grep -vxF -e "$unit" -e "$dropin" -e "${dropin%/*}" <<<"$more" || true)
            [[ "$package" != cockpit-machined ]] || more=$(grep -vxF "$machined" <<<"$more" || true)
            [[ -z "$more" ]] || fail "$package holds more than its own pages: $more"
            for f in "$@"; do
                grep -Eqx "/usr/share/cockpit/($page)/$f" <<<"$files" || fail "$package lacks $f"
            done
        }
        check_files cockpit-machined machined manifest.json index.html index.js.gz containers.html containers.js.gz network.html network.js.gz units.html units.js.gz backups.html backups.js.gz
        check_files cockpit-image "extensions|system-image" manifest.json index.html extensions.js.gz system-image.js.gz
        check_files cockpit-nftables nftables manifest.json index.html nftables.js.gz
        files=$(rpm -qpl --nosignature /rpms/cockpit-machined-[0-9]*.noarch.rpm)
        for f in $machined; do grep -qxF "$f" <<<"$files" || fail "cockpit-machined lacks $f"; done
        rpm -qpl --nosignature /rpms/cockpit-nftables-[0-9]*.noarch.rpm | grep -qx "$unit" || fail "cockpit-nftables lacks its unit"
        rpm -qpl --nosignature /rpms/cockpit-nftables-[0-9]*.noarch.rpm | grep -qx "$dropin" || fail "cockpit-nftables lacks its drop-in for nftables.service"

        for package in cockpit-machined cockpit-image cockpit-nftables; do
            rpm=(/rpms/"$package"-[0-9]*.noarch.rpm) raw=(/rpms/"$package"-[0-9]*.raw)
            id=/usr/lib/extension-release.d/extension-release.$package
            fedora=$(rpm -qp --nosignature --qf "%{RELEASE}" "${rpm[0]}" | sed -nE "s/.*\.fc([0-9]+)$/\1/p")
            want=$( (rpm -qp --nosignature --qf "[%{FILEMODES:perms} %{FILENAMES}\n]" "${rpm[0]}"; echo "- $id") \
                | awk "\$1 !~ /^d/ {print \$2}" | LC_ALL=C sort)
            got=$(unsquashfs -lls "${raw[0]}" | awk "\$1 !~ /^d/ {sub(/^squashfs-root/, \"\", \$NF); print \$NF}" | LC_ALL=C sort)
            [[ "$got" == "$want" ]] || fail "${raw[0]} does not hold the files of ${rpm[0]}:"$'\''\n'\''"$(diff <(echo "$want") <(echo "$got") || true)"
            release=$(unsquashfs -cat "${raw[0]}" "$id")
            want=$'\''ID=fedora\nVERSION_ID='\''"$fedora"$'\''\nSYSEXT_SCOPE=system'\''
            [[ "$package" == cockpit-image ]] || want+=$'\''\nEXTENSION_RELOAD_MANAGER=1'\''
            [[ "$package" != cockpit-nftables ]] || want+=$'\''\nEXTENSION_RESTART_UNITS=cockpit-nftables.service'\''
            [[ "$release" == "$want" ]] || fail "${raw[0]}: $id says: $release"
        done
        echo "rpm-check: each sysext image holds the files of its rpm, for Fedora $fedora"

        for try in 1 2 3; do
            dnf -q makecache && break
            (( try < 3 )) || fail "dnf could not fetch the metadata of Fedora"
            sleep 10
        done
        for r in /rpms/cockpit-{machined,image,nftables}-[0-9]*.noarch.rpm; do
            while IFS= read -r need; do
                [[ -z "$need" || "$need" == rpmlib\(* || "$need" == \(* || "$need" == /* || "$need" == cockpit-image ]] && continue
                [[ -n "$(dnf -q -C repoquery --whatprovides "$need")" ]] || fail "$r: nothing in Fedora provides $need"
            done < <(rpm -qp --nosignature --requires --recommends "$r" | sort -u)
        done

        rpm -i --nodeps --nosignature /rpms/cockpit-{machined,image,nftables}-[0-9]*.noarch.rpm
        cmp -s /cockpit-nftables.service "$unit" || fail "the unit in cockpit-nftables is not packaging/cockpit-nftables.service"
        [[ "$(systemctl is-enabled cockpit-nftables.service)" == disabled ]] || fail "installing cockpit-nftables enabled its unit"
        said=$(systemd-analyze verify "$unit" /usr/lib/systemd/system/cockpit-machined-notify@.service 2>&1) && [[ -z "$said" ]] || fail "systemd-analyze verify: $said"
        systemctl -q enable cockpit-nftables.service
        [[ -L "$wanted" ]] || fail "the unit cannot be enabled"
        rpm -e cockpit-nftables
        [[ ! -e "$wanted" && ! -L "$wanted" ]] || fail "removing cockpit-nftables left its unit enabled"
        echo "rpm-check: the rpms hold their own pages, cockpit-nftables its unit, disabled"'

[group('release')]
dry-run:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "the release files as Release builds them, signed with throwaway keys and published nowhere"
    d=$({{ just_executable() }} --justfile {{ justfile() }} _actions)
    work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-dry-run.XXXXXX")
    trap 'rm -rf -- "$work"' EXIT
    just assets v0.0.0 "$work/assets"
    {{ just_executable() }} --justfile "$d/just/shared.just" --working-directory . release-dry-run "$work/assets"
