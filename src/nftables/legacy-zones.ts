/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The firewall of versions before 0.10, which had zones as firewalld has
 * them.  Files with zones are still read, and turned into chains.
 */

import cockpit from 'cockpit';

import { type Verdict, PROTOCOLS, SERVICES, TABLE, matches, MODEL_MARK, validAllowed, validInterface, validNetwork } from './names';

const _ = cockpit.gettext;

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

export const validZoneName = (name: string) => /^[a-z][a-z0-9_]{0,30}$/.test(name) && name != "any";

/* The zone for every interface that is in no other */
export const isRest = (zone: Zone) => zone.interfaces.includes("*");

function parseAllowed(item: string): { ports: string[], protocols: number[], source?: string } {
    const [what, source] = item.split("@");
    if (what in PROTOCOLS)
        return { ports: [], protocols: [PROTOCOLS[what]], source };
    return { ports: what in SERVICES ? SERVICES[what] : [what], protocols: [], source };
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

/*
 * From zones to rules
 */

const set = (items: string[]) => items.length == 1 ? items[0] : "{ " + items.join(", ") + " }";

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

export function formatZones(firewall: Firewall): string {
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
        MODEL_MARK + JSON.stringify({ version: 1, zones: firewall.zones }),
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

/* The zones of the data in a file; null when it is not zones as those
 * versions wrote them. */
export function readZones(value: unknown): Firewall | null {
    if (!Array.isArray(value))
        return null;
    const zones: Zone[] = [];
    for (const z of value) {
        if (!z || typeof z.name != "string" || !strings(z.interfaces) || typeof z.incoming != "string" ||
            !strings(z.allowed) || !strings(z.forwardTo) || !(z.blocked === undefined || strings(z.blocked)) ||
            typeof z.masquerade != "boolean")
            return null;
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
    return invalidFirewall({ zones }) === null ? { zones } : null;
}
