[group('test')]
codecheck: deps cockpit-lib
    test/common/static-code

[group('test')]
unit *files: deps cockpit-lib programs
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
