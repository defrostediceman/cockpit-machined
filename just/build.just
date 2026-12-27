cockpit_repo := "https://github.com/cockpit-project/cockpit.git"
cockpit_commit := "b7de6156607a02d729eb5ed51b0ae618b1afab5c"
cockpit_files := "pkg/lib test/common tools/node-archive"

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
build node_env=env("NODE_ENV", ""): deps cockpit-lib programs
    NODE_ENV={{ quote(node_env) }} ./build.js

[group('build')]
programs:
    CGO_ENABLED=0 go build -C programs -trimpath -buildvcs=false -ldflags "-s -w" -o ../bin/ ./...

[group('build')]
watch: deps cockpit-lib
    ./build.js -w

[group('build')]
clean:
    rm -rf bin/ dist/ dist-nftables/ dist-image/ dist-storage/ {{ spec }} po/*.pot po/*/LINGUAS metafile.json runtime-npm-modules.txt runtime-npm-modules-nftables.txt runtime-npm-modules-image.txt

[group('build')]
version:
    @echo {{ version }}
