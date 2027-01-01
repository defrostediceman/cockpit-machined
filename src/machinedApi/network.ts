/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What systemd-networkd and nftables know about the network of the host.
 * Reading only, so far.
 */

import cockpit from 'cockpit';

import { errorMessage, logDebug } from '../helpers';
import { type Persistence, withRollback } from '../shared/rollback';
import { readOrigins } from './extensionfiles';

const _ = cockpit.gettext;

export interface Address {
    address: string;
    prefix: number;
    scope: string;
    /* "static", "DHCPv4", "foreign" for what somebody else put there, ... */
    source: string;
    /* Put there to stay, and not for the time of a lease */
    permanent: boolean;
}

export interface Lease {
    address: string;
    hostname: string;
    mac: string;
    /* µs since the epoch */
    expires: number;
}

export interface Link {
    index: number;
    name: string;
    /* ether, bridge, loopback, wlan, ... */
    type: string;
    /* The kind of virtual device, or "" for a real one */
    kind: string;
    /* Does systemd-networkd have a .network file for it? */
    managed: boolean;
    /* configured, configuring, failed, unmanaged, ... */
    setupState: string;
    /* routable, degraded, carrier, no-carrier, off, ... */
    operationalState: string;
    mac: string;
    mtu: number;
    driver: string;
    model: string;
    addresses: Address[];
    dns: string[];
    /* The .network file that systemd-networkd uses for it, or "" */
    networkFile: string;
    /* The index of the bridge or bond that it is a port of, or 0 */
    master: number;
    /* The files that make up its configuration */
    files: string[];
    /* null when it does not run a DHCP server */
    leases: Lease[] | null;
    /* What NetworkManager has for it, when NetworkManager runs */
    nm?: NmDevice;
}

/* An interface as NetworkManager sees it */
export interface NmDevice {
    /* Its object on D-Bus */
    path: string;
    managed: boolean;
    /* NM_DEVICE_STATE_*: 10 unmanaged, 30 disconnected, 100 activated, ... */
    state: number;
    /* The connection that is active on it, or null */
    connection: NmConnection | null;
}

export interface NmConnection {
    /* The settings object on D-Bus */
    path: string;
    uuid: string;
    id: string;
    /* 802-3-ethernet, 802-11-wireless, bridge, ... */
    type: string;
    /* Where it is kept, "" when nowhere */
    file: string;
    /* Changed since it was last written, or never written */
    unsaved: boolean;
    /* Only shows what someone else set up on the interface */
    external: boolean;
}

/* Which of the two configures an interface: systemd-networkd with a
 * .network file, NetworkManager with a connection, or none of them
 */
export type Manager = "networkd" | "NetworkManager" | "";

export function managerOf(link: Link): Manager {
    if (link.managed)
        return "networkd";
    return link.nm?.managed && link.nm.connection ? "NetworkManager" : "";
}

export const managerTitle = (manager: Manager) => manager == "networkd" ? "systemd-networkd" : manager;

/* Which of the two gets a new interface: the only one that runs, or else the
 * one that has the network cards
 */
export function newLinkManager(links: Link[], running: { networkd: boolean, networkManager: boolean }): Manager {
    if (!running.networkd || !running.networkManager)
        return running.networkManager ? "NetworkManager" : "networkd";
    const cards = links.filter(l => !l.kind && l.type != "loopback").map(managerOf);
    return cards.includes("NetworkManager") && !cards.includes("networkd") ? "NetworkManager" : "networkd";
}

/* A port or parent and what is on it need the same manager: each of the two
 * would undo what the other does.  What is wrong with these, or "".
 */
export function managerClash(names: string[], links: Link[], manager: Manager): string {
    const other = links.find(l => names.includes(l.name) && managerOf(l) && managerOf(l) != manager &&
        (l.managed || !l.nm?.connection?.external));
    return other
        ? cockpit.format(_("$1 manages $0. It cannot be used for an interface that $2 manages."),
                         other.name, managerTitle(managerOf(other)), managerTitle(manager))
        : "";
}

const hex = (bytes: unknown) => Array.isArray(bytes)
    ? bytes.map(b => Number(b).toString(16)
            .padStart(2, "0")).join(":")
    : "";

interface RawLink {
    Index: number,
    Name: string,
    Type?: string,
    Kind?: string,
    AdministrativeState?: string,
    OperationalState?: string,
    HardwareAddress?: number[],
    MTU?: number,
    Driver?: string,
    Model?: string,
    MasterInterfaceIndex?: number,
    Addresses?: { AddressString: string, PrefixLength: number, ScopeString?: string, ConfigSource?: string, FlagsString?: string | null }[],
    DNS?: { AddressString?: string }[],
    NetworkFile?: string,
    NetworkFileDropins?: string[],
    NetDevFile?: string,
    NetDevFileDropins?: string[],
    LinkFile?: string,
    DHCPServer?: {
        Leases?: { AddressString: string, Hostname?: string, HardwareAddress?: number[], ExpirationRealtimeUSec?: number }[]
    },
}

export async function listLinks(): Promise<Link[]> {
    const output = await cockpit.spawn(["networkctl", "status", "--json=short"], { err: "message" });
    const raw: RawLink[] = JSON.parse(output).Interfaces ?? [];

    return raw.map(l => ({
        index: l.Index,
        name: l.Name,
        type: l.Type ?? "",
        kind: l.Kind ?? "",
        managed: !!l.NetworkFile,
        setupState: l.AdministrativeState ?? "",
        operationalState: l.OperationalState ?? "",
        mac: hex(l.HardwareAddress),
        mtu: l.MTU ?? 0,
        driver: l.Driver ?? "",
        model: l.Model ?? "",
        addresses: (l.Addresses ?? []).map(a => ({
            address: a.AddressString,
            prefix: a.PrefixLength,
            scope: a.ScopeString ?? "",
            source: a.ConfigSource ?? "",
            permanent: (a.FlagsString ?? "").split(",").includes("permanent"),
        })),
        dns: (l.DNS ?? []).map(d => d.AddressString ?? "").filter(Boolean),
        networkFile: l.NetworkFile ?? "",
        master: l.MasterInterfaceIndex ?? 0,
        files: [l.NetDevFile, ...(l.NetDevFileDropins ?? []), l.NetworkFile, ...(l.NetworkFileDropins ?? []), l.LinkFile]
                .filter((f): f is string => !!f),
        leases: l.DHCPServer
            ? (l.DHCPServer.Leases ?? []).map(lease => ({
                address: lease.AddressString,
                hostname: lease.Hostname ?? "",
                mac: hex(lease.HardwareAddress),
                expires: lease.ExpirationRealtimeUSec ?? 0,
            }))
            : null,
    }));
}

interface IpLink {
    ifindex: number;
    ifname: string;
    flags?: string[];
    mtu?: number;
    link_type?: string;
    address?: string;
    master?: string;
    linkinfo?: { info_kind?: string };
    addr_info?: { family?: string, local?: string, prefixlen?: number, scope?: string, dynamic?: boolean }[];
}

/* The interfaces as the kernel has them, from "ip -j -d address show":
 * for a host where systemd-networkd does not run.  Nothing is managed by
 * it then, and states are said the way it would.
 */
export function linksFromIp(output: string): Link[] {
    const raw: IpLink[] = JSON.parse(output || "[]");
    const indexOf = new Map(raw.map(l => [l.ifname, l.ifindex]));
    return raw.map(l => {
        const flags = l.flags ?? [];
        const addresses = (l.addr_info ?? []).filter(a => a.local).map(a => ({
            address: a.local as string,
            prefix: a.prefixlen ?? 0,
            scope: a.scope ?? "",
            source: a.dynamic ? "dynamic" : "",
            permanent: !a.dynamic,
        }));
        let operationalState = "carrier";
        if (!flags.includes("UP"))
            operationalState = "off";
        else if (flags.includes("NO-CARRIER"))
            operationalState = "no-carrier";
        else if (addresses.some(a => a.scope == "global"))
            operationalState = "routable";
        return {
            index: l.ifindex,
            name: l.ifname,
            type: l.link_type == "none" ? "" : l.link_type ?? "",
            kind: l.linkinfo?.info_kind ?? "",
            managed: false,
            setupState: "",
            operationalState,
            mac: l.link_type == "ether" ? l.address ?? "" : "",
            mtu: l.mtu ?? 0,
            driver: "",
            model: "",
            addresses,
            dns: [],
            networkFile: "",
            master: l.master ? indexOf.get(l.master) ?? 0 : 0,
            files: [],
            leases: null,
        };
    });
}

export async function networkdRuns(): Promise<boolean> {
    return cockpit.spawn(["systemctl", "is-active", "--quiet", "systemd-networkd.service"], { err: "ignore" })
            .then(() => true, () => false);
}

/* What the page lists: from systemd-networkd when it runs, or else from
 * the kernel
 */
export async function listAllLinks(): Promise<{ links: Link[], networkd: boolean }> {
    if (await networkdRuns())
        return { links: await listLinks(), networkd: true };
    return { links: linksFromIp(await cockpit.spawn(["ip", "-j", "-d", "address", "show"], { err: "message" })), networkd: false };
}

/* A route that the kernel has now, whoever put it there */
export interface LiveRoute {
    destination: string;
    gateway: string;
    metric: string;
    table: string;
    scope: string;
    /* kernel, static, dhcp, ra, boot, ... */
    protocol: string;
    /* unicast, blackhole, unreachable, ... */
    type: string;
}

interface IpRoute {
    dst?: string, gateway?: string, metric?: number, table?: string, scope?: string, protocol?: string, type?: string,
}

/* The routes of "ip -j route show table all", without those of the table
 * "local": the kernel keeps the addresses of the host there.
 */
export function liveRoutes(...outputs: string[]): LiveRoute[] {
    return outputs.flatMap(output => JSON.parse(output || "[]") as IpRoute[])
            .filter(r => r.table != "local" && r.dst)
            .map(r => ({
                destination: r.dst == "default" ? "default" : r.dst as string,
                gateway: r.gateway ?? "",
                metric: r.metric === undefined ? "" : String(r.metric),
                table: r.table ?? "main",
                scope: r.scope ?? "global",
                protocol: r.protocol ?? "",
                type: r.type ?? "unicast",
            }));
}

export async function readRoutes(name: string): Promise<LiveRoute[]> {
    const show = (family: string) => cockpit.spawn(["ip", "-j", family, "route", "show", "table", "all", "dev", name], { err: "message" });
    return liveRoutes(await show("-4"), await show("-6"));
}

/* A rule of policy routing */
export interface Rule {
    family: "IPv4" | "IPv6";
    priority: number;
    from: string;
    to: string;
    /* in or out on an interface */
    iif: string;
    oif: string;
    table: string;
    /* what is not said above, as ip-rule writes it */
    more: string;
}

interface IpRule {
    priority?: number,
    src?: string,
    srclen?: number,
    dst?: string,
    dstlen?: number,
    iif?: string,
    oif?: string,
    table?: string,
    action?: string,
    fwmark?: string,
    fwmask?: string,
    l3mdev?: boolean,
    not?: boolean,
    ipproto?: string,
    protocol?: string,
}

/* The rules that are there besides the three that every host has */
export function customRules(output4: string, output6: string): Rule[] {
    const DEFAULTS = [[0, "local"], [32766, "main"], [32767, "default"]];
    const read = (output: string, family: Rule["family"]) => (JSON.parse(output || "[]") as IpRule[]).map(r => {
        const prefixed = (address: string | undefined, length: number | undefined) =>
            !address || address == "all" ? "" : length === undefined ? address : `${address}/${length}`;
        const more = [
            r.not ? "not" : "",
            r.fwmark ? "fwmark " + r.fwmark + (r.fwmask ? "/" + r.fwmask : "") : "",
            r.ipproto ? "ipproto " + r.ipproto : "",
            r.l3mdev ? "l3mdev" : "",
            r.action && r.action != "to_tbl" ? r.action : "",
            r.protocol ? "proto " + r.protocol : "",
        ].filter(Boolean).join(" ");
        return {
            family,
            priority: r.priority ?? 0,
            from: prefixed(r.src, r.srclen),
            to: prefixed(r.dst, r.dstlen),
            iif: r.iif ?? "",
            oif: r.oif ?? "",
            table: r.table ?? "",
            more,
        };
    });
    const standard = (r: Rule) => DEFAULTS.some(([priority, table]) => r.priority == priority && r.table == table) &&
        !r.from && !r.to && !r.iif && !r.oif && !r.more;
    return [...read(output4, "IPv4"), ...read(output6, "IPv6")].filter(r => !standard(r));
}

export async function readRules(): Promise<Rule[]> {
    const show = (family: string) => cockpit.spawn(["ip", "-j", family, "rule", "show"], { err: "message" });
    return customRules(await show("-4"), await show("-6"));
}

/* Bytes received and sent so far, by the name of the interface */
export async function readTraffic(): Promise<Record<string, { rx: number, tx: number }>> {
    // eslint-disable-next-line no-template-curly-in-string
    const script = 'for i in /sys/class/net/*; do echo "${i##*/} $(cat $i/statistics/rx_bytes) $(cat $i/statistics/tx_bytes)"; done';
    const traffic: Record<string, { rx: number, tx: number }> = {};
    try {
        for (const line of (await cockpit.spawn(["sh", "-c", script], { err: "ignore" })).split("\n")) {
            const [name, rx, tx] = line.split(" ");
            if (name)
                traffic[name] = { rx: Number(rx), tx: Number(tx) };
        }
    } catch (ex) {
        logDebug("no traffic numbers", ex);
    }
    return traffic;
}

export async function readFile(path: string): Promise<string> {
    return await cockpit.file(path, { superuser: "try" }).read() ?? "";
}

/*
 * Changing things
 *
 * systemd-networkd reads its configuration from files.  Those in /etc stay,
 * those in /run are gone with the next boot; a file in /run with a name that
 * sorts first wins over one in /etc, so a change "until the next boot" can
 * sit on top of the permanent configuration.
 */

export type { Persistence };

const DIRS: Record<Persistence, string> = {
    permanent: "/etc/systemd/network",
    transient: "/run/systemd/network",
};
/* Where systemd-networkd reads files as well, and this page never writes */
const OTHER_DIRS = ["/usr/local/lib/systemd/network", "/usr/lib/systemd/network"];
const PREFIX: Record<Persistence, string> = { permanent: "50-cockpit-", transient: "40-cockpit-" };
const BOTH: Persistence[] = ["transient", "permanent"];
const MARK = "# Written by cockpit-machined";

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const dirName = (path: string) => path.slice(0, path.lastIndexOf("/"));
const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);
const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));
/* A word for a script, whatever is in it */
const quote = (word: string) => "'" + word.replace(/'/g, "'\\''") + "'";

export const isWritable = (path: string) =>
    (path.startsWith(DIRS.permanent + "/") || path.startsWith(DIRS.transient + "/")) && !path.split("/").includes("..");
export const persistenceOf = (path: string): Persistence => path.startsWith(DIRS.transient + "/") ? "transient" : "permanent";
/* netplan writes its files anew at every boot, from what is in /etc/netplan */
export const isNetplan = (path: string) => /^\/run\/systemd\/network\/10-netplan-[^/]+$/.test(path);
export const filePath = (persistence: Persistence, name: string) => `${DIRS[persistence]}/${name}`;
/* The name of our file for an interface, such as "50-cockpit-br0.network" */
const ourFile = (persistence: Persistence, link: string, suffix: string) =>
    filePath(persistence, PREFIX[persistence] + link + suffix);

/* Did this page make the interface? */
export const madeHere = (link: Link) => BOTH.some(p => link.files.includes(ourFile(p, link.name, ".netdev")));

/* Does this page have files for the interface, among all the `files` in
 * the directories of systemd-networkd?  They can be there without being
 * used, when another file comes first.
 */
export const hasSettingsHere = (link: Link, files: string[]) =>
    BOTH.some(p => [".network", "-port.network", ".netdev"].some(suffix => files.includes(ourFile(p, link.name, suffix))));

/* The files of this page for the ports of a bridge or bond, among all the
 * `files`.  systemd-networkd tells them for the ports that are there, and
 * not for the interface that they join.
 */
export const portFiles = (link: Link, files: string[]) =>
    BOTH.map(p => ourFile(p, link.name, "-port.network")).filter(f => files.includes(f));

/* A file to write, or with null as the content, to remove */
export interface FileChange { path: string, content: string | null }

export interface ChangeOptions {
    /* The virtual interfaces that the change makes, and those that it deletes */
    created?: string[];
    removed?: string[];
    /* Interfaces that systemd-networkd did not configure so far, and may now */
    takenOver?: string[];
    /* What else the undo runs, before systemd-networkd reads the old files */
    restore?: string;
    /* A look at what came of the change.  A failure here undoes it. */
    verify?: () => Promise<void>;
}

/* An interface that systemd-networkd takes over loses the addresses and
 * routes that someone else gave it, and does not get them back when the
 * file for it goes away again.  So the undo keeps them with the old files...
 * The routes are those of every table, for policy routing; the local and
 * broadcast ones are the kernel's, which makes them for the addresses.
 */
const ROUTES = "table all type unicast";

export const saveStateScript = (links: string[]) => links.map((link, i) => `
if ip link show dev ${quote(link)} > /dev/null 2>&1; then
    ip addr save dev ${quote(link)} > "$dir/link${i}.addr"
    ip -4 route save ${ROUTES} dev ${quote(link)} > "$dir/link${i}.route4"
    ip -6 route save ${ROUTES} dev ${quote(link)} > "$dir/link${i}.route6" 2> /dev/null || rm -f "$dir/link${i}.route6"
    if [ -n "$(ip -o link show dev ${quote(link)} up)" ]; then : > "$dir/link${i}.up"; fi
fi`).join("");

/* ... and puts them back once the old files are there again and
 * systemd-networkd has read them and let go of the interface: what it has
 * now goes, what was saved comes back.  systemd-networkd may still be busy
 * taking its own addresses away at that time, so the same is done once more
 * a moment later; "ip" leaves alone what is there already.  This is tried
 * also when systemd-networkd does not answer: the addresses are what brings
 * the admin back to the host.
 */
export const reloadScript = (links: string[]) => links.length == 0
    ? "networkctl reload"
    : `
restore() {
    # ip reads a copy of its own: in the unit of the undo, SELinux lets it
    # read nothing in $dir, and it would take that for an empty file
    t=$(mktemp) || return 1
    cat "$2" > "$t" && ip $1 restore < "$t" 2> /dev/null
    s=$?
    rm -f "$t"
    return $s
}
put_back() {
    [ -e "$2.addr" ] || return 0
    if [ -e "$2.up" ]; then ip link set dev "$1" up || return 1; fi
    if [ "$3" = flush ]; then
        ip addr flush dev "$1" scope global > /dev/null 2>&1
        ip -4 route flush ${ROUTES} dev "$1" > /dev/null 2>&1
        ip -6 route flush ${ROUTES} dev "$1" > /dev/null 2>&1
    fi
    restore addr "$2.addr" || return 1
    restore "-4 route" "$2.route4" || return 1
    [ ! -e "$2.route6" ] || restore "-6 route" "$2.route6" || return 1
}
status=0
networkctl reload || status=1
${links.map((link, i) => `put_back ${quote(link)} "$dir/link${i}" flush || status=1`).join("\n")}
sleep 3
${links.map((link, i) => `put_back ${quote(link)} "$dir/link${i}" || status=1`).join("\n")}
exit $status`;

/* Settings that are secrets.  systemd.netdev(5) asks for a file with them
 * to be readable by root and the group systemd-network only.
 */
export const holdsSecret = (content: string) =>
    /^[ \t]*(PrivateKey|PresharedKey|Key|Password|Passphrase|IPv6StableSecretAddress)[ \t]*=/m.test(content);

/* Shell that makes the file $1 fit for secrets before they are written into
 * it.  A new one is made empty, with the owner and mode for them.  One that
 * is there loses what others may do with it, and the group may not write;
 * what is stricter than that stays.  systemd-networkd runs as the user
 * systemd-network, so a file of root gets its group, to read it still.  A
 * mode that still lets others in fails, and the secret is not written.
 * A symbolic link ends it with SECRET_MODE_LINK.
 */
export const SECRET_MODE_LINK = 76;
export const SECRET_MODE_SCRIPT = `set -e
# the mode of a link is that of what it points to, which is not ours to change
if [ -L "$1" ]; then
    exit ${SECRET_MODE_LINK}
fi
if [ ! -e "$1" ]; then
    install -m 0640 -o root -g systemd-network /dev/null "$1"
    exit 0
fi
if [ "$(stat -L -c %u -- "$1")" = 0 ] && [ "$(stat -L -c %G -- "$1")" != systemd-network ]; then
    chgrp systemd-network -- "$1"
fi
chmod g-w,o= -- "$1"
[ $((0$(stat -L -c %a -- "$1") & 7)) -eq 0 ]`;

async function writeFile(path: string, content: string): Promise<void> {
    await cockpit.spawn(["mkdir", "-p", "--", dirName(path)], root);
    // a file for secrets gets its mode first, and then keeps it
    if (holdsSecret(content)) {
        try {
            await cockpit.spawn(["sh", "-c", SECRET_MODE_SCRIPT, "sh", path], root);
        } catch (ex) {
            const why = (ex as cockpit.ProcessError).exit_status === SECRET_MODE_LINK
                ? cockpit.format(_("$0 is a symbolic link"), path)
                : errorMessage(ex);
            throw new Error(cockpit.format(_("The secret was not saved, because access to $0 could not be limited to root and systemd-network: $1"),
                                           path, why));
        }
    }
    // modify() replaces a file as it was read, and that way a file that is
    // there keeps its owner, its mode and its SELinux label
    await cockpit.file(path, { superuser: "require" }).modify(() => content);
}

/* Change the configuration of systemd-networkd and make it take effect */
export async function applyChanges(changes: FileChange[], options: ChangeOptions = {}): Promise<void> {
    const { created = [], removed = [], takenOver = [], restore = "", verify } = options;
    if (!created.every(validLinkName))
        throw new Error(_("The interface name is not valid."));
    if (!changes.every(c => isWritable(c.path)))
        throw new Error(_("This file cannot be changed here."));

    // a file here in its place would hide what every update brings
    const origins = await readOrigins().catch(ex => { logDebug("cannot tell where files are from", ex); return null });
    for (const { path } of changes) {
        const origin = origins?.get(path);
        if (origin?.state == "used")
            throw new Error(cockpit.format(_("$0 comes from the extension $1. A change here would stop its updates. Add a drop-in instead."), path, origin.extension));
    }

    await withRollback({
        owner: "cockpit-machined",
        name: "net",
        files: changes.map(c => c.path),
        save: saveStateScript(takenOver),
        restore: [...created.map(link => `networkctl delete ${quote(link)} 2>/dev/null || true`),
            ...(restore ? [restore] : []), reloadScript(takenOver)].join("\n"),
    }, async () => {
        await cockpit.spawn(["mkdir", "-p", DIRS.permanent, DIRS.transient], root);
        for (const change of changes) {
            if (change.content === null) {
                // and the directory of a drop-in, once it is empty
                // eslint-disable-next-line no-template-curly-in-string
                const script = 'rm -f -- "$1"; case "${1%/*}" in *.d) rmdir --ignore-fail-on-non-empty -- "${1%/*}" 2>/dev/null;; esac; true';
                await cockpit.spawn(["sh", "-c", script, "sh", change.path], root);
            } else {
                await writeFile(change.path, change.content);
            }
        }
        for (const link of removed)
            await cockpit.spawn(["networkctl", "delete", "--", link], root).catch(ex => logDebug("nothing to delete", ex));
        await cockpit.spawn(["networkctl", "reload"], root);
        // a failure here undoes the change
        await verify?.();
    });
}

/* Write a file as it was typed, or remove it with null as the content.
 * "removed" are the interfaces that go with it.  An interface that
 * systemd-networkd did not configure so far may be one that the file is for.
 */
export async function saveFile(path: string, content: string | null, removed: string[] = []): Promise<void> {
    const takenOver = content !== null && hasMatch(path, content)
        ? (await listLinks()).filter(l => !l.networkFile && (!path.endsWith(".network") || mayMatch(content, l)))
                .map(l => l.name)
        : [];
    await applyChanges([{ path, content }], { removed, takenOver, ...(content !== null ? { verify: () => verifyFiles([path]) } : {}) });
}

/* The path of a file below the directories of systemd-networkd, such as
 * "10-wan.network" or "10-wan.network.d/mtu.conf".
 */
export const relativePath = (path: string) => path.replace(/^.*\/systemd\/network\//, "");

/* Where the default routes of an interface go now, for IPv4 and IPv6.  One
 * that a router announced is announced again.
 */
export async function currentGateways(name: string): Promise<string[]> {
    const gateways = await Promise.all(["-4", "-6"].map(async family => {
        try {
            const routes: { gateway?: string, protocol?: string }[] = JSON.parse(await cockpit.spawn(["ip", "-j", family, "route", "show", "default", "dev", name], { err: "ignore" }));
            return routes.find(r => r.protocol != "ra")?.gateway ?? "";
        } catch (ex) {
            logDebug("no default route for", name, family, ex);
            return "";
        }
    }));
    return gateways.filter(Boolean);
}

/* The files below some directories whose names match a pattern.  A
 * directory that is not there has no files, and does not hide those of the
 * others.
 */
async function findFiles(dirs: string[], pattern: string): Promise<string[]> {
    const output = await cockpit.spawn(
        ["sh", "-c", 'find "$@" 2> /dev/null; true', "sh", ...dirs, "-type", "f", "-name", pattern],
        { err: "ignore", superuser: "try" })
            .catch(() => "");
    return output.split("\n").filter(Boolean);
}

/* The configuration files in the directories that this page writes to */
export async function listFiles(): Promise<string[]> {
    return (await findFiles(Object.values(DIRS), "*")).filter(f => /\.(network|netdev|link|conf)$/.test(f))
            .sort();
}

/* ... and those of them that no interface uses now.  The file for the
 * ports of a bridge is in use also while no port is there.
 */
export function unusedFiles(files: string[], links: Link[]): string[] {
    const used = new Set(links.flatMap(l => [...l.files, ...portFiles(l, files)]));
    return files.filter(f => !used.has(f));
}

/* The file with this name that systemd-networkd reads, or null when there
 * is none in any of its directories.
 */
export async function findFile(name: string): Promise<string | null> {
    const script = 'name=$1; shift; for dir; do [ ! -e "$dir/$name" ] || echo "$dir/$name"; done';
    const output = await cockpit.spawn(
        ["sh", "-c", script, "sh", name, DIRS.permanent, DIRS.transient, ...OTHER_DIRS], { err: "message", superuser: "try" });
    return output.split("\n").filter(Boolean)[0] ?? null;
}

/*
 * What systemd-networkd made of a change
 *
 * It takes the first file that matches an interface, and "networkctl
 * reload" says nothing about a file that it cannot use.  So after a change
 * the page looks: the interface is there, uses the file that was written for
 * it and did not fail with it, and so do its ports.
 */

/* How often to look, a second apart, while systemd-networkd is busy */
const VERIFY_TRIES = 5;
/* The states of an interface that it does not stay in */
const BUSY = ["pending", "initialized", "configuring"];

/* "problem" is what is wrong, and "wait" whether that may still change */
export interface Outcome { problem: string | null, wait: boolean }

export interface Expected {
    name: string;
    /* The change makes the interface */
    created: boolean;
    /* The file that was written for it */
    network: string;
    /* The file for its ports, and those of them with a full name */
    port: string;
    ports: string[];
}

/* Why what was written for an interface is not used: another file comes
 * first.  "master" is the bridge or bond that the interface was to join.
 */
function inTheWay(file: string, name: string, master: string | null): string {
    if (isNetplan(file)) {
        return cockpit.format(
            _("netplan configures $0 with $1, which overrides the settings made here. Change $0 in /etc/netplan instead."),
            name, file);
    }
    if (master) {
        return cockpit.format(
            _("$1 did not join $2, because $0 overrides the settings made here. Remove the settings of $1 or edit that file, then try again."),
            file, name, master);
    }
    return cockpit.format(_("$0 overrides the settings made here. Edit that file instead."), file);
}

function fileOutcome(link: Link, file: string, master: string | null): Outcome {
    if (link.networkFile != file) {
        return {
            problem: link.networkFile
                ? inTheWay(link.networkFile, link.name, master)
                : cockpit.format(_("systemd-networkd does not use $0 for $1. See its journal for details."), file, link.name),
            wait: true,
        };
    }
    if (link.setupState == "failed") {
        return {
            problem: cockpit.format(_("$0 failed with these settings. See the journal of systemd-networkd for details."), link.name),
            wait: false,
        };
    }
    return { problem: null, wait: BUSY.includes(link.setupState) };
}

export function linkOutcome(links: Link[], expected: Expected): Outcome {
    const link = links.find(l => l.name == expected.name);
    if (!link) {
        // an interface that was there and is gone has nothing to do with the change
        return expected.created
            ? { problem: cockpit.format(_("systemd-networkd did not create $0. See its journal for details."), expected.name), wait: true }
            : { problem: null, wait: false };
    }
    const outcomes = [fileOutcome(link, expected.network, null)];
    for (const port of expected.ports) {
        const portLink = links.find(l => l.name == port);
        if (portLink)
            outcomes.push(fileOutcome(portLink, expected.port, expected.name));
    }
    return outcomes.find(o => o.problem && !o.wait) ?? outcomes.find(o => o.problem) ??
        { problem: null, wait: outcomes.some(o => o.wait) };
}

/* A file that was written as it is: what uses it must not have failed with it */
export function filesOutcome(links: Link[], paths: string[]): Outcome {
    const users = links.filter(l => l.files.some(f => paths.includes(f)));
    const failed = users.find(l => l.setupState == "failed");
    if (failed) {
        return {
            problem: cockpit.format(_("$0 failed with these settings. See the journal of systemd-networkd for details."), failed.name),
            wait: false,
        };
    }
    return { problem: null, wait: users.some(l => BUSY.includes(l.setupState)) };
}

async function settle(look: (links: Link[]) => Outcome): Promise<void> {
    for (let tries = 1; ; tries++) {
        await sleep(1000);
        const { problem, wait } = look(await listLinks());
        if (!wait || tries >= VERIFY_TRIES) {
            if (problem)
                throw new Error(problem);
            return;
        }
    }
}

const verifyFiles = (paths: string[]) => settle(links => filesOutcome(links, paths));

/*
 * The settings of an interface that this page has fields for
 */

export type AddressMethod = "dhcp" | "manual" | "none";

/* Which addresses to ask for with DHCP: "yes" is both kinds */
export type Dhcp = "ipv4" | "ipv6" | "yes";

/* A route as ip-route writes it: "network [via gateway] [metric N]
 * [table T] [scope S] [onlink]".  What is not set is left out.
 */
export interface Route {
    destination: string;
    gateway: string;
    metric?: string;
    /* A number, or a name such as "main" */
    table?: string;
    /* global, site, link or host */
    scope?: string;
    /* The gateway is reached on the link, whatever its address */
    onlink?: boolean;
    /* What the route has besides, and there is no field for: "Key=Value"
     * of a [Route] section, or route attributes of NetworkManager.  It is
     * written again as it was.
     */
    extra?: string[];
}

export const ROUTE_SCOPES = ["global", "site", "link", "host"];

export interface LinkSettings {
    method: AddressMethod;
    /* There is no field for this.  It is kept as a file has it. */
    dhcp: Dhcp;
    /* As "address/prefix" */
    addresses: string[];
    /* For IPv4 and IPv6.  NetworkManager only has one for each. */
    gateways: string[];
    dns: string[];
    mtu: string;
    /* Hand out addresses to others, and let them out through this host */
    dhcpServer: boolean;
    nat: boolean;
    /* For a bridge or bond: names or patterns of the interfaces to attach */
    ports: string[];
    /* For a bridge that keeps VLANs apart: those that it and its ports carry
     * with a tag, such as "10" or "20-29".  null for one that does not.
     */
    vlans: string[] | null;
    /* What else its file says about VLANs, such as another one for what has
     * no tag.  There is no field for this.  It is kept as a file has it.
     */
    vlanLines: string[];
    /* More routes than the one to the gateway */
    routes: Route[];
}

/* What to make: a bridge, a bond of several interfaces, or a VLAN on one */
export type NewLink =
    { kind: "bridge" } |
    { kind: "bond", mode: string } |
    { kind: "vlan", id: number, parent: Link };

export const BOND_MODES = ["active-backup", "802.3ad", "balance-rr", "balance-xor", "broadcast", "balance-tlb", "balance-alb"];

export const defaultLinkSettings = (): LinkSettings => ({
    method: "manual", dhcp: "ipv4", addresses: [], gateways: [], dns: [], mtu: "", dhcpServer: false, nat: false, ports: [], vlans: null, vlanLines: UNTAGGED, routes: []
});

/* The lines of a file that set something.  "index" counts the sections,
 * to tell two with the same name apart.
 */
interface Entry { section: string, index: number, key: string, value: string }

function iniEntries(text: string): Entry[] {
    // a "\" at the end of a line continues it, past comments
    const joined = text.replace(/^[ \t]*[#;].*\n?/gm, "").replace(/\\\n/g, " ");
    const entries: Entry[] = [];
    let section = "";
    let index = 0;
    for (const raw of joined.split("\n")) {
        const line = raw.trim();
        const header = line.match(/^\[(.+)\]$/);
        const setting = line.match(/^([A-Za-z0-9]+)\s*=\s*(.*)$/);
        if (header) {
            section = header[1];
            index++;
        } else if (setting) {
            entries.push({ section, index, key: setting[1], value: setting[2] });
        }
    }
    return entries;
}

/* The values of a setting.  Nothing as the value forgets those before it,
 * as it does for systemd.
 */
export function iniValues(text: string, section: string, key: string): string[] {
    let values: string[] = [];
    for (const entry of iniEntries(text)) {
        if (entry.section == section && entry.key == key)
            values = entry.value ? [...values, entry.value] : [];
    }
    return values;
}

/*
 * Which interfaces a .network file is for
 *
 * Its [Match] section says that, with lists of shell patterns, and a "!"
 * before a list for all but those.  Each setting has to match, and a file
 * without any is for every interface.  The page can tell for the settings
 * below; for the others, such as Path= or Host=, it cannot, and takes it
 * that they match.
 */

/* What a setting of [Match] is compared with */
const MATCHED: Record<string, (link: Link) => string> = {
    Name: link => link.name,
    Type: link => link.type,
    Kind: link => link.kind,
    Driver: link => link.driver,
    MACAddress: link => link.mac,
};

function globMatch(pattern: string, value: string): boolean {
    let regexp = "";
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        const close = c == "[" ? pattern.indexOf("]", i + 2) : -1;
        if (c == "*") {
            regexp += ".*";
        } else if (c == "?") {
            regexp += ".";
        } else if (close > 0) {
            const set = pattern.slice(i + 1, close);
            regexp += "[" + (set[0] == "!" ? "^" + set.slice(1) : set).replace(/[\\\]]/g, "\\$&") + "]";
            i = close;
        } else {
            regexp += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp("^" + regexp + "$").test(value);
}

/* The values of each setting of [Match], as systemd puts lists together */
function matchLists(text: string): Map<string, string[]> {
    const lists = new Map<string, string[]>();
    for (const entry of iniEntries(text).filter(e => e.section == "Match"))
        lists.set(entry.key, entry.value ? [...lists.get(entry.key) ?? [], ...entry.value.split(/\s+/).filter(Boolean)] : []);
    return lists;
}

/* Could the file with this content be for the interface? */
export function mayMatch(text: string, link: Link): boolean {
    for (const [key, list] of matchLists(text)) {
        const value = MATCHED[key];
        if (!value || list.length == 0)
            continue;
        const invert = list[0].startsWith("!");
        const patterns = invert ? [list[0].slice(1), ...list.slice(1)] : list;
        const found = patterns.some(p => key == "MACAddress" ? p.toLowerCase() == value(link).toLowerCase() : globMatch(p, value(link)));
        if (found == invert)
            return false;
    }
    return true;
}

/* Does a file decide which interfaces systemd-networkd configures: a
 * .network file, or a drop-in for one with a [Match] section of its own?
 */
export const hasMatch = (path: string, text: string) =>
    path.endsWith(".network") || (/\.network\.d\/[^/]+\.conf$/.test(path) && /^\s*\[Match\]\s*$/m.test(text));

/* ... and if so, can the page tell for which?  When it cannot, the undo
 * puts back the addresses of every interface that systemd-networkd does
 * not configure now.  A drop-in adds to the file that it is for, which the
 * page does not look at here.
 */
export function matchUnclear(path: string, text: string): boolean {
    if (!hasMatch(path, text))
        return false;
    return !path.endsWith(".network") || [...matchLists(text).keys()].some(key => !MATCHED[key]);
}

export function parseRoutes(text: string): Route[] {
    const routes = new Map<number, Route>();
    for (const entry of iniEntries(text)) {
        if (entry.section != "Route")
            continue;
        const route = routes.get(entry.index) ?? { destination: "", gateway: "" };
        if (entry.key == "Destination")
            route.destination = entry.value;
        else if (entry.key == "Gateway")
            route.gateway = entry.value;
        else if (entry.key == "Metric")
            route.metric = entry.value;
        else if (entry.key == "Table")
            route.table = entry.value;
        else if (entry.key == "Scope")
            route.scope = entry.value;
        else if (entry.key == "GatewayOnLink" && ["yes", "no"].includes(truth(entry.value)))
            route.onlink = truth(entry.value) == "yes";
        else
            route.extra = [...route.extra ?? [], `${entry.key}=${entry.value}`];
        routes.set(entry.index, route);
    }
    return [...routes.values()].filter(r => r.destination).map(r => r.onlink === false ? withoutKey(r, "onlink") : r);
}

const withoutKey = <T extends object>(object: T, key: keyof T): T => {
    const copy = { ...object };
    delete copy[key];
    return copy;
};

/* The lines of a [Route] section */
export const routeLines = (route: Route) => [
    "Destination=" + route.destination,
    ...route.gateway ? ["Gateway=" + route.gateway] : [],
    ...route.metric ? ["Metric=" + route.metric] : [],
    ...route.table ? ["Table=" + route.table] : [],
    ...route.scope ? ["Scope=" + route.scope] : [],
    ...route.onlink ? ["GatewayOnLink=yes"] : [],
    ...route.extra ?? [],
];

/* What routes that were typed again had besides: the same route as before
 * keeps it.
 */
export function keepRouteExtras(routes: Route[], before: Route[]): Route[] {
    const same = (a: Route, b: Route) => a.destination == b.destination && a.gateway == b.gateway && (a.table ?? "") == (b.table ?? "");
    return routes.map(r => {
        const old = before.find(b => same(r, b));
        return old?.extra?.length ? { ...r, extra: old.extra } : r;
    });
}

const truth = (value: string) => {
    const lower = value.toLowerCase();
    if (["yes", "true", "1", "on"].includes(lower))
        return "yes";
    return ["no", "false", "0", "off"].includes(lower) ? "no" : value;
};

const isYes = (value: string | undefined) => !!value && ["yes", "ipv4", "both"].includes(truth(value));

function parseDhcp(value: string | undefined): Dhcp | null {
    const kind = truth(value ?? "").toLowerCase();
    if (kind == "yes" || kind == "both")
        return "yes";
    return kind == "ipv4" || kind == "ipv6" ? kind : null;
}

export function parseLinkSettings(network: string, port: string): LinkSettings {
    const one = (section: string, key: string) => iniValues(network, section, key).pop();
    const addresses = iniValues(network, "Network", "Address");
    const dhcp = parseDhcp(one("Network", "DHCP"));
    return {
        method: dhcp ? "dhcp" : addresses.length > 0 ? "manual" : "none",
        dhcp: dhcp ?? "ipv4",
        addresses,
        gateways: iniValues(network, "Network", "Gateway"),
        dns: iniValues(network, "Network", "DNS").flatMap(v => v.split(/\s+/)),
        mtu: one("Link", "MTUBytes") ?? "",
        dhcpServer: isYes(one("Network", "DHCPServer")),
        nat: isYes(one("Network", "IPMasquerade")),
        ports: iniValues(port, "Match", "Name").flatMap(v => v.split(/\s+/)),
        ...parseVlans(network),
        routes: parseRoutes(network),
    };
}

/* What an interface has now, as settings: for one that systemd-networkd
 * does not configure so far.  Only an address that was put there to stay
 * becomes one of the file; what came with a lease is asked for again.
 */
export function settingsFromState(link: Link, gateways: string[]): LinkSettings {
    const addresses = link.addresses.filter(a => a.scope != "link" && a.scope != "host");
    const fixed = addresses.filter(a => a.permanent);
    const leased4 = addresses.some(a => !a.permanent && !a.address.includes(":"));
    const leased6 = addresses.some(a => !a.permanent && a.address.includes(":"));
    const method = fixed.length > 0 ? "manual" : leased4 || leased6 ? "dhcp" : "none";
    return {
        ...defaultLinkSettings(),
        method,
        dhcp: leased4 && leased6 ? "yes" : leased6 ? "ipv6" : "ipv4",
        addresses: fixed.map(a => `${a.address}/${a.prefix}`),
        // taking over an interface must not cost it its default route
        gateways: gateways.filter(g => fixed.some(a => isV6(a.address) == isV6(g))),
    };
}

export function formatNetdev(name: string, create: NewLink): string {
    const lines = [MARK, "[NetDev]", "Name=" + name, "Kind=" + create.kind];
    if (create.kind == "vlan")
        lines.push("", "[VLAN]", "Id=" + create.id);
    if (create.kind == "bond")
        lines.push("", "[Bond]", "Mode=" + create.mode, "MIIMonitorSec=1s");
    return lines.join("\n") + "\n";
}

const separatesVlans = (netdev: string) => isYes(iniValues(netdev, "Bridge", "VLANFiltering").pop());

/* The file of a bridge with that setting changed.  systemd-networkd leaves
 * an interface that is there as it is when its file says nothing, so this
 * writes "no" as well.
 */
export function withVlans(netdev: string, on: boolean): string {
    const rest = netdev.replace(/^[ \t]*VLANFiltering[ \t]*=.*\n?/gm, "").replace(/\n*$/, "\n");
    const line = `[Bridge]\nVLANFiltering=${on ? "yes" : "no"}\n`;
    return /^\[Bridge\]$/m.test(rest) ? rest.replace(/^\[Bridge\]\n/m, line) : `${rest}\n${line}`;
}

/* What a bridge that keeps VLANs apart lets through, for itself and for its
 * ports.  What has no tag is VLAN 1 there, as the kernel has it.  This has to
 * be said: systemd-networkd removes what is not in the file.
 */
const UNTAGGED = ["PVID=1", "EgressUntagged=1"];

const formatVlans = ({ vlans, vlanLines }: LinkSettings) =>
    vlans ? ["", "[BridgeVLAN]", ...vlanLines, ...vlans.map(vlan => "VLAN=" + vlan)] : [];

function parseVlans(network: string): Pick<LinkSettings, "vlans" | "vlanLines"> {
    const entries = iniEntries(network).filter(e => e.section == "BridgeVLAN");
    const lines = entries.filter(e => e.key != "VLAN").map(e => `${e.key}=${e.value}`);
    return {
        vlans: entries.length > 0 ? iniValues(network, "BridgeVLAN", "VLAN") : null,
        vlanLines: lines.length > 0 ? lines : UNTAGGED,
    };
}

const fullName = (port: string) => !port.endsWith("*");
/* A pattern that the interface of a virtual machine can match */
const mayBeVm = (port: string) => port.startsWith("vt-") || "vt-".startsWith(port.slice(0, -1));

/* "kind" is what the interface is: "bridge", "bond", "vlan" and so on, or
 * "" for one that is not virtual and has a cable to wait for.
 */
export function formatNetwork(name: string, settings: LinkSettings, kind: string): string {
    const lines = [MARK, "[Match]", "Name=" + name, "", "[Link]"];
    // What says nothing about whether this host is online should not hold
    // up the boot: an interface without addresses, which never gets further
    // than having a carrier, and a bridge that only waits for guests.
    if (settings.method == "none" || (kind == "bridge" && !settings.ports.some(fullName)))
        lines.push("RequiredForOnline=no");
    if (settings.mtu)
        lines.push("MTUBytes=" + settings.mtu);

    lines.push("", "[Network]");
    if (kind)
        lines.push("ConfigureWithoutCarrier=yes");
    if (settings.method == "dhcp") {
        lines.push("DHCP=" + settings.dhcp);
    } else if (settings.method == "manual") {
        lines.push(...settings.addresses.map(a => "Address=" + a));
        lines.push(...settings.gateways.map(g => "Gateway=" + g));
    } else {
        // no addresses means none: also not the ones that IPv6 makes up by
        // itself or gets from a router
        lines.push("LinkLocalAddressing=no", "IPv6AcceptRA=no");
    }
    if (settings.method != "none")
        lines.push(...settings.dns.map(d => "DNS=" + d));
    if (settings.method == "manual" && settings.dhcpServer)
        lines.push("DHCPServer=yes");
    // only IPv4: "both" would turn on IPv6 forwarding for the whole host
    if (settings.method == "manual" && settings.nat)
        lines.push("IPMasquerade=ipv4");
    // Clients get the DNS servers that were asked for here.  Without any,
    // systemd-networkd hands out the ones that this host uses itself.
    const dns = settings.dns.filter(d => !d.includes(":"));
    if (settings.method == "manual" && settings.dhcpServer && dns.length > 0)
        lines.push("", "[DHCPServer]", "DNS=" + dns.join(" "));
    if (settings.method != "none") {
        for (const route of settings.routes)
            lines.push("", "[Route]", ...routeLines(route));
    }
    if (kind == "bridge")
        lines.push(...formatVlans(settings));
    return lines.join("\n") + "\n";
}

/* "10" or "20-29".  systemd takes a number with a zero in front as octal. */
const validVlans = (text: string) => {
    const [, first, last = first] = /^([1-9]\d{0,3})(?:-([1-9]\d{0,3}))?$/.exec(text) ?? [];
    return first !== undefined && Number(first) <= Number(last) && Number(last) <= 4094;
};

/* "key" is what the ports join: "Bridge" or "Bond".  A port does not hold
 * up the boot: whether the host is online is for its bridge or bond to say.
 */
export function formatPort(key: string, master: string, ports: string[], settings = defaultLinkSettings()): string {
    return [MARK, "[Match]", "Name=" + ports.join(" "), "", "[Link]", "RequiredForOnline=no", "",
        "[Network]", `${key}=${master}`, "LinkLocalAddressing=no", ...formatVlans(settings)].join("\n") + "\n";
}

/* The settings of a file that are gone when it is written again from what
 * the dialog has fields for, as "Key=Value".  "written" is that new file.
 */
export function lostSettings(text: string, written: string, ours: boolean): string[] {
    const facts = (file: string) => iniEntries(file).flatMap(
        e => (e.key == "DNS" ? e.value.split(/\s+/).filter(Boolean) : [e.value]).map(value => ({ ...e, value })));
    const id = (e: Entry) => [e.section, e.key, truth(e.value)].join("\n");
    const kept = new Set(facts(written).map(id));
    // what earlier versions of this page wrote for everything and now leave out
    const dropped = (e: Entry) =>
        (e.section == "Link" && e.key == "RequiredForOnline" && truth(e.value) == "no") ||
        (e.section == "DHCPServer" && e.key == "DNS" && e.value == "_server_address");
    return facts(text)
            // the new file is for the one interface, whatever the old one matched by name
            .filter(e => !(e.section == "Match" && e.key == "Name"))
            .filter(e => !(ours && dropped(e)))
            .filter(e => !kept.has(id(e)))
            .map(e => `${e.key}=${e.value}`);
}

/*
 * VLANs
 *
 * A VLAN only comes up when the interface below it asks for it, with VLAN=
 * in the file that configures that interface.  This page puts that into a
 * drop-in for the file.  A drop-in is for every interface that its file
 * matches, so it only goes onto a file that is for the one interface alone.
 */
const vlanDropin = (vlan: string) => `50-cockpit-vlan-${vlan}.conf`;

/* Is a .network file for this one interface and no other?  Then its
 * [Match] section has one Name= with that name, and nothing else.
 */
export function matchesOnly(text: string, name: string): boolean {
    const match = iniEntries(text).filter(e => e.section == "Match");
    return match.length == 1 && match[0].key == "Name" && match[0].value == name && !/[*?[\]!\s]/.test(name);
}

/* "parentText" is what the file that configures the parent says, with its
 * drop-ins.  That counts also for a file of this page, which may have been
 * edited as it is since.  "links" are all interfaces: no other may use the
 * file.
 */
export function vlanParentChange(vlan: string, parent: Link, persistence: Persistence, parentText: string, links: Link[] = []): FileChange {
    const file = parent.networkFile;
    if (!file) {
        throw new Error(cockpit.format(
            _("systemd-networkd does not manage $0. Edit its settings here first, then add the VLAN."), parent.name));
    }
    const shared = links.some(l => l.name != parent.name && l.networkFile == file);
    if (shared || !matchesOnly(parentText, parent.name)) {
        throw new Error(cockpit.format(
            _("$0 configures $1 and other interfaces, which would all get the VLAN. Edit the settings of $1 here first, then add the VLAN."),
            file, parent.name));
    }
    // what hangs on a file that is gone with the next boot is not there for good
    if (persistence == "permanent" && file == ourFile("transient", parent.name, ".network")) {
        throw new Error(cockpit.format(
            _("The settings of $0 are only kept until the next reboot. Save them permanently first, or add the VLAN until the next reboot."),
            parent.name));
    }
    return {
        path: filePath(persistence, `${baseName(file)}.d/${vlanDropin(vlan)}`),
        content: [MARK, "[Network]", "VLAN=" + vlan].join("\n") + "\n",
    };
}

/* The drop-ins for VLANs hang on the name of the file that configures the
 * interface below them.  When a file of this page takes over from another
 * one, they follow to it, or the VLANs are gone with the next boot or the
 * next time the interface is set up.  They are found by the file that was
 * used so far, which systemd-networkd tells.
 */
async function followVlans(link: Link, persistence: Persistence): Promise<FileChange[]> {
    const from = baseName(link.networkFile);
    const to = baseName(ourFile(persistence, link.name, ".network"));
    if (!from || from == to)
        return [];
    const dirsOf = (file: string) => Object.values(DIRS).map(dir => `${dir}/${file}.d`);
    const dropinsOf = (file: string) => findFiles(dirsOf(file), vlanDropin("*"));
    const there = (await dropinsOf(to)).map(baseName);
    const changes: FileChange[] = [];
    for (const dropin of await dropinsOf(from)) {
        const content = await readFile(dropin);
        if (persistence == "transient") {
            // the old file is back in charge after the next boot, and needs them then
            changes.push({ path: filePath("transient", `${to}.d/${baseName(dropin)}`), content });
            continue;
        }
        // On the file of this page until the next boot they are copies, see
        // above.  What is still on the file that was in charge before says
        // how long they are for, and moves along as well.
        let original = { path: dropin, content };
        if (from == baseName(ourFile("transient", link.name, ".network"))) {
            const skip = [...dirsOf(from), ...dirsOf(to)];
            const kept = (await findFiles(Object.values(DIRS), baseName(dropin)))
                    .find(f => persistenceOf(f) == "permanent" && !skip.includes(dirName(f)));
            if (kept) {
                original = { path: kept, content: await readFile(kept) };
                changes.push({ path: dropin, content: null });
            }
        }
        if (!there.includes(baseName(dropin)))
            changes.push({ path: filePath(persistenceOf(original.path), `${to}.d/${baseName(dropin)}`), content: original.content });
        changes.push({ path: original.path, content: null });
    }
    return changes;
}

/*
 * What is typed into the dialog for an interface
 */

export function validLinkName(name: string): boolean {
    // systemd refuses names of digits only, and two that mean something else to the kernel
    return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$/.test(name) && !/^[0-9]+$/.test(name) && name != "all" && name != "default";
}

/* A name, or the start of one with "*" for the rest */
export const validLinkPattern = (pattern: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}\*?$/.test(pattern);

const ipv4 = (value: string) => {
    const parts = value.split(".");
    return parts.length == 4 && parts.every(p => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255);
};

/* Eight groups of up to four hex digits, of which "::" stands for one or
 * more that are zero, once; the last two can be an IPv4 address.
 */
function ipv6(value: string): boolean {
    const halves = value.split("::");
    if (halves.length > 2)
        return false;
    const groups = halves.flatMap(half => half == "" ? [] : half.split(":"));
    let count = 0;
    for (const [i, group] of groups.entries()) {
        if (i == groups.length - 1 && group.includes(".") && !value.endsWith("::") && ipv4(group))
            count += 2;
        else if (/^[0-9a-fA-F]{1,4}$/.test(group))
            count += 1;
        else
            return false;
    }
    return halves.length == 2 ? count <= 7 : count == 8;
}

export const validAddress = (value: string) => ipv4(value) || ipv6(value);
export const isV6 = (address: string) => address.includes(":");

export function validPrefixedAddress(value: string): boolean {
    const [address, prefix, ...rest] = value.split("/");
    return rest.length == 0 && validAddress(address) && /^\d{1,3}$/.test(prefix ?? "") &&
        Number(prefix) <= (address.includes(":") ? 128 : 32);
}

/* Routes as they are typed: "network [via gateway] [metric N] [table T]
 * [scope S] [onlink]", with commas between them.  null when something else
 * was typed.
 */
export function parseRouteList(value: string): Route[] | null {
    const routes: Route[] = [];
    for (const entry of value.split(",").map(r => r.trim())
            .filter(Boolean)) {
        const [destination, ...words] = entry.split(/\s+/);
        const route: Route = { destination, gateway: "" };
        const seen = new Set<string>();
        while (words.length > 0) {
            const word = words.shift() as string;
            if (seen.has(word))
                return null;
            seen.add(word);
            if (word == "onlink") {
                route.onlink = true;
                continue;
            }
            const arg = words.shift();
            if (arg === undefined)
                return null;
            if (word == "via")
                route.gateway = arg;
            else if (word == "metric")
                route.metric = arg;
            else if (word == "table")
                route.table = arg;
            else if (word == "scope")
                route.scope = arg;
            else
                return null;
        }
        routes.push(route);
    }
    return routes;
}

export const formatRouteList = (routes: Route[]) =>
    routes.map(r => [
        r.destination,
        ...r.gateway ? ["via", r.gateway] : [],
        ...r.metric ? ["metric", r.metric] : [],
        ...r.table ? ["table", r.table] : [],
        ...r.scope ? ["scope", r.scope] : [],
        ...r.onlink ? ["onlink"] : [],
    ].join(" ")).join(", ");

export function validRoute(route: Route): boolean {
    const v6 = route.destination.includes(":");
    return validPrefixedAddress(route.destination) &&
        (!route.gateway || (validAddress(route.gateway) && route.gateway.includes(":") == v6)) &&
        (route.metric === undefined || (/^\d{1,10}$/.test(route.metric) && Number(route.metric) < 2 ** 32)) &&
        (route.table === undefined || /^(\d{1,10}|[A-Za-z][A-Za-z0-9_-]{0,31})$/.test(route.table)) &&
        (route.scope === undefined || ROUTE_SCOPES.includes(route.scope)) &&
        !(route.onlink && !route.gateway);
}

export const routesHint = () => _("Enter routes such as 10.0.0.0/8 via 192.0.2.1 metric 100, separated by commas. Options: table, scope (global, site, link or host) and onlink.");

/* What is wrong with settings, by the field of the dialog that it is in.
 * Only what ends up in a file is looked at.
 */
export function settingsErrors(settings: LinkSettings): Record<string, string> {
    const errors: Record<string, string> = {};
    if (settings.method == "manual") {
        if (settings.addresses.length == 0 || !settings.addresses.every(validPrefixedAddress))
            errors.addresses = _("Enter addresses with a prefix length, such as 10.0.20.1/24.");
        if (!settings.gateways.every(validAddress))
            errors.gateway = _("Enter IP addresses, separated by commas.");
    }
    if (settings.method != "none") {
        if (!settings.dns.every(validAddress))
            errors.dns = _("Enter IP addresses, separated by commas.");
        if (!settings.routes.every(validRoute))
            errors.routes = routesHint();
    }
    if (!settings.ports.every(validLinkPattern))
        errors.ports = _("Enter interface names. A * is only allowed at the end.");
    if (settings.mtu && !(/^\d+$/.test(settings.mtu) && Number(settings.mtu) >= 68 && Number(settings.mtu) <= 65535))
        errors.mtu = _("Enter a number from 68 to 65535.");
    if (settings.vlans && !settings.vlans.every(validVlans))
        errors.vlans = _("Enter numbers from 1 to 4094 or ranges such as 20-29.");
    else if (settings.vlans && settings.ports.some(p => !fullName(p) && (settings.vlans?.length || mayBeVm(p))))
        // this file would come before the one that puts a virtual machine on its VLAN
        errors.ports = settings.vlans.length > 0
            ? _("Enter full interface names, without *, when the bridge carries tagged VLANs. Attach VMs on the Virtual machines page.")
            : _("Leave out VMs (vt-*) when the bridge keeps VLANs apart. Attach them on the Virtual machines page.");
    return errors;
}

/* The fields of the dialog for an interface, as they were typed */
export interface LinkForm {
    name: string;
    vlanId: string;
    method: AddressMethod;
    dhcp: Dhcp;
    addresses: string;
    gateway: string;
    dns: string;
    mtu: string;
    dhcpServer: boolean;
    nat: boolean;
    ports: string;
    vlanAware: boolean;
    vlans: string;
    vlanLines?: string[] | undefined;
    routes: string;
}

/* Turn what was typed into settings, or say what is wrong with it, by
 * field.  "create" is the kind of interface to make, "kind" what the
 * interface is or will be, and "taken" are the names that are in use.
 * "before" are the routes as they were read: what they have besides the
 * fields stays with them.
 */
export function readLinkForm(
    form: LinkForm,
    create: NewLink["kind"] | null,
    kind: string,
    taken: string[],
    before: Route[] = []
): { settings: LinkSettings | null, errors: Record<string, string> } {
    const typed = parseRouteList(form.routes);
    const routes = typed && keepRouteExtras(typed, before);
    const settings: LinkSettings = {
        method: form.method,
        dhcp: form.dhcp,
        addresses: words(form.addresses),
        gateways: words(form.gateway),
        dns: words(form.dns),
        mtu: form.mtu.trim(),
        dhcpServer: form.dhcpServer,
        nat: form.nat,
        ports: kind == "bridge" || kind == "bond" ? words(form.ports) : [],
        vlans: kind == "bridge" && form.vlanAware ? words(form.vlans) : null,
        vlanLines: form.vlanLines ?? UNTAGGED,
        routes: routes ?? [],
    };
    const errors = settingsErrors(settings);
    if (form.method != "none" && !routes)
        errors.routes = routesHint();
    if (create && !validLinkName(form.name))
        errors.name = _("Use letters, digits, dashes, dots and underscores, up to 15 characters. Names with only digits, \"all\" and \"default\" are not allowed.");
    else if (create && taken.includes(form.name))
        errors.name = _("An interface with this name already exists.");
    if (create == "vlan" && !(/^\d+$/.test(form.vlanId) && Number(form.vlanId) >= 1 && Number(form.vlanId) <= 4094))
        errors.vlanId = _("Enter a number from 1 to 4094.");
    return { settings: Object.keys(errors).length == 0 ? settings : null, errors };
}

/*
 * Reading and writing the settings of an interface
 */

export interface FoundSettings {
    settings: LinkSettings;
    /* Where they are kept, or would be */
    persistence: Persistence;
    /* The file that they were read from, or "" when they are what the
     * interface has now, and whether it is a file of this page
     */
    file: string;
    ours: boolean;
    /* Settings of that file that there is no field for, as "Key=Value".
     * They are not in the file that this page writes.
     */
    lost: string[];
}

/* What this page wrote to make an interface, or "" */
const readNetdev = async (name: string) =>
    await readFile(ourFile("transient", name, ".netdev")).catch(() => "") ||
    await readFile(ourFile("permanent", name, ".netdev")).catch(() => "");

/* The settings of an interface for the dialog: what this page wrote for it
 * earlier, or else what the file of someone else says that configures it,
 * or else what it has now.
 */
export async function readLinkSettings(link: Link): Promise<FoundSettings> {
    // the file that made the bridge can say so alone
    const vlans = link.kind == "bridge" && separatesVlans(await readNetdev(link.name)) ? [] : null;
    const found = (text: string, port: string, persistence: Persistence, file: string, ours: boolean) => {
        const settings = parseLinkSettings(text, port);
        settings.vlans ??= vlans;
        return { settings, persistence, file, ours, lost: lostSettings(text, formatNetwork(link.name, settings, link.kind), ours) };
    };
    for (const persistence of BOTH) {
        const file = ourFile(persistence, link.name, ".network");
        const text = await readFile(file).catch(() => "");
        if (text) {
            // ports that were added for good are ports as well
            const port = await readFile(ourFile(persistence, link.name, "-port.network")).catch(() => "") ||
                await readFile(ourFile("permanent", link.name, "-port.network")).catch(() => "");
            return found(text, port, persistence, file, true);
        }
    }
    const other = link.networkFile ? await readFile(link.networkFile).catch(() => "") : "";
    if (other)
        return found(other, "", "permanent", link.networkFile, false);
    return {
        settings: { ...settingsFromState(link, await currentGateways(link.name)), vlans },
        persistence: "permanent",
        file: "",
        ours: false,
        lost: [],
    };
}

/* The file that keeps settings of this page for an interface from being
 * used, because systemd-networkd uses it for the interface now and it comes
 * first; "" when there is none.
 */
export function fileInTheWay(link: Link, persistence: Persistence): string {
    const used = link.networkFile;
    if (!used || BOTH.some(p => used == ourFile(p, link.name, ".network")))
        return "";
    return baseName(used) < baseName(ourFile(persistence, link.name, ".network")) ? used : "";
}

/* Write the settings of an interface, and with "create", make it first.
 * "kind" is what the interface is: "bridge", "bond", "vlan" and so on, or
 * "" for one that is not virtual.
 */
export async function saveLink(
    name: string,
    settings: LinkSettings,
    persistence: Persistence,
    create: NewLink | null,
    kind: string
): Promise<void> {
    // The dialog has looked at all of this.  Here it is about what ends up
    // in files that systemd-networkd trusts, whoever calls.
    const invalid = Object.values(settingsErrors(settings))[0];
    if (invalid)
        throw new Error(invalid);
    if (!["ipv4", "ipv6", "yes"].includes(settings.dhcp) ||
        (create?.kind == "bond" && !BOND_MODES.includes(create.mode)) ||
        (create?.kind == "vlan" && !(Number.isInteger(create.id) && create.id >= 1 && create.id <= 4094)))
        throw new Error(_("An interface setting is not valid."));
    if (create ? !validLinkName(name) : !/^[^\s/]{1,15}$/.test(name))
        throw new Error(_("The interface name is not valid."));

    const links = await listLinks();
    const link = links.find(l => l.name == name);
    if (create && link)
        throw new Error(cockpit.format(_("The interface $0 already exists."), name));

    const network = ourFile(persistence, name, ".network");
    const port = ourFile(persistence, name, "-port.network");
    const hasPorts = (kind == "bridge" || kind == "bond") && settings.ports.length > 0;
    const changes: FileChange[] = [
        { path: network, content: formatNetwork(name, settings, kind) },
        { path: port, content: hasPorts ? formatPort(kind == "bond" ? "Bond" : "Bridge", name, settings.ports, settings) : null },
    ];
    let restore = "";
    if (create) {
        const made = formatNetdev(name, create);
        changes.push({ path: ourFile(persistence, name, ".netdev"), content: settings.vlans ? withVlans(made, true) : made });
        if (create.kind == "vlan") {
            const parent = links.find(l => l.name == create.parent.name) ?? create.parent;
            const file = parent.networkFile;
            const dropins = parent.files.filter(f => file && dirName(f).endsWith("/" + baseName(file) + ".d"));
            let text = "";
            for (const f of file ? [file, ...dropins] : [])
                text += await readFile(f).catch(() => "") + "\n";
            changes.push(vlanParentChange(name, parent, persistence, text, links));
        }
    } else if (link) {
        changes.push(...await followVlans(link, persistence));
        // the routes that were in a drop-in for the file so far are among the settings now
        if (link.networkFile && !BOTH.some(p => link.networkFile == ourFile(p, name, ".network"))) {
            for (const p of persistence == "permanent" ? BOTH : ["transient" as const]) {
                const path = routesDropin(p, link.networkFile);
                if (await readFile(path).catch(() => ""))
                    changes.push({ path, content: null });
            }
        }
    }
    const netdev = create ? "" : await readNetdev(name);
    if (kind == "bridge" && netdev && separatesVlans(netdev) != !!settings.vlans) {
        changes.push({ path: ourFile(persistence, name, ".netdev"), content: withVlans(netdev, !!settings.vlans) });
        // the old file may say nothing about it, and then systemd-networkd leaves it as it is
        restore = `ip link set dev ${quote(name)} type bridge vlan_filtering ${settings.vlans ? 0 : 1} || true`;
    }
    // Ports that are there for good do not go away with a file for until the next boot
    if (persistence == "transient") {
        const kept = parseLinkSettings("", await readFile(ourFile("permanent", name, "-port.network")).catch(() => "")).ports;
        if (kept.some(p => !settings.ports.includes(p)))
            throw new Error(_("Ports that were added permanently can only be removed permanently."));
    }
    // What is permanent now should not have something older on top of it.
    // An interface that was made until the next boot stays as well.
    if (persistence == "permanent") {
        const temporary = await readFile(ourFile("transient", name, ".netdev")).catch(() => "");
        if (temporary && !restore)
            changes.push({ path: ourFile("permanent", name, ".netdev"), content: temporary });
        for (const suffix of [".network", "-port.network", ".netdev"])
            changes.push({ path: ourFile("transient", name, suffix), content: null });
        // and so does what asks for it as a VLAN, in a drop-in for the interface below
        const kept = await findFiles([DIRS.permanent], vlanDropin(name));
        for (const dropin of await findFiles([DIRS.transient], vlanDropin(name))) {
            if (baseName(dirName(dropin)).startsWith(PREFIX.transient)) {
                // a copy of what is there for good, see followVlans()
                if (kept.length > 0)
                    continue;
                throw new Error(
                    _("The settings of the parent interface are only kept until the next reboot. Save them permanently first."));
            }
            changes.push(
                { path: filePath("permanent", relativePath(dropin)), content: await readFile(dropin) },
                { path: dropin, content: null });
        }
    }

    // What systemd-networkd did not configure so far has its addresses from
    // someone else.  The undo has to put those back by itself.  A pattern
    // for ports takes the interfaces that it matches now, and a look at the
    // outcome is for those as well.
    const matched = (l: Link) => l.name != name && settings.ports.some(p => p == l.name || (!fullName(p) && l.name.startsWith(p.slice(0, -1))));
    const takenPorts = hasPorts ? links.filter(l => !l.networkFile && matched(l)).map(l => l.name) : [];
    const ports = hasPorts ? [...new Set([...settings.ports.filter(fullName), ...takenPorts])] : [];
    const foreign = (candidate: string) => links.some(l => l.name == candidate && !l.networkFile);
    await applyChanges(changes, {
        created: create ? [name] : [],
        takenOver: [...new Set([...(create ? [] : [name]), ...ports])].filter(foreign),
        restore,
        verify: () => settle(now => linkOutcome(now, { name, created: !!create, network, port, ports })),
    });
}

/*
 * Routes in a drop-in
 *
 * When a .network file that is not of this page configures an interface and
 * comes before a file of this page, as one that comes with the image of the
 * host does, routes can still be added to it with a drop-in.  A drop-in
 * cannot change or remove the routes of the file itself.  One in /etc hides
 * one of the same name in /run, so the two have names of their own.
 */
const ROUTES_DROPIN: Record<Persistence, string> = { permanent: "50-cockpit-routes.conf", transient: "40-cockpit-routes.conf" };

export const routesDropin = (persistence: Persistence, networkFile: string) =>
    filePath(persistence, relativePath(networkFile) + ".d/" + ROUTES_DROPIN[persistence]);

const isRoutesDropin = (path: string) => Object.values(ROUTES_DROPIN).includes(baseName(path));

export const formatRoutesDropin = (routes: Route[]) =>
    [MARK, ...routes.flatMap(r => ["", "[Route]", ...routeLines(r)])].join("\n") + "\n";

export interface FoundRoutes {
    /* The routes of this page, and where they are kept */
    routes: Route[];
    persistence: Persistence;
    /* Those of the file and of its other drop-ins, which stay as they are */
    fixed: Route[];
    /* Whether there are routes of this page kept for good */
    permanent: boolean;
    /* The file is for other interfaces as well: a drop-in would give all of
     * them the routes
     */
    shared: boolean;
}

/* Is a .network file for this interface alone, by its name or its MAC
 * address, whatever else it asks for, and does no other interface use it now?
 */
export function fileForOne(text: string, link: Link, links: Link[]): boolean {
    const matches = (key: string) => iniEntries(text).filter(e => e.section == "Match" && e.key == key);
    const names = matches("Name");
    const macs = [...matches("MACAddress"), ...matches("PermanentMACAddress")];
    const byName = names.length == 1 && names[0].value == link.name && !/[*?[\]!\s]/.test(link.name);
    const byMac = names.length == 0 && macs.length == 1 && !!link.mac && macs[0].value.toLowerCase() == link.mac.toLowerCase();
    return (byName || byMac) && !links.some(l => l.name != link.name && l.networkFile == link.networkFile);
}

const sameRoute = (a: Route, b: Route) => formatRouteList([a]) == formatRouteList([b]);

/* What goes into a drop-in when the routes of an interface are all that was
 * changed; null when something else was as well, or a route of the file
 * itself, or nothing: then the interface needs a file of its own.
 */
export function routesToAdd(before: LinkSettings, after: LinkSettings, found: FoundRoutes): Route[] | null {
    const rest = ({ method, dhcp, addresses, gateways, dns, mtu, dhcpServer, nat, ports, vlans }: LinkSettings) =>
        JSON.stringify([method, dhcp, addresses, gateways, dns, mtu, dhcpServer, nat, ports, vlans]);
    if (found.shared || rest(before) != rest(after) || !found.fixed.every(r => after.routes.some(a => sameRoute(a, r))))
        return null;
    const added = after.routes.filter(r => !found.fixed.some(f => sameRoute(f, r)));
    return formatRouteList(added) == formatRouteList(found.routes) ? null : added;
}

export async function readDropinRoutes(link: Link, links: Link[]): Promise<FoundRoutes> {
    const read = (path: string) => readFile(path).catch(() => "");
    const transient = await read(routesDropin("transient", link.networkFile));
    const permanent = await read(routesDropin("permanent", link.networkFile));
    let fixed: Route[] = [];
    for (const path of link.files.filter(f => f == link.networkFile || dirName(f).endsWith("/" + baseName(link.networkFile) + ".d")))
        if (!isRoutesDropin(path))
            fixed = [...fixed, ...parseRoutes(await read(path))];
    return {
        // the routes of both apply: until the next boot, those of both are shown and kept
        routes: [...parseRoutes(permanent), ...parseRoutes(transient)],
        persistence: transient ? "transient" : "permanent",
        fixed,
        permanent: !!permanent,
        shared: !fileForOne(await read(link.networkFile), link, links),
    };
}

/* Keep the routes of this page for an interface in a drop-in for the file
 * that configures it
 */
export async function saveDropinRoutes(link: Link, routes: Route[], persistence: Persistence): Promise<void> {
    if (!link.networkFile)
        throw new Error(cockpit.format(_("systemd-networkd has no file for $0."), link.name));
    if (!routes.every(validRoute))
        throw new Error(routesHint());
    const found = await readDropinRoutes(link, await listLinks());
    if (found.shared) {
        throw new Error(cockpit.format(
            _("$0 configures $1 and other interfaces, which would all get the routes."), link.networkFile, link.name));
    }
    if (persistence == "transient" && found.permanent)
        throw new Error(_("Routes that were added permanently can only be changed permanently."));
    const path = routesDropin(persistence, link.networkFile);
    const changes: FileChange[] = [{ path, content: routes.length > 0 ? formatRoutesDropin(routes) : null }];
    // what is permanent now should not have something older on top of it
    if (persistence == "permanent")
        changes.push({ path: routesDropin("transient", link.networkFile), content: null });
    await applyChanges(changes, {
        verify: () => settle(links => {
            const now = links.find(l => l.name == link.name);
            if (routes.length > 0 && now && !now.files.includes(path))
                return { problem: cockpit.format(_("systemd-networkd does not use $0 for $1."), path, link.name), wait: true };
            return filesOutcome(links, [path]);
        }),
    });
}

/* The drop-ins among `paths` that this page wrote: they have a name of it
 * and its mark.  The admin may have put others next to them.
 */
async function ownDropins(paths: string[]): Promise<string[]> {
    const own: string[] = [];
    for (const path of paths) {
        if (/^[0-9]+-cockpit-[^/]*\.conf$/.test(baseName(path)) &&
            (await readFile(path).catch(() => "")).split("\n").some(line => line.trim() == MARK))
            own.push(path);
    }
    return own;
}

/* The VLANs of this page that are on an interface, by the drop-ins that
 * hang on its files, and those drop-ins.  A drop-in whose VLAN is not made
 * by a file of this page anymore is a leftover and only counts as a file.
 */
async function vlansOn(link: Link): Promise<{ vlans: string[], dropins: string[] }> {
    const dirsOf = (file: string) => Object.values(DIRS).map(dir => `${dir}/${baseName(file)}.d`);
    const dropins = await ownDropins(await findFiles(BOTH.flatMap(p => dirsOf(ourFile(p, link.name, ".network"))), "*.conf"));
    // an interface that goes away takes its VLANs along, whoever wrote the file that configures it
    const others = madeHere(link) && link.networkFile ? await ownDropins(await findFiles(dirsOf(link.networkFile), vlanDropin("*"))) : [];
    const made = (await findFiles(Object.values(DIRS), "*-cockpit-*.netdev"))
            .map(f => baseName(f).replace(/^[0-9]+-cockpit-/, "")
                    .replace(/\.netdev$/, ""));
    const vlans = [...dropins, ...others].map(d => baseName(d).match(/^50-cockpit-vlan-(.+)\.conf$/)?.[1])
            .filter((v): v is string => !!v && made.includes(v));
    return { vlans: [...new Set(vlans)], dropins };
}

/* Forget what this page configured for an interface, and remove it when
 * this page made it.
 */
export async function removeLink(link: Link): Promise<void> {
    // The VLANs on it would be gone with the next boot, or right now
    // with the interface, and their files would stay.
    const { vlans, dropins } = await vlansOn(link);
    if (vlans.length > 0) {
        throw new Error(cockpit.format(
            cockpit.ngettext("The VLAN $0 uses $1. Delete it first.", "The VLANs $0 use $1. Delete them first.", vlans.length),
            vlans.join(", "), link.name));
    }
    const changes: FileChange[] = dropins.map(path => ({ path, content: null }));
    // the interface below a VLAN should stop asking for it
    changes.push(...(await ownDropins(await findFiles(Object.values(DIRS), vlanDropin(link.name)))).map(path => ({ path, content: null })));
    for (const persistence of BOTH) {
        for (const suffix of [".network", "-port.network", ".netdev"])
            changes.push({ path: ourFile(persistence, link.name, suffix), content: null });
    }
    await applyChanges(changes, { removed: madeHere(link) ? [link.name] : [] });
}

/* The containers whose settings put them on a bridge, from what
 * "grep -H Bridge=" finds in their .nspawn files
 */
export function containersOnBridge(output: string, bridge: string): string[] {
    const bridges = new Map<string, string>();
    for (const line of output.split("\n")) {
        const found = line.match(/^(?:.*\/)?([^/]+)\.nspawn:\s*Bridge\s*=\s*(.*?)\s*$/);
        // the last one in a file is the one that counts
        if (found)
            bridges.set(found[1], found[2]);
    }
    return [...bridges].filter(entry => entry[1] == bridge).map(entry => entry[0])
            .sort();
}

/* What loses its network when a bridge or bond goes away: the interfaces
 * that are its ports now, and the containers that are set up to join it.
 * systemd-nspawn does not start a container whose bridge is not there.
 */
export async function linkUsers(link: Link, links: Link[]): Promise<{ ports: string[], containers: string[] }> {
    const ports = links.filter(l => l.master == link.index).map(l => l.name);
    if (link.kind != "bridge")
        return { ports, containers: [] };
    const output = await cockpit.spawn(
        ["sh", "-c", "grep -H -E '^[[:space:]]*Bridge[[:space:]]*=' /etc/systemd/nspawn/*.nspawn 2> /dev/null; true"],
        { err: "ignore", superuser: "try" })
            .catch(() => "");
    return { ports, containers: containersOnBridge(output, link.name) };
}

export async function networkManagerRuns(): Promise<boolean> {
    return cockpit.spawn(["systemctl", "is-active", "--quiet", "NetworkManager.service"], { err: "ignore" })
            .then(() => true, () => false);
}
