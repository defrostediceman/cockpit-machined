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
    type Dhcp, type Link, type LinkSettings, type NmConnection, type NmDevice, type Route,
    defaultLinkSettings, listAllLinks, networkManagerRuns, settingsErrors,
} from './network';

const _ = cockpit.gettext;

const NM = "org.freedesktop.NetworkManager";
const NM_PATH = "/org/freedesktop/NetworkManager";
const DEVICE = NM + ".Device";
const ACTIVE = NM + ".Connection.Active";
const SETTINGS_CONNECTION = NM + ".Settings.Connection";

/* NM_DEVICE_TYPE_WIFI */
const WIFI = 2;
export const ACTIVATED = 100;

/* How long a change may cut us off before NetworkManager undoes it, in seconds */
const ROLLBACK_AFTER = 30;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };
const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms));

/* Where images keep connections that the host only reads: a lasting
 * change writes a copy into /etc, which then hides what a newer image has.
 */
export const fromImage = (connection: NmConnection) => connection.file.startsWith("/usr/");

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
        return cockpit.format(_("NetworkManager knows route tables only by number, not $0"), route.table);
    return "";
}

/* Which kind of setting has the MTU, by the type of the connection; null
 * when the dialog leaves it alone
 */
export const mtuSetting = (type: string) =>
    ({ "802-3-ethernet": "802-3-ethernet", "802-11-wireless": "802-11-wireless", wireguard: "wireguard" } as Record<string, string>)[type] ?? null;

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
    let dhcp: Dhcp = "ipv4";
    if (dyn4 && dyn6)
        dhcp = "yes";
    else if (dyn6)
        dhcp = "ipv6";

    // addresses next to what DHCP brings
    const lost = method == "dhcp" ? [...dyn4 ? v4 : [], ...dyn6 ? v6 : []].map(a => cockpit.format(_("address $0"), a)) : [];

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
        unsupported = _("This connection shares the network of the host with others. Change it with nmcli or the settings of the desktop.");
    else if (ipv4 == "link-local")
        unsupported = _("This connection has only an IPv4 link-local address. Change it with nmcli or the settings of the desktop.");

    return {
        settings: {
            ...defaultLinkSettings(),
            method,
            dhcp,
            addresses: method == "manual" ? [...ipv4 == "manual" ? v4 : [], ...ipv6 == "manual" ? v6 : []] : [],
            gateway: method == "manual" ? (text(settings, "ipv4", "gateway") || text(settings, "ipv6", "gateway")) : "",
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

const isV6 = (address: string) => address.includes(":");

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
    const manual = settings.method == "manual";
    const some = settings.method != "none";
    const gateway = manual ? settings.gateway : "";
    const dns = some ? settings.dns : [];
    const routes = some ? settings.routes : [];

    const properties = [
        "ipv4.addresses", ipv4 == "manual" ? v4.join(", ") : "",
        "ipv4.gateway", ipv4 == "manual" && gateway && !isV6(gateway) ? gateway : "",
        "ipv4.method", ipv4,
        "ipv4.dns", ipv4 == "disabled" ? "" : dns.filter(d => !isV6(d)).join(","),
        "ipv4.routes", ipv4 == "disabled"
            ? ""
            : routes.filter(r => !isV6(r.destination)).map(routeToNm)
                    .join(", "),
        "ipv6.addresses", ipv6 == "manual" ? v6.join(", ") : "",
        "ipv6.gateway", ipv6 == "manual" && gateway && isV6(gateway) ? gateway : "",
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

export async function readNmSettings(connection: NmConnection): Promise<NmFound & { persistence: Persistence }> {
    const [settings] = await call<[NmSettings]>(networkManager(), connection.path, SETTINGS_CONNECTION, "GetSettings");
    // a connection that is kept in /run is gone at the next boot as well
    const transient = connection.unsaved || connection.file.startsWith("/run/");
    return { ...settingsFromNm(settings), persistence: transient ? "transient" : "permanent" };
}

/* Change the settings of the connection on an interface, and have them
 * take effect.  NetworkManager undoes all of it when this page cannot
 * confirm it in time: when the change cut it off.
 */
export async function saveNmLink(link: Link, settings: LinkSettings, persistence: Persistence): Promise<void> {
    const invalid = Object.values(settingsErrors(settings))[0] || settings.routes.map(nmRouteProblem).find(Boolean);
    if (invalid)
        throw new Error(invalid);
    const connection = link.nm?.connection;
    if (!link.nm || !connection)
        throw new Error(cockpit.format(_("NetworkManager has no active connection on $0"), link.name));
    const found = await readNmSettings(connection);
    if (found.unsupported)
        throw new Error(found.unsupported);
    const properties = nmcliProperties(settings, found, connection.type);

    const [checkpoint] = await call<[string]>(networkManager(), NM_PATH, NM, "CheckpointCreate", "aouu",
                                              [[link.nm.path], ROLLBACK_AFTER, 0]);
    try {
        await cockpit.spawn(["nmcli", "connection", "modify", ...persistence == "transient" ? ["--temporary"] : [],
            "uuid", connection.uuid, ...properties], root);
        try {
            await cockpit.spawn(["nmcli", "device", "reapply", link.name], root);
        } catch (ex) {
            // not everything can be changed on a running connection
            logDebug("reapply failed, activating again", ex);
            await cockpit.spawn(["nmcli", "connection", "up", "uuid", connection.uuid, "ifname", link.name], root);
        }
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
