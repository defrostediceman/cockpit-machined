set shell := ["bash", "-euo", "pipefail", "-c"]
set positional-arguments

import 'packaging/release.just'
import 'test/vm/vm.just'

root := justfile_directory()
name := "cockpit-machined"
version := `if t=$(git describe 2>/dev/null); then echo "${t#v}" | tr - .; elif [ -s .release ]; then sed -n 1p .release; else echo 0; fi`
release_date := `if git rev-parse -q --verify HEAD >/dev/null 2>&1; then git show -s --format=%cs HEAD; elif [ -s .release ]; then sed -n 2p .release; fi`
tarfile := name + "-" + version + ".tar.xz"
node_cache := name + "-node-" + version + ".tar.xz"
spec := name + ".spec"
prefix := env("PREFIX", "/usr/local")
unitdir := env("UNITDIR", prefix / "lib/systemd/system")
destdir := env("DESTDIR", "")
metainfo_machined := "io.github.defrostediceman.cockpit_machined.metainfo.xml"
metainfo_nftables := "io.github.defrostediceman.cockpit_nftables.metainfo.xml"
cockpit_repo := "https://github.com/cockpit-project/cockpit.git"
cockpit_commit := "b7de6156607a02d729eb5ed51b0ae618b1afab5c"
cockpit_files := "pkg/lib test/common tools/node-archive"

[private]
default:
    @just --list

[group('build')]
deps:
    #!/usr/bin/env bash
    set -euo pipefail
    stamp=node_modules/.package-lock.json
    [[ $stamp -nt package.json && $stamp -nt package-lock.json ]] && exit 0
    echo "node_modules from the npm registry, at the versions of package-lock.json"
    for _ in 1 2 3; do timeout 10m env -u NODE_ENV npm ci --ignore-scripts && exit 0; done
    exit 1

[group('build')]
cockpit-lib:
    #!/usr/bin/env bash
    set -euo pipefail
    stamp=pkg/.cockpit-commit
    [[ -e pkg/lib/cockpit-po-plugin.js && "$(cat "$stamp" 2>/dev/null)" == {{ cockpit_commit }} ]] && exit 0
    echo "{{ cockpit_files }} of Cockpit {{ cockpit_commit }}: no stable API, so a pinned commit"
    tree='{{ cockpit_commit }}^{tree}' repo=tmp/cockpit.git
    [[ -d "$repo" ]] || git init -q --bare "$repo"
    git -C "$repo" rev-list --quiet --objects "$tree" -- 2>/dev/null ||
        git -C "$repo" fetch --no-tags --no-write-fetch-head --depth=1 {{ cockpit_repo }} {{ cockpit_commit }}
    rm -rf {{ cockpit_files }}
    git -C "$repo" archive "$tree" -- {{ cockpit_files }} | tar x
    echo {{ cockpit_commit }} > "$stamp"

[group('build')]
build node_env=env("NODE_ENV", ""): deps cockpit-lib
    NODE_ENV={{ quote(node_env) }} ./build.js

[group('build')]
watch: deps cockpit-lib
    ./build.js -w

[group('build')]
clean:
    rm -rf dist/ dist-nftables/ {{ spec }} po/*.pot po/*/LINGUAS metafile.json runtime-npm-modules.txt runtime-npm-modules-nftables.txt

[group('build')]
version:
    @echo {{ version }}

[group('dev')]
devel-install: build
    mkdir -p ~/.local/share/cockpit
    ln -sfn {{ quote(root / "dist") }} ~/.local/share/cockpit/machined
    ln -sfn {{ quote(root / "dist-nftables") }} ~/.local/share/cockpit/nftables

[group('dev')]
devel-uninstall:
    rm -f ~/.local/share/cockpit/machined ~/.local/share/cockpit/nftables

[group('install')]
install: install-machined install-nftables

[group('install')]
install-machined: (_install "machined" "dist" metainfo_machined)

[group('install')]
install-nftables: (_install "nftables" "dist-nftables" metainfo_nftables)
    @echo "the unit loads the zones at boot; installing neither enables nor starts it, the page does"
    install -D -m 644 packaging/cockpit-nftables.service {{ quote(destdir + unitdir) }}/cockpit-nftables.service

[private]
_install page dir metainfo: (_linguas page)
    #!/usr/bin/env bash
    set -euo pipefail
    [ -f {{ dir }}/manifest.json ] || { echo "{{ dir }}/ is not built: run just build first, as your user" >&2; exit 1; }
    share={{ quote(destdir + prefix) }}/share
    mkdir -p "$share/cockpit/{{ page }}" "$share/metainfo"
    cp -r {{ dir }}/* "$share/cockpit/{{ page }}"
    msgfmt --xml -d po/{{ page }} --template {{ metainfo }} -o "$share/metainfo/{{ metainfo }}"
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

[group('i18n')]
pot: build cockpit-lib
    #!/usr/bin/env bash
    set -euo pipefail
    echo "po/machined.pot and po/nftables.pot: each package has a catalogue of its own, po/PACKAGE/LANG.po"
    declare -A html=([machined]="src/index.html src/containers.html src/network.html" [nftables]="src/nftables/index.html")
    declare -A manifest=([machined]=src/manifest.json [nftables]=src/nftables/manifest.json)
    declare -A metainfo=([machined]={{ metainfo_machined }} [nftables]={{ metainfo_nftables }})
    mkdir -p po
    for p in machined nftables; do
        mapfile -t sources < <(node -e '
            const meta = JSON.parse(require("fs").readFileSync("metafile.json", "utf8"));
            const files = new Set();
            for (const [output, info] of Object.entries(meta.outputs))
                if (output.startsWith("dist/nftables/") == (process.argv[1] == "nftables"))
                    for (const input of Object.keys(info.inputs))
                        if (/^(src|pkg\/lib)\/.*\.[jt]sx?$/.test(input)) files.add(input);
            console.log([...files].sort().join("\n"))' "$p")
        xgettext --output=- --language=C --keyword= \
            --keyword=_:1,1t --keyword=_:1c,2,2t --keyword=C_:1c,2 \
            --keyword=N_ --keyword=NC_:1c,2 \
            --keyword=gettext:1,1t --keyword=gettext:1c,2,2t \
            --keyword=ngettext:1,2,3t --keyword=ngettext:1c,2,3,4t \
            --keyword=gettextCatalog.getString:1,3c --keyword=gettextCatalog.getPlural:2,3,4c \
            --from-code=UTF-8 "${sources[@]}" | sed '/^#/ s/, c-format//; s/charset=CHARSET/charset=UTF-8/g' > "po/$p.js.pot"
        pkg/lib/html2po -o "po/$p.html.pot" ${html[$p]}
        pkg/lib/manifest2po -o "po/$p.manifest.pot" ${manifest[$p]}
        xgettext --output="po/$p.metainfo.pot" "${metainfo[$p]}"
        sed -i 's/charset=CHARSET/charset=UTF-8/g' "po/$p.metainfo.pot"
        xgettext --package-name="cockpit-$p" --output="po/$p.pot" po/$p.{html,js,manifest,metainfo}.pot
        rm -f po/$p.{html,js,manifest,metainfo}.pot
    done

[group('i18n')]
update-po: pot
    #!/usr/bin/env bash
    set -euo pipefail
    shopt -s nullglob
    for p in machined nftables; do
        for f in po/$p/*.po; do msgmerge --update --backup=none "$f" "po/$p.pot"; done
    done

[group('package')]
spec:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ -s runtime-npm-modules.txt && -s runtime-npm-modules-nftables.txt ]] || { echo "build first: just build" >&2; exit 1; }
    provides=$(awk '{print "Provides: bundled(npm(" $1 ")) = " $2}' runtime-npm-modules.txt)
    provides_nftables=$(awk '{print "Provides: bundled(npm(" $1 ")) = " $2}' runtime-npm-modules-nftables.txt)
    awk -v p="$provides" -v n="$provides_nftables" \
        '{gsub(/%{VERSION}/, "{{ version }}"); gsub(/%{NPM_PROVIDES}/, p); gsub(/%{NPM_PROVIDES_NFTABLES}/, n)}1' \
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
        {{ cockpit_files }} runtime-npm-modules.txt runtime-npm-modules-nftables.txt {{ spec }} \
        dist/ dist-nftables/ .release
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
    rpmbuild -bb --define "_sourcedir $PWD" --define "_specdir $PWD" --define "_builddir $PWD/rpmbuild" \
        --define "_srcrpmdir $PWD" --define "_rpmdir $PWD/output" --define "_buildrootdir $PWD/build" {{ spec }}
    find output -name '*.rpm' -printf '%f\n' -exec mv {} . \;

[group('package')]
sysext *rpms:
    #!/usr/bin/env bash
    set -euo pipefail
    echo "a systemd-sysext image of each RPM, with the SELinux labels Fedora gives its files"
    shopt -s failglob
    (( $# )) || set -- {{ name }}-{{ version }}-1.*.noarch.rpm cockpit-nftables-{{ version }}-1.*.noarch.rpm
    shopt -u failglob
    work=$(mktemp -d)
    trap 'rm -rf -- "$work"' EXIT
    for rpm in "$@"; do
        rpm=$(realpath "$rpm")
        read -r package version release built < <(rpm -qp --nosignature --qf '%{NAME} %{VERSION} %{RELEASE} %{BUILDTIME}\n' "$rpm")
        [[ "$release" =~ \.fc([0-9]+)$ ]] || { echo "$rpm is not built for Fedora" >&2; exit 1; }
        fedora=${BASH_REMATCH[1]}
        tree=$work/$package
        mkdir -m 0755 "$tree"
        (cd "$tree" && rpm2cpio "$rpm" | cpio -idm --quiet)
        id=usr/lib/extension-release.d/extension-release.$package
        mkdir -p "$tree/${id%/*}"
        printf 'ID=fedora\nVERSION_ID=%s\nSYSEXT_SCOPE=system\n' "$fedora" > "$tree/$id"
        (cd "$tree" && find usr -printf '%y %p\n') | while read -r type path; do
            case $type in d) mode=dir ;; l) mode=lnk_file ;; *) mode=file ;; esac
            printf '%s x security.selinux=%s\n' "$path" "$(matchpathcon -n -m "$mode" "/$path")"
        done > "$work/$package.pseudo"
        printf '%s x user.extension-release.strict=false\n' "$id" >> "$work/$package.pseudo"
        rm -f -- "$package-$version.raw"
        mksquashfs "$tree" "$package-$version.raw" -quiet -no-progress -all-root -comp zstd \
            -xattrs-exclude '.*' -pf "$work/$package.pseudo" -mkfs-time "$built" -all-time "$built"
        echo "$package-$version.raw"
    done

[group('test')]
codecheck: deps cockpit-lib
    test/common/static-code

[group('test')]
unit *files: deps cockpit-lib
    #!/usr/bin/env bash
    set -euo pipefail
    tests=()
    for f in "$@"; do tests+=("$(cd {{ quote(invocation_directory()) }} && realpath -- "$f")"); done
    (( ${#tests[@]} )) || tests=(test/unit/*.test.js)
    rm -rf tmp/unit
    node_modules/.bin/esbuild "${tests[@]}" --bundle --platform=node --format=esm \
        --alias:cockpit=./test/unit/cockpit-stub.js --alias:cockpit/event=./pkg/lib/cockpit/event.ts \
        --outdir=tmp/unit --out-extension:.js=.mjs --log-level=warning
    exec node --test tmp/unit/*.test.mjs

[group('ci')]
act job="all":
    #!/usr/bin/env bash
    set -euo pipefail
    case {{ quote(job) }} in
        all) select_job=() ;;
        commitlint|check|release|browser) select_job=(-j {{ quote(job) }}) ;;
        list) select_job=(--list) ;;
        *) echo "usage: just act [all|commitlint|check|release|browser|list]" >&2; exit 2 ;;
    esac
    [[ $(uname -s) == Linux ]] || { echo "local CI needs a Linux host" >&2; exit 2; }
    command -v podman >/dev/null || { echo "local CI needs podman" >&2; exit 2; }
    head=$(git rev-parse --verify HEAD)
    base=$(git rev-parse --verify --quiet 'origin/main^{commit}') || { echo "fetch origin/main before running just act" >&2; exit 2; }
    work=$(realpath "$(mktemp -d "${TMPDIR:-/tmp}/cockpit-machined-act.XXXXXXXX")")
    trap 'rm -rf -- "$work"' EXIT
    if ! runner=$(type -P act); then
        version=v0.2.99
        arch=$(uname -m)
        case $arch in
            x86_64) sha=244abf6b011257ae959be907d618a8243863991020190c9107e151b545e32cdd ;;
            aarch64|arm64) arch=arm64; sha=e7544abd0d74a06fd63a158a45c0f935c54a3f8759bf4c615034b1eb66d3a950 ;;
            *) echo "install nektos/act for $arch and try again" >&2; exit 2 ;;
        esac
        runner=$PWD/tmp/act-$version-$arch
        if [[ ! -x $runner ]]; then
            echo "downloading nektos/act $version for $arch"
            curl --fail --silent --show-error --location --retry 2 \
                "https://github.com/nektos/act/releases/download/$version/act_Linux_$arch.tar.gz" -o "$work/act.tar.gz"
            printf '%s  %s\n' "$sha" "$work/act.tar.gz" | sha256sum --check
            tar -xzf "$work/act.tar.gz" -C "$work" act
            mkdir -p tmp
            mv "$work/act" "$runner"
        fi
    fi
    git clone --quiet --no-hardlinks . "$work/repo"
    git diff --binary --no-color --no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/ "$head" |
        git -C "$work/repo" apply --index --allow-empty --whitespace=nowarn
    printf 'checking %.10s against origin/main %.10s with tracked edits\n' "$head" "$base"
    printf '{"pull_request":{"base":{"ref":"main","sha":"%s"},"head":{"ref":"local","sha":"%s"}}}\n' "$base" "$head" > "$work/pr.json"
    cd "$work/repo"
    mkdir "$work/home"
    env -i PATH="$PATH" HOME="$work/home" USER="${USER:-$(id -un)}" LANG=C.UTF-8 \
        XDG_DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}" XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
        "$runner" pull_request -W .github/workflows/ci.yaml -e "$work/pr.json" "${select_job[@]}" \
        -P ubuntu-24.04=-self-hosted --concurrent-jobs 1 --strict --no-cache-server \
        --container-daemon-socket - --action-offline-mode --env-file /dev/null \
        --var-file /dev/null --secret-file /dev/null </dev/null
