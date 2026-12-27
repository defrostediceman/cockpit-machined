/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Snapshots of the disks of a virtual machine, and making its disks larger.
 * For one that runs, programs/cockpit-machined-helper asks QEMU to do it.
 *
 * Copying a disk can take minutes, and must neither be cut short by closing
 * the page nor meet a VM that starts in the meantime.  So a transient unit on
 * the host does it.  There is one for each VM, and while it runs an assertion
 * in a drop-in keeps the unit of the VM from starting.
 */

import cockpit from 'cockpit';

import type { Machine } from '../types';

const _ = cockpit.gettext;

export const IMAGES = "/var/lib/machines";
export const DISKS = "/var/lib/cockpit-machined/disks";
const SNAPSHOTS = "/var/lib/cockpit-machined/snapshots";
const UNITS = "/run/systemd/system";
const NAME = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/* Is this a VM with an image that this page can copy and change?  One that
 * another unit runs is for the tool that wrote the unit.
 */
export const ownsImage = (machine: Machine): boolean =>
    machine.connectionName == "system" && !machine.guest && machine.image?.type == "raw" &&
    machine.image.fsPath == `${IMAGES}/${machine.name}.raw` && NAME.test(machine.name);

/* What the script and the program exit with; the shell and cp do not use these */
export const OTHER_IMAGE = 91;
export const NOT_ATTACHED = 92;
export const IN_USE = 93;
export const NO_SPACE = 94;
export const NOT_LARGER = 95;
export const MISSING = 96;
export const OTHER_KEYS = 97;
export const BUSY = 98;
export const RESTART_NEEDED = 99;
export const CHANGED = 100;

/* Left free on the file system when disks are copied, in KiB */
const SPARE = 1024 * 1024;

/* The files of a VM are its image, with the EFI variables and the state of the
 * TPM beside it, and the disks that this page made for it.  A copy gets its
 * name only when it is complete, and a restore replaces the files only when
 * all of them have been copied.  Where the file system can share blocks a copy
 * takes no time and no space; elsewhere there has to be room for it.
 */
export const SCRIPT = `
set -eu
action=$1 name=$2 images=$3 disks=$4 snapshots=$5 units=$6
shift 6
umask 077
image=$images/$name.raw
dropin=$units/systemd-vmspawn@$name.service.d
busy=$dropin/90-cockpit-busy.conf
state() { systemctl show -P ActiveState "systemd-vmspawn@$name.service"; }

if [ "$(state)" = active ]; then
    # the second place is for what was installed from source
    PATH=$PATH:/usr/libexec:/usr/local/libexec
    case $action in
    create) exec cockpit-machined-helper backup snapshot "$name" "$2" ;;
    grow) exec cockpit-machined-helper backup grow "$name" "$1" "$2" ;;
    esac
fi

finish() {
    result=$?
    trap '' INT TERM HUP
    # also what a crash of the host has left of an earlier copy
    rm -rf -- "$snapshots/$name/".[0-9]* "$images/.$name.raw.cockpit-"* "$disks/$name/.cockpit-"*
    rm -f -- "$busy"
    rmdir -- "$dropin" 2>/dev/null || :
    systemctl daemon-reload || :
    exit $result
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

is_open() {
    [ -n "$(find /proc/[0-9]*/fd -lname "$1" -print -quit 2>/dev/null)" ]
}
room() {
    dir=$1
    shift
    need=$(du -ck -- "$@" | tail -n 1 | cut -f 1)
    free=$(df --output=avail -k -- "$dir" | tail -n 1)
    [ "$free" -gt $((need + ${SPARE})) ] || exit ${NO_SPACE}
}
copy() {
    cp -a --reflink=always -T -- "$1" "$2" 2>/dev/null && return
    rm -rf -- "$2"
    room "$(dirname "$2")" "$1"
    cp -a --reflink=auto --sparse=always -T -- "$1" "$2"
}

# does the VM start with the keys for Secure Boot, when it has no EFI variables yet?
keys() {
    systemctl show -P ExecStart "systemd-vmspawn@$name.service" | grep -qE -e '--firmware-features=([^ ]*,)?enrolled-keys([, ]|$)'
}

[ -f "$image" ] && [ ! -L "$image" ] || exit ${MISSING}
mkdir -p "$dropin"
printf '[Unit]\\nAssertPathExists=!%s\\n' "$busy" > "$busy"
systemctl daemon-reload
case $(state) in
    inactive|failed) ;;
    *) exit ${IN_USE} ;;
esac

case $action in
create)
    id=$1 description=$2
    shift 2
    for d; do [ -f "$disks/$name/$d" ] && [ ! -L "$disks/$name/$d" ] || exit ${MISSING}; done
    unused() { if is_open "$image"; then exit ${IN_USE}; fi; for d; do if is_open "$disks/$name/$d"; then exit ${IN_USE}; fi; done; }
    unused "$@"
    work=$snapshots/$name/.$id
    mkdir -p "$work/disks"
    copy "$image" "$work/image"
    for s in efinvramstate tpmstate; do
        if [ -e "$image.$s" ]; then copy "$image.$s" "$work/$s"; fi
    done
    for d; do copy "$disks/$name/$d" "$work/disks/$d"; done
    printf '%s\\n' "$description" > "$work/description"
    if keys; then : > "$work/secure-boot"; fi
    sync -f "$work"
    # something else than the unit of the VM may have opened a disk meanwhile
    unused "$@"
    [ ! -e "$snapshots/$name/$id" ]
    mv -T -- "$work" "$snapshots/$name/$id"
    ;;
restore)
    from=$snapshots/$name/$1
    [ -f "$from/image" ] || exit ${MISSING}
    # its EFI variables would do otherwise than the setting says
    if keys; then [ -e "$from/secure-boot" ]; else [ ! -e "$from/secure-boot" ]; fi || exit ${OTHER_KEYS}
    if is_open "$image"; then exit ${IN_USE}; fi
    copy "$from/image" "$images/.$name.raw.cockpit-image"
    for s in efinvramstate tpmstate; do
        if [ -e "$from/$s" ]; then copy "$from/$s" "$images/.$name.raw.cockpit-$s"; fi
    done
    for f in "$from"/disks/*; do
        [ -f "$f" ] || continue
        d=\${f##*/}
        mkdir -p "$disks/$name"
        if is_open "$disks/$name/$d"; then exit ${IN_USE}; fi
        copy "$f" "$disks/$name/.cockpit-$d"
    done
    sync -f "$images"
    sync -f "$snapshots"
    if is_open "$image"; then exit ${IN_USE}; fi
    trap '' INT TERM HUP
    for f in "$from"/disks/*; do
        [ -f "$f" ] || continue
        d=\${f##*/}
        mv -fT -- "$disks/$name/.cockpit-$d" "$disks/$name/$d"
    done
    for s in efinvramstate tpmstate; do
        rm -rf -- "$image.$s"
        if [ -e "$images/.$name.raw.cockpit-$s" ]; then mv -T -- "$images/.$name.raw.cockpit-$s" "$image.$s"; fi
    done
    mv -fT -- "$images/.$name.raw.cockpit-image" "$image"
    ;;
grow)
    path=$1 size=$2
    [ -f "$path" ] && [ ! -L "$path" ] || exit ${MISSING}
    if is_open "$path"; then exit ${IN_USE}; fi
    [ "$size" -gt "$(stat -c %s -- "$path")" ] || exit ${NOT_LARGER}
    truncate -s "$size" -- "$path"
    ;;
esac
`;

const LIST = `
cd "$1" 2>/dev/null || exit 0
for d in *; do
    [ -f "$d/image" ] || continue
    printf '%s %s %s\\n' "$d" "$(du -sk -- "$d" | cut -f 1)" "$(head -n 1 -- "$d/description" 2>/dev/null)"
done
`;

export interface VmSnapshot {
    id: string;
    /* milliseconds since the epoch */
    created: number;
    /* bytes, also those that it shares with the disk or other snapshots */
    size: number;
    description: string;
}

/* The time in UTC, such as 20261225T113000Z: it sorts, and is a file name */
const SNAPSHOT_ID = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;

export const snapshotId = (date: Date): string => date.toISOString().replace(/[-:]|\.\d+/g, "");

function checkSnapshot(name: string, id: string): void {
    if (!NAME.test(name) || !SNAPSHOT_ID.test(id))
        throw new Error("invalid snapshot " + JSON.stringify([name, id]));
}

const storageUnit = (name: string) => `cockpit-machined-storage-${name}.service`;

function explain(ex: unknown): unknown {
    switch ((ex as { exit_status?: number }).exit_status) {
    case IN_USE: return new Error(_("The virtual machine is running, or another program uses one of its disks"));
    case NO_SPACE: return new Error(_("There is not enough free space for a copy of the disks"));
    case NOT_LARGER: return new Error(_("The new size must be larger than the current one"));
    case MISSING: return new Error(_("A file of this virtual machine was not found"));
    case OTHER_KEYS: return new Error(_("This snapshot was made with another setting for Secure Boot. Change that at Firmware first."));
    case OTHER_IMAGE: return new Error(_("The virtual machine does not run from its own image"));
    case NOT_ATTACHED: return new Error(_("The virtual machine has this disk from its next start on. Shut it down first."));
    case BUSY: return new Error(_("A backup of this virtual machine is running. Try again when it is done."));
    case RESTART_NEEDED: return new Error(_("This needs settings that the virtual machine was started without. Shut it down and start it once, or do this while it is off."));
    case CHANGED: return new Error(_("The virtual machine was shut down or resumed meanwhile. Try again."));
    default: return ex;
    }
}

async function run(action: "create" | "restore" | "grow", name: string, ...args: string[]): Promise<void> {
    if (!NAME.test(name))
        throw new Error("invalid name " + JSON.stringify(name));
    try {
        await cockpit.spawn(["systemd-run", "--system", "--quiet", "--collect", "--wait", "--pipe",
            "--service-type=exec", "--expand-environment=no", "--unit=" + storageUnit(name),
            "--description=Disks of the virtual machine " + name, "--",
            "/bin/sh", "-c", SCRIPT, "sh", action, name, IMAGES, DISKS, SNAPSHOTS, UNITS, ...args],
                            { err: "message", superuser: "require" });
    } catch (ex) {
        throw explain(ex);
    }
}

/* "disks" are the names of files in the directory of the disks of the VM */
export async function vmSnapshotCreate(name: string, description: string, disks: string[], now = new Date()): Promise<void> {
    const line = description.replace(/\s+/g, " ").trim();
    await run("create", name, snapshotId(now), line, ...disks);
}

export async function vmSnapshotRestore(name: string, id: string): Promise<void> {
    checkSnapshot(name, id);
    await run("restore", name, id);
}

export async function vmSnapshotDelete(name: string, id: string): Promise<void> {
    checkSnapshot(name, id);
    await cockpit.spawn(["sh", "-ec", 'rm -rf -- "$1/$2"; rmdir --ignore-fail-on-non-empty -- "$1"', "sh", `${SNAPSHOTS}/${name}`, id],
                        { err: "message", superuser: "require" });
}

/* All of them, when the VM is deleted */
export async function vmSnapshotsForget(name: string): Promise<void> {
    checkSnapshot(name, snapshotId(new Date()));
    await cockpit.spawn(["rm", "-rf", "--", `${SNAPSHOTS}/${name}`], { err: "message", superuser: "require" });
}

/* The latest first */
export async function vmSnapshots(name: string): Promise<VmSnapshot[]> {
    const out = await cockpit.spawn(["sh", "-c", LIST, "sh", `${SNAPSHOTS}/${name}`], { err: "message", superuser: "require" });
    return out.split("\n").flatMap(line => {
        const [, id, size, description] = /^(\S+) (\d+) (.*)$/.exec(line) ?? [];
        const time = SNAPSHOT_ID.exec(id ?? "");
        if (!time)
            return [];
        const [year, month, day, hour, minute, second] = time.slice(1).map(Number);
        return [{ id, size: +size * 1024, description, created: Date.UTC(year, month - 1, day, hour, minute, second) }];
    })
            .reverse();
}

/* The bytes that are free on the file system where a file is, or would be made:
 * its directory may not be there yet
 */
export async function getFreeSpace(path: string): Promise<number> {
    const out = await cockpit.spawn(["sh", "-ec", 'p=$1; until [ -e "$p" ]; do p=$(dirname -- "$p"); done; df --output=avail -B1 -- "$p"', "sh", path],
                                    { err: "message", superuser: "try" });
    return Number(out.trim().split("\n")
            .pop());
}

/* Make a raw disk image larger, to that many bytes */
export async function vmGrowDisk(name: string, path: string, size: number): Promise<void> {
    if (path != `${IMAGES}/${name}.raw` && !path.startsWith(`${DISKS}/${name}/`))
        throw new Error(_("Only the disks that belong to this virtual machine can be made larger"));
    await run("grow", name, path, String(size));
}
