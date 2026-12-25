/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What in /etc is not as in the image that was booted.
 *
 * With an update, a file in /etc that was modified on the host stays as it
 * is, also when the image brings a new one.  Nothing tells about that.  To
 * find it out takes the /etc of the images of both versions, and the /etc
 * that the rollback version had when the update was made from it.
 */

import cockpit from 'cockpit';

import { type Deployment, type HostImage, updatedFrom } from './bootc';
import { readLayers } from './extensionfiles';
import { readFileSystems } from './imagefs';

const _ = cockpit.gettext;

/* Between fields and between records.  Cockpit does not carry a NUL byte in text. */
const FIELD = "\x1e";
const RECORD = "\x1d";

/* The /etc of a host, that of an image in a directory, or in an image of composefs by its name there */
type Source = ["host" | "dir" | "image", string];

type TreeName = "booted" | "current" | "rollback" | "rollbackCurrent" | "staged";

/* All mounts are in a namespace of their own and go away with it.  There,
 * configuration extensions are taken off /etc, but what was changed on the
 * host while they were merged is put back.
 */
const COMMON = `
set -u
confext=$1 changes=$2 work= n=0
shift 2
trap '[ -z "$work" ] || { umount -l "$work"; rmdir "$work"; }' EXIT
[ -z "$confext" ] || umount -l /etc || exit
find_etc() {
    etc=$2
    [ "$1" != dir ] && { [ "$1" = image ] || [ -n "$changes" ]; } || return 0
    [ "$1" = image ] || [ -d "$2" ] || return 0
    if [ -z "$work" ]; then
        work=$(mktemp -d /run/cockpit-machined-etc.XXXXXX) || exit
        mount -t tmpfs tmpfs "$work" || { rmdir "$work"; work=; exit 1; }
    fi
    n=$((n + 1)) at=$work/$n
    mkdir -p "$at/names" "$at/root"
    if [ "$1" = host ]; then
        etc=$at/root
        mount -t overlay -o "ro,lowerdir=$changes:$2" overlay "$etc"
    else
        etc=$at/root/etc
        mount -t erofs -o ro "/sysroot/composefs/images/$2" "$at/names" &&
            mount -t overlay -o "ro,metacopy=on,redirect_dir=on,lowerdir=$at/names::/sysroot/composefs/objects" overlay "$at/root"
    fi
}
`;

/* Prints the files of each tree and their checksums */
export const SCAN = `${COMMON}
while [ $# -ge 3 ]; do
    name=$1
    find_etc "$2" "$3" || exit
    shift 3
    [ -d "$etc" ] || continue
    printf 'tree\\036%s\\035' "$name"
    (
        cd "$etc" || exit
        find . -mindepth 1 '(' -type f -o -type d -o -type l ')' -printf '%y\\036%m\\036%U\\036%G\\036%l\\036%P\\035'
        find . -type f -print0 | xargs -0 -r sha256sum -z -- 2>/dev/null | tr '\\0' '\\035'
    )
done
`;

/* The difference between a file in two trees, where one that is not there
 * counts as empty.  Keys and passwords have no place on a page, so this reads
 * as a user without any rights, and gives up when that one cannot.
 */
const NOT_READABLE = 77;

export const DIFFERENCE = `${COMMON}
as=
[ "$(id -u)" != 0 ] || as="setpriv --reuid=65534 --regid=65534 --clear-groups --"
path=$1
pick() {
    file=$etc/$path
    if [ ! -f "$file" ] || [ "$(realpath "$file")" != "$(realpath "$etc")/$path" ]; then
        file=/dev/null
    elif ! $as test -r "$file"; then
        exit ${NOT_READABLE}
    fi
}
find_etc "$2" "$3" || exit
pick
old=$file
find_etc "$5" "$6" || exit
pick
$as diff -u --label "$4" --label "$7" -- "$old" "$file" | head -c 20000
`;

export interface Entry {
    // f, d or l, as "find" says it
    type: string,
    mode: string,
    owner: string,
    target: string,
    // null when it could not be read, as when it has just gone away
    sum: string | null,
}

type Tree = Map<string, Entry>;

export function parseTrees(output: string): Partial<Record<TreeName, Tree>> {
    const trees: Partial<Record<TreeName, Tree>> = {};
    let tree: Tree = new Map();
    for (const record of output.split(RECORD)) {
        const [first, mode, uid, gid, target, path] = record.split(FIELD);
        if (first == "tree") {
            tree = new Map();
            trees[mode as TreeName] = tree;
        } else if (path) {
            tree.set(path, { type: first, mode, owner: `${uid}:${gid}`, target, sum: null });
        } else if (first) {
            // <checksum>  ./<path>
            const entry = tree.get(first.slice(first.indexOf(" ") + 4));
            if (entry)
                entry.sum = first.slice(0, first.indexOf(" "));
        }
    }
    return trees;
}

function same(a: Entry | undefined, b: Entry | undefined): boolean {
    if (!a || !b)
        return a === b;
    return a.type == b.type && a.owner == b.owner && a.target == b.target &&
        (a.type == "l" || a.mode == b.mode) &&
        (a.sum === b.sum || a.sum === null || b.sum === null);
}

/* What every host has of its own, and what is made again on each */
const PER_HOST = [
    /^machine-id$/,
    /^\.updated$/,
    /^\.pwd\.lock$/,
    /^\.rpm-ostree-.*\.stamp$/,
    /^(passwd|shadow|group|gshadow|subuid|subgid)-$/,
    /^ld\.so\.cache$/,
    /^adjtime$/,
    /^ssh\/ssh_host_.*_key(\.pub)?$/,
    /^cockpit\/ws-certs\.d\/0-self-signed/,
    /^pki\/ca-trust\/extracted\/java\/cacerts$/,
    /^lvm\/(archive|backup|cache|devices)(\/|$)/,
    /^iscsi\/initiatorname\.iscsi$/,
    /^nvme\/host(nqn|id)$/,
    /^tmpfiles\.d\/bootc-root-ssh\.conf$/,
];

/* The same, but the host would miss something when the image changes these */
const USUAL = [
    /^(passwd|shadow|group|gshadow|subuid|subgid)$/,
    /^(hostname|localtime|locale\.conf|vconsole\.conf|resolv\.conf)$/,
    /^pki\/ca-trust\/extracted\//,
    /^selinux\/[^/]+\/(active|policy|contexts\/files)\//,
    /^udev\/hwdb\.bin$/,
];

export interface EtcFile {
    path: string,
    state: "modified" | "added" | "removed",
    // the update to the booted image changed it, but the host had modified it before
    notApplied: boolean,
    // the staged image changes it as well, and that will not be applied either
    notAppliedNext: boolean,
    // nothing that anyone has to look at
    expected: boolean,
    image: Entry | null,
    host: Entry | null,
}

export interface EtcState {
    files: EtcFile[],
    // /etc starts from the image with every boot
    transient: boolean,
    // whether it can be told which changes of the image were not applied
    hasPrevious: boolean,
}

export function compareEtc(output: string, transient = false): EtcState {
    const { booted, current, rollback, rollbackCurrent, staged } = parseTrees(output);
    if (!booted?.size || !current)
        throw new Error(_("The /etc of the image was not found"));
    const files: EtcFile[] = [];
    for (const path of new Set([...booted.keys(), ...current.keys()])) {
        const image = booted.get(path);
        const host = current.get(path);
        // of a directory that is only on one side, what is in it tells
        if (same(image, host) || (!image && host?.type == "d") || (!host && image?.type == "d"))
            continue;
        const notApplied = !transient && !!rollback && !!rollbackCurrent &&
            !same(rollback.get(path), image) && !same(rollback.get(path), rollbackCurrent.get(path)) &&
            // whoever has edited it since the update has had a chance to see to it
            same(host, rollbackCurrent.get(path));
        const notAppliedNext = !transient && !!staged && !same(image, staged.get(path)) && !same(host, staged.get(path));
        const missing = notApplied || notAppliedNext;
        files.push({
            path,
            state: !image ? "added" : !host ? "removed" : "modified",
            notApplied,
            notAppliedNext,
            expected: PER_HOST.some(p => p.test(path)) || (!missing && USUAL.some(p => p.test(path))),
            image: image ?? null,
            host: host ?? null,
        });
    }
    const rank = (file: EtcFile) => Number(file.notApplied || file.notAppliedNext);
    files.sort((a, b) => rank(b) - rank(a) || a.path.localeCompare(b.path));
    return { files, transient, hasPrevious: !!rollback && !!rollbackCurrent };
}

const imageEtc = (d: Deployment): Source => d.kind == "ostree" ? ["dir", d.path + "/usr/etc"] : ["image", d.verity];
const hostEtc = (d: Deployment): Source => ["host", (d.kind == "ostree" ? d.path : "/sysroot/state/deploy/" + d.verity) + "/etc"];

/* Where the script finds each tree, and the arguments that it starts with */
export interface EtcSources { prefix: string[], trees: Partial<Record<TreeName, Source>> }

const run = (script: string, { prefix }: EtcSources, args: string[]): Promise<string> =>
    cockpit.spawn(["unshare", "--mount", "--propagation", "private", "sh", "-c", script, "sh", ...prefix, ...args],
                  { err: "message", superuser: "require" });

export const canCompareEtc = (host: HostImage): boolean => !!host.booted?.deployment;

export async function readEtc(host: HostImage): Promise<EtcState & { sources: EtcSources }> {
    const [{ etcMerged, etcTransient }, layers] = await Promise.all([readFileSystems(), readLayers()]);
    const booted = host.booted?.deployment;
    const staged = host.staged?.deployment;
    // where /etc is an overlay on that of the image, no version has a copy of its own
    const rollback = etcMerged ? updatedFrom(host)?.deployment : null;
    const sources: EtcSources = {
        prefix: [layers ? "yes" : "", layers?.local ?? ""],
        trees: {
            ...booted ? { booted: imageEtc(booted), current: ["host", "/etc"] } : {},
            ...rollback ? { rollback: imageEtc(rollback), rollbackCurrent: hostEtc(rollback) } : {},
            ...staged ? { staged: imageEtc(staged) } : {},
        },
    };
    const output = await run(SCAN, sources, Object.entries(sources.trees).flatMap(([name, source]) => [name, ...source]));
    return { ...compareEtc(output, etcTransient), sources };
}

/* "text" is null when not everyone on the host can read the file */
export interface Difference { of: "host" | "update" | "nextUpdate", text: string | null }

export async function readEtcDifferences(sources: EtcSources, file: EtcFile): Promise<Difference[]> {
    const { booted, current, rollback, staged } = sources.trees;
    const difference = async (of: Difference["of"], from: Source, fromLabel: string, to: Source, toLabel: string): Promise<Difference> => {
        try {
            return { of, text: await run(DIFFERENCE, sources, [file.path, ...from, fromLabel, ...to, toLabel]) };
        } catch (ex) {
            if ((ex as cockpit.ProcessError).exit_status == NOT_READABLE)
                return { of, text: null };
            throw ex;
        }
    };
    return Promise.all([
        ...booted && current ? [difference("host", booted, _("booted image"), current, _("this host"))] : [],
        ...file.notApplied && rollback && booted ? [difference("update", rollback, _("rollback image"), booted, _("booted image"))] : [],
        ...file.notAppliedNext && staged && booted ? [difference("nextUpdate", booted, _("booted image"), staged, _("staged image"))] : [],
    ]);
}
