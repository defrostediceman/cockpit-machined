/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The disks of this host and what is on them, as lsblk has it, and the shares that findmnt finds mounted */

import cockpit from 'cockpit';

/* null, or not there at all with an older lsblk: it does not know */
interface Found {
    name: string,
    type: string,
    size: number,
    model?: string | null,
    rota?: boolean,
    rm?: boolean,
    tran?: string | null,
    fstype?: string | null,
    label?: string | null,
    mountpoints?: (string | null)[],
    fssize?: number | null,
    fsused?: number | null,
    children?: Found[],
}

interface Mount { target: string, source: string, fstype: string, size?: number | null, used?: number | null }

export interface Device extends Omit<Found, "children" | "mountpoints"> {
    // the names from the disk down to it, as a RAID is below each of its disks
    id: string,
    depth: number,
    mountpoints: string[],
}

const isMounted = (device: Found): boolean =>
    !!device.mountpoints?.some(Boolean) || !!device.children?.some(isMounted);

/* Every image that is attached somewhere is a loop device, also those of extensions and of guests */
const isInUse = (device: Found): boolean => device.type != "loop" || isMounted(device);

/* One can be mounted over another at the same place */
const places = (paths: (string | null)[]): string[] => [...new Set(paths.filter(path => path !== null))].sort();

/* From the top down, as lsblk prints them */
const flatten = (found: Found[], above: string[] = []): Device[] =>
    found.filter(isInUse).flatMap(({ children = [], mountpoints = [], ...device }) => {
        const path = [...above, device.name];
        return [
            { ...device, id: path.join(" "), depth: above.length, mountpoints: places(mountpoints) },
            ...flatten(children, path),
        ];
    });

/* The disks first, and last what comes and goes */
const rank = ({ type }: Found): number => type == "disk" ? 0 : type == "loop" || type == "rom" ? 2 : 1;

export const parseDevices = (json: string): Device[] =>
    flatten((JSON.parse(json).blockdevices as Found[]).sort((a, b) => rank(a) - rank(b)));

/* Most USB sticks say that they rotate, and so do virtio disks, which have no model */
export const deviceKind = ({ type, model, rota, rm, tran }: Device): string =>
    type != "disk"
        ? type
        : rm || tran == "usb"
            ? "removable"
            : !model || rota === undefined ? "disk" : rota ? "hdd" : "ssd";

/* Whether each disk passes its own SMART test, by name.  One that sleeps is not woken up for this, and a virtual
 * one has no such test: both are left out, as all are without administrative access.  Null without smartctl. */
export async function readHealth(disks: string[]): Promise<Map<string, boolean> | null> {
    const each = 'command -v smartctl >/dev/null || { echo missing; exit; }; for disk; do timeout 10 smartctl --nocheck=standby,0 --health --json=c "/dev/$disk"; echo; done';
    const answers = await cockpit.spawn(["sh", "-c", each, "sh", ...disks], { superuser: "try", err: "ignore" });
    if (answers == "missing\n")
        return null;
    return new Map(answers.split("\n").filter(Boolean)
            .map(line => JSON.parse(line))
            .filter(answer => answer.smart_status)
            .map(({ device, smart_status }) => [device.name.replace("/dev/", ""), smart_status.passed]));
}

/* A share can be mounted in several places */
export function parseShares(json: string): Device[] {
    const shares = new Map<string, Device>();
    for (const { target, source, fstype, size, used } of (JSON.parse(json).filesystems as Mount[])) {
        const share = shares.get(source) ??
            { id: source, depth: 0, name: source, type: "share", size: size ?? 0, fstype, mountpoints: [], fssize: size ?? null, fsused: used ?? null };
        shares.set(source, { ...share, mountpoints: places([...share.mountpoints, target]) });
    }
    return [...shares.values()];
}

const SHARES = "nfs,nfs4,cifs,smb3,ceph,9p,virtiofs,fuse.sshfs";

/* Who asks for the size waits for the server.  With FUSE and virtiofs not even a signal ends that, so this can take for ever. */
export async function readShares(): Promise<Device[]> {
    const find = (columns: string, limit: string[] = []) =>
        cockpit.spawn([...limit, "findmnt", "--json", "--bytes", "--list", "--nofsroot", "--types", SHARES, "--output", columns],
                      { superuser: "try", err: "message" });
    // findmnt fails when there are none
    const names = await find("TARGET,SOURCE,FSTYPE").catch(() => null);
    if (!names)
        return [];
    return parseShares(await find("TARGET,SOURCE,FSTYPE,SIZE,USED", ["timeout", "5"]).catch(() => names));
}

/* lsblk refuses a column that it does not know, so it is asked for all that it does */
export const readDevices = async (): Promise<Device[]> =>
    parseDevices(await cockpit.spawn(["lsblk", "--json", "--bytes", "--output-all"], { superuser: "try", err: "message" }));
