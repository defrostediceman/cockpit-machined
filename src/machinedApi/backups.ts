/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Backups of virtual machines and containers.  All of the work is done by a program on the
 * host, packaging/cockpit-machined-backup, which also runs without this page.
 */

import cockpit from 'cockpit';

import {
    type Share, type VmConfig, canShare, findMacs, holdsVmFiles, imageExists, listVmBridges, parseVmBridge, parseVmConfig, parseVmVlan,
    realDirectory, validMachineName, validMountPoint, vmAddShare, vmConfigure, vmConfigureAhead, vmDefaultMac, vmsUpTo,
} from './engine';
import { normalizeMac, parseCards, randomMac, validMac } from './vmcards';
import { parseOrder, validDelay } from './vmorder';
import { parseRestart } from './vmpower';
import { parseUsb } from './vmusb';

const _ = cockpit.gettext;

const SERVICE = "cockpit-machined-backup.service";
/* They are in the second place when they were installed from source */
const RUN = 'PATH=/usr/libexec:/usr/local/libexec:$PATH; exec "$@"';
const DISKS = "/var/lib/cockpit-machined/disks";

export const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export interface Settings {
    repository: string;
    /* what the backups of this host are filed under */
    host: string;
    /* guests to leave out, as "vm-NAME", and directories of containers, as "ct-NAME:PATH" */
    exclude: string[];
    /* missing on a host that was set up before there was a choice, where they are not backed up */
    containers?: boolean;
    schedule: { time: string, days: string[] } | null;
    keep: { last: number, daily: number, weekly: number, monthly: number };
    /* the backups are on the file system of the images */
    sameDisk?: boolean;
}

export interface Problem {
    code: string;
    detail: string;
}

/* The last backup of a guest, and the last good one */
export interface Result {
    tried: number;
    code: string | null;
    detail: string;
    good?: number;
    seconds?: number;
    added?: number;
    /* its disks that are not in the backup, without CD images */
    leftOut?: string[];
}

export interface Container {
    name: string;
    /* who runs it with podman, or nothing for root */
    user: string;
    /* a layer is a part of its image.  The size is null when it took too long to find out. */
    paths: { path: string, kind: "data" | "layer", size?: number | null }[];
}

export interface Status {
    restic: boolean;
    config: Settings | null;
    state: { started?: number, ended?: number | null, problem?: Problem | null, guests?: Record<string, Result>, seen?: Record<string, Container> };
    /* "still" is for how many seconds nothing has moved */
    progress: { still?: number, guest?: string, index?: number, count?: number, percent?: number } | null;
    running: boolean;
    /* a run on schedule did not happen */
    overdue: boolean;
    guests: string[];
}

export interface Backup {
    id: string;
    time: Date;
    host: string;
    guest: string;
    /* "live" has files from different moments */
    how: "off" | "running" | "paused" | "live";
    size: number | null;
}

/* What a backup says of its guest.  It can be from another host, so none of this is to be trusted. */
export interface BackupDetails {
    name: string;
    /* of its host */
    machineId: string;
    /* it started at boot */
    autostart: boolean;
    argv: string[];
    files: { file: string, size: number }[];
    leftOut: string[];
    /* the files with its settings */
    config: Record<string, string>;
}

export interface ContainerDetails {
    /* the target is the same path, another one beside it, or null for a layer or a file with settings that is there */
    paths: { path: string, kind: "data" | "layer" | "settings", target: string | null }[];
    leftOut: string[];
}

export const isVm = (guest: string) => guest.startsWith("vm-");
export const guestName = (guest: string) => guest.replace(/^(vm|ct|podman)-/, "");

export function problemText({ code, detail }: Problem, name: string = ""): string {
    const texts: Record<string, string> = {
        NO_RESTIC: _("restic is not installed on this host."),
        NOT_SET_UP: _("Backups are not set up."),
        RUNNING: _("A backup is running already."),
        SETTINGS: _("The settings are not valid."),
        MISSING: _("There are no backups at this place. Is the disk connected, or the share mounted?"),
        OTHER: _("The backups at this place are not the ones that were set up."),
        PASSWORD: _("The password does not open the backups."),
        LOCKED: _("Another program is using the backups. Try again later."),
        RESTORING: _("Another backup is being restored. Try again when that is done."),
        CLOCK: cockpit.format(_("Old backups of $0 were not deleted, as some have a date in the future. Check the clock of this host and delete those backups."), guestName(detail ?? "")),
        OTHER_UNIT: cockpit.format(_("$0 was started by other software, which has to back it up."), name),
        OTHER_IMAGE: cockpit.format(_("$0 does not start from its own image, so its backup would be of the wrong disk."), name),
        BUSY: cockpit.format(_("A snapshot of $0 was being made. It is backed up again next time."), name),
        RESTART_NEEDED: cockpit.format(_("Shut $0 down and start it once. After that it can be backed up while it runs."), name),
        SANDBOX: cockpit.format(_("Settings of its unit, such as ProtectSystem=, keep $0 from being backed up while it runs. Shut it down to back it up."), name),
        LOCAL_SPACE: cockpit.format(_("This host has too little free space to back up $0 while it runs."), name),
        CHANGED: cockpit.format(_("$0 was started, stopped or changed during its backup, twice in a row."), name),
        INCOMPLETE: _("Not everything could be read."),
        FORMAT: _("This backup was made by another version, or is damaged."),
        EXISTS: cockpit.format(_("A virtual machine or disks with the name $0 already exist."), name),
        AUTOSTART: cockpit.format(_("$0 was restored, but could not be set to start at boot. Turn that on for the virtual machine itself."), name),
        RESTORE_SPACE: _("This host has too little free space for this backup."),
        PAUSED: cockpit.format(_("$0 is still paused. Restart it, or resume it with podman unpause."), guestName(detail ?? "")),
        LINK: cockpit.format(_("$0 or a directory above it is a link on this host."), detail),
        THERE: cockpit.format(_("$0 is there already. Move it away first."), detail),
        USER: cockpit.format(_("The user $0 is missing on this host, or has another ID."), detail),
    };
    // what restic, QEMU or podman says is in English, as in all programs
    return texts[code] ?? detail;
}

/* With what the program says went wrong, which is on its standard output */
function run(command: string[], name = "", input = ""): Promise<unknown> {
    return new Promise((resolve, reject) => {
        cockpit.spawn(command, { err: "message", superuser: "require" })
                .input(input)
                .done(output => resolve(JSON.parse(output)))
                .fail((ex, output) => {
                    let problem: Problem | null = null;
                    try {
                        problem = JSON.parse(output ?? "");
                    } catch {}
                    reject(problem ? new Error(problemText(problem, name)) : ex);
                });
    });
}

const program = (...args: string[]) => ["sh", "-c", RUN, "sh", "cockpit-machined-backup", ...args];

export const readStatus = () => run(program("status")) as Promise<Status>;
export const listBackups = async (): Promise<Backup[]> =>
    (await run(program("list")) as (Omit<Backup, "time"> & { time: string })[]).map(backup => ({ ...backup, time: new Date(backup.time) }))
            .sort((a, b) => b.time.getTime() - a.time.getTime());
export const readBackup = (id: string) => run(program("show", id)) as Promise<BackupDetails>;
export const readContainerBackup = (id: string) => run(program("show", id)) as Promise<ContainerDetails>;
/* All containers, by their names in backups, and what podman says when it does not answer */
export async function findContainers(): Promise<{ containers: Record<string, Container>, problem: string | null }> {
    const { containers, problem } = await run(program("look")) as { containers: Record<string, Container>, problem: Problem | null };
    return { containers, problem: problem && problemText(problem) };
}
export const deleteBackup = (id: string) => run(program("forget", id));
export const startBackup = (guests: string[]) => run(program("start", ...guests));
export const stopBackup = () => cockpit.spawn(["systemctl", "stop", SERVICE], { err: "message", superuser: "require" });
export const turnOff = () => run(program("off"));

/* The password stays as it is when it is not given.  Only "create" makes a new place for backups. */
export const saveSettings = (settings: Settings, secrets: { password: string, env: string[], create: boolean }) =>
    run(program("setup"), "", JSON.stringify({ ...settings, ...secrets }));

/* Where failures are reported to, by packaging/cockpit-machined-notify.  Of the addresses only the servers are known here. */
export interface Notifications {
    server: string;
    token: boolean;
    /* where backups without a failure are reported to */
    good: string | null;
}

const notify = (command: string) => ["sh", "-c", RUN, "sh", "cockpit-machined-notify", command];

export const readNotifications = () => run(notify("status")) as Promise<Notifications | null>;
export const saveNotifications = (settings: { address: string, token: string, good: string }) => run(notify("setup"), "", JSON.stringify(settings));
export const testNotifications = () => run(notify("test"));
export const turnOffNotifications = () => run(notify("off"));

/* 160 bits, in groups that can be read out */
export const newPassword = (): string =>
    Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => "abcdefghijkmnopqrstuvwxyz2345678"[byte % 32]).join("")
            .replace(/.{8}(?=.)/g, "$&-");

/* What to keep elsewhere: with it the backups can be read without this host */
export const recoverySheet = (settings: Settings, password: string): string => [
    "Backups of the virtual machines and containers of " + settings.host,
    "",
    "Address:  " + settings.repository,
    "Password: " + password,
    "",
    "They were made with restic, https://restic.net. To list them, and to get the files of one:",
    "",
    `    restic -r '${settings.repository.replaceAll("'", "'\\''")}' snapshots`,
    `    restic -r '${settings.repository.replaceAll("'", "'\\''")}' restore ID --target DIRECTORY --sparse`,
    "",
].join("\n");

export type Health = "never" | "running" | "problem" | "failed" | "overdue" | "some" | "good";

/* The one thing to say about all of them, worst first */
export function backupHealth({ running, state, overdue, config, guests }: Status): Health {
    if (running)
        return "running";
    if (state.problem)
        return "problem";
    if (Object.values(state.guests ?? {}).some(result => result.code))
        return "failed";
    if (overdue)
        return "overdue";
    if (!state.ended)
        return "never";
    return guests.every(guest => config?.exclude.includes(guest) || state.guests?.[guest]?.good) ? "good" : "some";
}

/* The MAC addresses of the network cards of a VM in a backup, first the one that systemd-vmspawn makes */
function backupMacs({ name, machineId, config }: BackupDetails) {
    // the last one counts for systemd, also when it is in a file of the user
    const set = Object.keys(config).filter(file => file.endsWith(".conf"))
            .sort()
            .flatMap(file => [...config[file].matchAll(/^\s*Environment\s*=.*\bSYSTEMD_VMSPAWN_NETWORK_MAC=([^\s"']+)/gm)].map(match => match[1]))
            .pop();
    return {
        // not always a valid one
        first: set ? normalizeMac(set) : /^[0-9a-f]{32}$/.test(machineId) ? vmDefaultMac(machineId, name) : null,
        cards: parseCards(config["50-cockpit.conf"] ?? null).cards.filter(card => validMac(card.mac)),
    };
}

/* What a VM from a backup can have on this host */
export interface Host {
    machineId: string;
    /* there is an image with the name of the original */
    hasOriginal: boolean;
    bridges: string[];
    /* those of the backup that it can share, each with where it is without links */
    directories: Map<string, string>;
    /* the VMs that the one in the backup starts after, each with all that start before it */
    before: Map<string, Set<string>>;
    /* the addresses of the backup that VMs have here */
    macs: { name: string, mac: string }[];
}

export async function readHost(backup: BackupDetails): Promise<Host> {
    const { first, cards } = backupMacs(backup);
    const directories: Host["directories"] = new Map();
    if (await canShare()) {
        for (const path of parseVmConfig(backup.argv).shares.map(share => share.source).filter(validMountPoint))
            await realDirectory(path).then(real => directories.set(path, real), () => {});
    }
    const before: Host["before"] = new Map();
    for (const vm of parseOrder(backup.config["50-cockpit.conf"] ?? null).after.filter(validMachineName)) {
        if (await imageExists(vm))
            before.set(vm, await vmsUpTo(vm));
    }
    return {
        machineId: (await cockpit.file("/etc/machine-id").read() ?? "").trim(),
        hasOriginal: await imageExists(backup.name),
        bridges: await listVmBridges(),
        directories,
        before,
        macs: await findMacs([...(first && validMac(first) ? [first] : []), ...cards.map(card => card.mac)]),
    };
}

/* What the unit of systemd and the page put on the command line, in the forms that restoredConfig() makes again.
 * The disks of these that are not in the backup have a line of their own.
 */
const KNOWN_OPTIONS = new RegExp("^(-n|--(quiet|keep-unit|register=yes|network-tap|network-user-mode|console=headless|notify-ready=no|" +
    "cpus=\\d+|ram=\\d+[KMGT]?|grow-image=\\d+M|firmware-features=secure-boot,enrolled-keys|" +
    "extra-drive=((raw|qcow2):)?(scsi-cd:)?/.*|load-credential=ssh\\.authorized_keys\\.root:/.*/cockpit-authorized-keys|" +
    "(machine|image|bind|bind-ro)=.*))$");

export interface RestorePlan {
    config: VmConfig;
    /* the paths of its disks after the first */
    disks: string[];
    shares: Omit<Share, "arg">[];
    /* sentences about what it does not get */
    leftOut: string[];
}

/* How to set up a VM like the one in a backup.  Only what the page for VMs
 * writes itself is taken over: the rest of the command line could be anything.
 */
export function restoredConfig(name: string, backup: BackupDetails, host: Host, keepMac: boolean): RestorePlan {
    const settings = parseVmConfig(backup.argv);
    const { first: firstMac, cards } = backupMacs(backup);
    const dropin = backup.config["50-cockpit.conf"] ?? null;
    const { after, delay } = parseOrder(dropin);
    const sshKeys = backup.config["cockpit-authorized-keys"]?.trim();
    const diskSize = backup.argv.map(arg => /^--grow-image=(\d+)M$/.exec(arg)?.[1]).find(Boolean);
    const missing = new Set<string>();
    const network = (id: number) => {
        const text = backup.config[`50-cockpit-vm-${backup.name}${id == 1 ? "" : "@" + id}.network`] ?? null;
        const bridge = parseVmBridge(text);
        if (bridge && !host.bridges.includes(bridge)) {
            missing.add(bridge);
            return null;
        }
        return { bridge, vlan: parseVmVlan(text) };
    };
    const replaced: string[] = [];
    const address = (mac: string) => {
        if (keepMac && validMac(mac) && !host.macs.some(used => used.mac == mac && used.name != name))
            return mac;
        replaced.push(mac);
        return randomMac();
    };
    const first = settings.network == "tap" ? network(1) : null;
    const order = after.filter(vm => host.before.get(vm)?.has(name) === false);
    const shares: RestorePlan["shares"] = [];
    const notShared: string[] = [];
    for (const { source: saved, target, readOnly } of settings.shares) {
        const source = host.directories.get(saved);
        // vmAddShare() refuses the others, and that would end the restore
        if (source && validMountPoint(target) && !(readOnly && holdsVmFiles(source)) &&
            !shares.some(other => other.target == target || (other.source == source && other.readOnly != readOnly)))
            shares.push({ source, target, readOnly });
        else
            notShared.push(saved);
    }
    const config: VmConfig = {
        ...(settings.vcpus ? { cpus: settings.vcpus } : {}),
        ...(settings.memoryTotal ? { memory: Math.round(settings.memoryTotal / 1024 ** 2) } : {}),
        ...(diskSize ? { diskSize: +diskSize } : {}),
        ...(sshKeys ? { sshKeys } : {}),
        secureBoot: settings.secureBoot,
        // without its bridge it has no network, rather than another one
        network: settings.network == "tap" && !first ? "none" : settings.network,
        ...(first ?? {}),
        ...(first && firstMac ? { mac: address(firstMac) } : {}),
        cards: cards.flatMap(card => {
            const found = network(card.id);
            return found ? [{ ...card, ...found, mac: address(card.mac) }] : [];
        }),
        order: { after: order, delay: validDelay(delay) ? delay : 0 },
        restart: parseRestart(dropin),
    };
    const disks = backup.files.filter(({ file }) => file.startsWith("disks/"))
            .map(({ file }) => `${DISKS}/${name}/${file.slice("disks/".length)}`);
    const note = (text: string, items: string[]) => items.length > 0 ? [cockpit.format(text, items.join(", "))] : [];
    const leftOut = [
        ...note(_("Not in this backup: $0"), backup.leftOut),
        ...note(_("Network interfaces on bridges that virtual machines cannot join on this host: $0"), [...missing]),
        ...note(_("MAC addresses, which are replaced with new ones: $0"), replaced),
        ...note(_("Shared directories that this host does not have or cannot share: $0"), notShared),
        ...note(_("USB devices, which you can add again on its page: $0"), parseUsb(backup.config["50-cockpit.conf"] ?? null).map(usb => usb.id)),
        ...note(_("Start after virtual machines that are not on this host: $0"), after.filter(vm => !host.before.has(vm))),
        ...note(_("Start after virtual machines that already start after this one: $0"),
                after.filter(vm => host.before.get(vm)?.has(name))),
        ...note(_("Settings of its unit that Cockpit did not write: $0"),
                Object.keys(backup.config).filter(file => !/^(50-cockpit\.conf|cockpit-authorized-keys|50-cockpit-vm-.*\.network)$/.test(file))),
        ...note(_("Options of systemd-vmspawn that Cockpit does not set: $0"), backup.argv.slice(1).filter(arg => !KNOWN_OPTIONS.test(arg))),
    ];
    return { config, disks, shares, leftOut };
}

export const restoreUnit = (name: string) => `cockpit-machined-restore-${name}`;
export const restoreProgress = (name: string) => `/run/cockpit-machined/backup/restore-${name}.json`;

const runRestore = (id: string, name: string, ...args: string[]) =>
    run(["systemd-run", "--quiet", "--wait", "--pipe", "--collect", "--service-type=exec", "--expand-environment=no",
        "--unit=" + restoreUnit(name), "--", ...program("restore", id, ...args)], name);

export const restoreContainer = (id: string) => runRestore(id, id);

/* Make a new VM from a backup.  Its settings come first, so that it is
 * complete once its image is there, also when this page is closed meanwhile.
 */
export async function restoreBackup(backup: Backup, { config, disks, shares }: RestorePlan, name: string, autostart: boolean): Promise<void> {
    if (!validMachineName(name))
        throw new Error(cockpit.format(_("$0 is not a valid name"), name));
    const done = await vmConfigureAhead(name, config);
    try {
        for (const path of disks)
            await vmConfigure(name, { addDisk: { path, format: "raw" } });
        for (const share of shares)
            await vmAddShare({ name, image: null }, share);
        await runRestore(backup.id, name, name, ...(autostart ? ["autostart"] : []));
    } finally {
        await done(false);
    }
}
