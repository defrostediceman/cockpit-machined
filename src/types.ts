/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Which systemd-machined a machine is registered with.  There is one for the
 * whole system on the system bus, and since systemd 259 also one per user on
 * the session bus.  This is the same split that cockpit-machines has for
 * libvirt's system and session connections.
 */
export type ConnectionName = "system" | "session";

/* machined reports "opening", "running" and "closing" for registered
 * machines.  An image without a registered machine is "shut off".  QEMU says
 * whether a VM is "paused", or was stopped when a write to a disk failed.
 */
export type MachineState = "opening" | "running" | "paused" | "io-error" | "closing" | "shut off";

/* Which systemd tool starts an image */
export type Runner = "nspawn" | "vmspawn";

export interface ImageInfo {
    objectPath: string;
    /* directory, subvolume, raw or block */
    type: string;
    /* Location in the file system; filled in lazily */
    fsPath: string | null;
    readOnly: boolean;
    /* µs since the epoch, 0 when unknown */
    created: number;
    modified: number;
    /* Bytes, null when machined cannot tell */
    usage: number | null;
    capacity: number | null;
}

export interface Consoles {
    vnc: string | null;
    serial: string | null;
}

export interface RunningInfo {
    objectPath: string;
    /* "container" or "vm" */
    class: string;
    /* Who registered it: systemd-nspawn, systemd-vmspawn, libvirt-qemu, ... */
    service: string;
    unit: string;
    leader: number;
    /* The user who registered the machine; null when machined does not say
     * (the property is new in systemd 258)
     */
    uid: number | null;
    rootDirectory: string;
    /* µs since the epoch */
    started: number;
    addresses: string[];
    osRelease: Record<string, string>;
    /* Bytes and percent of one CPU, null when not known (yet) */
    memoryCurrent: number | null;
    cpuUsage: number | null;
    /* What a VM was started with; null for containers, which have no limits */
    vcpus: number | null;
    memoryTotal: number | null;
    /* The unix sockets of its graphical and serial consoles, which only root
     * can open: those that vmConfigure() adds, or those of spawnah
     */
    consoles: Consoles;
    /* Is it a VM with a control socket that this page may talk to, for
     * pausing it and for asking it to power off?
     */
    control: boolean;
}

/* A service of the system that somebody else wrote and that runs a guest */
export interface GuestUnit {
    /* "vm" or "container" */
    class: string;
    /* The name of the machine, when the command line has one */
    name: string | null;
    unit: string;
    argv: string[];
    description: string;
    /* Where to read more: addresses such as man:, https: or file: */
    documentation: string[];
    /* The unit file */
    file: string;
    activeState: string;
    /* Does it start at boot? */
    enabled: boolean;
    /* Is there nothing in the unit that shuts the guest of a VM down?  When it
     * is stopped, systemd-vmspawn asks a guest with systemd that it can reach,
     * and otherwise ends QEMU, which is a power cut.
     */
    abrupt: boolean;
}

export interface Machine {
    connectionName: ConnectionName;
    /* Same as name; machine names are unique per connection */
    id: string;
    name: string;
    state: MachineState;
    running: RunningInfo | null;
    image: ImageInfo | null;
    /* The unit that runs it, when that is not one of these pages.  Such a
     * machine has no image here: what its unit uses is not ours to change.
     */
    guest?: GuestUnit;
    /* The unit that runs it as a VM has failed, and it is not running */
    failed?: boolean;
}

export interface ConnectionInfo {
    /* Is there a systemd-machined on this bus at all? */
    available: boolean;
    /* Why not, if not */
    problem: string | null;
    /* Are the unit templates there that "machinectl start" would use? */
    runners: Record<Runner, boolean>;
    /* The version of systemd, such as 262; null when it does not say */
    systemdVersion: number | null;
}
