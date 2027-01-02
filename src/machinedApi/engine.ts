/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/*
 * The systemd-machined engine.
 *
 * This is the only place that knows how machines are listed, started and
 * stopped; it takes the place of src/libvirtApi in cockpit-machines.  The
 * rest of the UI only sees the types from ../types.
 *
 * API reference: org.freedesktop.machine1(5), org.freedesktop.systemd1(5)
 */

import cockpit from 'cockpit';
import ipaddr from 'ipaddr.js';

import type { ConnectionInfo, ConnectionName, Consoles, GuestUnit, ImageInfo, Machine, MachineState, Runner, RunningInfo } from '../types';
import { addressToVerify, errorMessage, errorName, isVm, logDebug } from '../helpers';
import { call, get, getAll, known, machined, num, str, systemd } from './client';
import { isFedoraImage } from './fedoraimage';
import { forceStopUnit, guestRank, guestUnitOf, guestUsesImage, isMachineScope, listGuestUnits, restartUnit, stopUnit } from './guestunits';
import { type VmCard, type VmVlan, cardArgs, macSetting, parseCards, randomMac, validMac, validVlan } from './vmcards';
import { NO_ORDER, type StartOrder, afterSettings, delaySettings, parseOrder, validDelay, vmsOfUnits } from './vmorder';
import { GONE, NO_REACTION, STILL_ACTIVE, cancelVmPower, runVmPower, RESTART, RESTART_LIMIT, parseRestart } from './vmpower';
import { ownsImage, vmSnapshotsForget } from './vmstorage';
import { type HostUsbDevice, type UsbDevice, parseHostUsb, parseUsb, usbArgs, usbOverlap } from './vmusb';

const _ = cockpit.gettext;

const MANAGER_PATH = "/org/freedesktop/machine1";
const MANAGER = "org.freedesktop.machine1.Manager";
const MACHINE = "org.freedesktop.machine1.Machine";
const IMAGE = "org.freedesktop.machine1.Image";

const SYSTEMD_PATH = "/org/freedesktop/systemd1";
const SYSTEMD_MANAGER = "org.freedesktop.systemd1.Manager";

/* The program of this package, which is in the second place when it was installed from source */
const HELPERS = "PATH=/usr/libexec:/usr/local/libexec:$PATH";
export const helper = (...args: string[]) => ["sh", "-c", `${HELPERS}; exec "$@"`, "sh", "cockpit-machined-helper", ...args];

/* Copying a large image can take a while */
const CLONE_TIMEOUT = 30 * 60 * 1000;

/* No usage polling beyond this many running machines, to keep traffic down */
const MAX_POLLED_MACHINES = 20;

const SIGINT = 2;
/* glibc reserves the first two real-time signals, so SIGRTMIN is 34 */
const SIGRTMIN = 34;

/* The only kind of extra drive that this knows about */
const CDROM_OPTION = "--extra-drive=raw:scsi-cd:";
const EXTRA_DRIVE_OPTION = "--extra-drive=";
const NETWORK_TAP_OPTIONS = ["--network-tap", "-n"];

/* A second, third, ... disk of a VM */
export interface ExtraDisk {
    /* the option of systemd-vmspawn, as it is */
    arg: string;
    path: string;
    format: "raw" | "qcow2";
}

/* A directory of the host in the guest */
export interface Share {
    /* the option of systemd-vmspawn, as it is */
    arg: string;
    source: string;
    target: string;
    readOnly: boolean;
}

/* Firmware that has Secure Boot on from the start, with the keys of Microsoft.
 * systemd-vmspawn otherwise takes one without keys, which starts everything.
 */
const SECURE_BOOT_OPTION = "--firmware-features=secure-boot,enrolled-keys";
const hasKeys = (arg: string): boolean => /^--firmware-features=(.*,)?enrolled-keys(,|$)/.test(arg);

const SHARE_OPTIONS = ["--bind=", "--bind-ro="];

/* SOURCE[:TARGET], where a backslash takes the meaning from what follows in the source */
function parseShare(arg: string): Share {
    const [, source, target] = /^((?:\\[^]|[^\\:])*)(?::([^]*))?$/.exec(arg.slice(arg.indexOf("=") + 1)) ?? ["", "", ""];
    const path = source.replace(/\\([^])/g, "$1");
    return { arg, source: path, target: target ?? path, readOnly: arg.startsWith("--bind-ro=") };
}

export const shareArg = ({ source, target, readOnly }: Omit<Share, "arg">): string =>
    `--bind${readOnly ? "-ro" : ""}=${source.replace(/[\\:]/g, "\\$&")}:${target}`;

/* How a VM gets to the network: with a tap interface on the host that
 * systemd-networkd is supposed to take care of, through QEMU itself without
 * anything on the host, or not at all.
 */
export type VmNetwork = "tap" | "user" | "none";

export interface VmCards {
    /* of the first card, which is there unless "network" is "none": its
     * bridge and its MAC address, null for the one that systemd-vmspawn gives it
     */
    bridge: string | null;
    vlan?: VmVlan | undefined;
    mac: string | null;
    /* the others, by their number */
    cards: VmCard[];
}

/* The bridges of the host, from the kernel */
export const validBridgeName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/.test(name);

export async function listBridges(): Promise<string[]> {
    const output = await cockpit.spawn(["ip", "-j", "link", "show", "type", "bridge"], { err: "message" });
    return (JSON.parse(output) as { ifname: string }[]).map(l => l.ifname).filter(validBridgeName);
}

/* Those that a VM can get into: systemd-networkd puts an interface into a
 * bridge only when a .netdev file made it, and else just notes in its journal
 * that it did not.
 */
export async function listVmBridges(): Promise<string[]> {
    const output = await cockpit.spawn(["networkctl", "list", "--json=short"], { err: "message" });
    return ((JSON.parse(output).Interfaces ?? []) as { Name: string, Kind?: string, NetDevFile?: string }[])
            .filter(l => l.Kind == "bridge" && l.NetDevFile && validBridgeName(l.Name))
            .map(l => l.Name);
}

/* Those that keep VLANs apart */
export async function listVlanBridges(): Promise<string[]> {
    const output = await cockpit.spawn(["ip", "-j", "-d", "link", "show", "type", "bridge"], { err: "message" });
    return (JSON.parse(output) as { ifname: string, linkinfo?: { info_data?: { vlan_filtering?: number } } }[])
            .filter(l => l.linkinfo?.info_data?.vlan_filtering)
            .map(l => l.ifname);
}

/* A VM in a bridge of the host: systemd-networkd puts its tap interface into
 * the bridge, by a file of its own.  The name sorts before the file of
 * systemd for the tap interfaces of VMs, 80-vm-vt.network, and before files
 * that leave them alone, such as "50-vm-vt-unmanaged.network".
 */
const vmNetworkFiles = (name: string) => `/etc/systemd/network/50-cockpit-vm-${name}`;
// no machine has an "@" in its name
const vmNetworkFile = (name: string, id = 1) => vmNetworkFiles(name) + (id == 1 ? "" : "@" + id) + ".network";

export function vmNetworkFileContent(name: string, bridge: string, id = 1, vlan?: VmVlan): string {
    if (!validBridgeName(bridge))
        throw new Error(cockpit.format(_("$0 is not a valid bridge name."), JSON.stringify(bridge)));
    if (vlan !== undefined && vlan != "all" && !validVlan(vlan))
        throw new Error(cockpit.format(_("$0 is not a valid VLAN."), vlan));
    // what has no tag is VLAN 1 on a bridge
    const untagged = vlan == "all" ? 1 : vlan;
    return [
        `# The network of the virtual machine ${name}, written by cockpit-machined`,
        "[Match]",
        `Name=${vmTapName(name, id)}`,
        "",
        "[Link]",
        "RequiredForOnline=no",
        "",
        "[Network]",
        `Bridge=${bridge}`,
        "",
        ...(vlan === undefined
            ? []
            : [
                "[BridgeVLAN]",
                `PVID=${untagged}`,
                `EgressUntagged=${untagged}`,
                ...(vlan == "all" ? ["VLAN=1-4094"] : []),
                "",
            ]),
    ].join("\n");
}

export function parseVmVlan(text: string | null): VmVlan | undefined {
    if (/^VLAN=1-4094$/m.test(text ?? ""))
        return "all";
    const vlan = Number(/^PVID=(\d+)$/m.exec(text ?? "")?.[1]);
    return validVlan(vlan) ? vlan : undefined;
}

/* The bridge in such a file, null when there is none */
export function parseVmBridge(text: string | null): string | null {
    const bridge = /^Bridge=(\S+)\s*$/m.exec(text ?? "")?.[1];
    return bridge && validBridgeName(bridge) ? bridge : null;
}

const RUNNERS: Runner[] = ["nspawn", "vmspawn"];

/* What this page writes for a VM needs systemd 261: "--console=headless" and
 * CDs are new in that version, and so is the control socket.
 */
export const VM_SYSTEMD_VERSION = 261;

/* "262.2-1.fc45" and "257~rc1" are 262 and 257 */
export function parseSystemdVersion(version: unknown): number | null {
    const match = typeof version == "string" ? /^v?(\d+)/.exec(version) : null;
    return match ? Number(match[1]) : null;
}

/* Can VMs be made and changed with this version of systemd?  A version that
 * is not known is not held against the host.
 */
export const canConfigureVms = (version: number | null | undefined): boolean =>
    !version || version >= VM_SYSTEMD_VERSION;

/* Why not, in one sentence */
export const vmVersionProblem = (version: number | null | undefined): string =>
    cockpit.format(_("Creating and changing VMs needs systemd $0 or later; the host has systemd $1"),
                   VM_SYSTEMD_VERSION, version);

/* The version of the system, as initConnection() found it */
let systemVersion: number | null = null;
let systemArchitecture: unknown = null;

function runnerUnit(runner: Runner, name: string): string {
    // Same as "machinectl start": machine names are valid host names, which
    // are valid unit instance names as they are
    return `systemd-${runner}@${name}.service`;
}

/*
 * Connections
 */

/* Find out what a connection can do.  This never fails; a bus without
 * systemd-machined is reported as not available.  That is the normal case
 * for the session bus before systemd 259.
 */
export async function initConnection(connectionName: ConnectionName): Promise<ConnectionInfo> {
    const info: ConnectionInfo = {
        available: false,
        problem: null,
        runners: { nspawn: false, vmspawn: false },
        systemdVersion: null,
    };

    try {
        await call(machined(connectionName), MANAGER_PATH, MANAGER, "ListMachines");
        info.available = true;
    } catch (ex) {
        logDebug("no machined on", connectionName, ex);
        info.problem = errorMessage(ex);
        return info;
    }

    // Read once: it only changes with an update of systemd, and the page is
    // loaded again long before the next one
    try {
        const version = await get(systemd(connectionName), SYSTEMD_PATH, SYSTEMD_MANAGER, "Version");
        info.systemdVersion = parseSystemdVersion(version.v);
        if (connectionName == "system")
            systemArchitecture = (await get(systemd(connectionName), SYSTEMD_PATH, SYSTEMD_MANAGER, "Architecture")).v;
    } catch (ex) {
        logDebug("no version of systemd on", connectionName, ex);
    }
    if (connectionName == "system")
        systemVersion = info.systemdVersion;

    // "machinectl start" starts these templates.  They are not there on
    // every systemd version and for every service manager, so check instead
    // of assuming.
    await Promise.all(RUNNERS.map(async runner => {
        try {
            await call(systemd(connectionName), SYSTEMD_PATH, SYSTEMD_MANAGER, "GetUnitFileState", "s",
                       [`systemd-${runner}@.service`]);
            info.runners[runner] = true;
        } catch (ex) {
            logDebug("no unit template for", runner, "on", connectionName, ex);
        }
    }));

    return info;
}

/* Call back whenever a machine appears or goes away.  machined has no
 * signals for images, so those need polling.
 */
export function watch(connectionName: ConnectionName, callback: () => void): () => void {
    const subscriptions = ["MachineNew", "MachineRemoved"].map(member =>
        machined(connectionName).subscribe({ path: MANAGER_PATH, interface: MANAGER, member }, callback));
    return () => subscriptions.forEach(s => s.remove());
}

/*
 * Listing
 */

function formatAddress(family: number, base64: string): string | null {
    const bytes = Array.from(window.atob(base64), c => c.charCodeAt(0));
    // AF_INET and AF_INET6
    if ((family == 2 && bytes.length == 4) || (family == 10 && bytes.length == 16))
        return ipaddr.fromByteArray(bytes).toString();
    return null;
}

async function getAddresses(connectionName: ConnectionName, name: string): Promise<string[]> {
    try {
        const [addresses] = await call<[[number, string][]]>(
            machined(connectionName), MANAGER_PATH, MANAGER, "GetMachineAddresses", "s", [name]);
        return addresses.map(([family, bytes]) => formatAddress(family, bytes)).filter(a => a !== null);
    } catch (ex) {
        // Expected for machines that machined cannot look into, such as most VMs
        logDebug("no addresses for", name, ex);
        return [];
    }
}

/* The OS inside a machine does not change while it runs, and asking for it
 * makes machined enter the machine, so remember the answer.
 */
const osReleaseCache = new Map<string, Record<string, string>>();

async function getOSRelease(connectionName: ConnectionName, name: string, cacheKey: string): Promise<Record<string, string>> {
    const cached = osReleaseCache.get(cacheKey);
    if (cached)
        return cached;

    let osRelease: Record<string, string> = {};
    try {
        [osRelease] = await call<[Record<string, string>]>(
            machined(connectionName), MANAGER_PATH, MANAGER, "GetMachineOSRelease", "s", [name]);
    } catch (ex) {
        logDebug("no os-release for", name, ex);
    }
    osReleaseCache.set(cacheKey, osRelease);
    return osRelease;
}

/* Resource usage comes from the systemd unit that the machine lives in */

type Usage = Pick<RunningInfo, "memoryCurrent" | "cpuUsage">;
/* "consoles": has the VNC and serial consoles that vmConfigure() adds */
type Config = Pick<RunningInfo, "vcpus" | "memoryTotal"> & { consoles: boolean };

/* The size of a VM, from the command line of systemd-vmspawn.
 *
 * ponytail: only knows --cpus= and --ram= with "=", and vmspawn's defaults of 1
 * CPU and 2 GiB; ask vmspawn when it can tell (systemd 263 has that).
 */
export function parseVmConfig(argv: string[]): Config & { cdrom: string | null, disks: ExtraDisk[], shares: Share[], network: VmNetwork, secureBoot: boolean } {
    const option = (name: string) => argv.find(a => a.startsWith(name + "="))?.slice(name.length + 1);
    const ram = /^(\d+)([KMGT]?)/.exec(option("--ram") ?? "2G");
    return {
        vcpus: parseInt(option("--cpus") ?? "1") || 1,
        memoryTotal: ram ? Number(ram[1]) * 1024 ** " KMGT".indexOf(ram[2] || " ") : null,
        consoles: argv.includes("--console=headless"),
        cdrom: argv.find(a => a.startsWith(CDROM_OPTION))?.slice(CDROM_OPTION.length) ?? null,
        disks: argv.filter(a => a.startsWith(EXTRA_DRIVE_OPTION) && !a.startsWith(CDROM_OPTION)).map(arg => {
            // [FORMAT:][DISKTYPE:]PATH, with an absolute path
            const value = arg.slice(EXTRA_DRIVE_OPTION.length);
            const start = Math.max(value.indexOf("/"), 0);
            const qcow2 = value.slice(0, start).split(":")
                    .includes("qcow2");
            return { arg, path: value.slice(start), format: qcow2 ? "qcow2" : "raw" };
        }),
        shares: argv.filter(a => SHARE_OPTIONS.some(option => a.startsWith(option))).map(parseShare),
        network: argv.includes("--network-user-mode") ? "user" : NETWORK_TAP_OPTIONS.some(o => argv.includes(o)) ? "tap" : "none",
        secureBoot: argv.some(hasKeys),
    };
}

async function getUnitProperty(connectionName: ConnectionName, unit: string, name: string, type: "Unit" | "Service" = "Service"): Promise<unknown> {
    const client = systemd(connectionName);
    // unlike GetUnit, this works for stopped units
    const [unitPath] = await call<[string]>(client, SYSTEMD_PATH, SYSTEMD_MANAGER, "LoadUnit", "s", [unit]);
    return (await get(client, unitPath, "org.freedesktop.systemd1." + type, name)).v;
}

/* The command line that the unit will use the next time it starts */
async function getUnitArgv(connectionName: ConnectionName, unit: string): Promise<string[]> {
    const exec = await getUnitProperty(connectionName, unit, "ExecStart") as [string, string[]][];
    return exec[0]?.[1] ?? [];
}

/* What a VM has configured, which a running one might not have yet */
export async function getVmSettings(machine: Pick<Machine, "connectionName" | "name" | "guest">): Promise<ReturnType<typeof parseVmConfig> & VmCards & { order: StartOrder, restart: boolean, usb: UsbDevice[] }> {
    const settings = parseVmConfig(machine.guest?.argv ?? await getUnitArgv(machine.connectionName, runnerUnit("vmspawn", machine.name)));
    if (machine.connectionName != "system" || machine.guest || !validMachineName(machine.name))
        return { ...settings, bridge: null, mac: null, cards: [], order: NO_ORDER, restart: false, usb: [] };

    // with a strict umask only root can read them, and taking that for "none" would lose them at the next change
    const read = (path: string) => cockpit.file(path, { superuser: "try" }).read()
            .catch((ex: unknown) => { logDebug("could not read", path, ex); return null });
    const network = async (id: number) => {
        const text = await read(vmNetworkFile(machine.name, id));
        return { bridge: parseVmBridge(text), vlan: parseVmVlan(text) };
    };
    const dropin = await read(vmConfigDir(machine.name) + CONFIG_FILE);
    const { mac, cards } = parseCards(dropin);
    const tap = settings.network == "tap";
    return {
        ...settings,
        ...(tap ? await network(1) : { bridge: null }),
        mac: tap ? mac : null,
        cards: await Promise.all(cards.map(async card => ({ ...card, ...await network(card.id) }))),
        order: parseOrder(dropin),
        restart: parseRestart(dropin),
        usb: parseUsb(dropin),
    };
}

/* What a process was started with; its environment is only for root */
async function readProc(pid: unknown, file: "cmdline" | "environ"): Promise<string[]> {
    // Cockpit replaces NUL bytes in text
    const content = await cockpit.file(`/proc/${pid}/${file}`, { binary: true, ...(file == "environ" ? { superuser: "try" } : {}) }).read();
    if (!content)
        throw new Error(`no ${file} for process ${pid}`);
    return new TextDecoder().decode(content)
            .split("\0");
}

/* Does a running VM still wait for a restart to get what is saved for it?
 * What it was started with is compared with what its unit has now, for the
 * settings of this page.  Null is for when that is not certain.
 */
export async function vmRestartPending({ connectionName, name, guest, running }: Pick<Machine, "connectionName" | "name" | "guest" | "running">): Promise<boolean | null> {
    const unit = runnerUnit("vmspawn", name);
    if (connectionName != "system" || guest || running?.unit != unit)
        return null;

    const settings = (argv: string[], environment: string[]) => {
        const value = (variable: string) => environment.find(v => v.startsWith(variable + "="))?.slice(variable.length + 1) ?? null;
        const qemu = value("SYSTEMD_VMSPAWN_QEMU_EXTRA");
        // a change can move what stays the same to another place
        return JSON.stringify([argv.slice(1).filter(Boolean)
                .sort(), value("SYSTEMD_VMSPAWN_NETWORK_MAC"), parseCards(qemu).cards, usbArgs(parseUsb(qemu)).sort()]);
    };
    try {
        const argv = await getUnitArgv(connectionName, unit);
        const environment = await getUnitProperty(connectionName, unit, "Environment") as string[];
        // not for a unit that this page has not written, nor for variables, which systemd replaces at the start
        if (!environment.some(v => v.startsWith("SYSTEMD_VMSPAWN_QEMU_EXTRA=")) || argv.some(arg => arg.includes("$")))
            return null;
        const pid = await getUnitProperty(connectionName, unit, "MainPID");
        return settings(argv, environment) != settings(await readProc(pid, "cmdline"), await readProc(pid, "environ"));
    } catch (ex) {
        logDebug("could not compare the settings of", name, ex);
        return null;
    }
}

/* What a running VM was started with */
async function getVmConfig(connectionName: ConnectionName, unit: string): Promise<Config> {
    try {
        return parseVmConfig(await readProc(await getUnitProperty(connectionName, unit, "MainPID"), "cmdline"));
    } catch (ex) {
        logDebug("no VM config for", unit, ex);
        return { vcpus: null, memoryTotal: null, consoles: false };
    }
}

const NO_CONSOLES: Consoles = { vnc: null, serial: null };

/* spawnah (github.com/defrostediceman/spawnah) runs VMs with systemd-vmspawn
 * in units of its own, and serves their consoles from its runtime directory:
 * "console" is the console of the VM as a byte stream, with some scrollback,
 * and "vnc" a VNC server when the VM has a display.  That comes up a moment
 * after the machine registers, so a VM is asked again for a while after it
 * started.  The units that "spawnah export" writes run without spawnah: they
 * have the VNC server in a runtime directory of their own, and no console.
 */
const SPAWNAH_SETTLE_US = 60 * 1e6;
const spawnahConsoles = new Map<string, Consoles>();

export async function getSpawnahConsoles(name: string, key: string, started: number): Promise<Consoles> {
    const cached = spawnahConsoles.get(key);
    if (cached)
        return cached;
    if (!validMachineName(name))
        return NO_CONSOLES;

    const dir = `/run/spawnah/${name}`;
    const exported = `/run/vmspawn-${name}/vnc`;
    let found: string[];
    try {
        const out = await cockpit.spawn(["sh", "-c", 'for f; do [ -S "$f" ] && echo "$f"; done; true', "-",
            `${dir}/vnc`, exported, `${dir}/console`], { superuser: "require", err: "ignore" });
        found = out.split("\n");
    } catch (ex) {
        // expected without administrative access
        logDebug("no spawnah consoles for", name, ex);
        return NO_CONSOLES;
    }
    const consoles = {
        vnc: [`${dir}/vnc`, exported].find(path => found.includes(path)) ?? null,
        serial: found.includes(`${dir}/console`) ? `${dir}/console` : null,
    };
    if (consoles.vnc || Date.now() * 1000 - started > SPAWNAH_SETTLE_US)
        spawnahConsoles.set(key, consoles);
    return consoles;
}

const cpuSamples = new Map<string, { nsec: number, at: number }>();

async function getUsage(connectionName: ConnectionName, unit: string, sampleKey: string): Promise<Usage> {
    const usage: Usage = { memoryCurrent: null, cpuUsage: null };
    const iface = "org.freedesktop.systemd1." + (unit.endsWith(".scope") ? "Scope" : "Service");

    try {
        const client = systemd(connectionName);
        const [unitPath] = await call<[string]>(client, SYSTEMD_PATH, SYSTEMD_MANAGER, "GetUnit", "s", [unit]);
        const [memory, cpu] = await Promise.all([
            get(client, unitPath, iface, "MemoryCurrent"),
            get(client, unitPath, iface, "CPUUsageNSec"),
        ]);

        usage.memoryCurrent = known(memory.v);

        const nsec = known(cpu.v);
        if (nsec !== null) {
            const at = performance.now();
            const previous = cpuSamples.get(sampleKey);
            if (previous && at > previous.at && nsec >= previous.nsec)
                usage.cpuUsage = (nsec - previous.nsec) / ((at - previous.at) * 1e6) * 100;
            cpuSamples.set(sampleKey, { nsec, at });
        }
    } catch (ex) {
        logDebug("no usage for", unit, ex);
    }

    return usage;
}

async function getRunning(
    connectionName: ConnectionName,
    name: string,
    objectPath: string,
    pollUsage: boolean,
    userId: number,
    guests: GuestUnit[]
): Promise<{ state: MachineState, running: RunningInfo, guest?: GuestUnit } | null> {
    let props;
    try {
        props = await getAll(machined(connectionName), objectPath, MACHINE);
    } catch (ex) {
        // it went away between listing and looking
        logDebug("machine vanished", name, ex);
        return null;
    }

    const state = str(props, "State");
    const unit = str(props, "Unit");
    const leader = num(props, "Leader");
    const uid = props.UID?.v;
    const started = num(props, "Timestamp");
    // identifies this run of the machine; names and PIDs get used again
    const key = `${connectionName}:${objectPath}:${leader}:${started}`;

    // The system instance can also know about machines of unprivileged users,
    // and then has the service manager of that user as the unit.  The numbers
    // of that would be for more than the machine.  (A "Subgroup" alone says
    // nothing: systemd-nspawn has its "payload" in one of its own unit.)
    const ownUnit = unit && !/^user@\d+\.service$/.test(unit);

    const isVmspawn = str(props, "Service") == "systemd-vmspawn";
    // "Service" is whatever the one who registered the machine said
    const ours = unit === runnerUnit("vmspawn", name);
    const guest = connectionName == "system" && unit && !ours && unit !== runnerUnit("nspawn", name)
        ? await guestUnitOf(guests, name, unit, uid)
        : undefined;
    const control = isVmspawn && ownsControlSocket(connectionName, name, unit, uid, userId, guest?.unit);
    // the consoles of VMs that this page did not set up
    const foreign = connectionName == "system" && isVmspawn && state == "running" && !!unit && !ours;

    const [addresses, osRelease, usage, config, stopped, spawnah] = await Promise.all([
        getAddresses(connectionName, name),
        // a machine that is still starting has nothing useful to say yet
        state == "running" ? getOSRelease(connectionName, name, key) : Promise.resolve({}),
        pollUsage && ownUnit
            ? getUsage(connectionName, unit, key)
            : Promise.resolve<Usage>({ memoryCurrent: null, cpuUsage: null }),
        isVmspawn && unit
            ? getVmConfig(connectionName, unit)
            : Promise.resolve<Config>({ vcpus: null, memoryTotal: null, consoles: false }),
        control && pollUsage && state == "running" ? getStopped({ connectionName, name, ...(guest && { guest }) }) : Promise.resolve(null),
        foreign ? getSpawnahConsoles(name, key, started) : Promise.resolve(NO_CONSOLES),
    ]);

    return {
        ...(guest && { guest }),
        state: state == "opening" || state == "closing" ? state : stopped ?? "running",
        running: {
            objectPath,
            class: str(props, "Class"),
            service: str(props, "Service"),
            unit,
            leader,
            uid: typeof uid == "number" ? uid : null,
            rootDirectory: str(props, "RootDirectory"),
            started,
            addresses,
            osRelease,
            ...usage,
            vcpus: config.vcpus,
            memoryTotal: config.memoryTotal,
            consoles: config.consoles && ours ? { vnc: vmSocket(name, "vnc"), serial: vmSocket(name, "serial") } : spawnah,
            control,
        },
    };
}

interface ImageFile { path: string, capacity: number | null }
const imageCache = new Map<string, { stamp: string, file: ImageFile }>();

/* Where an image is and how large it can get.  This is remembered for as
 * long as the image has not changed: the stamp is what the listing says
 * about when it was made and modified.  The object path alone is the same
 * for a new image with the name of a deleted one, and for a disk image that
 * has grown.
 */
async function getImageFile(connectionName: ConnectionName, objectPath: string, stamp: string): Promise<ImageFile | null> {
    const key = connectionName + ":" + objectPath;
    const cached = imageCache.get(key);
    if (cached && cached.stamp == stamp)
        return cached.file;

    try {
        const props = await getAll(machined(connectionName), objectPath, IMAGE);
        const file = { path: str(props, "Path"), capacity: known(props.Limit?.v) };
        if (file.path) {
            imageCache.set(key, { stamp, file });
            return file;
        }
    } catch (ex) {
        logDebug("no path for image", objectPath, ex);
    }
    imageCache.delete(key);
    return null;
}

// name, class, service, object path
type ListedMachine = [string, string, string, string];
// name, type, read-only, creation time, modification time, disk usage, object path
type ListedImage = [string, string, boolean, number, number, number, string];
// name, description, load state, active state, sub state, followed unit, object path, job id, job type, job path
type ListedUnit = [string, string, string, string, string, string, string, number, string, string];

/* The units of VMs that have failed: one that did not start, or that ended
 * badly, also when systemd is about to start it again.  Without them such a
 * VM looks like one that was shut down.
 */
async function getFailedVmUnits(connectionName: ConnectionName): Promise<Set<string>> {
    try {
        const [units] = await call<[ListedUnit[]]>(systemd(connectionName), SYSTEMD_PATH, SYSTEMD_MANAGER,
                                                   "ListUnitsByPatterns", "asas",
                                                   [["failed", "auto-restart"], [runnerUnit("vmspawn", "*")]]);
        return new Set(units.map(([name]) => name));
    } catch (ex) {
        logDebug("no failed units on", connectionName, ex);
        return new Set();
    }
}

/* Everything machined knows on one connection: the registered machines,
 * the images, and both combined where they have the same name.
 */
export async function listMachines(connectionName: ConnectionName): Promise<Machine[]> {
    const client = machined(connectionName);

    const [[listedMachines], listedImages, failedUnits, user, guests] = await Promise.all([
        call<[ListedMachine[]]>(client, MANAGER_PATH, MANAGER, "ListMachines"),
        call<[ListedImage[]]>(client, MANAGER_PATH, MANAGER, "ListImages")
                .then(([images]) => images)
                .catch(ex => {
                    console.warn("Failed to list machine images:", errorMessage(ex));
                    return [] as ListedImage[];
                }),
        getFailedVmUnits(connectionName),
        cockpit.user(),
        connectionName == "system" ? listGuestUnits() : Promise.resolve([]),
    ]);

    // Names with a leading dot are special, like ".host" for the host itself
    const visibleMachines = listedMachines.filter(([name]) => !name.startsWith("."));
    // machined takes the TPM state directory that systemd-vmspawn keeps next
    // to a disk image, such as "foo.raw.tpmstate" for "foo.raw", for an image
    // as well.  Hide it, unless the disk is gone and it is a leftover.
    const disks = new Set(listedImages.map(([name]) => name));
    const isTpmState = (name: string, type: string) => type != "raw" && name.endsWith(".tpmstate") &&
        disks.has(name.replace(/(\.[^.]+)?\.tpmstate$/, ""));
    const visibleImages = listedImages.filter(([name, type]) => !name.startsWith(".") && !isTpmState(name, type));
    const pollUsage = visibleMachines.length <= MAX_POLLED_MACHINES;

    const machines = new Map<string, Machine>();

    await Promise.all(visibleImages.map(async ([name, type, readOnly, created, modified, usage, objectPath]) => {
        const file = await getImageFile(connectionName, objectPath, created + ":" + modified);
        const image: ImageInfo = {
            objectPath,
            type,
            fsPath: file?.path ?? null,
            capacity: file?.capacity ?? null,
            readOnly,
            created,
            modified,
            usage: known(usage),
        };
        machines.set(name, {
            connectionName,
            id: name,
            name,
            state: "shut off",
            running: null,
            image,
            ...(failedUnits.has(runnerUnit("vmspawn", name)) ? { failed: true } : {}),
        });
    }));

    await Promise.all(visibleMachines.map(async ([name, , , objectPath]) => {
        const result = await getRunning(connectionName, name, objectPath, pollUsage, user.id, guests);
        if (!result)
            return;
        const machine = machines.get(name) ??
            { connectionName, id: name, name, state: "shut off", running: null, image: null };
        // what has failed is the run before this one
        // what the unit of somebody else runs is not our image of that name
        machines.set(name, { ...machine, ...result, ...(result.guest && { image: null }), failed: false });
    }));

    for (const guest of [...guests].sort((a, b) => guestRank(b) - guestRank(a))) {
        const { name } = guest;
        if (!name || !validMachineName(name) || [...machines.values()].some(m => m.guest?.unit == guest.unit))
            continue;
        // The name can be that of a machine that something else runs, or of
        // an image, which is only for this unit when the unit is in use
        // or runs that very image.
        const known = machines.get(name);
        if (known && (known.running || known.guest ||
            !(guest.enabled || guest.activeState != "inactive" || guestUsesImage(guest, known.image?.fsPath ?? null))))
            continue;
        machines.set(name, {
            connectionName,
            id: name,
            name,
            // it can run without being known to machined
            state: ({ active: "running", activating: "opening", deactivating: "closing" } as Record<string, MachineState>)[guest.activeState] ?? "shut off",
            running: null,
            image: null,
            failed: guest.activeState == "failed",
            guest,
        });
    }

    return [...machines.values()];
}

/*
 * Actions
 */

const spawnOptions = (connectionName: ConnectionName): cockpit.SpawnOptions & { binary?: false } => ({
    err: "message",
    ...(connectionName == "system" ? { superuser: "try" } : {}),
});

/* What to say about a start that failed: systemctl only knows that the job
 * failed and points to the journal, so this is its first line and the last
 * that the unit wrote there.  What systemd itself says about the unit is
 * left out when there is more.
 */
export function startFailure(message: string, journal: string, unit: string): string {
    const lines = journal.split("\n").map(line => line.trim())
            .filter(line => line);
    const own = lines.filter(line => !line.startsWith(unit + ": ") && !/^(Starting|Started|Stopped|Failed to start) /.test(line));
    return [message.split("\n")[0], ...(own.length > 0 ? own : lines).slice(-3)].join("\n");
}

/* Start an image with systemd-nspawn or systemd-vmspawn, as "machinectl
 * start" does.  Unlike a StartUnit call, systemctl waits for the start job
 * and fails when that fails.
 */
export async function machineStart(machine: Machine, runner: Runner): Promise<void> {
    const system = machine.connectionName == "system";
    const unit = machine.guest?.unit ?? runnerUnit(runner, machine.name);
    const systemctl = ["systemctl", ...(system ? [] : ["--user"])];
    // one that failed too often in a short time starts all the same
    await cockpit.spawn([...systemctl, "reset-failed", unit],
                        { ...spawnOptions(machine.connectionName), err: "ignore" }).catch(() => null);
    try {
        await cockpit.spawn([...systemctl, "start", "--job-mode=fail", unit], spawnOptions(machine.connectionName));
    } catch (ex) {
        throw await explainStart(machine.connectionName, unit, ex);
    }
}

/* An error of "systemctl start", with what the unit said */
async function explainStart(connectionName: ConnectionName, unit: string, ex: unknown): Promise<unknown> {
    const message = errorMessage(ex);
    // only when the unit ran at all: otherwise the journal has an earlier run
    if (!message.startsWith("Job for "))
        return ex;
    // "-I" is the last run of the unit, since systemd 257; nothing is added without it
    const journal = await cockpit.spawn(["journalctl", ...(connectionName == "system" ? ["--unit=" + unit] : ["--user", "--user-unit=" + unit]),
        "-I", "--lines=10", "--output=cat", "--no-pager"],
                                        { ...spawnOptions(connectionName), err: "ignore" }).catch(() => "");
    return new Error(startFailure(message, journal, unit));
}

/* May the control socket of a VM be used?  Only that of a machine that the
 * system's own unit runs, or of a machine of the logged in user in the
 * instance of that user.  Everybody with a session on the host can register
 * a machine with the system instance, as a VM of systemd-vmspawn and with
 * any path as its control socket.
 */
export function ownsControlSocket(connectionName: ConnectionName, name: string, unit: unknown, uid: unknown, userId: number, guestUnit?: string): boolean {
    return connectionName == "system"
        ? uid === 0 && (unit === (guestUnit ?? runnerUnit("vmspawn", name)) ||
            // without "--keep-unit"; guestUnitOf() has found the unit by the name of the machine
            (guestUnit !== undefined && typeof unit == "string" && isMachineScope(unit)))
        : uid === userId;
}

/* The control socket of a VM as an address for varlinkctl, from what
 * machined lists for the machine.  machined took the unit from the control
 * group of the machine, and the user from who registered it.
 *
 * varlinkctl runs a plain path that is a program; with "unix:" it can only
 * connect to it.
 */
export function vmControlAddress(
    connectionName: ConnectionName,
    name: string,
    listed: { unit?: unknown, UID?: unknown, controlAddress?: unknown },
    userId: number,
    guestUnit?: string
): string {
    const address = listed.controlAddress;
    if (!address)
        throw new Error(_("The VM has no control socket. This needs systemd 261 or later."));
    if (!ownsControlSocket(connectionName, name, listed.unit, listed.UID, userId, guestUnit))
        throw new Error(_("The VM was not started by the system or the current user. Its control socket is not used."));
    if (typeof address != "string" || !address.startsWith("/") || hasControlCharacters(address))
        throw new Error(_("The address of the control socket of the VM cannot be used."));
    return "unix:" + address;
}

/* The control socket of a VM.  systemd-vmspawn has one for each of its VMs,
 * since systemd 261.  This fails on older versions, which have no control
 * address, and gives null when a "leader" is given and that VM is gone.
 */
async function findVmControl(
    { connectionName, name, guest }: Pick<Machine, "connectionName" | "name" | "guest">, leader?: number
): Promise<string | null> {
    const userId = (await cockpit.user()).id;
    const runtimeDir = connectionName == "system" ? "/run" : `/run/user/${userId}`;

    let listed;
    try {
        listed = JSON.parse(await varlink(connectionName,
                                          "unix:" + runtimeDir + "/systemd/machine/io.systemd.Machine", "io.systemd.Machine.List", { name }));
    } catch (ex) {
        if (leader !== undefined && errorMessage(ex).includes("io.systemd.Machine.NoSuchMachine"))
            return null;
        throw ex;
    }
    // only that very VM, and not one that was started again since
    if (leader !== undefined && leaderPid(listed.leader) != leader)
        return null;
    return vmControlAddress(connectionName, name, listed, userId, guest?.unit);
}

const varlink = (connectionName: ConnectionName, address: string, method: string, args: object): Promise<string> =>
    cockpit.spawn(["varlinkctl", "--json=short", "call", address, method, JSON.stringify(args)], spawnOptions(connectionName));

async function vmControl(machine: Pick<Machine, "connectionName" | "name" | "guest">, method: string): Promise<{ status?: string } | null> {
    const address = await findVmControl(machine);
    return address && JSON.parse(await varlink(machine.connectionName, address, "io.systemd.MachineInstance." + method, {}));
}

/* machined gives the leader as a number, or in newer versions as an
 * object with the number in it
 */
const leaderPid = (leader: unknown): number | null =>
    typeof leader == "number"
        ? leader
        : (typeof leader == "object" && leader && typeof (leader as { pid?: unknown }).pid == "number"
            ? (leader as { pid: number }).pid
            : null);

/* Has QEMU stopped the guest?  systemd-vmspawn passes on the status as QEMU
 * gives it.  By itself, QEMU does that when a write finds no space left.
 */
async function getStopped(machine: Pick<Machine, "connectionName" | "name" | "guest">): Promise<"paused" | "io-error" | null> {
    try {
        const status = (await vmControl(machine, "Describe"))?.status;
        return status == "paused" || status == "io-error" ? status : null;
    } catch (ex) {
        // Expected without administrative access, and for older systemd
        logDebug("no status for", machine.name, ex);
        return null;
    }
}

/* Can the machine be asked to power off or reboot?  Not libvirt's VMs: the
 * signals for a container would just kill those.  And of the VMs of
 * systemd-vmspawn only those with a control socket that is ours to use.
 */
export function canShutDown(machine: Machine): boolean {
    return machine.running?.class == "container" || !!machine.running?.control || !!machine.guest;
}

/* Does the unit of somebody else shut its guest down when it is stopped?  If
 * that can pull the plug of a VM, the VM is asked to power off, as others are.
 */
export const unitShutsDown = (machine: Machine): boolean =>
    !!machine.guest && !(machine.guest.abrupt && machine.running?.control);

function kill(machine: Machine, signal: number): Promise<[]> {
    return call(machined(machine.connectionName), MANAGER_PATH, MANAGER, "KillMachine", "ssi",
                [machine.name, "leader", signal]);
}

/* Ask the machine to power off.  For a container, this only means something
 * to an init system that follows the container interface, such as systemd.
 */
export async function machinePowerOff(machine: Machine): Promise<void> {
    if (machine.guest && unitShutsDown(machine))
        await stopUnit(machine.guest.unit);
    else if (machine.running?.class == "vm")
        await vmPower(machine, "off");
    else
        await kill(machine, SIGRTMIN + 4);
}

/* Press the power button of a VM, and wait until it is off, and is started
 * again or kept off
 */
async function vmPower(machine: Machine, then: "off" | "reboot"): Promise<void> {
    const { connectionName, name, guest, running } = machine;
    const own = runnerUnit("vmspawn", name);
    const unit = guest?.unit ?? (running?.unit == own ? own : "");
    const leader = running?.leader;
    const gone = () => {
        // then it is off already
        if (then == "reboot")
            throw new Error(_("The VM was powered off or rebooted in the meantime. Nothing was changed."));
    };

    const control = leader ? await findVmControl(machine, leader) : null;
    if (!leader || !control)
        return gone();
    try {
        await runVmPower(then, connectionName, name, leader, control, unit);
    } catch (ex) {
        switch ((ex as { exit_status?: number }).exit_status) {
        case GONE:
            return gone();
        case NO_REACTION:
            throw new Error(_("The VM did not respond. It may still be starting. Try again later, or force it to power off."));
        case STILL_ACTIVE:
            throw new Error(cockpit.format(_("The VM powered off but was not started again, because $0 is still active."), unit));
        default:
            throw await explainStart(connectionName, unit, ex);
        }
    }
}

/* Can the machine be rebooted?  For a VM that takes a unit to start it again */
export const canReboot = (machine: Machine): boolean =>
    canShutDown(machine) && (machine.running?.class != "vm" || !!machine.guest || machine.running.unit == runnerUnit("vmspawn", machine.name));

/* Shut the machine down and start it again.  The control socket of a VM has
 * a method Reboot, but that resets the VM: its guest loses what it has not
 * written yet, as with a power cut.  Restarting the unit can be one as well.
 */
export async function machineReboot(machine: Machine): Promise<void> {
    if (machine.guest && unitShutsDown(machine)) {
        await restartUnit(machine.guest.unit);
    } else if (machine.running?.class != "vm") {
        await kill(machine, SIGINT);
    } else {
        await vmPower(machine, "reboot");
    }
}

export async function vmPause(machine: Machine): Promise<void> {
    await vmControl(machine, "Pause");
}

export async function vmResume(machine: Machine): Promise<void> {
    await vmControl(machine, "Resume");
}

/* Take the machine down right away, without asking what runs in it.
 *
 * Terminating a machine stops its unit.  systemd-vmspawn then first asks the
 * guest to power off, and a guest that takes the request and hangs holds the
 * stop up until the unit runs out of time.  So for a VM in a unit of its own
 * QEMU is killed, which is the leader of the machine; systemd-vmspawn cleans
 * up after it and exits.  Machined cannot do that: SELinux does not let it.
 */
export async function machineTerminate(machine: Machine): Promise<void> {
    // a reboot that still waits for the guest would start it again
    if (isVm(machine))
        await cancelVmPower(machine.connectionName, machine.name);

    if (machine.guest) {
        // Behind another program, systemd-vmspawn does not get to clean up
        // when QEMU is killed, and the next start fails
        await forceStopUnit(machine.guest.unit, machine.name,
                            machine.running?.control ? () => vmControl(machine, "Terminate") : undefined);
        return;
    }

    const terminate = () =>
        call(machined(machine.connectionName), MANAGER_PATH, MANAGER, "TerminateMachine", "s", [machine.name]);
    const unit = machine.running?.unit;

    if (unit != runnerUnit("vmspawn", machine.name)) {
        await terminate();
        return;
    }

    try {
        await cockpit.spawn(["kill", "-KILL", String(machine.running!.leader)], spawnOptions(machine.connectionName));
    } catch (ex) {
        logDebug("could not kill the leader of", machine.name, ex);
        await terminate();
    }

    const systemctl = ["systemctl", ...(machine.connectionName == "system" ? [] : ["--user"])];
    // Wait for it to be gone.  Now and then systemd-vmspawn hangs after QEMU was killed, with nothing left to clean up
    await cockpit.spawn(["sh", "-c", 'timeout 10 "$@" stop "$0" || { "$@" kill -s KILL "$0"; "$@" stop "$0"; }', unit, ...systemctl],
                        spawnOptions(machine.connectionName));
    // vmspawn counts this as a failure, which would show up on the Services page
    try {
        await cockpit.spawn([...systemctl, "reset-failed", unit], spawnOptions(machine.connectionName));
    } catch (ex) {
        // Expected when it did not fail
        logDebug("nothing to reset for", unit, ex);
    }
}

/* Containers and the images that they are made from belong to the page
 * for containers, which keeps settings, a unit and layers for them that
 * this page knows nothing of.  So nothing here changes or deletes them.
 */
function refuseContainer(machine: Machine): void {
    if (!isVm(machine))
        throw new Error(cockpit.format(_("$0 is not a VM. Manage containers and their images on the Containers page."), machine.name));
}

/* Copy the image of a machine.  The copy of a VM of the system gets the
 * vCPUs, the memory and the network of the original; its other disks, its CD
 * and its start at boot are not copied.
 */
export async function imageClone(machine: Machine, newName: string): Promise<void> {
    refuseContainer(machine);
    if (machine.connectionName == "system") {
        checkName(newName);
        // machined does not replace the EFI variables that an image of this name has left
        await cockpit.spawn(["sh", "-ec", '[ -e "$1" ] || [ -L "$1" ] || rm -f -- "$1.efinvramstate"', "sh", `/var/lib/machines/${newName}.raw`],
                            { err: "message", superuser: "require" });
    }
    await call(machined(machine.connectionName), MANAGER_PATH, MANAGER, "CloneImage", "ssb",
               [machine.name, newName, false], CLONE_TIMEOUT);
    // an older systemd runs the copy as it runs the original, without a configuration of this page
    if (machine.connectionName == "system" && canConfigureVms(systemVersion)) {
        try {
            const { vcpus, memoryTotal, network, bridge, vlan, cards, secureBoot } = await getVmSettings(machine);
            await vmConfigure(newName, {
                ...(vcpus ? { cpus: vcpus } : {}),
                ...(memoryTotal ? { memory: Math.round(memoryTotal / 1024 ** 2) } : {}),
                // a VM without a network must not get a copy with one
                network,
                bridge,
                vlan,
                secureBoot,
                // in the same networks, but with MAC addresses of its own
                cards: cards.map(card => ({ ...card, mac: randomMac() })),
            }, true, true);
        } catch (ex) {
            // no copy is better than one with other settings than its original
            await vmDiscard(newName).catch(ex2 => logDebug("could not remove the copy", newName, ex2));
            throw ex;
        }
    }
}

/* Delete the image of a VM, and of a VM of the system also what this page
 * keeps for it.  The disks in its directory are only deleted when they are
 * named here, and nothing else uses them; those that stay are returned.  The
 * directory stays when something is left in it.
 */
/* ponytail: the SELinux policy of Fedora 45 keeps the helper that machined
 * starts to remove an image (sd-imgrm) out of a directory below /run, and
 * RemoveImage fails with "access denied" for every image.  The image file of
 * a VM of the system that does not run is then removed here, with its EFI
 * variables, as machined would.
 */
const REMOVE_VM_IMAGE = `
cd "$2"
case "$1" in */*|.*|"") exit 1;; esac
[ -f "$1.raw" ] && [ ! -L "$1.raw" ] || exit 1
rm -f -- "$1.raw" "$1.raw.efinvramstate"
`;

async function removeImage(name: string, connectionName: ConnectionName = "system", raw = true): Promise<void> {
    try {
        await call(machined(connectionName), MANAGER_PATH, MANAGER, "RemoveImage", "s", [name]);
    } catch (ex) {
        if (connectionName != "system" || !raw || !errorName(ex).endsWith("AccessDenied"))
            throw ex;
        const running = await cockpit.spawn(["machinectl", "show", "--", name], { err: "ignore", superuser: "try" })
                .then(() => true, () => false);
        if (running)
            throw ex;
        logDebug("machined could not remove", name, ex);
        await cockpit.spawn(["sh", "-ec", REMOVE_VM_IMAGE, "sh", name, "/var/lib/machines"], spawnOptions("system"))
                .catch(() => { throw ex });
    }
}

export async function imageRemove(machine: Machine, disks: string[] = []): Promise<string[]> {
    refuseContainer(machine);
    const system = machine.connectionName == "system";
    if (disks.some(path => !system || !isVmDiskFile(machine.name, path)))
        throw new Error(_("Only disks in the directory of the VM can be deleted with it."));

    await removeImage(machine.name, machine.connectionName,
                      machine.image?.type == "raw" && machine.image.fsPath == `/var/lib/machines/${machine.name}.raw`);
    // Leave nothing behind that a new VM with the same name would pick up
    if (system) {
        await setAutostart(machine, "vmspawn", false).catch(ex => logDebug("nothing to disable", ex));
        await vmForget(machine.name);
        if (ownsImage(machine))
            await vmSnapshotsForget(machine.name);
        const kept = await removeVmDiskFiles(machine.name, disks);
        // machined removes the EFI variables, but not the TPM state
        if (machine.image?.type == "raw" && machine.image.fsPath?.startsWith("/var/lib/machines/"))
            await cockpit.spawn(["rm", "-rf", machine.image.fsPath + ".tpmstate"], spawnOptions("system"));
        return kept;
    }
    return [];
}

/* Take back the image of a new VM that could not be configured */
export async function vmDiscard(name: string): Promise<void> {
    await removeImage(name);
    await vmForget(name);
}

/*
 * New virtual machines, only for the system
 */

export type ImageVerification = "signature" | "checksum" | "no";

/* Put a disk image into /var/lib/machines, unpacked and converted from qcow2.
 *
 * ponytail: local files skip systemd-importd and run its helper directly, as
 * the SELinux policy of Fedora 45 does not let importd execute that; use
 * "importctl import-raw" when it does.
 *
 * importd does not take a checksum either, only its helper does.
 */
export function vmImageInstall(
    name: string,
    source: { url: string, verify: ImageVerification } | { url: string, sha256: string } | { path: string },
    onProgress: (line: string) => void
): { done: Promise<void>, cancel: () => Promise<void> } {
    let output = "";
    // The helper says who it is first, to be stopped by that: closing the
    // channel does not stop it, and it would go on to finish the image.
    const proc = cockpit.spawn("verify" in source
        ? ["importctl", "--class=machine", "--no-ask-password", "--keep-download=no", "--verify=" + source.verify,
            "pull-raw", "--", addressToVerify(source.url, source.verify), name]
        : ["sh", "-c", 'echo "pid $$"; exec "$0" "$@"', ..."url" in source
            ? ["/usr/lib/systemd/systemd-pull", "--class=machine", "--keep-download=no", "--verify=" + source.sha256,
                "raw", "--", addressToVerify(source.url, source.sha256), name]
            : ["/usr/lib/systemd/systemd-import", "--class=machine", "raw", "--", source.path, name]],
                               { err: "out", superuser: "require" });
    let pid: string | null = null;
    let saidPid = () => {};
    const pidSaid = new Promise<void>(resolve => { saidPid = resolve });
    const lines = () => output.split(/[\r\n]+/).filter(l => l.trim() && l != "Exiting.");
    proc.stream(data => {
        output += data;
        const said = /^pid (\d+)\n/.exec(output);
        if (said) {
            pid = said[1];
            output = output.slice(said[0].length);
            saidPid();
        }
        onProgress(lines().pop() ?? "");
    });

    // cockpit.spawn's own promise swallows what its handlers throw
    const finish = async () => {
        try {
            await proc;
        } catch (ex) {
            throw new Error(lines().slice(-3)
                    .join("\n") || errorMessage(ex));
        }
    };
    const done = finish();

    return {
        done,
        // Resolves once nothing works on the image anymore.  importd carries
        // on without its client, so it has to be told.
        cancel: async () => {
            if ("verify" in source) {
                const json = await cockpit.spawn(["importctl", "list-transfers", "--json=short"],
                                                 { err: "message", superuser: "require" });
                const transfers: { id: number, local: string }[] = JSON.parse(json.trim() || "[]");
                await Promise.all(transfers.filter(t => t.local == name).map(t =>
                    cockpit.spawn(["importctl", "cancel-transfer", String(t.id)], { err: "message", superuser: "require" })));
            } else {
                // a cancel can come before the helper has said who it is
                await Promise.race([pidSaid, done.catch(() => null)]);
                if (pid)
                    await cockpit.spawn(["kill", "-TERM", pid], { err: "ignore", superuser: "require" }).catch(() => null);
            }
            await done.catch(() => null);
        },
    };
}

async function checkIso(iso: string): Promise<void> {
    checkPath(iso);
    await cockpit.spawn(["test", "-f", iso], { err: "message", superuser: "require" })
            .catch(() => { throw new Error(cockpit.format(_("$0 is not a file."), iso)) });
}

/* Put an ISO image into the CD drive of a VM, from its next start on */
export async function vmInsertCd(name: string, iso: string): Promise<void> {
    await checkIso(iso);
    await vmConfigure(name, { cdrom: iso });
}

/* Make an empty disk, to install an operating system on from an ISO image.
 * The size is in MiB.
 */
export async function vmCreateDisk(name: string, size: number, iso: string): Promise<void> {
    const options: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
    checkName(name);
    await checkIso(iso);
    // "set -C" makes this fail instead of overwriting an existing disk.  One that is too large leaves no file behind.
    await cockpit.spawn(["sh", "-ec", 'mkdir -p -m 700 "$(dirname "$1")"; set -C; : > "$1"; truncate -s "$2" "$1" || { rm "$1"; exit 1; }', "sh",
        `/var/lib/machines/${name}.raw`, size + "M"], options);
}

const CONFIG_FILE = "/50-cockpit.conf";
const KEYS_FILE = "/cockpit-authorized-keys";
const vmConfigDir = (name: string) => `/etc/systemd/system/${runnerUnit("vmspawn", name)}.d`;

export interface VmConfig {
    cpus?: number;
    /* MiB */
    memory?: number;
    /* MiB */
    diskSize?: number;
    /* as in authorized_keys */
    sshKeys?: string;
    /* path of an ISO image, null to eject it */
    cdrom?: string | null;
    /* a disk image or block device to add */
    addDisk?: { path: string, format: ExtraDisk["format"] };
    addShare?: Omit<Share, "arg">;
    /* the option of a disk or a shared directory to remove */
    removeArg?: string;
    /* start only what is signed for the keys of Microsoft; the VM must not run when this is given */
    secureBoot?: boolean;
    network?: VmNetwork;
    /* the bridge of the host for a tap interface; none when not given */
    bridge?: string | null;
    vlan?: VmVlan | undefined;
    /* the MAC address for a tap interface; null for that of systemd-vmspawn */
    mac?: string | null;
    /* all network cards after the first */
    cards?: VmCard[];
    order?: StartOrder;
    /* start again after a crash */
    restart?: boolean;
    /* all of them */
    usb?: UsbDevice[];
}

/* Where QEMU listens; only root can get there */
const vmSocket = (name: string, what: "vnc" | "serial" | "qmp") => `/run/cockpit-vm-${name}/${what}`;

// eslint-disable-next-line no-control-regex
const hasControlCharacters = (text: string) => /[\x00-\x1f\x7f]/.test(text);

/* A unit file is read line by line, and no quoting carries a value over to
 * the next line: what follows a line break in the name of a file would be
 * read as settings of the unit.
 */
function checkPath(path: string): void {
    if (hasControlCharacters(path))
        throw new Error(cockpit.format(_("$0 cannot be used, because its name contains a control character."),
                                       JSON.stringify(path)));
}

/* The name of a VM becomes part of paths and of settings of its unit */
function checkName(name: string): void {
    if (!validMachineName(name))
        throw new Error(cockpit.format(_("$0 cannot be configured here. A name can only have letters, digits, dashes, underscores and single dots."),
                                       JSON.stringify(name)));
}

/* A word of a setting in a unit file, as systemd reads it: inside double
 * quotes a backslash escapes, and "%" starts a specifier everywhere.  In a
 * command line "$" starts a variable as well.
 */
function quoteWord(word: string, variables: boolean): string {
    checkPath(word);
    if (/^[\w@+=:,./-]+$/.test(word))
        return word;
    const escaped = word.replace(/[\\"]/g, "\\$&").replace(/%/g, "%%");
    return '"' + (variables ? escaped.replace(/\$/g, "$$$$") : escaped) + '"';
}

/* An argument of the command line in ExecStart= */
export const quoteArg = (arg: string) => quoteWord(arg, true);

/* The command line of a VM after a change: the one that its unit has now,
 * without what the change sets or takes away, and with what it sets.
 */
export function vmCommandLine(current: string[], config: VmConfig, keysFile: string): string[] {
    const options: Record<string, string | null> = {
        "--console=": "headless",
        // Otherwise systemd kills what does not report that it has booted
        // within two minutes, such as installers and other operating systems
        "--notify-ready=": "no",
    };
    if (config.cpus)
        options["--cpus="] = String(config.cpus);
    if (config.memory)
        options["--ram="] = config.memory + "M";
    if (config.diskSize)
        options["--grow-image="] = config.diskSize + "M";
    if (config.cdrom !== undefined)
        options[CDROM_OPTION] = config.cdrom;
    if (config.sshKeys)
        options["--load-credential=ssh.authorized_keys.root:"] = keysFile;

    const argv = current.filter(arg => !Object.keys(options).some(option => arg.startsWith(option)) &&
                                       arg !== config.removeArg &&
                                       !(config.secureBoot !== undefined && hasKeys(arg)) &&
                                       !(config.network && [...NETWORK_TAP_OPTIONS, "--network-user-mode"].includes(arg)))
            .concat(Object.entries(options).flatMap(([option, value]) => value === null ? [] : option + value));
    // always with the format: without it systemd-vmspawn takes every image for a raw one
    if (config.addDisk)
        argv.push(EXTRA_DRIVE_OPTION + config.addDisk.format + ":" + config.addDisk.path);
    if (config.addShare)
        argv.push(shareArg(config.addShare));
    if (config.secureBoot)
        argv.push(SECURE_BOOT_OPTION);
    if (config.network == "tap")
        argv.push("--network-tap");
    else if (config.network == "user")
        argv.push("--network-user-mode");
    return argv;
}

/* Where a VM writes to itself, apart from its disks */
const VM_DIRECTORIES = ["/dev", "/proc", "/run", "/sys", "/var/lib/cockpit-machined", "/var/lib/machines", "/var/lib/systemd", "/var/tmp"];

export const holdsVmFiles = (directory: string, image?: string | null): boolean =>
    [...VM_DIRECTORIES, ...(image ? [image] : [])].some(path => (path + "/").startsWith(directory.replace(/\/*$/, "/")));

/* The drop-in for the unit of a VM that makes it run this command line, with these network cards, in this order at boot */
export function vmDropin(
    name: string, argv: string[],
    { mac, cards }: ReturnType<typeof parseCards> = { mac: null, cards: [] },
    order: StartOrder = NO_ORDER,
    restart = false,
    usb: UsbDevice[] = []
): string {
    const arm = systemArchitecture == "arm64";
    const qemu = [
        `-vnc unix:${vmSocket(name, "vnc")}`,
        // QEMU has no VGA there
        arm ? "-device virtio-gpu-pci" : "-device virtio-vga",
        // a tablet, for a mouse pointer that is where the one of the browser is
        // with its usual four ports, a third device of the host would be behind an old, slow hub
        `-device qemu-xhci,id=cockpit-usb${usb.length > 0 ? ",p2=15,p3=15" : ""} -device usb-tablet,bus=cockpit-usb.0`,
        `-chardev socket,id=cockpit-serial,path=${vmSocket(name, "serial")},server=on,wait=off`,
        "-device virtio-serial-pci,id=cockpit-vs -device virtconsole,bus=cockpit-vs.0,chardev=cockpit-serial",
        // for backups, which let QEMU show them the disks as they were at one moment, as files of FUSE
        `-qmp unix:${vmSocket(name, "qmp")},server=on,wait=off`,
        ...cardArgs(cards, id => vmTapName(name, id)),
        ...usbArgs(usb),
        // no keyboard comes with the machine there.  The option is also in the drop-in for all VMs,
        // whose variable this one replaces.
        ...(arm ? ["-device usb-kbd,bus=cockpit-usb.0", "-global pcie-root-port.power_controller_present=off"] : []),
    ];

    // The unit lets its processes open only a few devices, and
    // systemd-vmspawn opens the disks of the VM itself
    const { cdrom, disks, shares } = parseVmConfig(argv);
    const devices = [...(cdrom ? [cdrom] : []), ...disks.map(disk => disk.path)]
            .filter((path, index, paths) => path.startsWith("/dev/") && paths.indexOf(path) == index);

    // --bind-ro= only asks the guest to mount it read-only, and root there can do otherwise
    const absolute = shares.filter(share => share.source.startsWith("/"));
    const readOnly = absolute.filter(share => share.readOnly && !holdsVmFiles(share.source)).map(share => share.source);
    const writeable = readOnly.length > 0
        ? [...absolute.filter(share => !share.readOnly).map(share => share.source), ...disks.map(disk => disk.path)]
        : [];

    const unit = [
        // systemd-vmspawn fails without a directory that it is to share
        ...absolute.map(share => `RequiresMountsFor=${quoteWord(share.source, false)}`),
        ...afterSettings(order),
        ...(restart ? [RESTART_LIMIT] : []),
    ];

    return [
        "# Written by Cockpit",
        ...(unit.length > 0 ? ["[Unit]", ...unit] : []),
        "[Service]",
        `RuntimeDirectory=cockpit-vm-${name}`,
        "RuntimeDirectoryMode=0700",
        `Environment="SYSTEMD_VMSPAWN_QEMU_EXTRA=${qemu.join(" ")}"`,
        ...(mac ? [macSetting(mac)] : []),
        "DeviceAllow=/dev/fuse rw",
        // all of them: a device gets another node each time that it is plugged in
        ...(usb.length > 0 ? ["DeviceAllow=char-usb_device rw"] : []),
        ...devices.map(path => `DeviceAllow=${quoteWord(path, false)} rw`),
        ...readOnly.map(path => `ReadOnlyPaths=${quoteWord(path, false)}`),
        ...writeable.map(path => `ReadWritePaths=${quoteWord(path, false)}`),
        // what the host mounts there later would be writeable
        ...(readOnly.length > 0 ? ["MountFlags=private"] : []),
        ...delaySettings(order),
        ...(restart ? RESTART : []),
        "ExecStart=",
        "ExecStart=" + argv.map(quoteArg).join(" "),
    ].join("\n") + "\n";
}

/* Remove what this page wrote for the unit of a VM */
async function vmForget(name: string): Promise<void> {
    const script = 'rm -f "$1$2" "$1$3"; test ! -d "$1" || rmdir --ignore-fail-on-non-empty "$1"; systemctl daemon-reload; ' +
        'networks=0; for f in "$4.network" "$4@"*.network; do if [ -e "$f" ]; then rm -f "$f"; networks=1; fi; done; ' +
        '[ $networks = 0 ] || networkctl reload || :';
    await cockpit.spawn(["sh", "-ec", script, "sh", vmConfigDir(name), CONFIG_FILE, KEYS_FILE, vmNetworkFiles(name)],
                        { err: "message", superuser: "require" });
}

/* Put the tap interfaces of a VM into these bridges, by the number of the card, or take them out */
async function setVmBridges(name: string, bridges: Omit<VmCard, "mac">[]): Promise<void> {
    let changed = false;
    const again: string[] = [];
    for (const { id, bridge, vlan } of bridges) {
        const file = cockpit.file(vmNetworkFile(name, id), { superuser: "require" });
        const content = bridge === null ? null : vmNetworkFileContent(name, bridge, id, vlan);
        const old = await file.read();
        if (old === content)
            continue;
        await file.replace(content);
        if (content !== null && vlan === undefined && parseVmVlan(old) !== undefined)
            again.push(vmTapName(name, id));
        changed = true;
    }
    if (!changed)
        return;
    try {
        await cockpit.spawn(["networkctl", "reload"], { err: "message", superuser: "require" });
        // Without VLANs in the file, systemd-networkd leaves those that an
        // interface has.  One that is taken out of its bridge is put back
        // at once, by the files that systemd-networkd has read: only now.
        for (const dev of again)
            await cockpit.spawn(["ip", "link", "set", "dev", dev, "nomaster"], { err: "message", superuser: "require" })
                    .catch((ex: unknown) => logDebug("no interface now", dev, ex));
    } catch (ex) {
        // a host without systemd-networkd has nothing to reload
        logDebug("networkctl reload failed", ex);
    }
}

/* What matches in the settings of all VMs, each with the VM */
async function grepVms(pattern: string): Promise<{ name: string, text: string }[]> {
    const script = 'grep -sHoiE -e "$2" -- "$1"/systemd-vmspawn@*.service.d/*.conf || :';
    const found = await cockpit.spawn(["sh", "-c", script, "sh", "/etc/systemd/system", pattern],
                                      { err: "message", superuser: "require" });
    return [...found.matchAll(/systemd-vmspawn@(.+)\.service\.d\/.*\.conf:(.+)$/gm)].map(([, name, text]) => ({ name, text }));
}

/* The VMs that have one of these MAC addresses in their settings, each with it */
export const findMacs = async (macs: string[]): Promise<{ name: string, mac: string }[]> =>
    macs.length == 0 ? [] : (await grepVms(macs.join("|"))).map(({ name, text }) => ({ name, mac: text.toLowerCase() }));

/* Two cards with the same MAC address in one network take each other's
 * packets, and nothing says why
 */
async function checkMacs(name: string, macs: string[]): Promise<void> {
    const bad = macs.find(mac => !validMac(mac));
    if (bad !== undefined)
        throw new Error(cockpit.format(_("$0 is not a valid MAC address."), bad));
    const twice = macs.find((mac, index) => macs.indexOf(mac) != index);
    if (twice !== undefined)
        throw new Error(cockpit.format(_("Two network interfaces cannot have the same MAC address $0."), twice));
    const other = (await findMacs(macs)).find(found => found.name != name);
    if (other)
        throw new Error(cockpit.format(_("VM $0 already has the MAC address $1."), other.name, other.mac));
}

/* A VM and all that start before it.  This asks systemd, which also knows what is ordered by hand. */
export async function vmsUpTo(name: string): Promise<Set<string>> {
    // grows while it is walked through
    const before = new Set([name]);
    for (const other of before) {
        vmsOfUnits(await getUnitProperty("system", runnerUnit("vmspawn", other), "After", "Unit") as string[])
                .forEach(vm => before.add(vm));
    }
    return before;
}

/* When VMs wait for each other in a circle, systemd leaves one of them out at boot */
async function checkOrder(name: string, { after, delay }: StartOrder): Promise<void> {
    after.forEach(checkName);
    if (!validDelay(delay))
        throw new Error(cockpit.format(_("$0 is not a valid delay."), delay));
    for (const first of after) {
        if ((await vmsUpTo(first)).has(name))
            throw new Error(cockpit.format(_("$0 cannot start after $1, because $1 already starts after $0."), name, first));
    }
}

/* Is there an image of this name in /var/lib/machines, of any kind? */
const IMAGE_EXISTS = 'cd "$2" || exit 1; for f in "$1" "$1.raw" "$1.mstack" ".#$1"*; do [ ! -e "$f" ] || exit 0; done; exit 1';

export const imageExists = (name: string) =>
    cockpit.spawn(["sh", "-c", IMAGE_EXISTS, "sh", name, "/var/lib/machines"], { err: "ignore", superuser: "require" })
            .then(() => true, () => false);

/* Settings for a VM whose image is still to come, written before its download
 * starts: importd finishes a download also when the page has gone away, and
 * then the VM is complete all the same.  The name must have no image yet;
 * the settings of an earlier VM of that name are replaced.  What it resolves
 * to takes them back when no image came, and leaves them to an image that
 * is there, which may be somebody else's by then.  After a cancel the image
 * is the one that came all the same, as a cancel can be too late, and goes
 * as well.
 */
export async function vmConfigureAhead(name: string, config: VmConfig): Promise<(cancelled: boolean) => Promise<void>> {
    checkName(name);
    if (await imageExists(name))
        throw new Error(cockpit.format(_("VM $0 already exists."), name));
    await vmConfigure(name, config, true);
    return async (cancelled: boolean) => {
        if (cancelled && await imageExists(name))
            await removeImage(name);
        if (!await imageExists(name))
            await vmForget(name);
    };
}

/* The keys are in the EFI variables, which systemd-vmspawn copies from its
 * firmware when a VM has none.  So they have to go for others to be used.
 */
const RESET_FIRMWARE = `
case $(systemctl show -P ActiveState "$1") in inactive|failed) ;; *) exit 93;; esac
# its disks are being copied
[ ! -e "/run/systemd/system/$1.d/90-cockpit-busy.conf" ] || exit 94
[ "$3" = check ] || rm -f -- "$2"
`;

async function resetFirmware(name: string, action: "check" | "remove"): Promise<void> {
    await cockpit.spawn(["sh", "-ec", RESET_FIRMWARE, "sh", runnerUnit("vmspawn", name), `/var/lib/machines/${name}.raw.efinvramstate`, action],
                        { err: "message", superuser: "require" })
            .catch(ex => {
                throw ex.exit_status == 93
                    ? new Error(_("The VM is in use. Power it off first."))
                    : ex.exit_status == 94
                        ? new Error(_("The disks of the VM are being copied. Try again later."))
                        : ex;
            });
}

/* Not every architecture has such firmware */
export const canSecureBoot = (): Promise<boolean> =>
    cockpit.spawn(["systemd-vmspawn", SECURE_BOOT_OPTION, "--firmware=describe"], { err: "ignore" })
            .then(() => true, () => false);

/* Change the options of a VM, for the next time it starts.  systemd-vmspawn
 * has no configuration files, so this is a drop-in for the unit that replaces
 * the command line, and keeps what it does not know about.
 *
 * This always adds a VNC and a serial console.  vmspawn's own console only
 * goes to the journal in a service, so that is off then.
 *
 * A new VM is "fresh": what an earlier VM of the same name left behind is
 * removed first, so that the new one does not get its disks, its SSH keys
 * and its network.
 */
export async function vmConfigure(name: string, config: VmConfig, fresh: boolean = false, keepFirmware: boolean = false): Promise<void> {
    if (!canConfigureVms(systemVersion))
        throw new Error(vmVersionProblem(systemVersion));
    checkName(name);
    for (const path of [config.cdrom, config.addDisk?.path, config.addShare?.source, config.addShare?.target]) {
        if (path)
            checkPath(path);
    }

    const dir = vmConfigDir(name);
    const replace = (path: string, content: string) =>
        cockpit.file(path, { superuser: "require" }).replace(content);

    if (fresh)
        await vmForget(name);
    const argv = vmCommandLine(await getUnitArgv("system", runnerUnit("vmspawn", name)), config, dir + KEYS_FILE);
    const previous = await cockpit.file(dir + CONFIG_FILE, { superuser: "require" }).read();
    const before = parseCards(previous);
    const after = {
        mac: config.mac !== undefined ? config.mac : before.mac,
        cards: config.cards ?? before.cards,
    };
    if (config.mac || config.cards)
        await checkMacs(name, [...(after.mac ? [after.mac] : []), ...after.cards.map(card => card.mac)]);
    if (config.order)
        await checkOrder(name, config.order);
    // this refuses what cannot be written, before anything is
    const dropin = vmDropin(
        name, argv, after, config.order ?? parseOrder(previous), config.restart ?? parseRestart(previous), config.usb ?? parseUsb(previous)
    );
    // a copy already has the variables that belong to its setting
    const reset = config.secureBoot !== undefined && !keepFirmware;
    if (reset)
        await resetFirmware(name, "check");

    await cockpit.spawn(["mkdir", "-p", dir], { err: "message", superuser: "require" });
    if (config.sshKeys)
        await replace(dir + KEYS_FILE, config.sshKeys + "\n");
    await replace(dir + CONFIG_FILE, dropin);
    const reload = () => cockpit.spawn(["systemctl", "daemon-reload"], { err: "message", superuser: "require" });
    try {
        await reload();
        if (reset)
            await resetFirmware(name, "remove");
    } catch (ex) {
        // Put the drop-in back as it was.  Until that is loaded, systemd may
        // still have the new one, and the error says so.
        let restored = false;
        try {
            await replace(dir + CONFIG_FILE, previous);
            await reload();
            restored = true;
        } catch (ex2) {
            logDebug("could not put back the drop-in of", name, ex2);
        }
        throw Object.assign(new Error(errorMessage(ex)), { unitRestored: restored });
    }
    const { cards } = config;
    await setVmBridges(name, [
        ...(config.network !== undefined
            ? [{ id: 1, bridge: config.network == "tap" ? config.bridge ?? null : null, vlan: config.vlan }]
            : []),
        ...(cards ? before.cards.filter(old => !cards.some(card => card.id == old.id)).map(old => ({ id: old.id, bridge: null })) : []),
        ...(cards ?? []),
    ]);
}

/* Disks that this page makes for a VM.  Not in /var/lib/machines, where
 * systemd-machined would take them for machines of their own.
 */
const vmDiskDir = (name: string) => `/var/lib/cockpit-machined/disks/${name}`;

/* Is this a file right in the directory of the disks of a VM? */
function isVmDiskFile(name: string, path: string): boolean {
    const dir = vmDiskDir(name) + "/";
    const file = path.slice(dir.length);
    return path.startsWith(dir) && file != "" && file != "." && file != ".." && !file.includes("/") &&
        !hasControlCharacters(path);
}

export const vmOwnsDisk = (name: string, disk: ExtraDisk) => isVmDiskFile(name, disk.path);

/* Where units are configured, to find out who else uses a disk */
const UNIT_DIRS = ["/etc/systemd/system", "/run/systemd/system"];

/* Does another unit than the one of the VM name the file?  It could be a
 * disk of another VM, which got it with "Use existing", also by another path
 * to it: a symbolic link, or one with ".." in it.  So the paths in the units
 * are also compared by the file that they lead to.  When a unit cannot be
 * read, the file counts as used: it is not known that it is not.
 */
const DISK_IN_USE = `
in_use() {
    file=$1
    set --
    for d in "$etc" "$run"; do
        if test -d "$d"; then set -- "$@" "$d"; fi
    done
    test $# -gt 0 || return 1
    grep -rqsF --exclude-dir="$unit.d" --exclude="$unit" -e "$file" "$@"
    case $? in 1) ;; *) return 0 ;; esac
    # the words that start with a slash, and the quoted ones
    words=$(grep -rhoE --exclude-dir="$unit.d" --exclude="$unit" -e '/[^[:space:]"=:,;]+' -e '"[^"]*"' "$@")
    case $? in [01]) ;; *) return 0 ;; esac
    # a quoted one from its first slash on
    paths=$(printf '%s\\n' "$words" | sed 's/^"//; s/"$//; s/^[^/]*//') || return 0
    while IFS= read -r p; do
        if test -n "$p" && test "$p" -ef "$file"; then return 0; fi
    done <<EOF
$paths
EOF
    return 1
}
`;

const LIST_DISKS = `
dir=$1; unit=$2; etc=$3; run=$4
${DISK_IN_USE}
test -d "$dir" || exit 0
for f in "$dir"/*; do
    test -f "$f" && test ! -L "$f" || continue
    case $f in *[[:cntrl:]]*) continue ;; esac
    used=0
    if in_use "$f"; then used=1; fi
    printf '%s %s %s\\n' "$(stat -c %s "$f")" "$used" "$f"
done
`;

/* Prints the files that stay because another unit uses them */
const REMOVE_DISKS = `
dir=$1; unit=$2; etc=$3; run=$4; shift 4
${DISK_IN_USE}
for f; do
    if in_use "$f"; then printf '%s\\n' "$f"; else rm -f -- "$f"; fi
done
test ! -d "$dir" || rmdir --ignore-fail-on-non-empty "$dir"
`;

export interface VmDiskFile {
    path: string;
    /* bytes */
    size: number;
    /* another unit than the one of the VM uses it */
    inUse: boolean;
}

/* The disk images in the directory that this page keeps for a VM: the ones
 * that it made for the VM, also those that were taken away from it again
 * and kept.
 */
export async function getVmDiskFiles(name: string): Promise<VmDiskFile[]> {
    const out = await cockpit.spawn(["sh", "-c", LIST_DISKS, "sh", vmDiskDir(name), runnerUnit("vmspawn", name), ...UNIT_DIRS],
                                    { err: "message", superuser: "require" });
    return out.split("\n").flatMap(line => {
        const match = /^(\d+) ([01]) (.+)$/.exec(line);
        return match && isVmDiskFile(name, match[3]) ? [{ path: match[3], size: +match[1], inUse: match[2] == "1" }] : [];
    });
}

/* Delete disk images in the directory of a VM, and the directory once it is
 * empty.  A file that another unit uses stays; those are returned.
 */
async function removeVmDiskFiles(name: string, paths: string[]): Promise<string[]> {
    const out = await cockpit.spawn(["sh", "-ec", REMOVE_DISKS, "sh", vmDiskDir(name), runnerUnit("vmspawn", name), ...UNIT_DIRS,
        ...paths.filter(path => isVmDiskFile(name, path))], { err: "message", superuser: "require" });
    return out.split("\n").filter(line => line);
}

/* What a file is as the disk of a VM: "raw", "qcow2" or "block".  Many qcow2
 * images are called ".img", so this looks at the first bytes and not at the
 * name: those of a qcow2 image are "QFI" and 0xfb.
 *
 * A VM that has it already comes on the next line, also when that has the disk
 * and this is a partition of it: QEMU only locks one and the same device.  And
 * mounts, LVM, RAID and swap ignore that lock, so the helper asks the kernel.
 */
const HOST_USES = 93;
const DISK_KIND = `
if test -b "$1"; then
    ${HELPERS} cockpit-machined-helper backup unused "$1" >/dev/null 2>&1 || exit ${HOST_USES}
    echo block
    parts=$(lsblk -nrpo KNAME -- "$1"; lsblk -nrpso KNAME -- "$1")
elif test -f "$1"; then
    test -z "$(losetup -nO NAME -j "$1")" || exit ${HOST_USES}
    if test "$(head -c 4 "$1" | od -An -tx1 | tr -d ' \\n')" = 514649fb; then echo qcow2; else echo raw; fi
else
    exit 1
fi
grep -sHoE '/[^[:space:]":;]+|"([^"\\\\]|\\\\.)*"' "$2"/systemd-vmspawn@*.service.d/*.conf | while IFS= read line; do
    word=\${line#*:}
    word=\${word%\\"}
    for part in "$1" $parts; do
        if test "/\${word#*/}" -ef "$part"; then vm=\${line#*@}; echo "\${vm%%.service.d/*}"; exit; fi
    done
done
`;

/* Give a VM another disk, for the next time it starts: a new empty one of
 * that many MiB, or an image or block device that is there already.
 */
export async function vmAddDisk(name: string, disk: { size: number } | { path: string }): Promise<void> {
    const options: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
    checkName(name);
    if ("size" in disk) {
        const script = `
            mkdir -p -m 700 "$1"
            n=1; while [ -e "$1/disk$n.raw" ]; do n=$((n + 1)); done
            truncate -s "$2" "$1/disk$n.raw" || { rm "$1/disk$n.raw"; exit 1; }
            echo "$1/disk$n.raw"`;
        const path = (await cockpit.spawn(["sh", "-ec", script, "sh", vmDiskDir(name), disk.size + "M"], options)).trim();
        try {
            await vmConfigure(name, { addDisk: { path, format: "raw" } });
        } catch (ex) {
            // systemd may still have the drop-in that names it
            if ((ex as { unitRestored?: boolean }).unitRestored === false)
                throw new Error(errorMessage(ex) + "\n" +
                    cockpit.format(_("The new disk $0 was kept, because the VM may still use it."), path));
            // the VM did not get it, so nobody has a use for it
            await removeVmDiskFiles(name, [path]).catch(ex2 => logDebug("could not remove", path, ex2));
            throw ex;
        }
        return;
    }

    const path = disk.path;
    checkPath(path);
    // the option of systemd-vmspawn separates with colons
    if (!path.startsWith("/") || path.includes(":"))
        throw new Error(_("Enter the absolute path of a disk image, without colons."));
    let out;
    try {
        out = await cockpit.spawn(["sh", "-c", DISK_KIND, "sh", path, UNIT_DIRS[0]], options);
    } catch (ex) {
        throw new Error(cockpit.format((ex as { exit_status?: number }).exit_status == HOST_USES
            ? _("The host uses $0 or a part of it, such as for a mounted file system, LVM, RAID or swap, or cannot read it.")
            : _("$0 is not a file or block device."), path));
    }
    const [kind, vm] = out.trim().split("\n");
    // the unit of the VM can only be allowed to open devices that are in /dev
    if (kind == "block" && !path.startsWith("/dev/"))
        throw new Error(cockpit.format(_("$0 is a block device outside /dev. Use its path in /dev."), path));
    if ((await getVmSettings({ connectionName: "system", name })).disks.some(d => d.path == path))
        throw new Error(cockpit.format(_("$0 is already a disk of this VM."), path));
    if (vm)
        throw new Error(cockpit.format(_("VM $0 already uses $1 or a part of it."), vm, path));
    await vmConfigure(name, { addDisk: { path, format: kind == "qcow2" ? "qcow2" : "raw" } });
}

/*
 * A first login for VMs from cloud images
 */

/* A user name that cloud-init and useradd take as it is */
export const validLoginName = (user: string) => /^[a-z_][a-z0-9_-]{0,31}$/.test(user);

/* The password as /etc/shadow keeps it, SHA-512 crypt.  It goes to openssl
 * on its input and never on a command line, where others could read it.
 */
export async function hashPassword(password: string): Promise<string> {
    if (!password || /[\r\n]/.test(password))
        throw new Error(_("The password must not be empty or contain a line break."));
    const proc = cockpit.spawn(["openssl", "passwd", "-6", "-stdin"], { err: "message" });
    proc.input(password + "\n");
    const hash = (await proc).trim();
    if (!/^\$6\$[^\s:]+$/.test(hash))
        throw new Error(_("The password could not be hashed."));
    return hash;
}

/* The user-data of cloud-init for the first user: root with this password,
 * or a user who may become root with theirs, with sudo or doas, as the
 * default user of a cloud image does with a key.  Every value is a JSON string, which YAML reads as
 * it is.
 */
export function cloudUserData(user: string, hash: string, sshKeys: string[] = []): string {
    if (!validLoginName(user))
        throw new Error(cockpit.format(_("$0 is not a valid user name."), JSON.stringify(user)));
    const lines = [
        "#cloud-config",
        ...(user == "root" ? ["disable_root: false"] : []),
        "users:",
        `  - name: ${JSON.stringify(user)}`,
        "    lock_passwd: false",
        `    hashed_passwd: ${JSON.stringify(hash)}`,
        // the shell is the one that the image gives its users: not every image has bash
        // sudo or doas, whichever the image has, with the password
        ...(user == "root" ? [] : ['    sudo: "ALL=(ALL) ALL"', `    doas: [${JSON.stringify("permit persist " + user + " as root")}]`]),
        ...(sshKeys.length > 0 ? ["    ssh_authorized_keys:", ...sshKeys.map(key => "      - " + JSON.stringify(key))] : []),
    ];
    return lines.join("\n") + "\n";
}

const SEED_FILE = "cloud-init-seed.img";

/* A NoCloud seed of cloud-init: a FAT file system called CIDATA with
 * user-data, which comes on the input, and meta-data.  It is filled in a
 * mount namespace of its own, which ends with the script, so the mount is
 * never seen elsewhere.  Only root may read it, as it has the hash.
 */
const SEED_SCRIPT = `
img=$1; meta=$2
mkdir -p -m 700 "$(dirname "$img")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp" "$img.new"' EXIT
cat > "$tmp/user-data"
printf '%s' "$meta" > "$tmp/meta-data"
mkdir "$tmp/mnt"
rm -f "$img.new"
mkfs.vfat -n CIDATA -C "$img.new" 1024 >/dev/null
unshare -m sh -ec 'mount -o loop "$1" "$2"; cp "$3/user-data" "$3/meta-data" "$2/"; umount "$2"' sh "$img.new" "$tmp/mnt" "$tmp"
chmod 600 "$img.new"
mv -f "$img.new" "$img"
`;

/* Give a VM from a cloud image its first user, for the next time it starts:
 * cloud-init reads the seed at the first boot of an instance.  Images
 * without cloud-init do nothing with it.  The seed is a disk of the VM that
 * this page made, which goes with the VM.
 */
export async function vmAddFirstLogin(name: string, user: string, hash: string, sshKeys: string[] = []): Promise<void> {
    checkName(name);
    const userData = cloudUserData(user, hash, sshKeys);
    const path = vmDiskDir(name) + "/" + SEED_FILE;
    // a name such as 123 or null is a string here too
    const meta = `instance-id: cockpit-${name}-${Date.now()}\nlocal-hostname: ${JSON.stringify(name)}\n`;
    let attached = false;
    try {
        const proc = cockpit.spawn(["sh", "-ec", SEED_SCRIPT, "sh", path, meta], { err: "message", superuser: "require" });
        proc.input(userData);
        await proc;
        attached = (await getVmSettings({ connectionName: "system", name })).disks.some(d => d.path == path);
        if (!attached)
            await vmConfigure(name, { addDisk: { path, format: "raw" } });
    } catch (ex) {
        // nothing is left behind that holds the hash of the password
        if (!attached && (ex as { unitRestored?: boolean }).unitRestored !== false)
            await removeVmDiskFiles(name, [path]).catch(ex2 => logDebug("could not remove", path, ex2));
        throw ex;
    }
}

/* Is this what a directory can be mounted on in a guest? */
export const validMountPoint = (path: string): boolean =>
    /^(\/[^/]+)+$/.test(path) && !path.split("/").some(part => part == "." || part == "..") && !hasControlCharacters(path);

/* Where a directory of the host is, without links and "..", which systemd does not take */
export async function realDirectory(path: string): Promise<string> {
    checkPath(path);
    return (await cockpit.spawn(["sh", "-ec", 'test -d "$1"; realpath -e -- "$1"', "sh", path], { err: "message", superuser: "require" })
            .catch(() => { throw new Error(cockpit.format(_("$0 is not a directory on the host."), path)) })).trimEnd();
}

/* Share a directory of the host with a VM, from its next start on */
export async function vmAddShare(machine: Pick<Machine, "name" | "image">, share: Omit<Share, "arg">): Promise<void> {
    const source = await realDirectory(share.source);
    const { shares } = await getVmSettings({ connectionName: "system", name: machine.name });
    if (shares.some(other => other.target == share.target))
        throw new Error(cockpit.format(_("Another directory is already mounted at $0."), share.target));
    if (shares.some(other => other.source == source && other.readOnly != share.readOnly))
        throw new Error(cockpit.format(_("$0 is already shared, but with other access."), source));
    if (share.readOnly && holdsVmFiles(source, machine.image?.fsPath))
        throw new Error(cockpit.format(_("$0 cannot be shared read-only, because the VM writes to it."), source));
    await vmConfigure(machine.name, { addShare: { ...share, source } });
}

/* What systemd-vmspawn needs for this is a package of its own, and not every host has it */
export const canShare = (): Promise<boolean> =>
    cockpit.spawn(["sh", "-c", "command -v virtiofsd || test -x /usr/libexec/virtiofsd || test -x /usr/lib/virtiofsd"], { err: "ignore" })
            .then(() => true, () => false);

/* The USB devices of the host */
export const listHostUsb = async (): Promise<HostUsbDevice[]> =>
    parseHostUsb(await cockpit.spawn(["udevadm", "info", "--export-db", "--json=short", "--subsystem-match=usb",
        "--property-match=DEVTYPE=usb_device"], { err: "message" }));

/* This is in a package of its own, and QEMU does not start without it.  It exits with 0 either way. */
export const canUsb = (): Promise<boolean> =>
    cockpit.spawn(["qemu-kvm", "-device", "usb-host,help"], { err: "ignore" })
            .then(out => out.includes("hostport"), () => false);

/* Give a USB device of the host to a VM, from its next start on.  QEMU does
 * not notice when another VM has it, and then it works in neither.
 */
export async function vmAddUsb(name: string, device: UsbDevice): Promise<void> {
    const other = (await grepVms('-device usb-host,[^ "]*'))
            .find(found => found.name != name && parseUsb(found.text).some(usb => usbOverlap(usb, device)));
    if (other)
        throw new Error(cockpit.format(_("VM $0 already has this USB device. Remove it there first."), other.name));
    const { usb } = await getVmSettings({ connectionName: "system", name });
    await vmConfigure(name, { usb: [...usb.filter(old => !usbOverlap(old, device)), device] });
}

/* Take a disk away from a VM, and delete it if this page made it and that
 * is asked for.
 */
export async function vmRemoveDisk(name: string, disk: ExtraDisk, deleteFile: boolean): Promise<void> {
    await vmConfigure(name, { removeArg: disk.arg });
    if (deleteFile && vmOwnsDisk(name, disk)) {
        const kept = await removeVmDiskFiles(name, [disk.path]);
        if (kept.length > 0)
            throw new Error(cockpit.format(_("The disk was removed from the VM, but $0 was not deleted. Another unit may use it."), disk.path));
    }
}

export interface DiskSize { capacity: number, usage: number }

/* Size and allocation in bytes of disk images, by path; block devices and
 * what is not there are left out.
 */
export async function getDiskSizes(paths: string[]): Promise<Record<string, DiskSize>> {
    const sizes: Record<string, DiskSize> = {};
    if (paths.length == 0)
        return sizes;
    const out = await cockpit.spawn(["sh", "-c", 'for f; do test -f "$f" && stat -L -c "%s %b %B %n" "$f"; done; true', "sh", ...paths],
                                    { err: "ignore", superuser: "try" });
    for (const line of out.split("\n")) {
        const match = /^(\d+) (\d+) (\d+) (.*)$/.exec(line);
        if (match)
            sizes[match[4]] = { capacity: +match[1], usage: +match[2] * +match[3] };
    }
    return sizes;
}

function consoleSocket(machine: Machine, what: keyof Consoles): string {
    const socket = machine.running?.consoles[what];
    if (!socket)
        throw new Error(cockpit.format(_("$0 does not have this console."), machine.name));
    return socket;
}

/* The address of the VNC server, for a WebSocket */
export function vmVncPath(machine: Machine): string {
    const prefix = new URL(cockpit.transport.uri("channel/" + cockpit.transport.csrf_token)).pathname;
    return prefix.slice(1) + "?" + window.btoa(JSON.stringify({
        payload: "stream",
        binary: "raw",
        unix: consoleSocket(machine, "vnc"),
        superuser: "require",
        host: cockpit.transport.host,
    }));
}

export function vmSerialChannel(machine: Machine): cockpit.Channel<string> {
    const channel = cockpit.channel({ payload: "stream", unix: consoleSocket(machine, "serial"), superuser: "require" });
    // The terminal announces its size, and a socket channel gives up on that
    channel.control = () => {};
    return channel;
}

export async function imageSetReadOnly(machine: Machine, readOnly: boolean): Promise<void> {
    refuseContainer(machine);
    await call(machined(machine.connectionName), MANAGER_PATH, MANAGER, "MarkImageReadOnly", "sb",
               [machine.name, readOnly]);
}

/* A shell in a running container.  machined hands out the pty as a file
 * descriptor, which cannot travel through Cockpit's D-Bus channel, so this
 * runs machinectl on a pty instead.
 */
export function machineShellChannel(machine: Machine): cockpit.Channel<string> {
    const system = machine.connectionName == "system";
    return cockpit.channel({
        payload: "stream",
        // machinectl has --user since systemd 259, like the instance it is for
        spawn: ["machinectl", ...(system ? [] : ["--user"]), "shell", machine.name],
        pty: true,
        ...(system ? { superuser: "try" } : {}),
    });
}

/* What a VM prints on its console.  vmspawn forwards that to the journal when
 * it runs as a service, so there is no typing into it.
 */
export function vmConsoleChannel(machine: Machine): cockpit.Channel<string> {
    const system = machine.connectionName == "system";
    return cockpit.channel({
        payload: "stream",
        spawn: ["journalctl", ...(system ? [] : ["--user"]), "--follow", "--output=cat", "--all", "--lines=500",
            "--unit=" + machine.running?.unit, "_COMM=systemd-vmspawn"],
        pty: true,
        ...(system ? { superuser: "try" } : {}),
    });
}

/* Start at boot */

export async function getAutostart(machine: Machine, runner: Runner): Promise<boolean> {
    const [state] = await call<[string]>(systemd(machine.connectionName), SYSTEMD_PATH, SYSTEMD_MANAGER,
                                         "GetUnitFileState", "s", [runnerUnit(runner, machine.name)]);
    return state == "enabled";
}

/* "systemctl enable" of a unit does not start machines.target at boot, so
 * that is enabled as well, as "machinectl enable" does.  It is never disabled
 * again here: systemd's own preset enables it, and other units than those
 * of this page count on it.
 */
export async function setAutostart(machine: Machine, runner: Runner, enable: boolean): Promise<void> {
    const unit = runnerUnit(runner, machine.name);
    await cockpit.spawn(["systemctl", ...(machine.connectionName == "system" ? [] : ["--user"]),
        ...(enable ? ["enable", "machines.target"] : ["disable", "--quiet"]), unit], spawnOptions(machine.connectionName));
}

export interface Neighbor { ip: string, mac: string }

/* SipHash-2-4, which systemd uses for names that it has to make up */
export function siphash24(data: Uint8Array, key: Uint8Array): bigint {
    const mask = (1n << 64n) - 1n;
    const rotl = (x: bigint, bits: bigint) => ((x << bits) | (x >> (64n - bits))) & mask;
    const le64 = (bytes: Uint8Array, at: number) => {
        let value = 0n;
        for (let i = 7; i >= 0; i--)
            value = (value << 8n) | BigInt(bytes[at + i] ?? 0);
        return value;
    };

    const k0 = le64(key, 0);
    const k1 = le64(key, 8);
    let v0 = k0 ^ 0x736f6d6570736575n;
    let v1 = k1 ^ 0x646f72616e646f6dn;
    let v2 = k0 ^ 0x6c7967656e657261n;
    let v3 = k1 ^ 0x7465646279746573n;
    const round = () => {
        v0 = (v0 + v1) & mask; v1 = rotl(v1, 13n) ^ v0; v0 = rotl(v0, 32n);
        v2 = (v2 + v3) & mask; v3 = rotl(v3, 16n) ^ v2;
        v0 = (v0 + v3) & mask; v3 = rotl(v3, 21n) ^ v0;
        v2 = (v2 + v1) & mask; v1 = rotl(v1, 17n) ^ v2; v2 = rotl(v2, 32n);
    };

    const whole = data.length - data.length % 8;
    for (let at = 0; at < whole; at += 8) {
        const m = le64(data, at);
        v3 ^= m; round(); round(); v0 ^= m;
    }
    // the rest, with the length in the last byte
    const last = le64(data.subarray(whole), 0) | (BigInt(data.length & 0xff) << 56n);
    v3 ^= last; round(); round(); v0 ^= last;
    v2 ^= 0xffn; round(); round(); round(); round();
    return v0 ^ v1 ^ v2 ^ v3;
}

/* The kernel takes names of up to 15 characters for an interface */
const IFNAME_MAX = 15;
const IFNAME_HASH_KEY = [0xe1, 0x90, 0xa4, 0x04, 0xa8, 0xef, 0x4b, 0x51, 0x8c, 0xcc, 0xc3, 0x3a, 0x9f, 0x11, 0xfc, 0xa2];
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/* The name of the tap interface that systemd-vmspawn makes on the host for
 * a VM: "vt-" and the name of the machine.  A name that is too long for the
 * kernel keeps its first 11 characters and gets four more from a hash of
 * all of it, as net_shorten_ifname() of systemd does it.
 */
export function vmTapName(name: string, id = 1): string {
    // no machine has a "+" in its name
    const full = "vt-" + name + (id == 1 ? "" : "+" + id);
    if (full.length <= IFNAME_MAX)
        return full;
    const hash = siphash24(new TextEncoder().encode(full), new Uint8Array(IFNAME_HASH_KEY));
    return full.slice(0, IFNAME_MAX - 4) +
        [18n, 12n, 6n, 0n].map(shift => BASE64URL[Number((hash >> shift) & 63n)]).join("");
}

const MAC_HASH_KEY = [0x01, 0xd0, 0xc6, 0x4c, 0x2b, 0xdf, 0x24, 0xfb, 0xc0, 0xf8, 0xb2, 0x09, 0x7d, 0x59, 0xb2, 0x93];

/* The MAC address that systemd-vmspawn gives a VM that has none set: a hash
 * of the machine ID of the host and the name of the VM, as net_generate_mac()
 * of systemd makes it.
 */
export function vmDefaultMac(machineId: string, name: string): string {
    const id = (machineId.match(/../g) ?? []).map(byte => parseInt(byte, 16));
    const hash = siphash24(new Uint8Array([...id, ...new TextEncoder().encode(name)]), new Uint8Array(MAC_HASH_KEY));
    const bytes = [0n, 8n, 16n, 24n, 32n, 40n].map(shift => Number((hash >> shift) & 0xffn));
    // an address of a single card, and not one of a manufacturer
    bytes[0] = (bytes[0] & 0xfe) | 0x02;
    return bytes.map(byte => byte.toString(16).padStart(2, "0")).join(":");
}

/* The tap interface of a VM among the interfaces of the host, null when it
 * is not there: a VM with user mode networking or without a network has
 * none.  Only the exact name counts; the interface of another VM can start
 * with the same characters.
 */
export function findVmTap(name: string, interfaces: string[], id = 1): string | null {
    const tap = vmTapName(name, id);
    return interfaces.includes(tap) ? tap : null;
}

export interface VmLink {
    /* The tap interface of the VM on the host; null when there is none */
    dev: string | null;
    /* What the kernel says about it: "UP", "DOWN", ... */
    state: string | null;
    neighbors: Neighbor[];
}

/* The interfaces of a VM on the host, by the numbers of its cards, and the
 * addresses of the VM, as seen from the host; machined only knows those of
 * containers.  An interface might be in a bridge, and then the addresses are
 * on that.
 *
 * A guest that has not talked to the host yet is not among the neighbors, so
 * also look at the leases of the DHCP servers of systemd-networkd.
 */
export async function getVmLinks(machine: Machine, ids: number[]): Promise<VmLink[]> {
    const query = async (fallback: string, ...argv: string[]) =>
        JSON.parse(await cockpit.spawn(argv, { err: "ignore" }).catch(() => "") || fallback);

    const links: { ifname: string, operstate?: string }[] = await query("[]", "ip", "-json", "link", "show");
    const devs = ids.map(id => findVmTap(machine.name, links.map(link => link.ifname), id));
    if (!devs.some(dev => dev))
        return devs.map(() => ({ dev: null, state: null, neighbors: [] }));

    const [neighbors, networkd, ...fdbs] = await Promise.all([
        query("[]", "ip", "-json", "neighbor", "show"),
        query("{}", "networkctl", "status", "--json=short"),
        ...devs.map(dev => dev ? query("[]", "bridge", "-json", "fdb", "show", "dev", dev) : []),
    ]);
    return devs.map((dev, index) => ({
        dev,
        state: links.find(link => link.ifname == dev)?.operstate ?? null,
        neighbors: dev ? findNeighbors(dev, fdbs[index], neighbors, networkd) : [],
    }));
}

interface Lease { Address?: number[], AddressString?: string, HardwareAddress?: number[], ExpirationUSec?: number, ExpirationRealtimeUSec?: number }

function findNeighbors(
    dev: string,
    fdb: { mac: string, state?: string }[],
    neighbors: { dst: string, dev: string, lladdr?: string, state?: string[] }[],
    networkd: { Interfaces?: { Name?: string, DHCPServer?: { Leases?: Lease[] } }[] },
): Neighbor[] {
    const macs = fdb.filter(entry => entry.state != "permanent").map(entry => entry.mac);
    // an address that did not answer is none
    const dead = (n: { state?: string[] }) => n.state?.some(state => state == "FAILED" || state == "INCOMPLETE");
    const found = neighbors.flatMap(n => n.lladdr && (n.dev == dev || macs.includes(n.lladdr)) && !dead(n)
        ? [{ ip: n.dst, mac: n.lladdr }]
        : []);
    /* The DHCP server on the tap interface itself only serves this VM; one on
     * a bridge serves every port, so there the lease must be for a MAC that
     * the bridge learned on the tap interface.  Only the newest lease of a
     * MAC counts: the one that expires last.  A VM gets the MAC of an earlier
     * one of its name, whose lease is still there, and a guest that asks
     * with another client ID gets another address.
     */
    const newest = new Map<string, { ip: string, expires: number }>();
    const leased = new Set<string>();
    for (const iface of networkd.Interfaces ?? []) {
        for (const lease of iface.DHCPServer?.Leases ?? []) {
            const mac = (lease.HardwareAddress ?? []).map(byte => byte.toString(16).padStart(2, "0")).join(":");
            const ip = lease.AddressString ?? (lease.Address?.length == 4 ? lease.Address.join(".") : null);
            const expires = lease.ExpirationRealtimeUSec ?? lease.ExpirationUSec ?? 0;
            const before = newest.get(mac);
            if (!ip || (iface.Name != dev && !macs.includes(mac)))
                continue;
            leased.add(mac + " " + ip);
            if (!before || before.expires < expires)
                newest.set(mac, { ip, expires });
        }
    }
    /* The host keeps a neighbour that is never asked for again as long as it
     * has few of them: an address that an older lease gave the MAC, to an
     * earlier VM of the name, is not one of this VM.
     */
    const current = found.filter(n => !leased.has(n.mac + " " + n.ip) || newest.get(n.mac)?.ip == n.ip);
    for (const [mac, { ip }] of newest) {
        if (!current.some(n => n.ip == ip))
            current.push({ ip, mac });
    }
    return current;
}

/* Does systemd-networkd run?  Nothing else sets up the interface that a VM
 * or a container gets on the host, and gives the guest an address.
 */
export const networkdActive = (): Promise<boolean> =>
    cockpit.spawn(["systemctl", "is-active", "--quiet", "systemd-networkd.service"], { err: "ignore" })
            .then(() => true, () => false);

/* What to warn about before an image is downloaded, if anything.  The
 * checksum is in a file next to the image: over https that is as good as
 * the server, over http it is as good as everybody between here and there.
 */
export function downloadWarning(url: string, verify: ImageVerification): string | null {
    if (verify == "no")
        return _("The download is not checked.");
    if (verify == "checksum" && isFedoraImage(url))
        return _("Fedora images have no SHA256SUMS file. Choose \"Signature\" to verify them.");
    if (verify == "checksum" && /^http:/i.test(url))
        return _("The address is not encrypted, so the image and its checksum can be replaced in transit. Use https, or verify the signature.");
    return null;
}

/* Can this machine name be used for a new image? */
export function validMachineName(name: string): boolean {
    return name.length > 0 && name.length <= 64 &&
        /^[a-zA-Z0-9_-]+(\.[a-zA-Z0-9_-]+)*$/.test(name);
}
