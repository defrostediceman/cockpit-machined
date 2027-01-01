/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The firewall as nftables has it: sets, chains and rules, kept as data.
 *
 * Nothing in here talks to the host.  It says whether a firewall makes
 * sense, writes it as a table of nftables, makes one from the zones of
 * earlier versions, and follows a packet through it, which is how a change
 * that would shut the page out is found before it is made.
 */

import cockpit from 'cockpit';

import { type Firewall as ZoneFirewall, isRest, patterns } from './legacy-zones';
import { type Verdict, PROTOCOLS, SERVICES, bits, inNetwork, matches, validAllowed, validInterface, validNetwork } from './names';

const _ = cockpit.gettext;

const SET_TYPES = ["addresses", "ports", "interfaces"] as const;
export type SetType = typeof SET_TYPES[number];

/* Things with a name that many rules can use, as "@name" */
export interface NamedSet {
    name: string;
    type: SetType;
    /* Addresses and networks of IPv4 and IPv6; services and "port/protocol";
     * or interfaces, where a "*" at the end matches the rest of a name */
    elements: string[];
}

export type Action =
    | { type: Verdict | "return" | "masquerade" }
    | { type: "jump", chain: string }
    | { type: "dnat", address: string, port?: number };

/* A rule takes a packet that all of its fields match.  In a list one match
 * is enough, and a field that is not there matches everything. */
export interface Rule {
    /* The interface a packet comes in or leaves through */
    iif?: string[];
    oif?: string[];
    from?: string[];
    to?: string[];
    /* Names from SERVICES and PROTOCOLS, "icmp", "port/protocol" */
    services?: string[];
    /* Replies and what belongs to an open connection, packets that make no
     * sense, or what a port forward sent on */
    ct?: "replies" | "invalid" | "dnat";
    family?: "ip" | "ip6";
    /* Only what this host sends itself */
    fromHost?: true;
    action: Action;
    comment?: string;
    /* Packets also go to LOG_GROUP, for the page to list */
    log?: true | undefined;
}

export const HOOKS = ["prerouting", "input", "forward", "output", "postrouting"] as const;
export type Hook = typeof HOOKS[number];

/* A chain with the name of a hook is where the kernel starts; any other one
 * is only used by the rules that jump to it. */
export interface Chain {
    name: string;
    /* What happens at the end of a chain of a hook */
    policy?: "accept" | "drop";
    /* What the policy drops also goes to LOG_GROUP */
    log?: true | undefined;
    rules: Rule[];
}

export interface Ruleset {
    sets: NamedSet[];
    chains: Chain[];
}

export const isHook = (name: string): name is Hook => (HOOKS as readonly string[]).includes(name);
const isNat = (name: string) => name == "prerouting" || name == "postrouting";

/* The group of NFLOG that the rules of this page log to */
const LOG_GROUP = 9090;

const ICMP = "icmp";
const PORT_RANGE = /^(\d+)(?:-(\d+))?\/(tcp|udp)$/;

/* Words that nft does not take for a name.  Only those that someone may
 * think of; nft checks every ruleset before it is used. */
const RESERVED = new Set(["accept", "drop", "reject", "jump", "goto", "return", "queue", "continue", "log", "counter", "limit", "quota",
    "ip", "ip6", "inet", "arp", "bridge", "netdev", "tcp", "udp", "icmp", "icmpv6", "sctp", "dccp", "esp", "ah", "comp", "vlan", "ether",
    "table", "chain", "rule", "set", "map", "element", "flowtable", "hook", "type", "policy", "priority", "device", "devices", "meta", "ct",
    "mark", "fib", "rt", "socket", "snat", "dnat", "masquerade", "redirect", "state", "status", "zone", "label", "comment", "flags", "timeout",
    "interval", "constant", "dynamic", "performance", "memory", "size", "elements", "position", "index", "handle", "all", "any", "and", "or", "xor", "not",
    "eq", "ne", "lt", "gt", "le", "ge", "add", "create", "delete", "destroy", "list", "flush", "rename", "insert", "replace", "reset", "monitor",
    "import", "export", "describe", "include", "define", "undefine", "redefine", "ruleset", "last", "exthdr", "hash", "id", "length", "protocol",
    "version", "with", "to", "over", "until", "burst", "second", "minute", "hour", "day", "week", "bytes", "packets", "random", "persistent",
    "synproxy", "tproxy", "dup", "fwd", "notrack", "secmark", "helper", "expectation", "original", "reply", "saddr", "daddr", "sport", "dport",
    "iif", "oif", "iifname", "oifname", "time", "expires", "used", "type", "code", "gateway", "offload", "cgroup", "level", "prefix", "group"]);

export const validName = (name: string) => /^[a-z][a-z0-9_]{0,39}$/.test(name) && !RESERVED.has(name);
export const validAddress = (value: string) => value.includes("/") ? validNetwork(value) : bits(value) !== null;
export const validService = (value: string) => value == ICMP || (!value.includes("@") && validAllowed(value));
/* nft takes 128 bytes, and has no way to write a quote */
export const validComment = (value: string) => /^[^"\\\p{Cc}]+$/u.test(value) && new TextEncoder().encode(value).length <= 120;

const has = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);
const isV6 = (address: string) => address.includes(":");
const familyOf = (address: string) => isV6(address) ? "ip6" as const : "ip" as const;

interface Services { tcp: string[], udp: string[], protocols: number[] }

/* The ports and protocols behind the names */
function resolveServices(items: string[]): Services {
    const all: Services = { tcp: [], udp: [], protocols: [] };
    for (const item of items) {
        if (item == ICMP) {
            all.protocols.push(1, 58);
        } else if (has(PROTOCOLS, item)) {
            all.protocols.push(PROTOCOLS[item]);
        } else {
            for (const port of has(SERVICES, item) ? SERVICES[item] : [item]) {
                const [number, protocol] = port.split("/");
                all[protocol as "tcp" | "udp"].push(number);
            }
        }
    }
    const unique = <T, >(values: T[]) => [...new Set(values)];
    return { tcp: unique(all.tcp), udp: unique(all.udp), protocols: unique(all.protocols) };
}

const split = (items: string[]) => ({
    sets: items.filter(i => i.startsWith("@")).map(i => i.slice(1)),
    plain: items.filter(i => !i.startsWith("@")),
});

const FIELDS = { iif: "interfaces", oif: "interfaces", from: "addresses", to: "addresses", services: "ports" } as const;
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];

const valid: Record<SetType, (value: string) => boolean> = {
    interfaces: validInterface,
    addresses: validAddress,
    ports: validService,
};

/* The families that a rule can match at all; none when its fields contradict each other */
function familiesOf(rule: Rule): ("ip" | "ip6")[] {
    const { action } = rule;
    return (["ip", "ip6"] as const).filter(family =>
        (!rule.family || rule.family == family) &&
        [rule.from, rule.to].every(list => !list || list.some(a => a.startsWith("@") || familyOf(a) == family)) &&
        (action.type != "dnat" || familyOf(action.address) == family));
}

/*
 * What is wrong with a firewall
 */

/* What is wrong with one rule of a chain; null when it can be written */
export function invalidRule(ruleset: Ruleset, chain: string, rule: Rule): string | null {
    for (const field of FIELD_NAMES) {
        const list = rule[field];
        if (!list)
            continue;
        if (list.length == 0)
            return _("An empty list matches nothing");
        const { sets, plain } = split(list);
        for (const name of sets) {
            const set = ruleset.sets.find(s => s.name == name);
            if (!set)
                return cockpit.format(_("Set $0 does not exist"), name);
            if (set.type != FIELDS[field])
                return cockpit.format(_("Set $0 has the wrong type for this field"), name);
        }
        const bad = plain.find(value => !valid[FIELDS[field]](value));
        if (bad !== undefined)
            return cockpit.format(_("\"$0\" cannot be used here"), bad);
    }

    if (rule.iif && (chain == "output" || chain == "postrouting"))
        return _("This chain cannot match an incoming interface");
    if (rule.oif && (chain == "input" || chain == "prerouting"))
        return _("This chain cannot match an outgoing interface");
    if (rule.comment !== undefined && !validComment(rule.comment))
        return _("A comment can have up to 120 characters, without quotes or backslashes");
    if (familiesOf(rule).length == 0)
        return _("All addresses and the IP version of a rule must match");

    const { action } = rule;
    if (action.type == "masquerade" && chain != "postrouting")
        return _("Only the postrouting chain can masquerade");
    if (action.type == "dnat") {
        if (chain != "prerouting")
            return _("Only the prerouting chain can forward ports");
        if (bits(action.address) === null)
            return cockpit.format(_("\"$0\" is not an address"), action.address);
        if (!rule.services)
            return _("A port forward needs at least one port");
        const { sets, plain } = split(rule.services);
        if (sets.length > 0 || resolveServices(plain).protocols.length > 0)
            return _("A port forward needs ports, not sets or protocols");
        if (action.port !== undefined && !(Number.isInteger(action.port) && action.port >= 1 && action.port <= 65535))
            return _("A port is a number from 1 to 65535");
    }
    if (isNat(chain) && ["reject", "drop", "jump"].includes(action.type))
        return _("This chain cannot reject, drop or jump");
    if (action.type == "jump") {
        if (isHook(action.chain) || !ruleset.chains.some(c => c.name == action.chain))
            return cockpit.format(_("There is no chain $0 to jump to"), action.chain);
    }
    return null;
}

/* A chain that gets back to itself through jumps, which the kernel refuses */
function loop(ruleset: Ruleset): string | null {
    const done = new Set<string>();
    const visit = (name: string, above: string[]): string | null => {
        if (above.includes(name))
            return name;
        if (done.has(name))
            return null;
        for (const { action } of ruleset.chains.find(c => c.name == name)?.rules ?? []) {
            const found = action.type == "jump" ? visit(action.chain, [...above, name]) : null;
            if (found)
                return found;
        }
        done.add(name);
        return null;
    };
    for (const chain of ruleset.chains) {
        const found = visit(chain.name, []);
        if (found)
            return found;
    }
    return null;
}

/* A set of addresses is two for nft, one for each family */
const writtenAs = (type: SetType, name: string) => type == "addresses" ? [name, name + "_ip", name + "_ip6"] : [name];

/* What is wrong with a firewall, with the place; null when nft can have it.
 * The rules are written from the data as it is, so this looks at everything.
 */
export function invalidRuleset(ruleset: Ruleset): string | null {
    const sets = new Set<string>();
    for (const { name, type, elements } of ruleset.sets) {
        if (!validName(name))
            return cockpit.format(_("\"$0\" is not a valid set name"), name);
        if (writtenAs(type, name).some(n => sets.has(n)))
            return cockpit.format(_("The set name $0 is already in use"), name);
        writtenAs(type, name).forEach(n => sets.add(n));
        if (!has(valid, type))
            return cockpit.format(_("Set $0: \"$1\" is not a valid set type"), name, type);
        const bad = elements.find(e => !valid[type](e) || (type == "ports" && resolveServices([e]).protocols.length > 0));
        if (bad !== undefined)
            return cockpit.format(_("Set $0: \"$1\" is not a valid element"), name, bad);
    }

    const chains = new Set<string>();
    for (const { name, policy, log, rules } of ruleset.chains) {
        if (!validName(name))
            return cockpit.format(_("\"$0\" is not a valid chain name"), name);
        if (chains.has(name))
            return cockpit.format(_("The chain name $0 is already in use"), name);
        chains.add(name);
        if (policy !== undefined && (!isHook(name) || !["accept", "drop"].includes(policy) || (isNat(name) && policy != "accept")))
            return cockpit.format(_("Chain $0 cannot have the policy \"$1\""), name, policy);
        if (log && policy != "drop")
            return cockpit.format(_("Chain $0 can only log packets when its policy is drop"), name);
        for (const [index, rule] of rules.entries()) {
            const wrong = invalidRule(ruleset, name, rule);
            if (wrong)
                return cockpit.format(_("Chain $0, rule $1: $2"), name, index + 1, wrong);
        }
    }

    const round = loop(ruleset);
    return round ? cockpit.format(_("Chain $0 jumps back to itself"), round) : null;
}

/*
 * As a table of nftables
 */

const anyOf = (items: (string | number)[]) => items.length == 1 ? String(items[0]) : "{ " + items.join(", ") + " }";
const quoted = (name: string) => `"${name}"`;

/* One match for the plain values of a list and one for each set, as nft does not mix them */
function either(list: string[], plain: (values: string[]) => string[], set: (name: string) => string): string[] {
    const parts = split(list);
    return [...(parts.plain.length > 0 ? plain([...new Set(parts.plain)]) : []), ...parts.sets.map(set)];
}

const interfaceMatches = (key: string, list: string[] | undefined) =>
    list ? either(list, names => [`${key} ${anyOf(names.map(quoted))}`], name => `${key} @${name}`) : [""];

const addressMatches = (family: "ip" | "ip6", key: string, list: string[] | undefined) =>
    list
        ? either(list,
                 all => {
                     const own = all.filter(a => familyOf(a) == family);
                     return own.length > 0 ? [`${family} ${key} ${anyOf(own)}`] : [];
                 },
                 name => `${family} ${key} @${name}_${family}`)
        : [""];

function serviceMatches(list: string[] | undefined): string[] {
    if (!list)
        return [""];
    return either(list, items => {
        const { tcp, udp, protocols } = resolveServices(items);
        // nft knows these two by name, the others it would look up on the host
        const names = protocols.map(p => p == 1 ? "icmp" : p == 58 ? "ipv6-icmp" : p);
        return [
            ...(tcp.length > 0 ? ["tcp dport " + anyOf(tcp)] : []),
            ...(udp.length > 0 ? ["udp dport " + anyOf(udp)] : []),
            ...(names.length > 0 ? ["meta l4proto " + anyOf(names)] : []),
        ];
    }, name => `meta l4proto . th dport @${name}`);
}

function formatAction(action: Action): string {
    switch (action.type) {
    case "reject": return "reject with icmpx type admin-prohibited";
    case "jump": return "jump " + action.chain;
    case "dnat": {
        const { address, port } = action;
        const target = port === undefined ? address : `${isV6(address) ? `[${address}]` : address}:${port}`;
        return `dnat ${familyOf(address)} to ${target}`;
    }
    default: return action.type;
    }
}

const CT = { replies: "ct state established,related", invalid: "ct state invalid", dnat: "ct status dnat" };

/* A limit that is used up ends its line, so this is never in front of a verdict */
const formatLog = (prefix: string) => `limit rate 10/second burst 20 packets log prefix "${prefix}" group ${LOG_GROUP}`;

/* The lines that a rule is for nft: more than one when it is about both
 * IPv4 and IPv6 addresses, or both TCP and UDP, and each one twice when it
 * logs.  `at` is its chain and its number there. */
export function formatRule(rule: Rule, at: string): string[] {
    const families = familiesOf(rule);
    // what has no addresses is one line for both families
    const perFamily = rule.from || rule.to
        ? families.map(family => ({ family, named: "" }))
        : [{ family: families[0], named: families.length == 1 ? "meta nfproto " + (families[0] == "ip" ? "ipv4" : "ipv6") : "" }];

    const lines = [];
    for (const { family, named } of perFamily) {
        for (const iif of interfaceMatches("iifname", rule.iif))
            for (const oif of interfaceMatches("oifname", rule.oif))
                for (const from of addressMatches(family, "saddr", rule.from))
                    for (const to of addressMatches(family, "daddr", rule.to))
                        for (const service of serviceMatches(rule.services)) {
                            const match = [
                                iif, oif, named, rule.fromHost ? "fib saddr type local" : "", rule.ct ? CT[rule.ct] : "",
                                from, to, service,
                            ].filter(Boolean).map(part => part + " ")
                                    .join("");
                            if (rule.log)
                                lines.push(match + formatLog(at));
                            lines.push(`${match}counter ${formatAction(rule.action)}${rule.comment ? ` comment "${rule.comment}"` : ""}`);
                        }
    }
    return lines;
}

/* The last line of a chain that filters: it counts what the policy decides */
export const formatPolicy = ({ name, log }: Chain): string[] =>
    isHook(name) && !isNat(name) ? ["counter" + (log ? " " + formatLog(name + " policy") : "")] : [];

export interface Count { packets: number, bytes: number }

/* What each rule of a chain and then its policy counted, from the counters
 * that the chain has in the kernel; nothing when those are of other rules */
export function countsOf(chain: Chain, counters: Count[]): Count[] {
    const lines = [...chain.rules.map(rule => formatRule(rule, "").length / (rule.log ? 2 : 1)), ...formatPolicy(chain).map(() => 1)];
    if (counters.length != lines.reduce((sum, n) => sum + n, 0))
        return [];
    const rest = [...counters];
    return lines.map(n => rest.splice(0, n)
            .reduce((sum, c) => ({ packets: sum.packets + c.packets, bytes: sum.bytes + c.bytes }), { packets: 0, bytes: 0 }));
}

/* Ports in a set with their protocol must not overlap, and nft does not
 * merge them.  Others stay in the order that they have: a file that is not as
 * it would be written counts as changed by hand. */
function mergePorts(ports: string[]): string[] {
    const merged: [number, number][] = [];
    for (const port of ports) {
        let [first, last = first] = port.split("-").map(Number);
        for (let i; (i = merged.findIndex(([from, to]) => from <= last && first <= to)) >= 0;) {
            const [[from, to]] = merged.splice(i, 1);
            [first, last] = [Math.min(first, from), Math.max(last, to)];
        }
        merged.push([first, last]);
    }
    return merged.map(([first, last]) => first == last ? String(first) : `${first}-${last}`);
}

function formatSet({ name, type, elements }: NamedSet): string[] {
    const block = (as: string, key: string, items: string[]) => [
        `\tset ${as} {`,
        `\t\ttype ${key}`,
        "\t\tflags interval",
        // networks in each other are fine
        "\t\tauto-merge",
        ...(items.length > 0 ? [`\t\telements = { ${items.join(", ")} }`] : []),
        "\t}",
        "",
    ];
    const all = [...new Set(elements)];
    if (type == "interfaces")
        return block(name, "ifname", all.filter(i => !all.some(o => o != i && matches(o, i))).map(quoted));
    if (type == "ports") {
        const { tcp, udp } = resolveServices(all);
        return block(name, "inet_proto . inet_service", [...mergePorts(tcp).map(p => "tcp . " + p), ...mergePorts(udp).map(p => "udp . " + p)])
                .filter(line => line != "\t\tauto-merge");
    }
    return [
        ...block(name + "_ip", "ipv4_addr", all.filter(a => !isV6(a))),
        ...block(name + "_ip6", "ipv6_addr", all.filter(isV6)),
    ];
}

const PRIORITY: Record<Hook, string> = {
    prerouting: "type nat hook prerouting priority dstnat",
    input: "type filter hook input priority filter",
    forward: "type filter hook forward priority filter",
    output: "type filter hook output priority filter",
    postrouting: "type nat hook postrouting priority srcnat",
};

/* The table, without anything around it */
export function formatTable(ruleset: Ruleset, table: string): string {
    const lines = [`table inet ${table} {`, ...ruleset.sets.flatMap(formatSet)];
    for (const chain of ruleset.chains) {
        const { name, policy, rules } = chain;
        lines.push(
            `\tchain ${name} {`,
            ...(isHook(name) ? [`\t\t${PRIORITY[name]}; policy ${policy ?? "accept"};`] : []),
            ...[...rules.flatMap((rule, index) => formatRule(rule, `${name} ${index + 1}`)), ...formatPolicy(chain)].map(line => "\t\t" + line),
            "\t}",
            "");
    }
    if (lines.length > 1)
        lines.pop();
    return [...lines, "}"].join("\n") + "\n";
}

/*
 * From zones, and to start with
 */

const REPLIES: Rule[] = [
    { ct: "replies", action: { type: "accept" } },
    { ct: "invalid", action: { type: "drop" } },
];

/* The same firewall as the zones made, line by line: a chain for what comes
 * to the host and one for what it passes on, for every zone. */
export function fromZones({ zones }: ZoneFirewall): Ruleset {
    if (zones.length == 0)
        return { sets: [], chains: [] };

    const rest = zones.find(isRest);
    const named = zones.filter(z => !isRest(z));
    const all = rest ? [...named, rest] : named;
    const ordered = patterns(named);
    const jumps = (prefix: string): Rule[] => ordered.map(({ pattern, zone }) =>
        ({ iif: [pattern], action: { type: "jump", chain: `${prefix}_${zone.name}` } }));

    const chains: Chain[] = [{
        name: "input",
        policy: "accept",
        rules: [
            ...jumps("in"),
            ...(rest ? [{ iif: ["lo"], action: { type: "accept" } }, { action: { type: "jump", chain: "in_" + rest.name } }] satisfies Rule[] : []),
        ],
    }];

    for (const zone of all) {
        const bySource = new Map<string, string[]>();
        for (const item of zone.allowed) {
            const [what, source = ""] = item.split("@");
            bySource.set(source, [...bySource.get(source) ?? [], what]);
        }
        chains.push({
            name: "in_" + zone.name,
            rules: [
                ...REPLIES,
                { services: [ICMP], action: { type: "accept" } },
                { to: ["fe80::/10"], services: ["dhcpv6-client"], action: { type: "accept" } },
                ...[...bySource].map(([source, services]): Rule =>
                    ({ ...(source ? { from: [source] } : {}), services, action: { type: "accept" } })),
                { action: { type: zone.incoming } },
            ],
        });
    }

    chains.push({
        name: "forward",
        policy: "accept",
        rules: [...jumps("fwd"), ...(rest ? [{ action: { type: "jump", chain: "fwd_" + rest.name } }] satisfies Rule[] : [])],
    });

    for (const zone of all) {
        const verdict = (allowed: boolean): Action => ({ type: allowed ? "accept" : "reject" });
        const blocked = zone.blocked ?? [];
        chains.push({
            name: "fwd_" + zone.name,
            rules: [
                ...REPLIES,
                { ct: "dnat", action: { type: "accept" } },
                ...(blocked.length > 0 ? [{ to: blocked, action: verdict(false) }] : []),
                ...(zone.forwardTo.includes("any")
                    ? [{ action: verdict(true) }]
                    : [
                        ...ordered.map(({ pattern, zone: target }) => ({ oif: [pattern], action: verdict(zone.forwardTo.includes(target.name)) })),
                        { action: verdict(!!rest && zone.forwardTo.includes(rest.name)) },
                    ]),
            ],
        });
    }

    if (all.some(z => z.masquerade && z.interfaces.length > 0)) {
        const nat = (masquerade: boolean): Action => ({ type: masquerade ? "masquerade" : "return" });
        chains.push({
            name: "postrouting",
            policy: "accept",
            rules: [
                { family: "ip6", action: nat(false) },
                { fromHost: true, action: nat(false) },
                { ct: "dnat", action: nat(false) },
                ...ordered.map(({ pattern, zone }) => ({ oif: [pattern], action: nat(zone.masquerade) })),
                ...(rest?.masquerade ? [{ oif: ["lo"], action: nat(false) }, { action: nat(true) }] : []),
            ],
        });
    }
    return { sets: [], chains };
}

/* What most hosts want: replies, ping, ssh and Cockpit, and nothing else.
 * What the host passes on for others is left as it is. */
export const typicalHost = (): Ruleset => ({
    sets: [],
    chains: [{
        name: "input",
        policy: "drop",
        rules: [
            REPLIES[0],
            { iif: ["lo"], action: { type: "accept" } },
            { services: [ICMP], action: { type: "accept" } },
            { to: ["fe80::/10"], services: ["dhcpv6-client"], action: { type: "accept" } },
            // Before the invalid ones go: the kernel takes a connection for
            // invalid when it still knows an earlier one with the same port,
            // and that can be the connection of this page
            { services: ["ssh", "cockpit"], action: { type: "accept" } },
            REPLIES[1],
        ],
    }],
});

/*
 * From a file
 */

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value == "object" && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v == "string");

class Unreadable extends Error {}

/* Anything that is not known is an error: a rule with a field that gets lost
 * would match more than was asked for. */
function only(value: unknown, keys: string[]): Record<string, unknown> {
    if (!isRecord(value) || Object.keys(value).some(key => !keys.includes(key)))
        throw new Unreadable();
    return value;
}

const SIMPLE = ["accept", "reject", "drop", "return", "masquerade"] as const;

function readAction(value: unknown): Action {
    const { type, chain, address, port } = only(value, ["type", "chain", "address", "port"]);
    const simple = SIMPLE.find(t => t === type);
    if (type === "jump" && typeof chain == "string" && address === undefined && port === undefined)
        return { type: "jump", chain };
    if (type === "dnat" && typeof address == "string" && chain === undefined && (port === undefined || typeof port == "number"))
        return { type: "dnat", address, ...(port === undefined ? {} : { port }) };
    if (simple && chain === undefined && address === undefined && port === undefined)
        return { type: simple };
    throw new Unreadable();
}

function readLog(log: unknown): { log?: true } {
    if (log !== undefined && log !== true)
        throw new Unreadable();
    return log ? { log } : {};
}

function readRule(value: unknown): Rule {
    const { ct, family, fromHost, action, comment, log, ...lists } = only(value, [...FIELD_NAMES, "ct", "family", "fromHost", "action", "comment", "log"]);
    const rule: Rule = { action: readAction(action), ...readLog(log) };
    for (const field of FIELD_NAMES) {
        const list = lists[field];
        if (strings(list))
            rule[field] = list;
        else if (list !== undefined)
            throw new Unreadable();
    }
    if (ct === "replies" || ct === "invalid" || ct === "dnat")
        rule.ct = ct;
    else if (ct !== undefined)
        throw new Unreadable();
    if (family === "ip" || family === "ip6")
        rule.family = family;
    else if (family !== undefined)
        throw new Unreadable();
    if (fromHost === true)
        rule.fromHost = fromHost;
    else if (fromHost !== undefined)
        throw new Unreadable();
    if (typeof comment == "string")
        rule.comment = comment;
    else if (comment !== undefined)
        throw new Unreadable();
    return rule;
}

/* A firewall from data that came from a file; null when it is not one that
 * this version of the page could have written. */
export function readRuleset(value: unknown): Ruleset | null {
    try {
        if (!isRecord(value) || !Array.isArray(value.sets) || !Array.isArray(value.chains))
            return null;
        const ruleset: Ruleset = {
            sets: value.sets.map(item => {
                const { name, type: kind, elements } = only(item, ["name", "type", "elements"]);
                const type = SET_TYPES.find(t => t === kind);
                if (typeof name != "string" || !type || !strings(elements))
                    throw new Unreadable();
                return { name, type, elements };
            }),
            chains: value.chains.map(item => {
                const { name, policy, log, rules } = only(item, ["name", "policy", "log", "rules"]);
                if (typeof name != "string" || !Array.isArray(rules) || !(policy === undefined || policy === "accept" || policy === "drop"))
                    throw new Unreadable();
                return { name, ...(policy ? { policy } : {}), ...readLog(log), rules: rules.map(readRule) };
            }),
        };
        return invalidRuleset(ruleset) === null ? ruleset : null;
    } catch (ex) {
        if (ex instanceof Unreadable)
            return null;
        throw ex;
    }
}

/*
 * The way of a packet
 */

export interface Packet {
    iif?: string;
    oif?: string;
    from: string;
    to: string;
    /* Of TCP.  Without one it is not known, and neither is what rules about ports do. */
    port?: number;
    /* Does it belong to a connection that is open already? */
    open: boolean;
    fromHost?: boolean;
}

/* What becomes of a packet, and the rule that decided: its place in the
 * chain, or null for the policy at the end */
export interface Fate {
    action: Verdict | "masquerade" | "dnat";
    chain: string;
    rule: number | null;
}

const passes = (fate: Fate) => fate.action == "accept" || fate.action == "masquerade";

/* Does a rule match?  null when the port decides and is not known. */
function takes(ruleset: Ruleset, rule: Rule, packet: Packet): boolean | null {
    const resolve = (list: string[]) => {
        const { sets, plain } = split(list);
        return [...plain, ...sets.flatMap(name => ruleset.sets.find(s => s.name == name)?.elements ?? [])];
    };
    const link = (list: string[] | undefined, name: string | undefined) =>
        !list || (name !== undefined && resolve(list).some(pattern => matches(pattern, name)));
    const address = (list: string[] | undefined, value: string) =>
        !list || resolve(list).some(network => inNetwork(value, network));

    if (!link(rule.iif, packet.iif) || !link(rule.oif, packet.oif) ||
        !address(rule.from, packet.from) || !address(rule.to, packet.to) ||
        !familiesOf(rule).includes(familyOf(packet.to)) ||
        (rule.ct && !(rule.ct == "replies" && packet.open)) ||
        (rule.fromHost && !packet.fromHost))
        return false;
    if (!rule.services)
        return true;

    const { port } = packet;
    const ranges = resolveServices(resolve(rule.services)).tcp.map(p => PORT_RANGE.exec(p + "/tcp"))
            .map(match => [Number(match?.[1]), Number(match?.[2] ?? match?.[1])]);
    if (port === undefined)
        return ranges.length == 0 ? false : null;
    return ranges.some(([first, last]) => port >= first && port <= last);
}

/* Does a rule take everything that another one is for?  Then the other one
 * does nothing behind it.  When in doubt, no. */
export function covers(ruleset: Ruleset, rule: Rule, other: Rule): boolean {
    const resolve = (list: string[]) => list.flatMap(item => item.startsWith("@")
        ? ruleset.sets.find(s => s.name == item.slice(1))?.elements ?? []
        : [item]);
    const within: Record<SetType, (inner: string, outer: string) => boolean> = {
        // a pattern is in another one when its start is
        interfaces: (inner, outer) => matches(outer, inner),
        addresses: (inner, outer) => inNetwork(inner.split("/")[0], outer) &&
            Number(inner.split("/")[1] ?? Infinity) >= Number(outer.split("/")[1] ?? 0) &&
            (outer.includes("/") || !inner.includes("/")),
        ports: (inner, outer) => {
            const [a, b] = [inner, outer].map(p => PORT_RANGE.exec(p));
            return inner == outer || (!!a && !!b && a[3] == b[3] && Number(a[1]) >= Number(b[1]) && Number(a[2] ?? a[1]) <= Number(b[2] ?? b[1]));
        },
    };
    // names of services are their ports, to compare
    const ports = (list: string[]) => {
        const { tcp, udp, protocols } = resolveServices(list);
        return [...tcp.map(p => p + "/tcp"), ...udp.map(p => p + "/udp"), ...protocols.map(String)];
    };
    return (!rule.ct || rule.ct == other.ct) && (!rule.fromHost || !!other.fromHost) && (!rule.family || rule.family == other.family) &&
        FIELD_NAMES.every(field => {
            const [outer, inner] = [rule[field], other[field]];
            if (!outer)
                return true;
            if (!inner)
                return false;
            const [all, own] = [outer, inner].map(resolve).map(list => field == "services" ? ports(list) : list);
            return own.length > 0 && own.every(i => all.some(o => within[FIELDS[field]](i, o)));
        });
}

/* What the chain of a hook does with a packet.  Where that depends on a port
 * that is not known, a way that ends badly counts. */
export function follow(ruleset: Ruleset, hook: Hook, packet: Packet): Fate {
    const base = ruleset.chains.find(c => c.name == hook);
    const end = (): Fate => ({ action: base?.policy ?? "accept", chain: hook, rule: null });

    const walk = (chain: Chain, index: number, back: () => Fate): Fate => {
        for (let i = index; i < chain.rules.length; i++) {
            const { action } = chain.rules[i];
            const taken = takes(ruleset, chain.rules[i], packet);
            if (taken === false)
                continue;

            const next = () => walk(chain, i + 1, back);
            let fate: Fate;
            if (action.type == "return") {
                fate = back();
            } else if (action.type == "jump") {
                const target = ruleset.chains.find(c => c.name == action.chain);
                fate = target ? walk(target, 0, next) : next();
            } else {
                fate = { action: action.type, chain: chain.name, rule: i };
            }
            return taken || !passes(fate) ? fate : next();
        }
        return back();
    };
    return base ? walk(base, 0, end) : end();
}

/* A connection to this host: the interface it comes in through, its address
 * and port here, and the address of the other end */
export interface Connection { link: string, address: string, port: number, peer: string }

/* The rule that a connection to this host fails at: when it is made, or
 * later, with what comes in and what goes out; null when it works. */
export function blocks(ruleset: Ruleset, { link, address, port, peer }: Connection): Fate | null {
    const incoming = { iif: link, from: peer, to: address, port };
    return [
        // a port forward would take it somewhere else
        follow(ruleset, "prerouting", { ...incoming, open: false }),
        follow(ruleset, "input", { ...incoming, open: false }),
        follow(ruleset, "input", { ...incoming, open: true }),
        follow(ruleset, "output", { oif: link, from: address, to: peer, open: true, fromHost: true }),
    ].find(fate => !passes(fate)) ?? null;
}

/* Can a connection to this host fail at all?  Packets that make no sense
 * are not held against a firewall. */
export function turnsAway(ruleset: Ruleset): boolean {
    const visit = (name: string): boolean => {
        const chain = ruleset.chains.find(c => c.name == name);
        return !!chain && (chain.policy == "drop" || chain.rules.some(({ action, ct }) =>
            ct != "invalid" && (action.type == "jump" ? visit(action.chain) : ["reject", "drop", "dnat"].includes(action.type))));
    };
    return ["prerouting", "input", "output"].some(visit);
}
