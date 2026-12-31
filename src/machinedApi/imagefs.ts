/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Which directories of an image-based host take changes, and for how long.
 *
 * bootc, OSTree, systemd.volatile= and /etc/fstab can each decide that, partly
 * from the initramfs.  So this goes by what is mounted, not by how it was set.
 */

import cockpit from 'cockpit';

import { type HostImage } from './bootc';
import { unescapeMount } from './extensionfiles';

interface Mount { target: string, type: string, source: string, options: string }

export function parseMounts(mountinfo: string): Mount[] {
    return mountinfo.split("\n").flatMap(line => {
        const [mount, filesystem] = line.split(" - ");
        if (!filesystem)
            return [];
        const target = mount.split(" ")[4];
        const [type, source, options = ""] = filesystem.split(" ");
        return [{ target: unescapeMount(target), type, source: unescapeMount(source), options }];
    });
}

/* What is written there is in memory.  bootc calls the source of such an
 * overlay "transient", the others have a directory below /run for it.
 */
const isVolatile = ({ type, source, options }: Mount): boolean =>
    type == "tmpfs" || type == "ramfs" ||
    (type == "overlay" && (source.startsWith("transient") || /(^|,)upperdir=\/run\//.test(options)));

/* The mounts at a directory, or where it belongs to, from the lowest to the one that is seen */
function mountsAt(mounts: Mount[], directory: string): Mount[] {
    for (let path = directory; path; path = path.replace(/\/[^/]*$/, "")) {
        const found = mounts.filter(m => m.target == path);
        if (found.length > 0)
            return found;
    }
    return mounts.filter(m => m.target == "/");
}

const last = (mounts: Mount[]): Mount | undefined => mounts[mounts.length - 1];

/* An extension is merged as an overlay on top, by the name of what did it */
const isMerged = (mount: Mount) => mount.type == "overlay" && (mount.source == "sysext" || mount.source == "confext");

/* The kernel stacks two overlays at most. With composefs, the image is the first
 * and what bootc calls "transient" is the second, so none for extensions fits on top.
 */
export const takesExtensions = (mountinfo: string, directory: string): boolean => {
    const below = last(mountsAt(parseMounts(mountinfo), directory).filter(m => !isMerged(m)));
    return below?.type != "overlay" || !below.source.startsWith("transient");
};

export interface Directory {
    path: string,
    state: "read-only" | "persistent" | "transient",
    // extensions are merged into it
    extensions: boolean,
}

export interface FileSystems {
    directories: Directory[],
    /* Of /etc below the extensions: whether each version has a directory of
     * its own for it, which an update merges with that of the image
     */
    etcMerged: boolean,
    etcTransient: boolean,
}

const DIRECTORIES = ["/", "/usr", "/etc", "/var"];

/* "writable" has those that can be written to */
export function describeFileSystems(mountinfo: string, writable: string[]): FileSystems {
    const mounts = parseMounts(mountinfo);
    const below = last(mountsAt(mounts, "/etc").filter(m => !isMerged(m)));
    return {
        directories: DIRECTORIES.map(path => {
            const at = mountsAt(mounts, path);
            const top = last(at);
            return {
                path,
                state: !writable.includes(path) ? "read-only" : top && isVolatile(top) ? "transient" : "persistent",
                extensions: at.some(m => m.target == path && isMerged(m)),
            };
        }),
        etcMerged: !!below && below.type != "overlay" && !isVolatile(below),
        etcTransient: !!below && isVolatile(below),
    };
}

/* Of the root file system, "test" also knows when it is only OSTree that has made it immutable */
export const LOOK = `
for d; do [ ! -w "$d" ] || echo "$d"; done
echo
cat /proc/self/mountinfo
`;

/* bootc knows for how long /usr was made writable: with OSTree the overlay for
 * it is in /var/tmp, but it is not put there again with the next boot.
 */
export const withUsrOverlay = (directories: Directory[], overlay: HostImage["usrOverlay"]): Directory[] =>
    directories.map(d => d.path == "/usr" && d.state != "read-only" && overlay?.writable
        ? { ...d, state: overlay.persistent ? "persistent" : "transient" }
        : d);

export async function readFileSystems(): Promise<FileSystems> {
    const output = await cockpit.spawn(["sh", "-c", LOOK, "sh", ...DIRECTORIES], { err: "message", superuser: "require" });
    const end = output.startsWith("\n") ? 0 : output.indexOf("\n\n") + 1;
    return describeFileSystems(output.slice(end + 1), output.slice(0, end).split("\n")
            .filter(Boolean));
}
