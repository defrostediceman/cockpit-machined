_actions:
    #!/usr/bin/env bash
    set -euo pipefail
    d=${XDG_CACHE_HOME:-$HOME/.cache}/defrostediceman-actions/repo
    if [[ ! -d "$d/.git" ]]; then
        rm -rf "$d.new"
        git clone -q https://github.com/defrostediceman/actions "$d.new"
        rm -rf "$d" && mv "$d.new" "$d"
    elif git -C "$d" fetch -q origin main; then
        git -C "$d" checkout -q --force --detach FETCH_HEAD && git -C "$d" clean -qfdx
    else
        echo "offline: using the cached actions at $(git -C "$d" rev-parse --short HEAD)" >&2
    fi
    echo "$d"

[group('ci')]
act *args:
    #!/usr/bin/env bash
    set -euo pipefail
    d=$({{ just_executable() }} --justfile {{ justfile() }} _actions)
    ACTIONS=${ACTIONS:-$d} exec {{ just_executable() }} --justfile "$d/just/shared.just" --working-directory . act "$@"

[group('ci')]
commitlint from="origin/main" to="HEAD":
    #!/usr/bin/env bash
    set -euo pipefail
    d=$({{ just_executable() }} --justfile {{ justfile() }} _actions)
    FROM=$1 TO=$2 exec {{ just_executable() }} --justfile "$d/just/shared.just" --working-directory . lint

[group('ci')]
runner-kvm:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${ACT:-}" != true ]] || { echo "runner-kvm is for GitHub-hosted runners only" >&2; exit 1; }
    echo 'KERNEL=="kvm", GROUP="kvm", MODE="0666", OPTIONS+="static_node=kvm"' | sudo tee /etc/udev/rules.d/99-kvm.rules
    sudo udevadm control --reload-rules
    sudo udevadm trigger --name-match=kvm

[group('ci')]
runner-disk:
    #!/usr/bin/env bash
    set -euo pipefail
    [[ "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${ACT:-}" != true ]] || { echo "runner-disk is for GitHub-hosted runners only" >&2; exit 1; }
    sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc /opt/hostedtoolcache/CodeQL
    df -h --output=avail / | tail -1
