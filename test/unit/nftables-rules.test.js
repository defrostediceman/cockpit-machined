/* The firewall as sets, chains and rules: what is taken for one, the table
 * of nftables that it is written as, what becomes of zones, and the way of a
 * packet through it.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';

import { formatZones } from '../../src/nftables/legacy-zones.ts';
import {
    blocks, countsOf, follow, formatPolicy, formatRule, formatTable, fromZones, invalidRuleset, readRuleset, typicalHost, validComment, validName,
} from '../../src/nftables/rules.ts';

const TABLE = "cockpit_nftables";
const accept = { type: "accept" };
const drop = { type: "drop" };
const REJECT = "reject with icmpx type admin-prohibited";

const zone = z => ({ name: "lan", interfaces: ["eth0"], incoming: "reject", allowed: [], forwardTo: [], masquerade: false, ...z });
const input = (rules, policy = "accept") => ({ sets: [], chains: [{ name: "input", policy, rules }] });

const SETS = [
    { name: "trusted", type: "addresses", elements: ["10.0.0.0/8", "10.1.0.0/16", "192.168.1.20", "fd00::/8"] },
    { name: "web", type: "ports", elements: ["http", "https", "8000-8010/tcp"] },
    { name: "guests", type: "interfaces", elements: ["vm*", "vmguests", "br0"] },
    { name: "nobody", type: "addresses", elements: [] },
    { name: "no_ports", type: "ports", elements: [] },
    { name: "no_links", type: "interfaces", elements: [] },
];

/* Everything that a rule can be */
const EVERYTHING = {
    sets: SETS,
    chains: [
        {
            name: "prerouting",
            rules: [
                { iif: ["eth0"], services: ["8080/tcp"], action: { type: "dnat", address: "198.51.100.5", port: 80 }, log: true },
                { iif: ["eth0"], services: ["https"], action: { type: "dnat", address: "fd00::5" } },
                { from: ["@trusted"], services: ["8081/tcp"], action: { type: "dnat", address: "fd00::5", port: 80 } },
            ],
        },
        {
            name: "input",
            policy: "drop",
            log: true,
            rules: [
                ...typicalHost().chains[0].rules,
                { iif: ["@guests", "eth1", "wg*"], from: ["@trusted", "172.16.0.0/12", "2001:db8::1"], services: ["@web", "dns", "esp", "icmp"], action: accept, comment: "what's it for: ä", log: true },
                { from: ["@nobody"], action: drop },
                { services: ["@no_ports"], action: drop },
                { iif: ["@no_links"], action: drop },
                { iif: ["eth1"], action: { type: "jump", chain: "extra" }, log: true },
                { family: "ip6", action: { type: "reject" }, log: true },
            ],
        },
        { name: "extra", rules: [{ services: ["ssh"], action: { type: "return" }, log: true }, { action: { type: "reject" } }] },
        { name: "forward", policy: "drop", rules: [{ iif: ["@guests"], oif: ["eth0"], action: accept }, { ct: "dnat", action: accept }] },
        { name: "output", rules: [{ oif: ["eth0"], to: ["@trusted"], action: accept }] },
        { name: "postrouting", rules: [{ family: "ip", oif: ["eth0"], from: ["10.0.0.0/8"], action: { type: "masquerade" }, log: true }] },
    ],
};

const ZONES = {
    none: [],
    one: [zone()],
    "everything that can be allowed": [zone({ allowed: ["ssh", "dns", "samba", "5000-5010/udp", "esp", "igmp", "ssh@10.0.0.0/8", "vrrp@10.0.0.0/8", "http@2001:db8::1", "8080/tcp@10.0.0.0/8"] })],
    "patterns in each other": [zone({ interfaces: ["eth*", "wg0"], forwardTo: ["wan"] }), zone({ name: "wan", interfaces: ["eth0", "e*"], incoming: "drop", forwardTo: ["any"], masquerade: true })],
    "blocked networks": [zone({ forwardTo: ["any"], blocked: ["10.0.0.0/8", "fc00::/7", "192.168.0.0/16"] }), zone({ name: "b", interfaces: ["b0"], blocked: ["fe80::/10"] })],
    "the zone of all others": [zone({ forwardTo: ["rest"] }), zone({ name: "rest", interfaces: ["*"], incoming: "accept", allowed: ["ssh"], forwardTo: ["rest", "lan"], masquerade: true })],
    "NAT, not for the rest": [zone({ masquerade: true }), zone({ name: "rest", interfaces: ["*"] })],
};

describe("what a firewall can be", () => {
    test("all of it", () => {
        assert.equal(invalidRuleset(EVERYTHING), null);
        assert.equal(invalidRuleset(typicalHost()), null);
        assert.equal(invalidRuleset({ sets: [], chains: [] }), null);
    });

    test("names and comments", () => {
        for (const name of ["lan", "in_lan", "web2"])
            assert.equal(validName(name), true, name);
        for (const name of ["Lan", "2web", "drop", "ip", "", "a b", "x;", "a".repeat(41)])
            assert.equal(validName(name), false, name);
        assert.equal(validComment("the printer, 2nd floor"), true);
        for (const comment of ["", 'a "b"', "a\\", "a\nb", "ä".repeat(61)])
            assert.equal(validComment(comment), false, comment);
    });

    test("what is wrong says where", () => {
        const wrong = (change, message) => {
            const ruleset = structuredClone(EVERYTHING);
            change(ruleset, name => ruleset.chains.find(c => c.name == name).rules);
            assert.match(invalidRuleset(ruleset) ?? "nothing", message);
        };
        const rule = (chain, r, message) => wrong((_r, rules) => { rules(chain).unshift({ action: accept, ...r }) }, message);

        rule("input", { from: ["@lost"] }, /Chain input, rule 1: Set lost does not exist/);
        rule("input", { from: ["@web"] }, /Set web has the wrong type/);
        rule("input", { from: ["10.0.0.300"] }, /"10.0.0.300"/);
        rule("input", { services: ["ssh@10.0.0.1"] }, /"ssh@10.0.0.1"/);
        rule("input", { services: [] }, /empty list/);
        rule("input", { iif: ['eth0" accept'] }, /cannot be used here/);
        rule("input", { oif: ["eth0"] }, /outgoing interface/);
        rule("output", { iif: ["eth0"] }, /incoming interface/);
        rule("input", { from: ["10.0.0.1"], to: ["fd00::1"] }, /IP version of a rule must match/);
        rule("input", { family: "ip", to: ["fd00::1"] }, /IP version of a rule must match/);
        rule("input", { comment: 'a"' }, /comment/);
        rule("input", { action: { type: "masquerade" } }, /postrouting/);
        rule("input", { action: { type: "dnat", address: "10.0.0.1" } }, /prerouting/);
        rule("input", { action: { type: "jump", chain: "lost" } }, /no chain lost/);
        rule("input", { action: { type: "jump", chain: "forward" } }, /no chain forward/);
        rule("postrouting", { action: drop }, /cannot reject, drop or jump/);
        rule("prerouting", { action: { type: "dnat", address: "10.0.0.1" } }, /needs at least one port/);
        rule("prerouting", { services: ["esp"], action: { type: "dnat", address: "10.0.0.1" } }, /needs ports/);
        rule("prerouting", { services: ["ssh"], action: { type: "dnat", address: "10.0.0.0/8" } }, /not an address/);
        rule("prerouting", { services: ["ssh"], action: { type: "dnat", address: "10.0.0.1", port: 0 } }, /1 to 65535/);
        rule("extra", { action: { type: "jump", chain: "extra" } }, /Chain extra jumps back to itself/);
        wrong(r => r.chains.push({ name: "extra", rules: [] }), /chain name extra is already in use/);
        wrong(r => r.chains.push({ name: "more", policy: "drop", rules: [] }), /policy/);
        wrong(r => r.chains.push({ name: "drop", rules: [] }), /not a valid chain name/);
        wrong(r => { r.chains[0].policy = "drop" }, /policy/);
        // only a policy that drops has something to log
        wrong(r => { r.chains.find(c => c.name == "input").policy = "accept" }, /Chain input can only log packets when its policy is drop/);
        for (const name of ["prerouting", "extra"])
            wrong(r => { r.chains.find(c => c.name == name).log = true }, new RegExp(`Chain ${name} can only log`));
        wrong(r => r.sets.push({ name: "web", type: "ports", elements: [] }), /set name web is already in use/);
        // the set of addresses is written as trusted_ip and trusted_ip6
        wrong(r => r.sets.push({ name: "trusted_ip", type: "ports", elements: [] }), /set name trusted_ip is already in use/);
        wrong(r => r.sets.push({ name: "more", type: "ports", elements: ["icmp"] }), /Set more: "icmp"/);
        wrong(r => r.sets.push({ name: "more", type: "addresses", elements: ["eth0"] }), /Set more: "eth0"/);
    });
});

describe("the lines of a rule", () => {
    const lines = (rule, ...expected) => assert.deepEqual(formatRule(rule, "input 3"), expected);

    test("one line where that is enough", () => {
        lines({ action: accept }, "counter accept");
        lines({ iif: ["eth0"], action: { type: "jump", chain: "in_lan" } }, 'iifname "eth0" counter jump in_lan');
        lines({ from: ["10.0.0.0/8", "10.0.0.0/8"], services: ["ssh", "http"], action: { type: "reject" }, comment: "x" },
              `ip saddr 10.0.0.0/8 tcp dport { 22, 80 } counter ${REJECT} comment "x"`);
        lines({ family: "ip", oif: ["eth0"], action: { type: "masquerade" } }, 'oifname "eth0" meta nfproto ipv4 counter masquerade');
    });

    test("a line for each family, protocol and set", () => {
        lines({ from: ["10.0.0.1", "fd00::1"], services: ["dns"], action: accept },
              "ip saddr 10.0.0.1 tcp dport 53 counter accept", "ip saddr 10.0.0.1 udp dport 53 counter accept",
              "ip6 saddr fd00::1 tcp dport 53 counter accept", "ip6 saddr fd00::1 udp dport 53 counter accept");
        lines({ from: ["@lan"], to: ["10.0.0.1"], services: ["@web"], action: accept },
              "ip saddr @lan_ip ip daddr 10.0.0.1 meta l4proto . th dport @web counter accept");
        lines({ iif: ["eth0", "@guests"], action: accept }, 'iifname "eth0" counter accept', "iifname @guests counter accept");
    });

    test("a port forward", () => {
        lines({ services: ["80/tcp"], action: { type: "dnat", address: "10.0.0.1", port: 8080 } },
              "meta nfproto ipv4 tcp dport 80 counter dnat ip to 10.0.0.1:8080");
        lines({ from: ["@lan"], services: ["80/tcp"], action: { type: "dnat", address: "fd00::1", port: 8080 } },
              "ip6 saddr @lan_ip6 tcp dport 80 counter dnat ip6 to [fd00::1]:8080");
    });

    const LOG = "limit rate 10/second burst 20 packets log prefix";

    // a limit that is used up ends its line, so the log has one of its own in front of each verdict
    test("a rule that logs", () => {
        lines({ iif: ["eth0"], action: drop, comment: "x", log: true },
              `iifname "eth0" ${LOG} "input 3" group 9090`, 'iifname "eth0" counter drop comment "x"');
        lines({ services: ["dns"], action: accept, log: true },
              `tcp dport 53 ${LOG} "input 3" group 9090`, "tcp dport 53 counter accept",
              `udp dport 53 ${LOG} "input 3" group 9090`, "udp dport 53 counter accept");
    });

    test("the policy", () => {
        assert.deepEqual(formatPolicy({ name: "input", policy: "drop", rules: [] }), ["counter"]);
        assert.deepEqual(formatPolicy({ name: "forward", policy: "drop", log: true, rules: [] }), [`counter ${LOG} "forward policy" group 9090`]);
        for (const name of ["prerouting", "postrouting", "extra"])
            assert.deepEqual(formatPolicy({ name, rules: [] }), []);
    });

    test("the table numbers the rules of each chain, and ends with what the policy gets", () => {
        const text = formatTable({
            sets: [],
            chains: [
                { name: "input", policy: "drop", log: true, rules: [{ ct: "replies", action: accept }, { action: { type: "jump", chain: "extra" }, log: true }] },
                { name: "extra", rules: [{ services: ["ssh"], action: drop, log: true }] },
            ],
        }, TABLE);
        assert.equal(text, `table inet ${TABLE} {
\tchain input {
\t\ttype filter hook input priority filter; policy drop;
\t\tct state established,related counter accept
\t\t${LOG} "input 2" group 9090
\t\tcounter jump extra
\t\tcounter ${LOG} "input policy" group 9090
\t}

\tchain extra {
\t\ttcp dport 22 ${LOG} "extra 1" group 9090
\t\ttcp dport 22 counter drop
\t}
}
`);
    });
});

describe("what was counted", () => {
    const counters = (...packets) => packets.map(n => ({ packets: n, bytes: n * 100 }));

    test("the lines of a rule together, and the policy last", () => {
        const [chain] = input([{ services: ["dns"], action: accept, log: true }, { services: ["ssh"], action: accept }], "drop").chains;
        assert.deepEqual(countsOf(chain, counters(1, 2, 4, 8)), counters(3, 4, 8));
        assert.deepEqual(countsOf({ name: "extra", rules: chain.rules }, counters(1, 2, 4)), counters(3, 4));
        assert.deepEqual(countsOf({ name: "postrouting", rules: [] }, []), []);
    });

    test("nothing, when the kernel has other rules", () => {
        const [chain] = input([{ services: ["dns"], action: accept }]).chains;
        for (const other of [[], counters(1, 2), counters(1, 2, 3, 4)])
            assert.deepEqual(countsOf(chain, other), []);
    });
});

describe("from zones", () => {
    // the table of the zones, without the lines before it
    const before = zones => {
        const ruleset = formatZones({ zones });
        return ruleset.slice(ruleset.lastIndexOf(`table inet ${TABLE} {`))
                .replace("meta nfproto != ipv4 return", "meta nfproto ipv6 return");
    };
    // the rules of zones did not count
    const uncounted = text => text.replaceAll("\t\tcounter\n", "").replaceAll("counter ", "");

    for (const [name, zones] of Object.entries(ZONES).filter(([name]) => name != "none")) {
        test(`the same rules, line by line: ${name}`, () => {
            const ruleset = fromZones({ zones });
            assert.equal(invalidRuleset(ruleset), null);
            assert.equal(uncounted(formatTable(ruleset, TABLE)), before(zones));
        });
    }

    test("no zones are no chains", () => assert.deepEqual(fromZones({ zones: [] }), { sets: [], chains: [] }));

    test("a zone without interfaces keeps its chains, which nothing uses", () => {
        const ruleset = fromZones({ zones: [zone(), zone({ name: "later", interfaces: [], allowed: ["ssh"], masquerade: true })] });
        assert.equal(invalidRuleset(ruleset), null);
        assert.deepEqual(ruleset.chains.map(c => c.name), ["input", "in_lan", "in_later", "forward", "fwd_lan", "fwd_later"]);
        assert.equal(ruleset.chains[0].rules.length, 1);
    });
});

describe("from a file", () => {
    const again = value => readRuleset(JSON.parse(JSON.stringify(value)));

    test("what was written", () => {
        for (const ruleset of [EVERYTHING, typicalHost(), ...Object.values(ZONES).map(zones => fromZones({ zones }))])
            assert.deepEqual(again(ruleset), ruleset);
    });

    test("nothing is left out quietly", () => {
        for (const bad of [null, [], {}, { sets: [] }, { sets: [], chains: [null] }, { sets: [{ name: "a", type: "x", elements: [] }], chains: [] },
            input([{ action: accept, sport: ["1/tcp"] }]), input([{ action: { type: "accept", log: true } }]), input([{}]),
            input([{ action: { type: "accept", port: 1 } }]), input([{ action: { type: "jump" } }]), input([{ action: accept, from: "10.0.0.1" }]),
            input([{ action: accept, ct: "new" }]), input([{ action: accept, family: "arp" }]), input([{ action: accept, fromHost: false }]),
            input([{ action: accept, comment: 1 }]), input([{ action: accept, log: false }]), input([{ action: accept, log: "yes" }]),
            { sets: [], chains: [{ name: "input", policy: "drop", log: false, rules: [] }] }, input([], "reject"), input([{ action: { type: "jump", chain: "lost" } }])])
            assert.equal(again(bad), null, JSON.stringify(bad));
    });
});

describe("the way of a packet", () => {
    const here = { link: "eth0", address: "192.168.1.2", port: 9090, peer: "192.168.1.50" };
    const REPLIES = { ct: "replies", action: accept };
    const COCKPIT = { services: ["cockpit"], action: accept };

    test("a typical host lets this page in, also on IPv6, and nothing else", () => {
        assert.equal(blocks(typicalHost(), here), null);
        assert.equal(blocks(typicalHost(), { ...here, address: "fd00::2", peer: "fd00::50" }), null);
        assert.equal(blocks(typicalHost(), { ...here, link: "lo", port: 1234 }), null);
        assert.deepEqual(blocks(typicalHost(), { ...here, port: 1234 }), { action: "drop", chain: "input", rule: null });
        // or loading it can cut the connection of this page
        const rules = typicalHost().chains[0].rules;
        assert.ok(rules.findIndex(r => r.services?.includes("cockpit")) < rules.findIndex(r => r.ct == "invalid"));
    });

    test("no firewall, and one that only looks at others", () => {
        assert.equal(blocks({ sets: [], chains: [] }, here), null);
        assert.equal(blocks(input([{ iif: ["eth1"], action: drop }, { from: ["10.0.0.0/8"], action: drop }, { family: "ip6", action: drop }, { services: ["53/udp", "icmp"], action: drop }]), here), null);
    });

    test("the rule that blocks is named, and the order counts", () => {
        assert.equal(blocks(input([COCKPIT, REPLIES, { action: drop }]), here), null);
        assert.deepEqual(blocks(input([REPLIES, { action: { type: "reject" } }, COCKPIT]), here), { action: "reject", chain: "input", rule: 1 });
    });

    test("a connection that can be made has to go on working", () => {
        // without the port, what is open already goes on, but no new one is made
        assert.equal(blocks(input([REPLIES], "drop"), here).rule, null);
        const out = rules => ({ sets: [], chains: [{ name: "output", policy: "drop", rules }] });
        assert.deepEqual(blocks(out([]), here), { action: "drop", chain: "output", rule: null });
        assert.equal(blocks(out([REPLIES]), here), null);
        // the port of the other end is not known, so a rule about ports does not save it, and one may stop it
        assert.notEqual(blocks(out([COCKPIT]), here), null);
        assert.deepEqual(blocks(out([{ services: ["50000-60000/tcp"], action: drop }, REPLIES]), here), { action: "drop", chain: "output", rule: 0 });
    });

    test("sets, patterns and networks", () => {
        const ruleset = rule => ({ sets: SETS, chains: [{ name: "input", policy: "drop", rules: [{ ...rule, action: accept }] }] });
        const ok = (rule, connection) => blocks(ruleset(rule), { ...here, ...connection }) === null;
        assert.equal(ok({ from: ["@trusted"] }, { peer: "192.168.1.20" }), true);
        assert.equal(ok({ from: ["@trusted"] }, { peer: "192.168.1.21" }), false);
        assert.equal(ok({ iif: ["@guests"] }, { link: "vm3" }), true);
        assert.equal(ok({ iif: ["@guests"] }, { link: "eth0" }), false);
        assert.equal(ok({ services: ["@web"] }, { port: 8005 }), true);
        assert.equal(ok({ services: ["@web"] }, { port: 8011 }), false);
        assert.equal(ok({ from: ["@nobody"] }, {}), false);
    });

    test("through chains and back", () => {
        const ruleset = (...rules) => ({
            sets: [],
            chains: [
                { name: "input", policy: "drop", rules: [{ iif: ["eth0"], action: { type: "jump", chain: "extra" } }, { services: ["ssh"], action: accept }] },
                { name: "extra", rules },
            ],
        });
        assert.equal(blocks(ruleset(), { ...here, port: 22 }), null);
        assert.equal(blocks(ruleset({ services: ["ssh"], action: { type: "return" } }, { action: drop }), { ...here, port: 22 }), null);
        assert.deepEqual(blocks(ruleset({ services: ["ssh"], action: { type: "return" } }, { action: drop }), here), { action: "drop", chain: "extra", rule: 1 });
    });

    test("a port forward that takes the port of this page away", () => {
        const ruleset = { sets: [], chains: [{ name: "prerouting", rules: [{ iif: ["eth0"], services: ["9090/tcp"], action: { type: "dnat", address: "10.0.0.5" } }] }] };
        assert.deepEqual(blocks(ruleset, here), { action: "dnat", chain: "prerouting", rule: 0 });
        assert.equal(blocks(ruleset, { ...here, port: 22 }), null);
        assert.equal(blocks(ruleset, { ...here, address: "fd00::2", peer: "fd00::50" }), null);
    });

    test("what the host passes on", () => {
        const way = (iif, oif) => follow(EVERYTHING, "forward", { iif, oif, from: "10.0.0.1", to: "1.1.1.1", port: 443, open: false }).action;
        assert.equal(way("vm1", "eth0"), "accept");
        assert.equal(way("eth0", "vm1"), "drop");
    });
});

describe("the table for nft itself", () => {
    const inNamespace = (argv, text) => spawnSync("unshare", ["-Urn", ...argv], { input: text, encoding: "utf8" });
    const skip = inNamespace(["nft", "list", "tables"]).status === 0 ? false : "nft cannot be run in a user namespace here";

    test("nft takes all of it", { skip }, () => {
        for (const [name, ruleset] of Object.entries({ everything: EVERYTHING, typical: typicalHost(), empty: { sets: [], chains: [] } })) {
            const { status, stdout, stderr } = inNamespace(["sh", "-ec", `nft -f -; nft -j list table inet ${TABLE}`], formatTable(ruleset, TABLE));
            assert.equal(status, 0, `${name}: ${stderr}`);
            // and has a counter for each line that the page asks for
            const rules = JSON.parse(stdout).nftables.flatMap(item => item.rule ?? []);
            for (const chain of ruleset.chains) {
                const counters = rules.filter(r => r.chain == chain.name).flatMap(r => r.expr.flatMap(e => e.counter ?? []));
                assert.equal(countsOf(chain, counters).length, chain.rules.length + formatPolicy(chain).length, `${name}: ${chain.name}`);
            }
        }
    });

    test("ports of a set that overlap are merged, and the others stay as they are", { skip }, () => {
        const elements = ["https", "90-95/tcp", "80/tcp", "84-91/tcp", "80-85/tcp", "22/tcp", "443/udp"];
        const text = formatTable({ sets: [{ name: "web", type: "ports", elements }], chains: [] }, TABLE);
        assert.match(text, /elements = \{ tcp \. 443, tcp \. 80-95, tcp \. 22, udp \. 443 \}/);
        const { status, stderr } = inNamespace(["nft", "-c", "-f", "-"], text);
        assert.equal(status, 0, stderr);
    });
});
