/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* A firewall with zones, as firewalld has them, written as one table of
 * nftables.
 *
 * Nothing of this runs on the host: the zones are turned into a ruleset
 * here, the ruleset is a plain file for "nft -f", and a unit loads it at
 * boot.  The zones themselves are kept in the first line of that file, so
 * that there is nothing else to keep in sync.
 *
 * Only interfaces that are in a zone are filtered, and the zone with the
 * interface "*" has all that are in no other.  Without that one, everything
 * else is left alone, so the table can sit next to those of others.
 *
 * The line that this does not cross: what it knows about the host comes
 * from the kernel, through nft, ip and ss.  Who set up the network, be it
 * systemd-networkd, NetworkManager, netplan or a script, is of no concern
 * here, and nothing of the other pages in this source tree is used.
 */

import cockpit from 'cockpit';

import { type Persistence, withRollback } from '../shared/rollback';
import { errorMessage, logDebug } from '../shared/util';

const _ = cockpit.gettext;

const TABLE = "cockpit_nftables";
export const PERMANENT_FILE = "/etc/nftables/cockpit-nftables.nft";
const RUN_DIR = "/run/cockpit-nftables";
export const TRANSIENT_FILE = RUN_DIR + "/zones.nft";
export const UNIT = "cockpit-nftables.service";
/* The unit comes with the package.  A copy of the page that was installed
 * without one writes the same unit to /etc itself.
 */
const PACKAGED_UNIT = "/usr/lib/systemd/system/" + UNIT;
const UNIT_FILE = "/etc/systemd/system/" + UNIT;
const MODEL_MARK = "# cockpit-nftables: ";
/* What the line with the zones looks like.  A file with a higher number
 * comes from a later version of the page and is left alone.
 */
export const MODEL_VERSION = 1;

const root: cockpit.SpawnOptions & { binary?: false } = { err: "message", superuser: "require" };

export type Verdict = "accept" | "reject" | "drop";

export interface Zone {
    name: string;
    /* Names of interfaces; a "*" at the end matches the rest of a name, and
     * "*" alone is every interface that is in no other zone, except lo */
    interfaces: string[];
    /* What happens to connections to this host that nothing below allows */
    incoming: Verdict;
    /* Names from SERVICES and PROTOCOLS, and "port/protocol"; with "@address"
     * or "@address/prefix" at the end, only from there */
    allowed: string[];
    /* The zones that this one may send traffic through the host to; "any" for all */
    forwardTo: string[];
    /* Networks that this zone never reaches through the host, as "address/prefix" */
    blocked?: string[];
    /* Hide the IPv4 traffic that the host forwards out through this zone
     * behind the address of the host */
    masquerade: boolean;
}

export interface Firewall {
    zones: Zone[];
}

export const SERVICES: Record<string, string[]> = {
    ssh: ["22/tcp"],
    cockpit: ["9090/tcp"],
    http: ["80/tcp"],
    https: ["443/tcp", "443/udp"],
    dns: ["53/tcp", "53/udp"],
    dhcp: ["67/udp"],
    "dhcpv6-client": ["546/udp"],
    mdns: ["5353/udp"],
    ntp: ["123/udp"],
    nfs: ["2049/tcp"],
    samba: ["139/tcp", "445/tcp", "137/udp", "138/udp"],
    smtp: ["25/tcp"],
    imaps: ["993/tcp"],
    postgresql: ["5432/tcp"],
    mysql: ["3306/tcp"],
    wireguard: ["51820/udp"],
};

/* Whole protocols that can be allowed.  The rules get their numbers: nft
 * knows only some of the names by itself and looks up the others on the host.
 */
export const PROTOCOLS: Record<string, number> = {
    esp: 50,
    ah: 51,
    gre: 47,
    igmp: 2,
    sctp: 132,
    vrrp: 112,
};

export const validZoneName = (name: string) => /^[a-z][a-z0-9_]{0,30}$/.test(name) && name != "any";
/* A name has up to 15 characters, for nft also with the "*" at its end */
export const validInterface = (name: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,13}([A-Za-z0-9_.-]|\*)?$/.test(name);
/* The private networks of IPv4 and IPv6, for guests that should only see the internet */
export const PRIVATE_NETWORKS = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10", "fc00::/7", "fe80::/10"];

/* A number as nft and this page both read it: "010" is eight for nft */
const plainNumber = (text: string, digits: number) => new RegExp(`^(0|[1-9]\\d{0,${digits - 1}})$`).test(text);

/* An address as its bits, to compare the start of; null when it is not an
 * address in its plain form.
 */
export function bits(address: string): string | null {
    if (!address.includes(":")) {
        const parts = address.split(".");
        if (parts.length != 4 || !parts.every(p => plainNumber(p, 3) && Number(p) <= 255))
            return null;
        return parts.map(p => Number(p).toString(2)
                .padStart(8, "0"))
                .join("");
    }
    const halves = address.split("::");
    const [head, tail = []] = halves.map(half => half ? half.split(":") : []);
    // a "::" stands for one group or more, and there is only one of it
    if (halves.length > 2 || head.length + tail.length > (halves.length == 2 ? 7 : 8))
        return null;
    const groups = halves.length == 2 ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail] : head;
    if (groups.length != 8 || !groups.every(g => /^[0-9a-fA-F]{1,4}$/.test(g)))
        return null;
    return groups.map(g => parseInt(g, 16).toString(2)
            .padStart(16, "0")).join("");
}

export function validNetwork(value: string): boolean {
    const [address, prefix, ...rest] = value.split("/");
    const length = bits(address)?.length;
    return rest.length == 0 && length !== undefined && plainNumber(prefix ?? "", 3) && Number(prefix) <= length;
}

const isService = (name: string) => Object.prototype.hasOwnProperty.call(SERVICES, name);
const isProtocol = (name: string) => Object.prototype.hasOwnProperty.call(PROTOCOLS, name);
const validSource = (value: string) => validNetwork(value.includes("/") ? value : value + "/0");

/* A port or a range of ports that does not run backwards, which nft refuses */
function validPorts(what: string): boolean {
    const match = /^([1-9]\d{0,4})(?:-([1-9]\d{0,4}))?\/(?:tcp|udp)$/.exec(what);
    return !!match && Number(match[1]) <= Number(match[2] ?? match[1]) && Number(match[2] ?? match[1]) <= 65535;
}

export function validAllowed(item: string): boolean {
    const [what, source, ...rest] = item.split("@");
    return rest.length == 0 && (source === undefined || validSource(source)) &&
        (isService(what) || isProtocol(what) || validPorts(what));
}

/* The zone for every interface that is in no other */
export const isRest = (zone: Zone) => zone.interfaces.includes("*");

function parseAllowed(item: string): { ports: string[], protocols: number[], source?: string } {
    const [what, source] = item.split("@");
    if (isProtocol(what))
        return { ports: [], protocols: [PROTOCOLS[what]], source };
    return { ports: isService(what) ? SERVICES[what] : [what], protocols: [], source };
}

/* What is wrong with zones, with the zone and the field; null when they can
 * be turned into rules.  The rules are made from the zones as they are, so
 * this looks at everything.
 */
export function invalidFirewall(firewall: Firewall): string | null {
    const names = new Set<string>();
    const taken = new Map<string, string>();
    for (const zone of firewall.zones) {
        if (!validZoneName(zone.name))
            return cockpit.format(_("\"$0\" cannot be the name of a zone"), zone.name);
        if (names.has(zone.name))
            return cockpit.format(_("There are two zones with the name $0"), zone.name);
        names.add(zone.name);

        if (isRest(zone) && zone.interfaces.length > 1)
            return cockpit.format(_("Zone $0: with a * there can be no other interface"), zone.name);
        for (const name of zone.interfaces) {
            if (name != "*" && !validInterface(name))
                return cockpit.format(_("Zone $0: \"$1\" cannot be the name of an interface"), zone.name, name);
            const other = taken.get(name);
            if (other !== undefined && other != zone.name)
                return cockpit.format(_("Interface $0 is in the zones $1 and $2"), name, other, zone.name);
            taken.set(name, zone.name);
        }

        if (!["accept", "reject", "drop"].includes(zone.incoming))
            return cockpit.format(_("Zone $0: incoming connections can be accepted, rejected or dropped, not \"$1\""), zone.name, zone.incoming);
        const allowed = zone.allowed.find(item => !validAllowed(item));
        if (allowed !== undefined)
            return cockpit.format(_("Zone $0: \"$1\" is nothing that can be allowed"), zone.name, allowed);
        const target = zone.forwardTo.find(t => t != "any" && !firewall.zones.some(z => z.name == t));
        if (target !== undefined)
            return cockpit.format(_("Zone $0 forwards to \"$1\", which is not a zone"), zone.name, target);
        const network = (zone.blocked ?? []).find(n => !validNetwork(n));
        if (network !== undefined)
            return cockpit.format(_("Zone $0: \"$1\" is not a network with a prefix length"), zone.name, network);
    }
    return null;
}

const words = (value: string) => value.split(/[\s,]+/).filter(Boolean);

/* What the dialog for a zone has in its fields, as they were typed */
export interface ZoneFields {
    name: string;
    interfaces: string;
    incoming: Verdict;
    allowed: string;
    forwardTo: string;
    blocked: string;
    masquerade: boolean;
}

/* The zone that the fields of the dialog make, or what is wrong with them,
 * by field.  `others` are the zones that stay as they are, and `was` is the
 * name that the zone had until now.
 */
export function zoneFromFields(fields: ZoneFields, others: Zone[], was?: string): { zone?: Zone, errors: Record<string, string> } {
    const { name, incoming, masquerade } = fields;
    const [interfaces, allowed, forwardTo, blocked] = [fields.interfaces, fields.allowed, fields.forwardTo, fields.blocked].map(words);
    const errors: Record<string, string> = {};

    if (!validZoneName(name))
        errors.name = _("Lower case letters, digits and underscores, starting with a letter, and not \"any\"");
    else if (others.some(z => z.name == name))
        errors.name = _("There is a zone with this name already");
    if (interfaces.length == 0 || (interfaces.join() != "*" && !interfaces.every(validInterface)))
        errors.interfaces = _("One or more names of interfaces, where a * at the end matches the rest of a name. Or only a *.");
    else if (others.some(z => z.interfaces.some(i => interfaces.includes(i))))
        errors.interfaces = _("An interface can only be in one zone");
    if (!allowed.every(validAllowed))
        errors.allowed = _("Names of services or protocols, or ports as 8080/tcp or 5000-5010/udp. With an address or a network after an @, only from there.");
    if (!forwardTo.every(t => t == "any" || t == name || t == was || others.some(z => z.name == t)))
        errors.forwardTo = _("Names of zones, or \"any\"");
    if (!blocked.every(validNetwork))
        errors.blocked = _("Networks with prefix length, such as 192.168.0.0/16");

    if (Object.keys(errors).length > 0)
        return { errors };
    return {
        zone: { name, interfaces, incoming, allowed, forwardTo: forwardTo.map(t => was && t == was ? name : t), blocked, masquerade },
        errors,
    };
}

/*
 * From zones to rules
 */

const set = (items: string[]) => items.length == 1 ? items[0] : "{ " + items.join(", ") + " }";

export const matches = (pattern: string, name: string) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name == pattern;

/* Which zone an interface is in.  A full name comes before a name with a
 * "*", and a longer one of those before a shorter, wherever the zones are.
 */
export function patterns(zones: Zone[]): { pattern: string, zone: Zone }[] {
    const rank = (pattern: string) => pattern.endsWith("*") ? pattern.length : 100;
    return zones.filter(z => !isRest(z))
            .flatMap(zone => zone.interfaces.map(pattern => ({ pattern, zone })))
            .sort((a, b) => rank(b.pattern) - rank(a.pattern));
}

/* The zone that the rules put an interface in, as the kernel names it for a packet */
export function zoneOf(firewall: Firewall, link: string): Zone | undefined {
    return patterns(firewall.zones).find(e => matches(e.pattern, link))?.zone ??
        (link != "lo" ? firewall.zones.find(isRest) : undefined);
}

/* The rules that let in what a zone allows */
function accepts(zone: Zone): string[] {
    const bySource = new Map<string, { ports: string[], protocols: number[] }>();
    for (const { ports, protocols, source = "" } of zone.allowed.map(parseAllowed)) {
        const all = bySource.get(source) ?? { ports: [], protocols: [] };
        bySource.set(source, { ports: [...all.ports, ...ports], protocols: [...all.protocols, ...protocols] });
    }

    const lines = [];
    for (const [source, all] of bySource) {
        const from = source ? `${source.includes(":") ? "ip6" : "ip"} saddr ${source} ` : "";
        for (const protocol of ["tcp", "udp"]) {
            const ports = [...new Set(all.ports.filter(p => p.endsWith("/" + protocol)).map(p => p.split("/")[0]))];
            if (ports.length > 0)
                lines.push(`${from}${protocol} dport ${set(ports)} accept`);
        }
        const protocols = [...new Set(all.protocols)].map(String);
        if (protocols.length > 0)
            lines.push(`${from}meta l4proto ${set(protocols)} accept`);
    }
    return lines;
}

function verdict(v: Verdict): string {
    return v == "reject" ? "reject with icmpx type admin-prohibited" : v;
}

export function formatRuleset(firewall: Firewall): string {
    const named = firewall.zones.filter(z => z.interfaces.length > 0 && !isRest(z));
    const rest = firewall.zones.find(isRest);
    const zones = rest ? [...named, rest] : named;
    const ordered = patterns(named);
    // the zones with names of interfaces come first, and the rest falls through to the last one
    const jumps = (prefix: string, loopback: string[]) => [
        ...ordered.map(({ pattern, zone }) => `\t\tiifname "${pattern}" jump ${prefix}_${zone.name}`),
        ...(rest ? [...loopback, `\t\tjump ${prefix}_${rest.name}`] : []),
    ];
    const lines = [
        MODEL_MARK + JSON.stringify({ version: MODEL_VERSION, zones: firewall.zones }),
        "# Written by cockpit-nftables from the line above; changes below are lost with the next change there.",
        "",
        // makes sure that there is something to delete, so that the table is replaced in one go
        `table inet ${TABLE}`,
        `delete table inet ${TABLE}`,
        "",
        `table inet ${TABLE} {`,
        "\tchain input {",
        "\t\ttype filter hook input priority filter; policy accept;",
        ...jumps("in", ['\t\tiifname "lo" accept']),
        "\t}",
        "",
    ];

    for (const zone of zones) {
        lines.push(
            `\tchain in_${zone.name} {`,
            "\t\tct state established,related accept",
            "\t\tct state invalid drop",
            "\t\tmeta l4proto { icmp, ipv6-icmp } accept",
            // The DHCPv6 client of the host asks a multicast address, so the
            // answer is from someone it never wrote to and counts as new
            "\t\tip6 daddr fe80::/10 udp dport 546 accept");
        lines.push(...accepts(zone).map(l => "\t\t" + l), "\t\t" + verdict(zone.incoming), "\t}", "");
    }

    lines.push(
        "\tchain forward {",
        "\t\ttype filter hook forward priority filter; policy accept;",
        ...jumps("fwd", []),
        "\t}",
        "");

    for (const zone of zones) {
        lines.push(
            `\tchain fwd_${zone.name} {`,
            "\t\tct state established,related accept",
            "\t\tct state invalid drop",
            // what was published to a guest, by whoever did that
            "\t\tct status dnat accept");
        const blocked = zone.blocked ?? [];
        for (const [family, v6] of [["ip", false], ["ip6", true]] as const) {
            const networks = blocked.filter(n => n.includes(":") == v6);
            if (networks.length > 0)
                lines.push(`\t\t${family} daddr ${set(networks)} ${verdict("reject")}`);
        }
        if (zone.forwardTo.includes("any")) {
            lines.push("\t\taccept");
        } else {
            const toRest = !!rest && zone.forwardTo.includes(rest.name);
            // every name gets its answer, so that "eth0" of one zone is not taken for "eth*" of another
            for (const { pattern, zone: target } of ordered)
                lines.push(`\t\toifname "${pattern}" ${zone.forwardTo.includes(target.name) ? "accept" : verdict("reject")}`);
            lines.push("\t\t" + (toRest ? "accept" : verdict("reject")));
        }
        lines.push("\t}", "");
    }

    const masquerading = zones.filter(z => z.masquerade);
    if (masquerading.length > 0) {
        lines.push(
            "\tchain postrouting {",
            "\t\ttype nat hook postrouting priority srcnat; policy accept;",
            // Only IPv4, and only what the host forwards for others.  Its own
            // connections have its address already, and what was published
            // to a guest keeps the address of who asked for it.
            "\t\tmeta nfproto != ipv4 return",
            "\t\tfib saddr type local return",
            "\t\tct status dnat return",
            ...ordered.map(({ pattern, zone }) => `\t\toifname "${pattern}" ${zone.masquerade ? "masquerade" : "return"}`),
            ...(rest?.masquerade ? ['\t\toifname "lo" return', "\t\tmasquerade"] : []),
            "\t}",
            "");
    }

    lines.pop();
    lines.push("}");
    return lines.join("\n") + "\n";
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v == "string");

/* The zones in the text of a file: null when there is no file or nothing in
 * it, and "unreadable" when what is there is not zones as this version of
 * the page writes them.  Such a file is shown as that and not changed.
 */
export function parseModel(text: string | null): Firewall | "unreadable" | null {
    if (!text?.trim())
        return null;
    const line = text.split("\n").find(l => l.startsWith(MODEL_MARK));
    if (!line)
        return "unreadable";
    try {
        const model = JSON.parse(line.slice(MODEL_MARK.length));
        // the first files had no version
        const version = model.version ?? 1;
        if (!Number.isInteger(version) || version < 1 || version > MODEL_VERSION || !Array.isArray(model.zones))
            return "unreadable";
        const zones: Zone[] = [];
        for (const z of model.zones) {
            if (!z || typeof z.name != "string" || !strings(z.interfaces) || typeof z.incoming != "string" ||
                !strings(z.allowed) || !strings(z.forwardTo) || !(z.blocked === undefined || strings(z.blocked)) ||
                typeof z.masquerade != "boolean")
                return "unreadable";
            zones.push({
                name: z.name,
                interfaces: z.interfaces,
                incoming: z.incoming,
                allowed: z.allowed,
                forwardTo: z.forwardTo,
                ...(z.blocked ? { blocked: z.blocked } : {}),
                masquerade: z.masquerade,
            });
        }
        return invalidFirewall({ zones }) === null ? { zones } : "unreadable";
    } catch (ex) {
        logDebug("cannot read the zones", ex);
        return "unreadable";
    }
}

/* Are these the same zones, whatever the order of their fields? */
function sameZones(a: Firewall, b: Firewall): boolean {
    const plain = (f: Firewall) => JSON.stringify(f.zones.map(z =>
        [z.name, z.interfaces, z.incoming, z.allowed, z.forwardTo, z.blocked ?? [], z.masquerade]));
    return plain(a) == plain(b);
}

/* Why nft could not be asked, if that is why */
type Problem = "no-nft" | "no-access";

function problemOf(ex: unknown): Problem | null {
    const problem = ex && typeof ex == "object" && "problem" in ex ? ex.problem : null;
    return problem == "not-found" ? "no-nft" : problem == "access-denied" ? "no-access" : null;
}

const NO_NFT = () => _("nftables is not installed");

export interface FirewallState {
    firewall: Firewall;
    /* Where the zones in effect come from; null when there are none */
    persistence: Persistence | null;
    /* Is the table loaded?  null when nft could not be asked: `problem` says why */
    active: boolean | null;
    problem: Problem | null;
    /* The file with zones that this version of the page cannot read, or
     * that could not be read at all.  The zones are not changed then. */
    unreadable: string | null;
    /* Why that file could not be read at all; null when it was read */
    readError: string | null;
    /* The rules in the file of the zones in effect are not what this version
     * of the page makes of them: an earlier one wrote them, or someone
     * changed them.  The next change writes them anew. */
    outdated: boolean;
    /* What the unit that loads the permanent zones said when it failed, which
     * may be nothing; null when it has not failed */
    failure: string | null;
    /* firewalld is active, and filters as well */
    firewalld: boolean;
}

type Files = Pick<FirewallState, "firewall" | "persistence" | "unreadable" | "readError" | "outdated">;

/* A file that is not there is no zones.  One that could not be read may
 * have some, so it counts as one that this version cannot read.
 */
async function readFiles(): Promise<Files> {
    const read = (path: string) => cockpit.file(path, { superuser: "try" }).read()
            .then(text => ({ path, text, zones: parseModel(text), error: null }),
                  (ex: unknown) => ({ path, text: null, zones: "unreadable" as const, error: errorMessage(ex) }));
    const [transient, permanent] = await Promise.all([read(TRANSIENT_FILE), read(PERMANENT_FILE)]);
    const inEffect = transient.zones ? transient : permanent;
    const firewall = inEffect.zones && inEffect.zones != "unreadable" ? inEffect.zones : null;
    const bad = [transient, permanent].find(f => f.error !== null) ?? [transient, permanent].find(f => f.zones == "unreadable");
    return {
        firewall: firewall ?? { zones: [] },
        persistence: transient.zones ? "transient" : permanent.zones ? "permanent" : null,
        unreadable: bad?.path ?? null,
        readError: bad?.error ?? null,
        outdated: !!firewall && inEffect.text !== formatRuleset(firewall),
    };
}

/* The state of the unit and of firewalld in two lines, and then what the
 * unit said the last time it ran, when that failed.
 */
const UNIT_STATE = `
state=$(systemctl show ${UNIT} --property=ActiveState --value 2>/dev/null)
echo "unit=$state"
echo "firewalld=$(systemctl is-active firewalld.service 2>/dev/null)"
if [ "$state" = failed ]; then
    id=$(systemctl show ${UNIT} --property=InvocationID --value 2>/dev/null)
    [ -z "$id" ] || journalctl -o cat --no-pager -n 6 _SYSTEMD_UNIT=${UNIT} _SYSTEMD_INVOCATION_ID="$id" 2>/dev/null
fi
true
`;

function parseUnitState(output: string): Pick<FirewallState, "failure" | "firewalld"> {
    const [unit, firewalld, ...said] = output.split("\n");
    return {
        failure: unit == "unit=failed" ? said.join("\n").trim() : null,
        firewalld: firewalld == "firewalld=active",
    };
}

/* The zones in effect: those until the next boot when there are some, the
 * permanent ones otherwise.
 */
export async function readFirewall(): Promise<FirewallState> {
    const [files, table, unit] = await Promise.all([
        readFiles(),
        cockpit.spawn(["nft", "list", "table", "inet", TABLE], { err: "ignore", superuser: "require" })
                .then(() => true, (ex: unknown) => problemOf(ex) ?? false),
        cockpit.spawn(["sh", "-c", UNIT_STATE], { err: "ignore", superuser: "try" })
                .then(parseUnitState, () => ({ failure: null, firewalld: false })),
    ]);
    return {
        ...files,
        active: typeof table == "boolean" ? table : null,
        problem: typeof table == "boolean" ? null : table,
        ...unit,
    };
}

/* The unit that loads the permanent zones at boot.  This is the unit of the
 * package, packaging/cockpit-nftables.service, after its first line.
 */
const OWN_UNIT_MARK = "# Written by cockpit-nftables";
export const UNIT_TEXT = `${OWN_UNIT_MARK}
[Unit]
Description=Firewall zones of cockpit-nftables
Documentation=https://github.com/defrostediceman/cockpit-machined
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target
After=nftables.service
PartOf=nftables.service
ReloadPropagatedFrom=nftables.service
ConditionPathExists=${PERMANENT_FILE}

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStartPre=-/usr/bin/rm -f ${TRANSIENT_FILE}
ExecStart=/usr/sbin/nft -f ${PERMANENT_FILE}
ExecReload=-/usr/bin/rm -f ${TRANSIENT_FILE}
ExecReload=/usr/sbin/nft -f ${PERMANENT_FILE}
ExecStop=-/usr/sbin/nft delete table inet ${TABLE}

[Install]
WantedBy=sysinit.target
`;

/* Are the rules in effect those of the ruleset, and nothing more?  nft
 * prints the ruleset as it would be loaded in a network namespace of its own,
 * to compare with what is loaded here.  Counters do not count. */
const TABLE_MATCHES = `
counters='s/counter packets [0-9]* bytes [0-9]*/counter/g'
live=$(nft list table inet ${TABLE}) || exit 1
want=$(unshare --net sh -ec 'nft -f - && nft list table inet ${TABLE}') || exit 1
[ "$(printf '%s' "$live" | sed "$counters")" = "$(printf '%s' "$want" | sed "$counters")" ]
`;

export const tableMatches = (ruleset: string) =>
    cockpit.spawn(["sh", "-ec", TABLE_MATCHES], { err: "ignore", superuser: "require" }).input(ruleset)
            .then(() => true, ex => { logDebug("the rules in effect are not those of the zones", ex); return false });

const exists = (path: string) => cockpit.spawn(["test", "-e", path], root).then(() => true, () => false);

/* Have the unit load the permanent zones at boot.  The unit of the package
 * is only enabled.  Without the package the unit is written here, and a
 * unit that an earlier version of the page wrote gives way to the one of
 * the package.  That one is wanted by another target, so it is enabled anew.
 * A unit in /etc that the page did not write is someone's own, and stays.
 */
async function enableUnit(): Promise<void> {
    const file = cockpit.file(UNIT_FILE, { superuser: "require" });
    // a unit that cannot be read is not taken for none, and not written over
    const [packaged, text] = await Promise.all([exists(PACKAGED_UNIT), file.read()]);
    const own = text?.startsWith(OWN_UNIT_MARK + "\n");
    let changed = false;
    if (packaged && own) {
        await cockpit.spawn(["rm", "-f", UNIT_FILE], root);
        changed = true;
    } else if (!packaged && (text === null || own) && text !== UNIT_TEXT) {
        await file.replace(UNIT_TEXT);
        changed = true;
    }
    if (changed)
        await cockpit.spawn(["systemctl", "daemon-reload"], root);
    await cockpit.spawn(["systemctl", changed ? "reenable" : "enable", UNIT], root);
}

/* No permanent zones are left: the unit has nothing to load.  A unit that
 * the page wrote goes with them, the one of the package stays.
 */
const DISABLE_UNIT = `
systemctl disable --now ${UNIT} 2>/dev/null
rm -f ${PERMANENT_FILE}
if [ "$(head -n 1 ${UNIT_FILE} 2>/dev/null)" = "${OWN_UNIT_MARK}" ]; then rm -f ${UNIT_FILE}; fi
systemctl daemon-reload
`;

/* What the undo keeps apart from the files: the rules as one file that puts
 * them back in one go, also when there were none, and how the unit was.
 * `at` is in front of the paths of the host, for tests.  A table that is not
 * complete ends it with SAVE_INCOMPLETE.
 */
export const SAVE_INCOMPLETE = 80;
export const saveState = (at = "") => `
tables=$(nft list tables inet) || exit 1
{ echo "table inet ${TABLE}"; echo "delete table inet ${TABLE}"; } > "$dir/table"
# Only a table that is not there is deleted again.  One that is there and
# cannot be saved as a whole stops the change, as its rules would be lost.
if printf '%s\\n' "$tables" | grep -Eq "^table inet ${TABLE}( |$)"; then
    nft list table inet ${TABLE} > "$dir/rules" || exit 1
    if [ "$(head -n 1 "$dir/rules")" != "table inet ${TABLE} {" ] || [ "$(tail -n 1 "$dir/rules")" != "}" ]; then
        exit ${SAVE_INCOMPLETE}
    fi
    cat "$dir/rules" >> "$dir/table"
    rm -f "$dir/rules"
fi
systemctl is-enabled ${UNIT} > "$dir/enabled" 2>/dev/null || true
systemctl is-active ${UNIT} > "$dir/active" 2>/dev/null || true
if [ -e ${at}${TRANSIENT_FILE} ]; then cp -a ${at}${TRANSIENT_FILE} "$dir/transient"; fi
`;

/* Puts that back, once the files are as they were.  The unit is enabled as
 * before, for the target that the unit which is there now names.  It is
 * also active as before; but starting it loads the permanent zones over
 * those until the next boot, and stopping it deletes the table.  So it is
 * started before the old zones and rules come back, and it is only stopped
 * when there was no table: with one, there would be a moment without it, so
 * then it is stopped without deleting the table.
 * A unit that does not start shows on the page; what counts here are the
 * files and the rules.
 */
export const restoreState = (at = "") => `
failed=
systemctl daemon-reload || failed=1
if [ "$(cat "$dir/enabled" 2>/dev/null)" = enabled ]; then
    systemctl reenable ${UNIT} || failed=1
else
    systemctl disable ${UNIT} 2>/dev/null || true
fi
if [ "$(cat "$dir/active" 2>/dev/null)" = active ]; then
    systemctl start ${UNIT} 2>/dev/null || true
    if [ -e "$dir/transient" ]; then cp -a "$dir/transient" ${at}${TRANSIENT_FILE} || failed=1; fi
elif ! grep -q "^table inet ${TABLE} {" "$dir/table"; then
    systemctl stop ${UNIT} 2>/dev/null || true
elif systemctl -q is-active ${UNIT}; then
    # zones until the next boot only: the unit goes, the table stays
    keep=${at}/run/systemd/system/${UNIT}.d/zz-cockpit-nftables-keep.conf
    mkdir -p "\${keep%/*}"
    printf '[Service]\nExecStop=\n' > "$keep"
    systemctl daemon-reload || failed=1
    systemctl stop ${UNIT} 2>/dev/null || failed=1
    rm -f "$keep"
    rmdir "\${keep%/*}" 2>/dev/null || true
    systemctl daemon-reload || failed=1
fi
# Through a pipe: with SELinux, nft that a unit starts may not open a file
# below /run, and when it is given one as its input it reads nothing.
[ -r "$dir/table" ] && cat "$dir/table" | nft -f - || failed=1
[ -z "$failed" ]
`;

export interface Interface {
    name: string;
    addresses: string[];
    /* What this is a port of, such as a bridge or a bond.  Traffic arrives
     * there for the rules, never on the port. */
    master?: string;
}

/* The interfaces of the host and their addresses, from the kernel */
export async function listInterfaces(): Promise<Interface[]> {
    const output = await cockpit.spawn(["ip", "-j", "addr"], { err: "message" });
    const links: { ifname: string, master?: string, addr_info?: { local?: string }[] }[] = JSON.parse(output);
    return links.map(l => ({
        name: l.ifname,
        addresses: (l.addr_info ?? []).map(a => a.local ?? "").filter(Boolean),
        ...(l.master ? { master: l.master } : {}),
    }));
}

/* Does the host pass traffic on for others, such as guests? */
export function readForwarding(): Promise<boolean> {
    return cockpit.file("/proc/sys/net/ipv4/ip_forward").read()
            .then(content => content?.trim() == "1", () => false);
}

/* Why a zone filters nothing as the host is now: no interface has one of
 * its names, or only ports have, and `masters` are what they are ports of.
 * null when the zone has an interface that traffic arrives on, and for the
 * zone of all others.
 */
export function idleZone(firewall: Firewall, zone: Zone, links: Interface[]): { masters: string[] } | null {
    if (isRest(zone))
        return null;
    const own = links.filter(l => zoneOf(firewall, l.name)?.name == zone.name);
    if (own.some(l => !l.master))
        return null;
    return { masters: [...new Set(own.map(l => l.master ?? ""))] };
}

/* The names in the field of the dialog that only match ports, each with
 * what those are ports of.  A name that matches nothing may be for an
 * interface that comes later, and is left alone.
 */
export function portNames(interfaces: string, links: Interface[]): { name: string, masters: string[] }[] {
    return words(interfaces).flatMap(name => {
        const matched = links.filter(l => name != "*" && matches(name, l.name));
        if (matched.length == 0 || matched.some(l => !l.master))
            return [];
        return [{ name, masters: [...new Set(matched.map(l => l.master ?? ""))] }];
    });
}

interface Endpoint { address: string, port: number, peer: string, link?: string }

/* What the browser shows is no good for this: behind a forwarded port or a
 * proxy, the page thinks that it is somewhere else.  The host knows better.
 * This prints both ends of the connections that Cockpit has now, and of the
 * SSH connection that this session came through, if any.  Without ss it
 * ends with NO_SS.
 */
export const NO_SS = 76;
const ENDPOINTS = `
command -v ss >/dev/null || exit ${NO_SS}
for port in $(systemctl show cockpit.socket --property=Listen --value | grep -o ':[0-9]*' | tr -d : | sort -u); do
    ss -Htn state established "sport = :$port" | awk '{ print $3, $4 }'
done
set -- $SSH_CONNECTION
[ $# -lt 4 ] || echo "[$3]:$4 [$1]:$2"
`;

/* Where connections that this page depends on arrive at the host */
async function sessionEndpoints(): Promise<Endpoint[]> {
    const output = await cockpit.spawn(["sh", "-c", ENDPOINTS], { err: "message" }).catch(ex => {
        if ((ex as cockpit.ProcessError).exit_status === NO_SS)
            throw new Error(_("ss of iproute is needed to see how this page is reached"));
        throw ex;
    });
    const endpoints: Endpoint[] = [];
    // IPv4 addresses come as IPv6 ones when the socket is for both
    // and an address that only counts on one interface has that after a "%"
    const split = (end: string) => end.slice(0, end.lastIndexOf(":")).replace(/^\[|\]$/g, "")
            .replace(/^::ffff:/, "")
            .split("%");
    for (const line of new Set(output.split("\n").filter(Boolean))) {
        const [local, peer = ""] = line.split(" ");
        const [address, link] = split(local);
        endpoints.push({ address, port: Number(local.slice(local.lastIndexOf(":") + 1)), peer: split(peer)[0], ...(link ? { link } : {}) });
    }
    return endpoints;
}

/* The interface that a connection arrives on.  Which interface has the
 * address that was called says nothing: the kernel takes a packet for any
 * of its addresses on any interface.  It is the one that the way back to
 * the other end leaves through, or the one that a link-local address names.
 * The way back is asked for from the address that was called, as rules for
 * routing may go by that, and without it when the kernel has no answer.
 */
async function arrivesOn({ address, peer, link }: Endpoint): Promise<string | null> {
    if (link)
        return link;
    for (const from of [["from", address], []]) {
        try {
            const [route] = JSON.parse(await cockpit.spawn(["ip", "-j", "route", "get", peer, ...from], { err: "ignore" }));
            if (typeof route?.dev == "string")
                return route.dev;
        } catch (ex) {
            logDebug("no route back to", peer, from, ex);
        }
    }
    return null;
}

export function inNetwork(address: string, network: string): boolean {
    const [base, prefix] = network.split("/");
    const a = bits(address);
    const b = bits(base);
    if (a === null || b === null)
        return false;
    const length = prefix === undefined ? b.length : Number(prefix);
    return a.length == b.length && a.slice(0, length) == b.slice(0, length);
}

export function allows(zone: Zone, port: number, peer: string): boolean {
    return zone.incoming == "accept" || zone.allowed.map(parseAllowed).some(({ ports, source }) =>
        (!source || inNetwork(peer, source)) && ports.filter(p => p.endsWith("/tcp")).some(p => {
            const [from, to] = p.split("/")[0].split("-").map(Number);
            return port >= from && port <= (to ?? from);
        }));
}

/* What the check below has against zones.  The change can be made anyway. */
export class LockoutError extends Error {}

/* The undo only sees a firewall that shuts this page out where it can try a
 * new connection: the one that the page has is let through as an old one.
 * So such a firewall is not made in the first place, unless it is asked for
 * twice.  The host cannot tell which of the connections to Cockpit is the
 * one of this page, so all of them count; and what the zones in effect shut
 * out already, `inEffect`, is not held against a change.  When nothing can
 * be found out, that is said.
 */
export async function checkLockout(firewall: Firewall, inEffect?: Firewall): Promise<void> {
    // zones that accept everything shut nobody out
    if (firewall.zones.every(z => z.incoming == "accept"))
        return;

    const unknown = _("How this page is reached could not be found out, so it is not known whether the change would shut the page out.");
    let endpoints;
    try {
        endpoints = await sessionEndpoints();
    } catch (ex) {
        throw new LockoutError(unknown + " " + errorMessage(ex));
    }
    if (endpoints.length == 0)
        throw new LockoutError(unknown);

    const links = new Map<string, Promise<string | null>>();
    for (const endpoint of endpoints) {
        const { address, port, peer } = endpoint;
        const key = `${peer} ${address} ${endpoint.link ?? ""}`;
        const lookup = links.get(key) ?? arrivesOn(endpoint);
        links.set(key, lookup);
        const link = await lookup;
        if (!link) {
            throw new LockoutError(cockpit.format(
                _("The interface that the connection from $0 to port $1 arrives through could not be found out, so it is not known whether the change would shut the page out."),
                peer, port));
        }
        const zone = zoneOf(firewall, link);
        const now = inEffect && zoneOf(inEffect, link);
        if (zone && !allows(zone, port, peer) && !(now && !allows(now, port, peer))) {
            throw new LockoutError(cockpit.format(
                _("A connection from $0 to port $1 arrives through $2. Zone $3 would have that interface and not allow the port from there. If the connection is the one of this page, the change would shut the page out. Allow the port in the zone first."),
                peer, port, link, zone.name));
        }
    }
}

/* Where a new connection to the Cockpit of this page goes, as Cockpit works
 * it out for its own; null when a new connection says nothing about this
 * host.  That is so when the page came through another host: logged in
 * there, with this host added to it or named at the login.
 */
export function probeUrl(): string | null {
    try {
        const url = cockpit.transport.uri("socket");
        if (cockpit.transport.host != "localhost" || /\/cockpit\+=[^/]*\/socket$/.test(url) || typeof WebSocket != "function")
            return null;
        return url;
    } catch (ex) {
        logDebug("no address for a new connection", ex);
        return null;
    }
}

/* How long a new connection may take, in seconds; less than the undo gives a probe */
const PROBE_TIMEOUT = 4;

/* Open a second connection to Cockpit and close it again.  A WebSocket is
 * always a connection of its own, where a request could use one that is
 * open already.
 */
export function probeConnection(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, "cockpit1");
        const done = (error?: Error) => {
            window.clearTimeout(timer);
            socket.onopen = socket.onerror = socket.onclose = null;
            socket.close();
            if (error)
                reject(error);
            else
                resolve();
        };
        const refused = () => done(new Error(_("A new connection to this host did not get through.")));
        const timer = window.setTimeout(refused, PROBE_TIMEOUT * 1000);
        socket.onopen = () => done();
        socket.onerror = socket.onclose = refused;
    });
}

/* nft has the last word on the rules.  Nothing has changed when this
 * fails, so there is nothing to undo.
 */
async function checkRuleset(ruleset: string): Promise<void> {
    const checked = RUN_DIR + "/zones.check";
    try {
        await cockpit.spawn(["mkdir", "-p", RUN_DIR], root);
        await cockpit.file(checked, { superuser: "require" }).replace(ruleset);
        await cockpit.spawn(["nft", "-c", "-f", checked], root);
    } catch (ex) {
        throw problemOf(ex) == "no-nft" ? new Error(NO_NFT()) : ex;
    } finally {
        await cockpit.spawn(["rm", "-f", checked], root).catch(() => null);
    }
}

/* The undo of a change of the zones, and the units that it runs as */
const UNDO = { owner: "cockpit-nftables", name: "zones" };
const UNDO_UNITS = [".timer", ".service"].map(suffix => `${UNDO.owner}-${UNDO.name}-rollback${suffix}`);

export interface ApplyOptions {
    /* What the change was made from.  When the host has other zones by now,
     * someone else has changed them and the change is refused. */
    from?: FirewallState;
    /* Make the change although it may shut this page out */
    force?: boolean;
}

/* Put zones into effect, permanently or until the next boot.  Like a change
 * to the network, this is undone when it cuts us off from the host; and
 * where the page can try, also when a new connection does not get through.
 */
export async function applyFirewall(firewall: Firewall, persistence: Persistence, { from, force = false }: ApplyOptions = {}): Promise<void> {
    const invalid = invalidFirewall(firewall);
    if (invalid)
        throw new Error(invalid);

    const ruleset = formatRuleset(firewall);
    const empty = firewall.zones.length == 0;

    await checkRuleset(ruleset);

    // What the zones in effect shut out already is only known when their
    // rules are what this version makes of them, in the file and loaded.
    // Rules that someone changed may let in more than the zones say.
    const inEffect = from?.active && !from.outdated && !from.unreadable && from.failure === null ? from.firewall : undefined;
    if (!force)
        await checkLockout(firewall, inEffect && await tableMatches(formatRuleset(inEffect)) ? inEffect : undefined);

    // Right before the change, so that a change of someone else is either
    // seen here or still waiting for its confirmation, which refuses this one
    if (from) {
        const now = await readFiles();
        if (now.readError !== null)
            throw new Error(cockpit.format(_("$0 could not be read, so the zones are not changed: $1"), now.unreadable, now.readError));
        if (now.unreadable || !sameZones(now.firewall, from.firewall) || (now.outdated && !from.outdated)) {
            // other zones may also be a change that is about to be undone, such as the last try of the same dialog
            const undoing = await cockpit.spawn(["systemctl", "-q", "is-active", ...UNDO_UNITS], root).then(() => true, () => false);
            throw new Error(undoing
                ? _("An earlier change is still waiting to be confirmed or undone. Try again in half a minute.")
                : _("The zones of this host have been changed in the meantime. Close this dialog to see them."));
        }
    }

    const url = probeUrl();

    await withRollback({
        ...UNDO,
        files: [PERMANENT_FILE, TRANSIENT_FILE, UNIT_FILE],
        save: saveState(),
        saveErrors: { [SAVE_INCOMPLETE]: cockpit.format(_("The rules of table inet $0 could not be saved completely"), TABLE) },
        restore: restoreState(),
        ...(url ? { probe: () => probeConnection(url) } : {}),
    }, async () => {
        await cockpit.spawn(["mkdir", "-p", RUN_DIR, "/etc/nftables"], root);

        if (persistence == "permanent") {
            await cockpit.spawn(["rm", "-f", TRANSIENT_FILE], root);
            if (empty) {
                await cockpit.spawn(["sh", "-c", DISABLE_UNIT], root);
            } else {
                await cockpit.file(PERMANENT_FILE, { superuser: "require" }).replace(ruleset);
                await enableUnit();
                await cockpit.spawn(["systemctl", "reload-or-restart", UNIT], root);
                return;
            }
        } else {
            // No zones until the next boot only have to be written down when
            // there are permanent ones to stand in for
            const standsIn = !empty || await exists(PERMANENT_FILE);
            if (standsIn) {
                await cockpit.file(TRANSIENT_FILE, { superuser: "require" }).replace(ruleset);
                await cockpit.spawn(["nft", "-f", TRANSIENT_FILE], root);
                return;
            }
            await cockpit.spawn(["rm", "-f", TRANSIENT_FILE], root);
        }

        await cockpit.spawn(["sh", "-c", `nft delete table inet ${TABLE} 2>/dev/null || true`], root);
    });
}

/*
 * Everything else that nftables has, to look at
 */

export interface FirewallChain { name: string, hook: string, type: string, policy: string, rules: number }
export interface FirewallTable { family: string, name: string, chains: FirewallChain[], rules: number }

/* The tables of nftables; null without the access to read them */
export async function listTables(): Promise<FirewallTable[] | null> {
    let output;
    try {
        output = await cockpit.spawn(["nft", "-j", "list", "ruleset"], { err: "message", superuser: "require" });
    } catch (ex) {
        logDebug("cannot read the firewall", ex);
        const problem = problemOf(ex);
        if (problem == "no-access")
            return null;
        throw problem == "no-nft" ? new Error(NO_NFT()) : ex;
    }

    type Item = Record<string, { family: string, table?: string, name?: string, chain?: string, hook?: string, type?: string, policy?: string }>;
    const items: Item[] = JSON.parse(output).nftables ?? [];
    const tables = new Map<string, FirewallTable>();
    const chains = new Map<string, FirewallChain>();

    for (const item of items) {
        if (item.table) {
            const t = item.table;
            tables.set(t.family + " " + t.name, { family: t.family, name: t.name ?? "", chains: [], rules: 0 });
        } else if (item.chain) {
            const c = item.chain;
            const chain = { name: c.name ?? "", hook: c.hook ?? "", type: c.type ?? "", policy: c.policy ?? "", rules: 0 };
            chains.set(`${c.family} ${c.table} ${c.name}`, chain);
            tables.get(c.family + " " + c.table)?.chains.push(chain);
        } else if (item.rule) {
            const r = item.rule;
            const table = tables.get(r.family + " " + r.table);
            const chain = chains.get(`${r.family} ${r.table} ${r.chain}`);
            if (table)
                table.rules++;
            if (chain)
                chain.rules++;
        }
    }
    return [...tables.values()];
}

export function readTable(table: FirewallTable): Promise<string> {
    return cockpit.spawn(["nft", "list", "table", table.family, table.name], { err: "message", superuser: "require" });
}

/*
 * The firewall of builds before 0.6: table inet cockpit_machined, loaded at
 * boot by a unit of its own from a file of its own.  Nothing of the page
 * uses it any more.
 */

const LEGACY_FILES = ["/etc/nftables/cockpit-machined.nft", "/etc/systemd/system/cockpit-machined-firewall.service"];

/* Is anything of the old firewall left: its table, its file or its unit? */
export async function legacyFirewallLeft(tables: FirewallTable[] | null | undefined): Promise<boolean> {
    if (tables?.some(t => t.family == "inet" && t.name == "cockpit_machined"))
        return true;
    if (!tables)
        return false;
    try {
        const found = await cockpit.spawn(["sh", "-c", 'for f; do [ ! -e "$f" ] || echo "$f"; done', "sh", ...LEGACY_FILES],
                                          { err: "ignore", superuser: "try" });
        return found.trim() != "";
    } catch {
        return false;
    }
}

/* Stops and removes the old firewall.  What it let through or kept out is
 * then up to the zones of this page, or nobody. */
export async function removeLegacyFirewall(): Promise<void> {
    await cockpit.spawn(["sh", "-ec", `
systemctl disable --now cockpit-machined-firewall.service 2>/dev/null || true
rm -f -- "$@"
systemctl daemon-reload
rm -f /run/cockpit-machined/firewall.nft
if nft list table inet cockpit_machined >/dev/null 2>&1; then nft delete table inet cockpit_machined; fi
`, "sh", ...LEGACY_FILES], root);
}
