release_floor := "v0.6.1"

_release_lib := '''
root=$PWD
name=cockpit-machined
check_tag() {
    [[ "$1" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || { echo "tag '$1' is not vMAJOR.MINOR.PATCH" >&2; exit 1; }
}
pin() {
    local image
    image=$(sed -nE "s/^FROM[[:space:]]+([^[:space:]]+)[[:space:]]+AS[[:space:]]+$1[[:space:]]*\r?$/\1/Ip" "$root/packaging/Containerfile")
    [[ -n "$image" && "$image" != *$'\n'* ]] || { echo "packaging/Containerfile: need exactly one FROM ... AS $1" >&2; exit 1; }
    printf %s "$image"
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
        for f in dist/manifest.json dist/index.js.gz dist/containers.js.gz dist/network.js.gz \
            dist-nftables/manifest.json dist-nftables/nftables.js.gz; do
            [[ -s "$f" ]] || { echo "the build did not make $f" >&2; exit 1; }
        done
        printf "\ncheck: passed\n"'

[group('release')]
commitlint from to="HEAD":
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    mapfile -t run < <(volumes :ro)
    range=(--from "$1" --to "$2")
    if ! git rev-parse -q --verify "$1" >/dev/null; then
        echo "$1 does not exist: $2 is the first commit, so its message alone is checked"
        exec < <(git log -1 --format=%B "$2")
        range=()
        run+=(-i)
    fi
    podman run --rm --security-opt label=disable "${run[@]}" -w "$root" \
        -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0='*' \
        "$(pin commitlint)" --config .github/commitlint.config.mjs "${range[@]}" --verbose

[group('release')]
commitlint-release commit:
    #!/usr/bin/env bash
    set -euo pipefail
    base=$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude 'v*-*' "$1^" 2>/dev/null) || base=$1^
    just commitlint "$base" "$1"

[group('release')]
next:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    floor={{ release_floor }}
    if last=$(git describe --tags --abbrev=0 --match 'v[0-9]*' --exclude 'v*-*' 2>/dev/null); then
        check_tag "$last"
        range=$last..HEAD
        [[ "$(printf '%s\n' "$last" "$floor" | sort -V | tail -1)" == "$last" ]] || last=$floor
    else
        last=$floor range=HEAD
    fi
    [[ "$last" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]
    major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
    bump=0 re='^([a-z]+)(\([^)]*\))?(!)?: '
    while IFS= read -r -d '' message; do
        [[ "${message%%$'\n'*}" =~ $re ]] || continue
        b=0
        if [[ -n "${BASH_REMATCH[3]}" ]] || grep -qE '^BREAKING[ -]CHANGE: ' <<<"$message"; then b=3
        elif [[ "${BASH_REMATCH[1]}" == feat ]]; then b=2
        elif [[ "${BASH_REMATCH[1]}" =~ ^(fix|perf|revert)$ ]]; then b=1
        fi
        (( b <= bump )) || bump=$b
    done < <(git log -z --format=%B "$range")
    ! grep -q '^Revert "' < <(git log --format=%s "$range") || (( bump >= 1 )) || bump=1
    (( major > 0 || bump < 3 )) || bump=2
    case $bump in
        3) echo "v$((major + 1)).0.0" ;;
        2) echo "v$major.$((minor + 1)).0" ;;
        1) echo "v$major.$minor.$((patch + 1))" ;;
    esac

[group('release')]
assets tag out:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    echo "the two tarballs of the spec's Source0 and Source1, both RPMs, a sysext image of each and SHA256SUMS"
    tag=$1 out=$2
    check_tag "$tag"
    version=${tag#v}
    if [[ -e "$out" ]] && [[ -n "$(ls -A "$out")" ]]; then echo "$out is not empty; give a new or empty directory" >&2; exit 1; fi
    mkdir -p "$out"
    out=$(realpath "$out")
    rm -f -- "$name-$version"-1.*.noarch.rpm "cockpit-nftables-$version"-1.*.noarch.rpm "$name-$version.raw" "cockpit-nftables-$version.raw"
    in_build just clean
    in_build just version="$version" rpm
    shopt -s failglob
    rpms=("$name-$version"-1.*.noarch.rpm "cockpit-nftables-$version"-1.*.noarch.rpm)
    shopt -u failglob
    in_build just sysext "${rpms[@]}"
    raws=("$name-$version.raw" "cockpit-nftables-$version.raw")
    cp -- "$name-$version.tar.xz" "$name-node-$version.tar.xz" "${rpms[@]}" "${raws[@]}" "$out/"
    # The same images under names without the version, for .../releases/latest/download/NAME.raw
    for package in "$name" cockpit-nftables; do
        cp -- "$out/$package-$version.raw" "$out/$package.raw"
        raws+=("$package.raw")
    done
    just rpm-check "$out"
    (cd "$out" && sha256sum -- "$name-$version.tar.xz" "$name-node-$version.tar.xz" "${rpms[@]}" "${raws[@]}" > SHA256SUMS && cat SHA256SUMS)

[group('release')]
rpm-check dir:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    echo "each RPM holds its own page and nothing of the other's, what it needs is all in Fedora, and cockpit-nftables"
    echo "has the unit of packaging/, which installing it does not enable and removing it disables"
    dir=$(realpath "$1")
    podman run --rm --security-opt label=disable -v "$dir:/rpms:ro" \
        -v "$root/packaging/cockpit-nftables.service:/cockpit-nftables.service:ro" "$(build_image)" bash -euo pipefail -c '
        shopt -s failglob
        fail() { echo "rpm-check: $1" >&2; exit 1; }
        unit=/usr/lib/systemd/system/cockpit-nftables.service
        wanted=/etc/systemd/system/sysinit.target.wants/cockpit-nftables.service
        check_files() {
            local package=$1 page=${1#cockpit-} files more f
            shift
            files=$(rpm -qpl --nosignature /rpms/"$package"-[0-9]*.noarch.rpm)
            more=$(grep -Evx "/usr/share/cockpit/$page(/.*)?|/usr/share/(doc|licenses)/$package(/.*)?|/usr/share/metainfo/io\.github\.defrostediceman\.cockpit_$page\.metainfo\.xml" <<<"$files" || true)
            [[ "$package" != cockpit-nftables ]] || more=$(grep -vx "$unit" <<<"$more" || true)
            [[ -z "$more" ]] || fail "$package holds more than its own page: $more"
            for f in "$@"; do
                grep -qx "/usr/share/cockpit/$page/$f" <<<"$files" || fail "$package lacks $f"
            done
        }
        check_files cockpit-machined manifest.json index.html index.js.gz containers.html containers.js.gz network.html network.js.gz
        check_files cockpit-nftables manifest.json index.html nftables.js.gz
        rpm -qpl --nosignature /rpms/cockpit-nftables-[0-9]*.noarch.rpm | grep -qx "$unit" || fail "cockpit-nftables lacks its unit"

        for package in cockpit-machined cockpit-nftables; do
            rpm=(/rpms/"$package"-[0-9]*.noarch.rpm) raw=(/rpms/"$package"-[0-9]*.raw)
            id=/usr/lib/extension-release.d/extension-release.$package
            fedora=$(rpm -qp --nosignature --qf "%{RELEASE}" "${rpm[0]}" | sed -nE "s/.*\.fc([0-9]+)$/\1/p")
            want=$( (rpm -qp --nosignature --qf "[%{FILEMODES:perms} %{FILENAMES}\n]" "${rpm[0]}"; echo "- $id") \
                | awk "\$1 !~ /^d/ {print \$2}" | LC_ALL=C sort)
            got=$(unsquashfs -lls "${raw[0]}" | awk "\$1 !~ /^d/ {sub(/^squashfs-root/, \"\", \$NF); print \$NF}" | LC_ALL=C sort)
            [[ "$got" == "$want" ]] || fail "${raw[0]} does not hold the files of ${rpm[0]}:"$'\''\n'\''"$(diff <(echo "$want") <(echo "$got") || true)"
            release=$(unsquashfs -cat "${raw[0]}" "$id")
            [[ "$release" == $'\''ID=fedora\nVERSION_ID='\''"$fedora"$'\''\nSYSEXT_SCOPE=system'\'' ]] || fail "${raw[0]}: $id says: $release"
        done
        echo "rpm-check: each sysext image holds the files of its rpm, for Fedora $fedora"

        for try in 1 2 3; do
            dnf -q makecache && break
            (( try < 3 )) || fail "dnf could not fetch the metadata of Fedora"
            sleep 10
        done
        for r in /rpms/cockpit-machined-[0-9]*.noarch.rpm /rpms/cockpit-nftables-[0-9]*.noarch.rpm; do
            while IFS= read -r need; do
                [[ -z "$need" || "$need" == rpmlib\(* || "$need" == \(* || "$need" == /* ]] && continue
                [[ -n "$(dnf -q -C repoquery --whatprovides "$need")" ]] || fail "$r: nothing in Fedora provides $need"
            done < <(rpm -qp --nosignature --requires --recommends "$r" | sort -u)
        done

        rpm -i --nodeps --nosignature /rpms/cockpit-machined-[0-9]*.noarch.rpm /rpms/cockpit-nftables-[0-9]*.noarch.rpm
        cmp -s /cockpit-nftables.service "$unit" || fail "the unit in cockpit-nftables is not packaging/cockpit-nftables.service"
        [[ "$(systemctl is-enabled cockpit-nftables.service)" == disabled ]] || fail "installing cockpit-nftables enabled its unit"
        said=$(systemd-analyze verify "$unit" 2>&1) && [[ -z "$said" ]] || fail "systemd-analyze verify: $said"
        systemctl -q enable cockpit-nftables.service
        [[ -L "$wanted" ]] || fail "the unit cannot be enabled"
        rpm -e cockpit-nftables
        [[ ! -e "$wanted" && ! -L "$wanted" ]] || fail "removing cockpit-nftables left its unit enabled"
        echo "rpm-check: both rpms hold their own page, cockpit-nftables its unit, disabled"'

[group('release')]
sign tag dir provenance:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    tag=$1 dir=$(realpath "$2") provenance=$3
    check_tag "$tag"
    cosign=$(pin cosign)
    cp -- "$provenance" "$dir/$name-$tag-provenance.sigstore.json"
    run=(podman run --rm --security-opt label=disable --user "$(id -u):$(id -g)" --tmpfs /home:mode=1777 -e HOME=/home
        -v "$dir:/release" -w /release)
    (( $(id -u) == 0 )) || run+=(--userns=keep-id)
    if [[ "${RELEASE_DRY_RUN:-}" == 1 ]]; then
        key=$(mktemp -d)
        trap 'rm -rf -- "$key"' EXIT
        run+=(--network=none -e COSIGN_PASSWORD= -v "$key:/key")
        "${run[@]}" "$cosign" generate-key-pair --output-key-prefix /key/cosign >/dev/null
        with=(--key /key/cosign.key --use-signing-config=false --tlog-upload=false)
        check=(--key /key/cosign.pub --insecure-ignore-tlog=true)
    else
        run+=(-e ACTIONS_ID_TOKEN_REQUEST_URL -e ACTIONS_ID_TOKEN_REQUEST_TOKEN)
        with=()
        check=(--certificate-identity "https://github.com/$GITHUB_REPOSITORY/.github/workflows/release.yaml@refs/tags/$tag"
            --certificate-oidc-issuer https://token.actions.githubusercontent.com)
    fi
    while IFS= read -r f; do
        "${run[@]}" "$cosign" sign-blob --yes "${with[@]}" --bundle "$f.sigstore.json" "$f" </dev/null
        "${run[@]}" "$cosign" verify-blob --bundle "$f.sigstore.json" "${check[@]}" "$f" </dev/null
    done < <(awk '{print $2}' "$dir/SHA256SUMS"; echo SHA256SUMS)

[group('release')]
files tag dir:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    tag=$1 version=${1#v}
    check_tag "$tag"
    case ${RELEASE_SIGNED:-} in
        true | false) ;;
        *) echo "RELEASE_SIGNED says whether the release is signed: true or false" >&2; exit 2 ;;
    esac
    cd "$2"
    shopt -s nullglob
    fail() { echo "${2:-$PWD}: $1" >&2; exit 1; }
    machined=("$name-$version"-1.*.noarch.rpm) nftables=("cockpit-nftables-$version"-1.*.noarch.rpm)
    (( ${#machined[@]} == 1 && ${#nftables[@]} == 1 )) || fail "want one cockpit-machined and one cockpit-nftables rpm of $version"
    assets=("$name-$version.tar.xz" "$name-node-$version.tar.xz" "${machined[0]}" "${nftables[0]}"
        "$name-$version.raw" "cockpit-nftables-$version.raw" "$name.raw" cockpit-nftables.raw)
    want=("${assets[@]}" SHA256SUMS)
    if [[ "$RELEASE_SIGNED" == true ]]; then
        want+=("$name-$tag-provenance.sigstore.json")
        for f in "${assets[@]}" SHA256SUMS; do want+=("$f.sigstore.json"); done
    fi
    got=$(ls -A | LC_ALL=C sort) expect=$(printf '%s\n' "${want[@]}" | LC_ALL=C sort)
    [[ "$got" == "$expect" ]] || fail "files differ from a release's:"$'\n'"$(diff <(echo "$expect") <(echo "$got") || true)"
    [[ "$(awk '{print $2}' SHA256SUMS | LC_ALL=C sort)" == "$(printf '%s\n' "${assets[@]}" | LC_ALL=C sort)" ]] \
        || fail "does not list exactly the tarballs, rpms & sysext images" SHA256SUMS
    sha256sum --quiet -c SHA256SUMS
    echo "files: ${#want[@]} files"

[group('release')]
dry-run:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "the release files as Release builds them, signed with a throwaway key and published nowhere"
    tag=v0.0.0
    work=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/release-dry-run.XXXXXX")
    trap 'rm -rf -- "$work"' EXIT
    just assets "$tag" "$work/assets"
    echo '{}' > "$work/provenance.json"
    RELEASE_DRY_RUN=1 just sign "$tag" "$work/assets" "$work/provenance.json"
    RELEASE_SIGNED=true just files "$tag" "$work/assets"
    echo "dry-run: built, checked & signed as a release would be"

[group('ci')]
runner-podman:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "${CI:-}" == true ]] || { echo "runner-podman is for CI runners only" >&2; exit 1; }
    if [[ "${ACT:-}" != true ]]; then
        sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0 || true
        mkdir -p ~/.config/containers
        printf '[engine]\ncgroup_manager="cgroupfs"\nevents_logger="file"\n' > ~/.config/containers/containers.conf
    fi
    podman --version

[group('ci')]
tag-release:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    tag=$(git tag --points-at HEAD --list 'v*' | grep -v -- - | sort -V | tail -1 || true)
    if [[ -n "$tag" ]]; then
        if gh release view "$tag" --repo "$GITHUB_REPOSITORY" >/dev/null 2>&1; then echo "$tag is released"; exit 0; fi
        running=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow release.yaml --branch "$tag" --json status \
            --jq '[.[] | select(.status != "completed")] | length')
        if (( running > 0 )); then echo "$tag is being released"; exit 0; fi
        gh workflow run release.yaml --repo "$GITHUB_REPOSITORY" --ref "$tag"
        echo "started Release on $tag"
        exit 0
    fi
    tag=$(just next)
    [[ -n "$tag" ]] || { echo "nothing to release"; exit 0; }
    check_tag "$tag"
    object=$(gh api "repos/$GITHUB_REPOSITORY/git/tags" -f tag="$tag" -f message="$tag" -f object="$GITHUB_SHA" -f type=commit --jq .sha)
    gh api "repos/$GITHUB_REPOSITORY/git/refs" -f ref="refs/tags/$tag" -f sha="$object" >/dev/null
    gh workflow run release.yaml --repo "$GITHUB_REPOSITORY" --ref "$tag"
    echo "tagged $GITHUB_SHA $tag; Release publishes it"

[group('ci')]
verify-tag tag:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    echo "$1 is annotated, names this commit and is on main"
    tag=$1
    check_tag "$tag"
    object=$(gh api "repos/$GITHUB_REPOSITORY/git/ref/tags/$tag" --jq 'select(.object.type == "tag") | .object.sha')
    [[ -n "$object" ]] || { echo "::error::$tag is not an annotated tag" >&2; exit 1; }
    gh api "repos/$GITHUB_REPOSITORY/git/tags/$object" \
        --jq ".tag == \"$tag\" and .object.type == \"commit\" and .object.sha == \"$GITHUB_SHA\"" | grep -qx true \
        || { echo "::error::$tag does not name $GITHUB_SHA" >&2; exit 1; }
    git merge-base --is-ancestor "$GITHUB_SHA" origin/main || { echo "::error::$tag is not on main" >&2; exit 1; }

[group('ci')]
publish tag dir:
    #!/usr/bin/env bash
    set -euo pipefail
    {{ _release_lib }}
    tag=$1 dir=$2
    check_tag "$tag"
    now=$(gh api "repos/$GITHUB_REPOSITORY/commits/$tag" --jq .sha)
    [[ "$now" == "$GITHUB_SHA" ]] || { echo "::error::$tag now names $now, not the $GITHUB_SHA that was built" >&2; exit 1; }
    just files "$tag" "$dir"
    cd "$dir"
    newest=$( (gh release list --repo "$GITHUB_REPOSITORY" --exclude-pre-releases --exclude-drafts --limit 1000 \
        --json tagName --jq '.[].tagName'; echo "$tag") | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1)
    gh release create "$tag" --repo "$GITHUB_REPOSITORY" --verify-tag --title "$tag" --generate-notes \
        --latest="$([[ "$newest" == "$tag" ]] && echo true || echo false)" -- ./*
