/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Putting a container on the version that its image has now, and back.
 *
 * A container of an OCI image is a directory with links to the layers of the
 * image and a writable layer of its own.  An update makes a new one, with the
 * layers that the image has now and an empty writable layer, and keeps the one
 * from before; going back swaps the two.  The settings are not touched.
 *
 * The container is stopped meanwhile, and has to be started again also when
 * the page is closed.  So a transient unit on the host does all of it.
 */

import cockpit from 'cockpit';

import type { Machine } from '../types';

const _ = cockpit.gettext;

const NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/* In the directory of the images: machined ignores hidden names */
export const PREVIOUS = ".cockpit-previous";

/* What the script exits with; the shell and systemctl do not use these */
export const MISSING = 93;
export const NOT_STARTED = 94;

/* The lock is that of downloads and of pruning: the layers must not change.
 * It is taken before the container stops, as a download can take its time.
 * A container that ran has to run again for a few seconds; when it does not,
 * what was there before is put back and started.
 */
export const SCRIPT = `
set -eu
action=$1 name=$2 image=$3 images=$4 lock=$5
unit=systemd-nspawn@$name.service
cd "$images"
current=$name.mstack
previous=${PREVIOUS}/$name.mstack
new=${PREVIOUS}/.$name.new
old=${PREVIOUS}/.$name.old
failed=${PREVIOUS}/.$name.failed

is() { [ -d "$1" ] && [ ! -L "$1" ]; }
remove() { rm -rf --one-file-system -- "$@"; }
start() {
    systemctl reset-failed "$unit" 2>/dev/null || :
    systemctl start "$unit" || return 1
    for i in 1 2 3 4 5 6; do
        sleep 1
        [ "$(systemctl show -P NRestarts "$unit")" = 0 ] || return 1
        case $(systemctl show -P ActiveState "$unit") in failed|activating) return 1 ;; esac
    done
}

exec 9>>"$lock"
flock 9
is "$current" || exit ${MISSING}
mkdir -p -m 0700 ${PREVIOUS}
# what a crash of the host left: the version from before is the one to keep
if is "$old" && ! is "$previous"; then mv -T -- "$old" "$previous"; fi
remove "$new" "$old" "$failed"
if [ "$action" = update ]; then
    is "$image.mstack" || exit ${MISSING}
    trap 'remove "$new"' EXIT
    trap 'exit 1' INT TERM HUP
    mkdir "$new"
    for l in "$image.mstack"/*; do
        [ "\${l##*/}" = rw ] || cp -a -- "$l" "$new/"
    done
    mkdir "$new/rw"
    trap - EXIT
else
    is "$previous" || exit ${MISSING}
fi

# from here on it is finished, one way or the other
trap '' INT TERM HUP
ran=
case $(systemctl show -P ActiveState "$unit") in
    inactive|failed) ;;
    *) ran=1; systemctl stop "$unit" ;;
esac
if [ "$action" = update ]; then
    if is "$previous"; then mv -T -- "$previous" "$old"; fi
else
    mv -T -- "$previous" "$new"
fi
mv -T -- "$current" "$previous"
mv -T -- "$new" "$current"

if [ -n "$ran" ] && ! start; then
    systemctl stop "$unit" || :
    mv -T -- "$current" "$failed"
    mv -T -- "$previous" "$current"
    if [ "$action" = update ]; then
        if is "$old"; then mv -T -- "$old" "$previous"; fi
        remove "$failed"
    else
        mv -T -- "$failed" "$previous"
    fi
    systemctl reset-failed "$unit" 2>/dev/null || :
    systemctl start "$unit" || :
    exit ${NOT_STARTED}
fi
remove "$old"
`;

export async function runContainerUpdate(
    action: "update" | "back", container: Machine, image: string, images: string, lock: string
): Promise<void> {
    if (!NAME.test(container.name) || (action == "update" && !NAME.test(image)))
        throw new Error("invalid name " + JSON.stringify([container.name, image]));
    try {
        await cockpit.spawn(["systemd-run", "--system", "--quiet", "--collect", "--wait", "--pipe",
            "--service-type=exec", "--expand-environment=no", `--unit=cockpit-machined-update-${container.name}.service`,
            "--description=Update of the container " + container.name, "--",
            "/bin/sh", "-c", SCRIPT, "sh", action, container.name, image, images, lock],
                            { err: "message", superuser: "require" });
    } catch (ex) {
        switch ((ex as cockpit.ProcessError).exit_status) {
        case MISSING:
            throw new Error(_("The image or the previous version of this container was not found"));
        case NOT_STARTED:
            throw new Error(_("The container did not keep running. It is back on the version it had before; its log shows what happened."));
        default:
            // the name of the unit is taken, for the seconds in which a new version has to keep running as well
            if (/already loaded/.test((ex as Error).message))
                throw new Error(_("The last update of this container has not finished yet. Try again in a few seconds."));
            throw ex;
        }
    }
}
