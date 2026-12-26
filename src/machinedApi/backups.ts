/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Backups of virtual machines.  All of the work is done by a program on the
 * host, packaging/cockpit-machined-backup, which also runs without this page.
 */

import cockpit from 'cockpit';

import {
    type VmConfig, listVmBridges, parseVmBridge, parseVmConfig, parseVmVlan, validMachineName, vmConfigure, vmConfigureAhead,
} from './engine';
import { parseCards, randomMac } from './vmcards';

const _ = cockpit.gettext;

const SERVICE = "cockpit-machined-backup.service";
/* It is in the second place when it was installed from source */
const RUN = 'PATH=/usr/libexec:/usr/local/libexec:$PATH; exec cockpit-machined-backup "$@"';
const DISKS = "/var/lib/cockpit-machined/disks";

export const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export interface Settings {
    repository: string;
    /* what the backups of this host are filed under */
    host: string;
    /* guests to leave out, as "vm-NAME" */
    exclude: string[];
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

export interface Status {
    restic: boolean;
    config: Settings | null;
    state: { started?: number, ended?: number | null, problem?: Problem | null, guests?: Record<string, Result> };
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
    how: "off" | "running";
    size: number | null;
}

/* What a backup says of its guest.  It can be from another host, so none of this is to be trusted. */
export interface BackupDetails {
    name: string;
    argv: string[];
    files: { file: string, size: number }[];
    leftOut: string[];
    /* the files with its settings */
    config: Record<string, string>;
}

export const guestName = (guest: string) => guest.replace(/^vm-/, "");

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
        CLOCK: cockpit.format(_("Old backups of $0 were not deleted, as some have a date in the future. Check the clock of this host and delete those backups."), name || (detail ?? "")),
        OTHER_UNIT: cockpit.format(_("$0 was started by other software, which has to back it up."), name),
        OTHER_IMAGE: cockpit.format(_("$0 does not start from its own image, so its backup would be of the wrong disk."), name),
        RESTART_NEEDED: cockpit.format(_("Shut $0 down and start it once. After that it can be backed up while it runs."), name),
        LOCAL_SPACE: cockpit.format(_("This host has too little free space to back up $0 while it runs."), name),
        CHANGED: cockpit.format(_("$0 was started, stopped or changed during its backup, twice in a row."), name),
        INCOMPLETE: _("Not everything could be read."),
        FORMAT: _("This backup was made by another version, or is damaged."),
        EXISTS: cockpit.format(_("A virtual machine or disks with the name $0 already exist."), name),
        RESTORE_SPACE: _("This host has too little free space for the disks of this backup."),
    };
    // what restic or QEMU says is in English, as in all programs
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

const program = (...args: string[]) => ["sh", "-c", RUN, "sh", ...args];

export const readStatus = () => run(program("status")) as Promise<Status>;
export const listBackups = async (): Promise<Backup[]> =>
    (await run(program("list")) as (Omit<Backup, "time"> & { time: string })[]).map(backup => ({ ...backup, time: new Date(backup.time) }))
            .sort((a, b) => b.time.getTime() - a.time.getTime());
export const readBackup = (id: string) => run(program("show", id)) as Promise<BackupDetails>;
export const deleteBackup = (id: string) => run(program("forget", id));
export const startBackup = (guests: string[]) => run(program("start", ...guests));
export const stopBackup = () => cockpit.spawn(["systemctl", "stop", SERVICE], { err: "message", superuser: "require" });
export const turnOff = () => run(program("off"));

/* The password stays as it is when it is not given.  Only "create" makes a new place for backups. */
export const saveSettings = (settings: Settings, secrets: { password: string, env: string[], create: boolean }) =>
    run(program("setup"), "", JSON.stringify({ ...settings, ...secrets }));

/* 160 bits, in groups that can be read out */
export const newPassword = (): string =>
    Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => "abcdefghijkmnopqrstuvwxyz2345678"[byte % 32]).join("")
            .replace(/.{8}(?=.)/g, "$&-");

/* What to keep elsewhere: with it the backups can be read without this host */
export const recoverySheet = (settings: Settings, password: string): string => [
    "Backups of the virtual machines of " + settings.host,
    "",
    "Address:  " + settings.repository,
    "Password: " + password,
    "",
    "They were made with restic, https://restic.net. To list them, and to get the disks of one:",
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

/* How to set up a VM like the one in a backup.  Only what this page writes
 * itself is taken over: the rest of the command line could be anything.
 */
export function restoredConfig(name: string, backup: BackupDetails, { bridges, keepMac }: { bridges: string[], keepMac: boolean }) {
    const settings = parseVmConfig(backup.argv);
    const { mac, cards } = parseCards(backup.config["50-cockpit.conf"] ?? null);
    const diskSize = backup.argv.map(arg => /^--grow-image=(\d+)M$/.exec(arg)?.[1]).find(Boolean);
    const missing = new Set<string>();
    const network = (id: number) => {
        const text = backup.config[`50-cockpit-vm-${backup.name}${id == 1 ? "" : "@" + id}.network`] ?? null;
        const bridge = parseVmBridge(text);
        if (bridge && !bridges.includes(bridge)) {
            missing.add(bridge);
            return null;
        }
        return { bridge, vlan: parseVmVlan(text) };
    };
    const first = settings.network == "tap" ? network(1) : null;
    const config: VmConfig = {
        ...(settings.vcpus ? { cpus: settings.vcpus } : {}),
        ...(settings.memoryTotal ? { memory: Math.round(settings.memoryTotal / 1024 ** 2) } : {}),
        ...(diskSize ? { diskSize: +diskSize } : {}),
        secureBoot: settings.secureBoot,
        // without its bridge it has no network, rather than another one
        network: settings.network == "tap" && !first ? "none" : settings.network,
        ...(first ?? {}),
        ...(first && keepMac && mac ? { mac } : {}),
        cards: cards.flatMap(card => {
            const found = network(card.id);
            return found ? [{ ...card, ...found, mac: keepMac ? card.mac : randomMac() }] : [];
        }),
    };
    const disks = backup.files.filter(({ file }) => file.startsWith("disks/"))
            .map(({ file }) => `${DISKS}/${name}/${file.slice("disks/".length)}`);
    return { config, disks, missing: [...missing], leftOut: [...backup.leftOut, ...settings.shares.map(share => share.source)] };
}

export const restoreUnit = (name: string) => `cockpit-machined-restore-${name}`;
export const restoreProgress = (name: string) => `/run/cockpit-machined/backup/restore-${name}.json`;

/* Make a new VM from a backup.  Its settings come first, so that it is
 * complete once its image is there, also when this page is closed meanwhile.
 */
export async function restoreBackup(backup: Backup, details: BackupDetails, name: string, keepMac: boolean): Promise<void> {
    if (!validMachineName(name))
        throw new Error(cockpit.format(_("$0 is not a valid name"), name));
    const { config, disks } = restoredConfig(name, details, { bridges: await listVmBridges(), keepMac });
    const done = await vmConfigureAhead(name, config);
    try {
        for (const path of disks)
            await vmConfigure(name, { addDisk: { path, format: "raw" } });
        await run(["systemd-run", "--quiet", "--wait", "--pipe", "--collect", "--service-type=exec", "--expand-environment=no",
            "--unit=" + restoreUnit(name), "--", ...program("restore", backup.id, name)], name);
    } finally {
        await done(false);
    }
}
