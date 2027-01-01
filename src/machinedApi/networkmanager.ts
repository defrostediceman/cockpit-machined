/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Interfaces that NetworkManager configures.  Their state and settings are
 * read from NetworkManager on D-Bus.  Changes go through nmcli, which keeps
 * the secrets of a connection as they are, and a checkpoint of
 * NetworkManager undoes them when they cut this page off from the host, as
 * the Networking page of Cockpit does.
 */

import cockpit from 'cockpit';

import { errorMessage, logDebug } from '../helpers';
import { type Persistence } from '../shared/rollback';
import { call, getAll, networkManager, str, num, type Props } from './client';
import {
    type Dhcp, type Link, type LinkSettings, type NewLink, type NmConnection, type NmDevice, type Route,
    BOND_MODES, defaultLinkSettings, isV6, listAllLinks, managerClash, managerOf, networkManagerRuns, settingsErrors, validLinkName,
} from './network';

const _ = cockpit.gettext;

const NM = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const DEVICE = NM + ".Device";
const ACTIVE = NM + ".Connection.Active";
const SETTINGS_CONNECTION = NM + ".Settings.Connection";

/* NM_DEVICE_TYPE_WIFI */
const WIFI = 2;
/* NM_DEVICE_STATE_* */
const DISCONNECTED = 30;
const PREPARE = 40;
export const ACTIVATED = 100;
/* NM_ACTIVATION_STATE_FLAG_EXTERNAL */
const EXTERNAL = 0x80;
/* NM_CHECKPOINT_CREATE_FLAG_DELETE_NEW_CONNECTIONS */
const DELETE_NEW_CONNECTIONS = 2;

/* How long a change may cut us off before NetworkManager undoes it, in seconds */
const ROLLBACK_AFTER = 30;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
const nmcli = (...args: string[]) => cockpit.spawn(["nmcli", ...args], root);
const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

/* Where images keep connections that the host only reads: a lasting
 * change writes a copy into /etc, which then hides what a newer image has.
 */
export const fromImage = (connection: NmConnection) => connection.file.startsWith("/usr/");

/* Connections made here are known by their names, as the files for
 * systemd-networkd are: "cockpit-br0", and "cockpit-br0-enp1s0" for a port
 */
const connectionId = (link: string, port?: string) => "cockpit-" + link + (port ? "-" + port : "");

/* Did this page make the interface, with NetworkManager? */
export const madeWithNm = (link: Link) =>
    managerOf(link) == "NetworkManager" && ["bridge", "bond", "vlan"].includes(link.kind) &&
    link.nm?.connection?.id == connectionId(link.name);

/* A connection that is kept in /run is gone at the next boot as well */
const isTemporary = (connection: Pick<NmConnection, "unsaved" | "file">) =>
    connection.unsaved || connection.file.startsWith("/run/");

async function readConnection(active: string): Promise<NmConnection | null> {
    if (!active || active == "/")
        return null;
    const props = await getAll(networkManager(), active, ACTIVE);
    const path = str(props, "Connection");
    if (!path || path == "/")
        return null;
    const settings = await getAll(networkManager(), path, SETTINGS_CONNECTION);
    return {
        path,
        uuid: str(props, "Uuid"),
        id: str(props, "Id"),
        type: str(props, "Type"),
        file: str(settings, "Filename"),
        unsaved: !!settings.Unsaved?.v,
        external: (num(props, "StateFlags") & EXTERNAL) != 0,
    };
}

/* What NetworkManager has, by the name of the interface */
export async function listNmDevices(): Promise<Map<string, NmDevice & { wifi: boolean }>> {
    const [paths] = await call<[string[]]>(networkManager(), NM_PATH, NM, "GetDevices");
    const devices = await Promise.all(paths.map(async path => {
        const props: Props = await getAll(networkManager(), path, DEVICE);
        let connection: NmConnection | null = null;
        try {
            connection = await readConnection(str(props, "ActiveConnection"));
        } catch (ex) {
            // it may be going away while we look
            logDebug("no connection for", path, ex);
        }
        return [str(props, "Interface"), {
            path,
            managed: !!props.Managed?.v,
            state: num(props, "State"),
            connection,
            wifi: num(props, "DeviceType") == WIFI,
        }] as const;
    }));
    return new Map(devices);
}

/* All interfaces, with what NetworkManager has for them when it runs */
export async function readNetwork(): Promise<{ links: Link[], networkd: boolean, networkManager: boolean }> {
    const [{ links, networkd }, nmRuns] = await Promise.all([listAllLinks(), networkManagerRuns()]);
    if (!nmRuns)
        return { links, networkd, networkManager: false };
    const devices = await listNmDevices().catch(ex => {
        logDebug("NetworkManager could not be read", ex);
        return new Map<string, NmDevice & { wifi: boolean }>();
    });
    return {
        links: links.map(link => {
            const device = devices.get(link.name);
            if (!device)
                return link;
            const { wifi, ...nm } = device;
            return { ...link, nm, ...(wifi && link.type == "ether" ? { type: "wlan" } : {}) };
        }),
        networkd,
        networkManager: true,
    };
}

/*
 * Settings
 *
 * What GetSettings gives: a{sa{sv}}, the values as variants.
 */

export type NmSettings = Record<string, Record<string, cockpit.Variant | undefined>>;

const value = (settings: NmSettings, section: string, key: string): unknown => settings[section]?.[key]?.v;
const text = (settings: NmSettings, section: string, key: string) => {
    const v = value(settings, section, key);
    return typeof v == "string" ? v : "";
};
type Entry = Record<string, cockpit.Variant | undefined>;
const entries = (settings: NmSettings, section: string, key: string): Entry[] => {
    const v = value(settings, section, key);
    return Array.isArray(v) ? v as Entry[] : [];
};

/* NetworkManager keeps IPv4 DNS servers as numbers in network byte order */
export const ipv4FromNumber = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255].join(".");

/* IPv6 addresses come as bytes, which Cockpit gives as base64 */
export function ipv6FromBytes(base64: string): string {
    const bytes = Array.from(atob(base64), c => c.charCodeAt(0));
    if (bytes.length != 16)
        return "";
    const groups = Array.from({ length: 8 }, (_unused, i) => ((bytes[2 * i] << 8) | bytes[2 * i + 1]).toString(16));
    // the longest run of zeros, of two groups or more, becomes "::"
    let best = { at: -1, length: 1 };
    for (let i = 0; i < 8;) {
        let j = i;
        while (j < 8 && groups[j] == "0")
            j++;
        if (j - i > best.length)
            best = { at: i, length: j - i };
        i = j == i ? i + 1 : j;
    }
    if (best.at < 0)
        return groups.join(":");
    return groups.slice(0, best.at).join(":") + "::" + groups.slice(best.at + best.length).join(":");
}

/* Route tables and scopes by name, as NetworkManager wants them: numbers */
const TABLES: Record<string, string> = { default: "253", main: "254", local: "255" };
const SCOPES: Record<string, string> = { global: "0", site: "200", link: "253", host: "254" };
const SCOPE_NAMES: Record<string, string> = Object.fromEntries(Object.entries(SCOPES).map(([k, v]) => [v, k]));

const KNOWN_ROUTE_KEYS = ["dest", "prefix", "next-hop", "metric", "table", "scope", "onlink"];

function routeFromNm(entry: Entry): Route {
    const v = (key: string) => entry[key]?.v;
    const route: Route = { destination: `${v("dest")}/${v("prefix")}`, gateway: typeof v("next-hop") == "string" ? v("next-hop") as string : "" };
    if (typeof v("metric") == "number" && v("metric") != -1)
        route.metric = String(v("metric"));
    if (typeof v("table") == "number")
        route.table = String(v("table"));
    if (typeof v("scope") == "number")
        route.scope = SCOPE_NAMES[String(v("scope"))] ?? String(v("scope"));
    if (v("onlink") === true)
        route.onlink = true;
    const extra = Object.keys(entry).filter(k => !KNOWN_ROUTE_KEYS.includes(k))
            .map(k => `${k}=${String(v(k))}`);
    if (extra.length > 0)
        route.extra = extra;
    return route;
}

/* A route as nmcli takes it: "destination [next-hop] [metric] [attribute=value ...]" */
export function routeToNm(route: Route): string {
    const words = [route.destination];
    if (route.gateway)
        words.push(route.gateway);
    if (route.metric)
        words.push(route.metric);
    if (route.table)
        words.push("table=" + (TABLES[route.table] ?? route.table));
    if (route.scope)
        words.push("scope=" + (SCOPES[route.scope] ?? route.scope));
    if (route.onlink)
        words.push("onlink=true");
    words.push(...route.extra ?? []);
    return words.join(" ");
}

/* What there is no way to say for NetworkManager, or "" */
export function nmRouteProblem(route: Route): string {
    if (route.table && !TABLES[route.table] && !/^\d+$/.test(route.table))
        return cockpit.format(_("NetworkManager needs a number for the route table, not $0."), route.table);
    return "";
}

/* Which kind of setting has the MTU, by the type of the connection; null
 * when the dialog leaves it alone
 */
export const mtuSetting = (type: string) =>
    ({
        "802-3-ethernet": "802-3-ethernet",
        "802-11-wireless": "802-11-wireless",
        wireguard: "wireguard",
        bridge: "802-3-ethernet",
        bond: "802-3-ethernet",
        vlan: "802-3-ethernet",
    } as Record<string, string>)[type] ?? null;

export interface NmFound {
    settings: LinkSettings;
    /* The methods as they are, for what the dialog does not change */
    ipv4: string;
    ipv6: string;
    /* What the dialog cannot show and saving would drop */
    lost: string[];
    /* Why the dialog cannot change this connection at all, or "" */
    unsupported: string;
}

export function settingsFromNm(settings: NmSettings): NmFound {
    const ipv4 = text(settings, "ipv4", "method") || "auto";
    const ipv6 = text(settings, "ipv6", "method") || "auto";
    const dyn4 = ipv4 == "auto";
    const dyn6 = ipv6 == "auto" || ipv6 == "dhcp";
    const addresses = (family: string) => entries(settings, family, "address-data").map(a => `${a.address?.v}/${a.prefix?.v}`);
    const v4 = addresses("ipv4");
    const v6 = addresses("ipv6");

    let method: LinkSettings["method"] = "none";
    if (ipv4 == "manual" || ipv6 == "manual")
        method = "manual";
    else if (dyn4 || dyn6)
        method = "dhcp";
    // with fixed addresses this is what choosing DHCP would ask for, and IPv6 then stays as it is
    let dhcp: Dhcp = "ipv4";
    if (dyn4 && dyn6)
        dhcp = "yes";
    else if (dyn6 && method == "dhcp")
        dhcp = "ipv6";

    // addresses next to what DHCP brings
    const lost = [...dyn4 ? v4 : [], ...dyn6 ? v6 : []].map(a => cockpit.format(_("address $0"), a));

    const dnsData = (family: string) => {
        const data = value(settings, family, "dns-data");
        return Array.isArray(data) ? data.filter((d): d is string => typeof d == "string") : null;
    };
    const dns4 = dnsData("ipv4") ?? (value(settings, "ipv4", "dns") as number[] | undefined ?? []).map(ipv4FromNumber);
    const dns6 = dnsData("ipv6") ?? (value(settings, "ipv6", "dns") as string[] | undefined ?? []).map(ipv6FromBytes).filter(Boolean);

    const type = text(settings, "connection", "type");
    const mtuKey = mtuSetting(type);
    const mtu = mtuKey ? value(settings, mtuKey, "mtu") : undefined;

    let unsupported = "";
    if (ipv4 == "shared" || ipv6 == "shared")
        unsupported = _("Change this connection with nmcli or in the desktop settings, because it shares the network of the host with other devices");
    else if (ipv4 == "link-local")
        unsupported = _("Change this connection with nmcli or in the desktop settings, because it only has an IPv4 link-local address");
    else if (["bridge", "bond", "team"].includes(text(settings, "connection", "port-type") || text(settings, "connection", "slave-type")))
        unsupported = _("Change the addresses of the bridge or bond instead, because this interface is one of its ports");

    return {
        settings: {
            ...defaultLinkSettings(),
            method,
            dhcp,
            addresses: method == "manual" ? [...ipv4 == "manual" ? v4 : [], ...ipv6 == "manual" ? v6 : []] : [],
            gateways: [ipv4 == "manual" ? text(settings, "ipv4", "gateway") : "", ipv6 == "manual" ? text(settings, "ipv6", "gateway") : ""].filter(Boolean),
            dns: [...dns4, ...dns6],
            mtu: typeof mtu == "number" && mtu > 0 ? String(mtu) : "",
            routes: [...entries(settings, "ipv4", "route-data"), ...entries(settings, "ipv6", "route-data")].map(routeFromNm),
        },
        ipv4,
        ipv6,
        lost,
        unsupported,
    };
}

/* The properties for "nmcli connection modify", in pairs.  "found" is what
 * the connection has now: the methods that the dialog does not change stay.
 */
export function nmcliProperties(settings: LinkSettings, found: Pick<NmFound, "ipv4" | "ipv6">, type: string): string[] {
    const v4 = settings.addresses.filter(a => !isV6(a));
    const v6 = settings.addresses.filter(isV6);
    const dyn6 = found.ipv6 == "auto" || found.ipv6 == "dhcp";
    let ipv4: string;
    let ipv6: string;
    if (settings.method == "manual") {
        ipv4 = v4.length > 0 ? "manual" : found.ipv4 == "manual" ? "disabled" : found.ipv4;
        ipv6 = v6.length > 0 ? "manual" : found.ipv6 == "manual" ? "auto" : found.ipv6;
    } else if (settings.method == "dhcp") {
        const want4 = settings.dhcp == "ipv4" || settings.dhcp == "yes";
        const want6 = settings.dhcp == "ipv6" || settings.dhcp == "yes";
        ipv4 = want4 ? "auto" : ["manual", "auto"].includes(found.ipv4) ? "disabled" : found.ipv4;
        if (want6)
            ipv6 = dyn6 ? found.ipv6 : "auto";
        else
            ipv6 = found.ipv6 == "manual" ? "auto" : found.ipv6;
    } else {
        ipv4 = "disabled";
        ipv6 = "disabled";
    }
    const some = settings.method != "none";
    const dns = some ? settings.dns : [];
    const routes = some ? settings.routes : [];

    const properties = [
        "ipv4.addresses", ipv4 == "manual" ? v4.join(", ") : "",
        "ipv4.gateway", ipv4 == "manual" ? settings.gateways.find(g => !isV6(g)) ?? "" : "",
        "ipv4.method", ipv4,
        "ipv4.dns", ipv4 == "disabled" ? "" : dns.filter(d => !isV6(d)).join(","),
        "ipv4.routes", ipv4 == "disabled"
            ? ""
            : routes.filter(r => !isV6(r.destination)).map(routeToNm)
                    .join(", "),
        "ipv6.addresses", ipv6 == "manual" ? v6.join(", ") : "",
        "ipv6.gateway", ipv6 == "manual" ? settings.gateways.find(isV6) ?? "" : "",
        "ipv6.method", ipv6,
        "ipv6.dns", ["disabled", "ignore"].includes(ipv6) ? "" : dns.filter(isV6).join(","),
        "ipv6.routes", ["disabled", "ignore"].includes(ipv6)
            ? ""
            : routes.filter(r => isV6(r.destination)).map(routeToNm)
                    .join(", "),
    ];
    const mtuKey = mtuSetting(type);
    if (mtuKey)
        properties.push(mtuKey + ".mtu", settings.mtu || "0");
    return properties;
}

/* What a connection says about others: for a port, the bridge or bond that
 * it joins, and for a VLAN, macvlan or the like the interface below, by name
 * or UUID
 */
export interface Profile {
    uuid: string;
    id: string;
    interface: string;
    controller: string;
    parent: string;
    temporary: boolean;
}

/* All connections of NetworkManager, active or not */
async function listProfiles(): Promise<Profile[]> {
    const [paths] = await call<[string[]]>(networkManager(), NM_PATH + "/Settings", NM + ".Settings", "ListConnections");
    return Promise.all(paths.map(async path => {
        const [settings] = await call<[NmSettings]>(networkManager(), path, SETTINGS_CONNECTION, "GetSettings");
        const props = await getAll(networkManager(), path, SETTINGS_CONNECTION);
        return {
            uuid: text(settings, "connection", "uuid"),
            id: text(settings, "connection", "id"),
            interface: text(settings, "connection", "interface-name"),
            controller: text(settings, "connection", "controller") || text(settings, "connection", "master"),
            parent: Object.keys(settings).map(section => text(settings, section, "parent"))
                    .find(Boolean) ?? "",
            temporary: isTemporary({ unsaved: !!props.Unsaved?.v, file: str(props, "Filename") }),
        };
    }));
}

/* The ports that this page gave a bridge or bond */
export const portsMadeHere = (profiles: Profile[], master: string) =>
    profiles.filter(p => p.controller == master && p.id == connectionId(master, p.interface));

/* Who else needs an interface: VLANs on it, and ports that this page did not give it */
export function usersOf(profiles: Profile[], name: string, uuid: string): Profile[] {
    const ports = portsMadeHere(profiles, name);
    return profiles.filter(p => !ports.includes(p) && [name, uuid].some(key => p.controller == key || p.parent == key));
}

export async function readNmSettings(link: Link, connection: NmConnection): Promise<NmFound & { persistence: Persistence }> {
    const [settings] = await call<[NmSettings]>(networkManager(), connection.path, SETTINGS_CONNECTION, "GetSettings");
    const found = settingsFromNm(settings);
    if (madeWithNm(link))
        found.settings.ports = portsMadeHere(await listProfiles(), link.name).map(p => p.interface);
    return { ...found, persistence: isTemporary(connection) ? "transient" : "permanent" };
}

/* Run a change that NetworkManager undoes when this page cannot confirm it
 * in time: when the change cut it off.  "devices" are the interfaces that
 * it puts back, by their D-Bus paths; with none it is all of them.
 */
async function withCheckpoint(devices: string[], flags: number, change: () => Promise<void>): Promise<void> {
    const [checkpoint] = await call<[string]>(networkManager(), NM_PATH, NM, "CheckpointCreate", "aouu",
                                              [devices, ROLLBACK_AFTER, flags]);
    try {
        await change();
    } catch (ex) {
        await call(networkManager(), NM_PATH, NM, "CheckpointRollback", "o", [checkpoint]).catch(err => logDebug("rollback", err));
        throw ex;
    }

    // Give the change a moment to cut us off.  Then still being able to
    // reach NetworkManager is what keeps it.
    await sleep(2000);
    try {
        await call(networkManager(), NM_PATH, NM, "CheckpointDestroy", "o", [checkpoint], 10000);
    } catch (ex) {
        throw new Error(cockpit.format(_("The change could not be confirmed and is undone within $0 seconds: $1"), ROLLBACK_AFTER,
                                       errorMessage(ex)));
    }
}

function checkSettings(settings: LinkSettings) {
    const invalid = Object.values(settingsErrors(settings))[0] || settings.routes.map(nmRouteProblem).find(Boolean);
    if (invalid)
        throw new Error(invalid);
    if (settings.method != "manual")
        return;
    // these would be left out without a word
    if (new Set(settings.gateways.map(isV6)).size < settings.gateways.length)
        throw new Error(_("NetworkManager only takes one gateway for IPv4 and one for IPv6."));
    const alone = settings.gateways.find(g => !settings.addresses.some(a => isV6(a) == isV6(g)));
    if (alone)
        throw new Error(cockpit.format(_("With NetworkManager, the gateway $0 needs an IP address of the same family."), alone));
}

/*
 * Bridges, bonds and VLANs
 *
 * A port gets a connection of its own that comes before the one it has.
 * That one stays as it is, and is used again once ours is gone.
 */

/* Why NetworkManager cannot make a port of an interface, or "" */
export function nmPortProblem(port: string, links: Link[]): string {
    const link = links.find(l => l.name == port);
    if (port.endsWith("*"))
        return _("Enter the full name of each port, without *. NetworkManager does not support patterns.");
    if (!link)
        return cockpit.format(_("The interface $0 does not exist."), port);
    // a virtual interface has a connection that makes it, and would need that changed
    if (link.type != "ether" || !["", "veth"].includes(link.kind))
        return cockpit.format(_("$0 cannot be a port. With NetworkManager, only Ethernet interfaces can be ports here."), port);
    if (link.master)
        return cockpit.format(_("$0 already belongs to another bridge or bond."), port);
    if (!link.managed && !link.nm?.managed)
        return cockpit.format(_("NetworkManager is configured to ignore $0."), port);
    // the undo of NetworkManager brings back its addresses, but not its routes
    if (link.nm?.connection?.external)
        return cockpit.format(_("$0 cannot be a port. Other software configured it, and the change could not be undone."), port);
    return managerClash([port], links, "NetworkManager");
}

function checkPorts(ports: string[], links: Link[]) {
    const problem = ports.map(p => nmPortProblem(p, links)).find(Boolean);
    if (problem)
        throw new Error(problem);
}

const devicePaths = (names: string[], links: Link[]) =>
    names.map(name => links.find(l => l.name == name)?.nm?.path).filter((path): path is string => !!path);

const addConnection = (type: string, id: string, name: string, persistence: Persistence, properties: string[]) =>
    nmcli("connection", "add", "type", type, "con-name", id, "ifname", name, "save", persistence == "transient" ? "no" : "yes",
          ...properties);

/* What makes an interface, for "nmcli connection add" */
export function nmcliNewLink(create: NewLink): string[] {
    if (create.kind == "vlan")
        return ["vlan.parent", create.parent.name, "vlan.id", String(create.id)];
    if (create.kind == "bond")
        return ["bond.options", `mode=${create.mode},miimon=1000`];
    // as systemd-networkd makes it: with STP, a port would forward nothing for the first 30 seconds
    return ["bridge.stp", "no"];
}

/* Activate what makes an interface, if that is new, and its new ports, and
 * see that they get there.  Waiting for DHCP is good enough for the
 * interface itself.
 */
async function activate(name: string, create: boolean, ports: string[]): Promise<void> {
    const wanted = [...create ? [{ name, id: connectionId(name) }] : [], ...ports.map(p => ({ name: p, id: connectionId(name, p) }))];
    for (const { id } of wanted)
        await nmcli("--wait", "0", "connection", "up", "id", id);
    for (let tries = 1; ; tries++) {
        await sleep(1000);
        const devices = await listNmDevices();
        const late = wanted.filter(w => {
            const device = devices.get(w.name);
            return device?.connection?.id != w.id || device.state != ACTIVATED;
        });
        if (late.length == 0)
            return;
        if (tries < 5)
            continue;
        const failed = late.find(w => {
            const device = devices.get(w.name);
            return w.name != name || device?.connection?.id != w.id || device.state < PREPARE || device.state > ACTIVATED;
        });
        if (failed)
            throw new Error(cockpit.format(_("NetworkManager could not set up $0. See its journal for details."), failed.name));
        return;
    }
}

async function addPorts(name: string, kind: string, ports: string[], persistence: Persistence): Promise<void> {
    for (const port of ports) {
        await addConnection("ethernet", connectionId(name, port), port, persistence,
                            ["connection.autoconnect-priority", "999", "connection.controller", name, "connection.port-type", kind]);
    }
}

/* Remove connections of this page.  NetworkManager then connects the ports
 * again by itself, but only with a connection that is there and starts
 * automatically.  The one that it makes up for a network card without any
 * is not there after a boot as a port, so that has to be asked for.
 */
async function removeConnections(uuids: string[], ports: string[]): Promise<void> {
    if (uuids.length > 0)
        await nmcli("connection", "delete", ...uuids);
    if (ports.length == 0)
        return;
    await sleep(2000);
    const devices = await listNmDevices();
    for (const port of ports.filter(p => devices.get(p)?.state == DISCONNECTED))
        await nmcli("--wait", "0", "device", "connect", port).catch(ex => logDebug("no connection for", port, ex));
}

/* Make a bridge, a bond or a VLAN */
export async function addNmLink(name: string, settings: LinkSettings, persistence: Persistence, create: NewLink): Promise<void> {
    checkSettings(settings);
    if (!validLinkName(name))
        throw new Error(_("The interface name is not valid."));
    if ((create.kind == "bond" && !BOND_MODES.includes(create.mode)) ||
        (create.kind == "vlan" && !(Number.isInteger(create.id) && create.id >= 1 && create.id <= 4094)))
        throw new Error(_("An interface setting is not valid."));

    const { links } = await readNetwork();
    if (links.some(l => l.name == name))
        throw new Error(cockpit.format(_("The interface $0 already exists."), name));
    const taken = (await listProfiles()).find(p => p.interface == name || p.id == connectionId(name));
    if (taken)
        throw new Error(cockpit.format(_("NetworkManager already has the connection \"$0\" for $1."), taken.id, name));
    const ports = [...new Set(settings.ports)];
    checkPorts(ports, links);
    const parent = create.kind == "vlan" ? [create.parent.name] : [];
    const clash = managerClash(parent, links, "NetworkManager");
    if (clash)
        throw new Error(clash);
    const below = links.find(l => l.name == parent[0]);
    if (persistence == "permanent" && below?.nm?.connection && madeWithNm(below) && isTemporary(below.nm.connection)) {
        throw new Error(cockpit.format(
            _("The settings of $0 are only kept until the next reboot. Save them permanently first, or add the VLAN until the next reboot."),
            below.name));
    }

    await withCheckpoint(devicePaths([...ports, ...parent], links), DELETE_NEW_CONNECTIONS, async () => {
        await addConnection(create.kind, connectionId(name), name, persistence,
                            [...nmcliNewLink(create), ...nmcliProperties(settings, { ipv4: "disabled", ipv6: "auto" }, create.kind)]);
        await addPorts(name, create.kind, ports, persistence);
        await activate(name, true, ports);
    });
}

/* Remove an interface that addNmLink() made */
export async function removeNmLink(link: Link): Promise<void> {
    const connection = link.nm?.connection;
    if (!connection || !madeWithNm(link))
        throw new Error(cockpit.format(_("$0 was not created on this page."), link.name));
    const profiles = await listProfiles();
    const users = usersOf(profiles, link.name, connection.uuid);
    if (users.length > 0) {
        throw new Error(cockpit.format(_("Other NetworkManager connections use $0: $1. Delete them first."), link.name,
                                       users.map(p => p.id).join(", ")));
    }
    const ports = portsMadeHere(profiles, link.name);
    const names = ports.map(p => p.interface);
    const { links } = await readNetwork();
    await withCheckpoint(devicePaths([link.name, ...names], links), DELETE_NEW_CONNECTIONS,
                         () => removeConnections([...ports.map(p => p.uuid), connection.uuid], names));
}

/* Change the settings of the connection on an interface, and have them
 * take effect
 */
export async function saveNmLink(link: Link, settings: LinkSettings, persistence: Persistence): Promise<void> {
    checkSettings(settings);
    const connection = link.nm?.connection;
    if (!link.nm || !connection)
        throw new Error(cockpit.format(_("NetworkManager has no active connection on $0."), link.name));
    const found = await readNmSettings(link, connection);
    if (found.unsupported)
        throw new Error(found.unsupported);
    const properties = nmcliProperties(settings, found, connection.type);

    // the ports, for a bridge or bond of this page only
    const before = madeWithNm(link) ? portsMadeHere(await listProfiles(), link.name) : [];
    const joining = madeWithNm(link) ? [...new Set(settings.ports)].filter(p => !before.some(b => b.interface == p)) : [];
    const leaving = before.filter(b => !settings.ports.includes(b.interface));
    const leavingNames = leaving.map(p => p.interface);
    if (persistence == "transient" && leaving.some(p => !p.temporary))
        throw new Error(_("Ports that were added permanently can only be removed permanently."));
    const { links } = await readNetwork();
    checkPorts(joining, links);
    const changesPorts = joining.length > 0 || leaving.length > 0;

    await withCheckpoint([link.nm.path, ...devicePaths([...joining, ...leavingNames], links)], changesPorts ? DELETE_NEW_CONNECTIONS : 0, async () => {
        await nmcli("connection", "modify", ...persistence == "transient" ? ["--temporary"] : [], "uuid", connection.uuid, ...properties);
        try {
            await nmcli("device", "reapply", link.name);
        } catch (ex) {
            // not everything can be changed on a running connection
            logDebug("reapply failed, activating again", ex);
            await nmcli("connection", "up", "uuid", connection.uuid, "ifname", link.name);
        }
        // a bridge that is kept for good keeps its ports as well: saving any property writes them
        if (persistence == "permanent") {
            for (const port of before.filter(p => p.temporary && !leaving.includes(p)))
                await nmcli("connection", "modify", "uuid", port.uuid, "connection.autoconnect", "yes");
        }
        await removeConnections(leaving.map(p => p.uuid), leavingNames);
        await addPorts(link.name, connection.type, joining, persistence);
        if (joining.length > 0)
            await activate(link.name, false, joining);
    });
}
