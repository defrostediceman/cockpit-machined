/* The firewall: what is taken for a zone, the rules that zones are turned
 * into, the check of how this page is reached, and what a change asks of the
 * host and in which order.  The rules in here were checked with "nft -c" of
 * nftables 1.1.6.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import cockpit from 'cockpit';

import {
    LockoutError, MODEL_VERSION, NO_SS, PERMANENT_FILE, SAVE_INCOMPLETE, TRANSIENT_FILE, UNIT_TEXT,
    allows, applyFirewall, bits, legacyFirewallLeft, removeLegacyFirewall, checkLockout, formatRuleset, idleZone, inNetwork, invalidFirewall, listInterfaces, listTables,
    matches, parseModel, patterns, portNames, probeConnection, probeUrl, readFirewall, readForwarding, restoreState, saveState,
    validAllowed, validInterface, validNetwork, validZoneName, zoneFromFields, zoneOf,
} from '../../src/nftables/engine.ts';
import { prepareScript, restoreScript } from '../../src/shared/rollback.ts';

const stub = globalThis.cockpitStub;

const UNIT_FILE = "/etc/systemd/system/cockpit-nftables.service";
const PACKAGED_UNIT = "/usr/lib/systemd/system/cockpit-nftables.service";

const zone = z => ({ name: "lan", interfaces: ["eth0"], incoming: "reject", allowed: [], forwardTo: [], masquerade: false, ...z });

/* The rules of one chain */
function chain(ruleset, name) {
    const lines = ruleset.split("\n");
    const start = lines.indexOf(`\tchain ${name} {`);
    assert.notEqual(start, -1, `no chain ${name}`);
    return lines.slice(start + 1, lines.indexOf("\t}", start)).map(l => l.trim());
}

const chains = ruleset => ruleset.split("\n").filter(l => l.startsWith("\tchain "))
        .map(l => l.split(" ")[1]);

const HEAD = ["ct state established,related accept", "ct state invalid drop", "meta l4proto { icmp, ipv6-icmp } accept", "ip6 daddr fe80::/10 udp dport 546 accept"];
const REJECT = "reject with icmpx type admin-prohibited";

/*
 * What is taken for a zone
 */

describe("what can be in a zone", () => {
    test("what can be allowed", () => {
        for (const item of ["ssh", "5000-5010/udp", "8080/tcp@172.31.248.2", "ssh@fe80::/10", "80-80/tcp", "65535/tcp", "1/udp",
            "esp", "ah", "gre", "igmp", "sctp", "vrrp", "vrrp@10.0.0.0/8", "esp@2001:db8::1"])
            assert.equal(validAllowed(item), true, item);
        for (const item of ["0/tcp", "65536/tcp", "22/sctp", "22", "SSH", "ssh@", "ssh@10.0.0.1@x", "22/tcp@10.0.0.1/33",
            "22/tcp accept; drop", "__proto__", "constructor", "", "tcp", "ESP", "esp/tcp", "icmp",
            // nft refuses a range that runs backwards, and reads a 0 in front as octal
            "80-70/tcp", "080/tcp", "80-090/tcp", "ssh@010.0.0.0/8", "ssh@:::/0"])
            assert.equal(validAllowed(item), false, item);
    });

    test("networks", () => {
        for (const network of ["10.0.0.0/8", "0.0.0.0/0", "10.0.0.5/32", "fe80::/10", "::/0", "::1/128", "FE80::/10",
            "2001:db8::1/128", "2001:db8:0:0:0:0:0:1/128", "1:2:3:4:5:6:7::/112", "::2:3:4:5:6:7:8/128"])
            assert.equal(validNetwork(network), true, network);
        for (const network of ["10.0.0.0", "10.0.0.0/33", "10.0.0.256/8", "10.0.0.0/8/", "1.2.3.4/32\n}", "10.1/8", "/8", "",
            // 010 is eight for nft, and ten for the check of how this page is reached
            "010.0.0.0/8", "10.0.0.0/08",
            ":::/0", "1:2/64", "1::2::3/64", "12345::/16", "::/129", "1:2:3:4:5:6:7/128", "1:2:3:4:5:6:7:8:9/128",
            "1:2:3:4:5:6:7:8::/128", "fe80::1%eth0/64", "::ffff:1.2.3.4/128", "g::/8", "fe80::/10 accept"])
            assert.equal(validNetwork(network), false, network);
    });

    test("names of zones and interfaces", () => {
        for (const name of ["lan", "lan_1", "a".repeat(31)])
            assert.equal(validZoneName(name), true, name);
        for (const name of ["Lan", "1lan", "lan-1", "any", "a".repeat(32), "", "x; flush ruleset"])
            assert.equal(validZoneName(name), false, name);
        for (const name of ["eth0", "eth*", "e*", "e", "eth0.100", "br-lan", "a".repeat(15), "a".repeat(14) + "*"])
            assert.equal(validInterface(name), true, name);
        // nft takes 15 characters, the * among them
        for (const name of ["*", "e*h", "e**", "-eth", 'eth0"', "a".repeat(16), "a".repeat(15) + "*", ""])
            assert.equal(validInterface(name), false, name);
    });

    test("what is wrong with zones names the zone and the field", () => {
        const wrong = (...zones) => invalidFirewall({ zones });
        assert.equal(wrong(), null);
        assert.equal(wrong(zone(), zone({ name: "rest", interfaces: ["*"], forwardTo: ["lan", "any", "rest"], blocked: ["10.0.0.0/8"] })), null);
        // a zone can be without interfaces, and then has no rules
        assert.equal(wrong(zone({ interfaces: [] })), null);

        assert.equal(wrong(zone({ name: "x; flush ruleset" })), '"x; flush ruleset" cannot be the name of a zone');
        assert.equal(wrong(zone(), zone({ interfaces: ["eth1"] })), "There are two zones with the name lan");
        assert.equal(wrong(zone({ interfaces: ['eth0"'] })), 'Zone lan: "eth0"" cannot be the name of an interface');
        assert.equal(wrong(zone({ interfaces: ["*", "eth0"] })), "Zone lan: with a * there can be no other interface");
        assert.equal(wrong(zone(), zone({ name: "wan" })), "Interface eth0 is in the zones lan and wan");
        assert.equal(wrong(zone({ interfaces: ["*"] }), zone({ name: "wan", interfaces: ["*"] })), "Interface * is in the zones lan and wan");
        assert.equal(wrong(zone({ incoming: "log" })), 'Zone lan: incoming connections can be accepted, rejected or dropped, not "log"');
        assert.equal(wrong(zone({ allowed: ["ssh", "80-70/tcp"] })), 'Zone lan: "80-70/tcp" is nothing that can be allowed');
        assert.equal(wrong(zone({ forwardTo: ["wan"] })), 'Zone lan forwards to "wan", which is not a zone');
        assert.equal(wrong(zone({ blocked: ["1.2.3.4"] })), 'Zone lan: "1.2.3.4" is not a network with a prefix length');
    });

    test("the fields of the dialog", () => {
        const fields = f => ({ name: "lan", interfaces: "eth0", incoming: "reject", allowed: "", forwardTo: "", blocked: "", masquerade: false, ...f });
        const others = [zone({ name: "wan", interfaces: ["eth1", "wg*"] })];

        assert.deepEqual(zoneFromFields(fields({ interfaces: " eth0, br0  vt-* ", allowed: "ssh, 8080/tcp esp", forwardTo: "wan lan", blocked: "10.0.0.0/8", masquerade: true }), others), {
            zone: {
                name: "lan",
                interfaces: ["eth0", "br0", "vt-*"],
                incoming: "reject",
                allowed: ["ssh", "8080/tcp", "esp"],
                forwardTo: ["wan", "lan"],
                blocked: ["10.0.0.0/8"],
                masquerade: true,
            },
            errors: {},
        });
        assert.deepEqual(zoneFromFields(fields({ interfaces: "*" }), others).zone.interfaces, ["*"]);
        // a zone that forwards to itself under its old name follows the new one
        assert.deepEqual(zoneFromFields(fields({ name: "home", forwardTo: "lan wan" }), others, "lan").zone.forwardTo, ["home", "wan"]);

        const errors = f => Object.keys(zoneFromFields(fields(f), others).errors);
        assert.deepEqual(errors({ name: "Lan" }), ["name"]);
        assert.deepEqual(errors({ name: "wan" }), ["name"]);
        assert.deepEqual(errors({ interfaces: "" }), ["interfaces"]);
        assert.deepEqual(errors({ interfaces: "* eth0" }), ["interfaces"]);
        assert.deepEqual(errors({ interfaces: "eth0;" }), ["interfaces"]);
        assert.deepEqual(errors({ interfaces: "eth1" }), ["interfaces"]);
        assert.deepEqual(errors({ allowed: "ssh, 90-80/tcp" }), ["allowed"]);
        assert.deepEqual(errors({ forwardTo: "nowhere" }), ["forwardTo"]);
        assert.deepEqual(errors({ blocked: "1:2/64" }), ["blocked"]);
        assert.deepEqual(errors({ name: "", interfaces: "", allowed: "x", forwardTo: "x", blocked: "x" }), ["name", "interfaces", "allowed", "forwardTo", "blocked"]);
        assert.equal(zoneFromFields(fields({ name: "Lan" }), others).zone, undefined);
    });
});

/*
 * From zones to rules
 */

describe("the rules of zones", () => {
    test("which zone an interface is in: full names first, then the longer pattern", () => {
        const zones = [
            zone({ name: "wide", interfaces: ["cmtest-v*", "e*"] }),
            zone({ name: "a", interfaces: ["cmtest-va0"] }),
            zone({ name: "mid", interfaces: ["cmtest-va*"] }),
            zone({ name: "rest", interfaces: ["*"] }),
        ];
        assert.deepEqual(patterns(zones).map(e => `${e.pattern} ${e.zone.name}`), ["cmtest-va0 a", "cmtest-va* mid", "cmtest-v* wide", "e* wide"]);

        assert.equal(matches("eth0", "eth0"), true);
        assert.equal(matches("eth0", "eth01"), false);
        assert.equal(matches("eth*", "eth01"), true);
        assert.equal(matches("eth*", "eth"), true);
        assert.equal(matches("eth*", "et"), false);

        const of = link => zoneOf({ zones }, link)?.name;
        assert.equal(of("cmtest-va0"), "a");
        assert.equal(of("cmtest-va1"), "mid");
        assert.equal(of("cmtest-vb0"), "wide");
        assert.equal(of("wg0"), "rest");
        // the zone of all others leaves lo alone
        assert.equal(of("lo"), undefined);
        assert.equal(zoneOf({ zones: [zone({ interfaces: ["lo"] })] }, "lo")?.name, "lan");
        assert.equal(zoneOf({ zones: [zone()] }, "wg0"), undefined);
    });

    test("one zone, the whole file", () => {
        const firewall = { zones: [zone({ allowed: ["ssh", "cockpit", "8080/tcp", "53/udp", "https"] })] };
        assert.equal(formatRuleset(firewall), `# cockpit-nftables: {"version":1,"zones":[{"name":"lan","interfaces":["eth0"],"incoming":"reject","allowed":["ssh","cockpit","8080/tcp","53/udp","https"],"forwardTo":[],"masquerade":false}]}
# Written by cockpit-nftables from the line above; changes below are lost with the next change there.

table inet cockpit_nftables
delete table inet cockpit_nftables

table inet cockpit_nftables {
\tchain input {
\t\ttype filter hook input priority filter; policy accept;
\t\tiifname "eth0" jump in_lan
\t}

\tchain in_lan {
\t\tct state established,related accept
\t\tct state invalid drop
\t\tmeta l4proto { icmp, ipv6-icmp } accept
\t\tip6 daddr fe80::/10 udp dport 546 accept
\t\ttcp dport { 22, 9090, 8080, 443 } accept
\t\tudp dport { 53, 443 } accept
\t\treject with icmpx type admin-prohibited
\t}

\tchain forward {
\t\ttype filter hook forward priority filter; policy accept;
\t\tiifname "eth0" jump fwd_lan
\t}

\tchain fwd_lan {
\t\tct state established,related accept
\t\tct state invalid drop
\t\tct status dnat accept
\t\toifname "eth0" reject with icmpx type admin-prohibited
\t\treject with icmpx type admin-prohibited
\t}
}
`);
        assert.deepEqual(parseModel(formatRuleset(firewall)), firewall);
    });

    test("no zones", () => {
        assert.equal(formatRuleset({ zones: [] }), `# cockpit-nftables: {"version":1,"zones":[]}
# Written by cockpit-nftables from the line above; changes below are lost with the next change there.

table inet cockpit_nftables
delete table inet cockpit_nftables

table inet cockpit_nftables {
\tchain input {
\t\ttype filter hook input priority filter; policy accept;
\t}

\tchain forward {
\t\ttype filter hook forward priority filter; policy accept;
\t}
}
`);
    });

    test("the answers to the DHCPv6 client of the host pass in every zone", () => {
        const ruleset = formatRuleset({
            zones: [zone(), zone({ name: "dmz", interfaces: ["eth1"], incoming: "drop" }), zone({ name: "rest", interfaces: ["*"], incoming: "accept" })]
        });
        assert.deepEqual(chain(ruleset, "in_lan"), [...HEAD, REJECT]);
        assert.deepEqual(chain(ruleset, "in_dmz"), [...HEAD, "drop"]);
        assert.deepEqual(chain(ruleset, "in_rest"), [...HEAD, "accept"]);
    });

    test("services and ports from one source go into one rule", () => {
        const ruleset = formatRuleset({ zones: [zone({ allowed: ["8080/tcp@172.31.248.2", "ssh@fe80::/10", "ssh@172.31.248.2", "dns", "5000-5010/udp", "ssh", "22/tcp"] })] });
        assert.deepEqual(chain(ruleset, "in_lan"), [
            ...HEAD,
            "ip saddr 172.31.248.2 tcp dport { 8080, 22 } accept",
            "ip6 saddr fe80::/10 tcp dport 22 accept",
            "tcp dport { 53, 22 } accept",
            "udp dport { 53, 5000-5010 } accept",
            REJECT,
        ]);
    });

    test("whole protocols, also from one source only", () => {
        const ruleset = formatRuleset({ zones: [zone({ allowed: ["esp", "ah", "gre@10.0.0.0/8", "igmp", "sctp@2001:db8::/32", "vrrp", "ssh", "esp"] })] });
        assert.deepEqual(chain(ruleset, "in_lan"), [
            ...HEAD,
            "tcp dport 22 accept",
            "meta l4proto { 50, 51, 2, 112 } accept",
            "ip saddr 10.0.0.0/8 meta l4proto 47 accept",
            "ip6 saddr 2001:db8::/32 meta l4proto 132 accept",
            REJECT,
        ]);
    });

    test("the zone of all other interfaces comes last, and leaves lo alone", () => {
        const ruleset = formatRuleset({
            zones: [
                zone({ name: "rest", interfaces: ["*"], allowed: ["ssh"], masquerade: true }),
                zone({ forwardTo: ["rest"] }),
            ]
        });
        assert.deepEqual(chains(ruleset), ["input", "in_lan", "in_rest", "forward", "fwd_lan", "fwd_rest", "postrouting"]);
        assert.deepEqual(chain(ruleset, "input").slice(1), ['iifname "eth0" jump in_lan', 'iifname "lo" accept', "jump in_rest"]);
        assert.deepEqual(chain(ruleset, "forward").slice(1), ['iifname "eth0" jump fwd_lan', "jump fwd_rest"]);
        assert.deepEqual(chain(ruleset, "fwd_lan").slice(3), ['oifname "eth0" reject with icmpx type admin-prohibited', "accept"]);
        assert.deepEqual(chain(ruleset, "fwd_rest").slice(3), ['oifname "eth0" reject with icmpx type admin-prohibited', REJECT]);
        assert.deepEqual(chain(ruleset, "postrouting"), [
            "type nat hook postrouting priority srcnat; policy accept;",
            "meta nfproto != ipv4 return",
            "fib saddr type local return",
            "ct status dnat return",
            'oifname "eth0" return',
            'oifname "lo" return',
            "masquerade",
        ]);
    });

    test("forwarding: every name gets its answer, blocked networks come first", () => {
        const ruleset = formatRuleset({
            zones: [
                zone({ name: "a", interfaces: ["cmtest-va0"], forwardTo: ["b", "a"], blocked: ["1.1.1.0/24", "fc00::/7", "10.0.0.0/8"] }),
                zone({ name: "b", interfaces: ["cmtest-vb0", "cmtest-v*"], incoming: "drop", masquerade: true }),
                zone({ name: "c", interfaces: ["e*"], incoming: "accept", forwardTo: ["any"] }),
                zone({ name: "none", interfaces: [] }),
            ]
        });
        // a zone without interfaces gets no chain
        assert.deepEqual(chains(ruleset), ["input", "in_a", "in_b", "in_c", "forward", "fwd_a", "fwd_b", "fwd_c", "postrouting"]);
        assert.deepEqual(chain(ruleset, "forward").slice(1), [
            'iifname "cmtest-va0" jump fwd_a',
            'iifname "cmtest-vb0" jump fwd_b',
            'iifname "cmtest-v*" jump fwd_b',
            'iifname "e*" jump fwd_c',
        ]);
        assert.deepEqual(chain(ruleset, "fwd_a"), [
            "ct state established,related accept",
            "ct state invalid drop",
            "ct status dnat accept",
            "ip daddr { 1.1.1.0/24, 10.0.0.0/8 } reject with icmpx type admin-prohibited",
            "ip6 daddr fc00::/7 reject with icmpx type admin-prohibited",
            'oifname "cmtest-va0" accept',
            'oifname "cmtest-vb0" accept',
            'oifname "cmtest-v*" accept',
            'oifname "e*" reject with icmpx type admin-prohibited',
            REJECT,
        ]);
        assert.deepEqual(chain(ruleset, "fwd_c").slice(3), ["accept"]);
    });

    test("NAT is for IPv4 that the host forwards, and not for published ports", () => {
        const ruleset = formatRuleset({
            zones: [
                zone({ masquerade: true }),
                zone({ name: "guests", interfaces: ["vt-*", "ve-*"], allowed: ["dhcp", "dns"], forwardTo: ["lan"] }),
            ]
        });
        assert.deepEqual(chain(ruleset, "postrouting"), [
            "type nat hook postrouting priority srcnat; policy accept;",
            "meta nfproto != ipv4 return",
            "fib saddr type local return",
            "ct status dnat return",
            'oifname "eth0" masquerade',
            'oifname "vt-*" return',
            'oifname "ve-*" return',
        ]);
        // without NAT there is no such chain
        assert.equal(chains(formatRuleset({ zones: [zone()] })).includes("postrouting"), false);
    });
});

/* Zones that between them have every form of rule */
const EVERY_FORM = {
    "no zones": [],
    "services, ports and protocols": [zone({ allowed: ["ssh", "cockpit", "https", "dns", "dhcp", "8080/tcp", "5000-5010/udp", "80-80/tcp", "esp", "ah", "gre", "igmp", "sctp", "vrrp"] })],
    "from one source only": [zone({ allowed: ["8080/tcp@172.31.248.2", "ssh@fe80::/10", "ssh@10.0.0.0/8", "dns@2001:db8::1", "gre@10.0.0.0/8", "sctp@2001:db8::/32", "esp@0.0.0.0/0"] })],
    "verdicts and patterns": [
        zone({ incoming: "drop", interfaces: ["eth0", "br-lan", "eth0.100"] }),
        zone({ name: "open", incoming: "accept", interfaces: ["wg*", "a".repeat(15), "b".repeat(14) + "*"] }),
        zone({ name: "none", interfaces: [] }),
    ],
    "forwarding, blocked networks and NAT": [
        zone({ name: "a", interfaces: ["cmtest-va0"], forwardTo: ["b", "a"], blocked: ["1.1.1.0/24", "fc00::/7", "10.0.0.0/8"] }),
        zone({ name: "b", interfaces: ["cmtest-vb0", "cmtest-v*"], masquerade: true }),
        zone({ name: "c", interfaces: ["e*"], forwardTo: ["any"], blocked: ["192.168.0.0/16"] }),
    ],
    // nft makes one network of these
    "blocked networks inside each other": [zone({ forwardTo: ["any"], blocked: ["10.0.0.0/8", "10.1.0.0/16", "10.0.0.5/32", "::/0", "fc00::/7"] })],
    "the zone of all others, with NAT": [zone({ forwardTo: ["rest"] }), zone({ name: "rest", interfaces: ["*"], allowed: ["ssh"], forwardTo: ["rest", "lan"], masquerade: true })],
};

/* nft itself, where it can be had without being root and without touching the
 * firewall of the machine that the tests run on: in a network namespace of a
 * user namespace it has a ruleset of its own.
 */
describe("the rules for nft itself", () => {
    const inNamespace = (argv, input) => spawnSync("unshare", ["-Urn", ...argv], { input, encoding: "utf8" });
    const skip = inNamespace(["nft", "list", "tables"]).status === 0 ? false : "nft cannot be run in a user namespace here";

    // where the checks of a change run, skipping is no way out
    if (skip && process.env.CMTEST_REQUIRE_NFT)
        test("nft can be run in a user namespace", () => assert.fail(skip + ", and CMTEST_REQUIRE_NFT asks for it"));

    test("nft takes every form of rule", { skip }, () => {
        for (const [name, zones] of Object.entries(EVERY_FORM)) {
            assert.equal(invalidFirewall({ zones }), null, name);
            const { status, stderr } = inNamespace(["nft", "-c", "-f", "-"], formatRuleset({ zones }));
            assert.equal(status, 0, `${name}: ${stderr}`);
        }
        // and it does look
        assert.notEqual(inNamespace(["nft", "-c", "-f", "-"], formatRuleset({ zones: [zone()] }).replace("ct state invalid drop", "ct state invalid nonsense")).status, 0);
    });

    test("what the undo keeps puts the rules back in one go, also when there were none", { skip }, t => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-nftables-"));
        t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
        for (const d of ["bin", "state"])
            fs.mkdirSync(`${tmp}/${d}`);
        // the undo also asks about the unit, which is of no concern here
        fs.writeFileSync(`${tmp}/bin/systemctl`, "#!/bin/sh\necho unknown\nexit 1\n", { mode: 0o755 });
        fs.writeFileSync(`${tmp}/old.nft`, formatRuleset({ zones: EVERY_FORM["forwarding, blocked networks and NAT"] }));
        fs.writeFileSync(`${tmp}/new.nft`, formatRuleset({ zones: EVERY_FORM["the zone of all others, with NAT"] }));
        const { status, stdout, stderr } = inNamespace(["sh", "-ec", `
PATH="${tmp}/bin:$PATH"
dir="${tmp}/state"
rules() { nft list table inet cockpit_nftables; }
nft -f "${tmp}/old.nft"
old=$(rules)
${saveState(tmp)}
nft -f "${tmp}/new.nft"
[ "$(rules)" != "$old" ]
nft -f "$dir/table"
[ "$(rules)" = "$old" ]
echo "the rules are back"

nft delete table inet cockpit_nftables
${saveState(tmp)}
nft -f "${tmp}/new.nft"
nft -f "$dir/table"
! rules 2>/dev/null
echo "the table is gone again"

# rules that do not load leave those that are there
nft -f "${tmp}/new.nft"
new=$(rules)
echo "nonsense" >> "$dir/table"
! nft -f "$dir/table" 2>/dev/null
[ "$(rules)" = "$new" ]
echo "half a restore changes nothing"
`]);
        assert.equal(stderr, "");
        assert.equal(stdout, "the rules are back\nthe table is gone again\nhalf a restore changes nothing\n");
        assert.equal(status, 0);
    });
});

/*
 * The line with the zones
 */

describe("the zones in a file", () => {
    const file = model => `# cockpit-nftables: ${typeof model == "string" ? model : JSON.stringify(model)}\n# Written by ...\n\ntable inet cockpit_nftables\n`;

    test("no file, or nothing in it", () => {
        assert.equal(parseModel(null), null);
        assert.equal(parseModel(""), null);
        assert.equal(parseModel("\n"), null);
    });

    test("with and without a version", () => {
        assert.equal(MODEL_VERSION, 1);
        const zones = [zone({ blocked: ["10.0.0.0/8"] }), zone({ name: "rest", interfaces: ["*"] })];
        assert.deepEqual(parseModel(file({ version: 1, zones })), { zones });
        // as the first files were
        assert.deepEqual(parseModel(file({ zones })), { zones });
        assert.deepEqual(parseModel(file({ version: 1, zones: [] })), { zones: [] });
    });

    test("only what a zone is made of is taken", () => {
        const read = parseModel(file({ version: 1, comment: "x", zones: [{ ...zone(), colour: "red" }] }));
        assert.deepEqual(read, { zones: [zone()] });
    });

    test("what this version cannot read is not taken for no zones", () => {
        for (const text of [
            "table inet cockpit_nftables {\n}\n",
            file('{"zones":[{"name":"lan"'),
            file("null"),
            file({ version: 2, zones: [] }),
            file({ version: "1", zones: [] }),
            file({ version: 0, zones: [] }),
            file({ version: 1 }),
            file({ version: 1, zones: {} }),
            file({ zones: [{ name: "x" }] }),
            file({ zones: [null] }),
            file({ zones: [zone({ interfaces: "eth0" })] }),
            file({ zones: [zone({ masquerade: "yes" })] }),
            file({ zones: [zone({ blocked: "10.0.0.0/8" })] }),
            file({ zones: [zone({ allowed: [22] })] }),
            file({ zones: [zone({ allowed: ["80-70/tcp"] })] }),
            file({ zones: [zone({ incoming: "log" })] }),
            file({ zones: [zone({ forwardTo: ["nowhere"] })] }),
            file({ zones: [zone(), zone()] }),
            file({ zones: [zone({ name: 'x" }; flush ruleset' })] }),
        ])
            assert.equal(parseModel(text), "unreadable", text);
    });
});

/*
 * What the host has
 */

describe("the state of the firewall", () => {
    beforeEach(() => stub.reset());

    test("zones until the next boot come before the permanent ones", async () => {
        stub.files[TRANSIENT_FILE] = '# cockpit-nftables: {"zones":[]}\n';
        stub.files[PERMANENT_FILE] = formatRuleset({ zones: [zone()] });
        stub.onSpawn(argv => {
            if (argv[0] == "nft" && argv[1] == "list")
                return stub.fail({ exit_status: 1, message: "No such file or directory" });
        });

        const state = await readFirewall();

        // these zones were written before the line had a version, and without rules
        assert.deepEqual(state, { firewall: { zones: [] }, persistence: "transient", unreadable: null, readError: null, outdated: true, active: false, problem: null, failure: null, firewalld: false });
        assert.deepEqual(stub.spawns[0].argv, ["nft", "list", "table", "inet", "cockpit_nftables"]);
        assert.equal(stub.spawns[0].options.superuser, "require");
    });

    test("permanent zones that are loaded", async () => {
        stub.files[PERMANENT_FILE] = formatRuleset({ zones: [zone()] });
        stub.onSpawn(argv => argv[0] == "sh" ? "unit=active\nfirewalld=inactive\n" : undefined);
        assert.deepEqual(await readFirewall(), { firewall: { zones: [zone()] }, persistence: "permanent", unreadable: null, readError: null, outdated: false, active: true, problem: null, failure: null, firewalld: false });
    });

    test("no zones at all", async () => {
        stub.onSpawn(argv => argv[0] == "nft" ? stub.fail({ exit_status: 1 }) : undefined);
        assert.deepEqual(await readFirewall(), { firewall: { zones: [] }, persistence: null, unreadable: null, readError: null, outdated: false, active: false, problem: null, failure: null, firewalld: false });
    });

    test("without nft, and without the access to ask it", async () => {
        stub.onSpawn(argv => argv[0] == "nft" ? stub.fail({ problem: "not-found" }) : undefined);
        let state = await readFirewall();
        assert.equal(state.active, null);
        assert.equal(state.problem, "no-nft");

        stub.onSpawn(argv => argv[0] == "nft" ? stub.fail({ problem: "access-denied" }) : undefined);
        state = await readFirewall();
        assert.equal(state.active, null);
        assert.equal(state.problem, "no-access");
    });

    test("a unit that failed, with what it said, and firewalld", async () => {
        stub.onSpawn(argv => argv[0] == "sh" ? "unit=failed\nfirewalld=active\n/etc/nftables/cockpit-nftables.nft:9:3-5: Error: syntax error\n\t\tfoo\n\t\t^^^\n" : undefined);
        let state = await readFirewall();
        assert.equal(state.failure, "/etc/nftables/cockpit-nftables.nft:9:3-5: Error: syntax error\n\t\tfoo\n\t\t^^^");
        assert.equal(state.firewalld, true);

        // failed, and the journal has nothing or cannot be read
        stub.onSpawn(argv => argv[0] == "sh" ? "unit=failed\nfirewalld=unknown\n" : undefined);
        state = await readFirewall();
        assert.equal(state.failure, "");
        assert.equal(state.firewalld, false);

        stub.onSpawn(argv => argv[0] == "sh" ? stub.fail({ problem: "not-found" }) : undefined);
        state = await readFirewall();
        assert.equal(state.failure, null);
        assert.equal(state.firewalld, false);
    });

    test("rules that are not what this version makes of the zones", async () => {
        const firewall = { zones: [zone({ allowed: ["ssh"] })] };
        // as an earlier version wrote them: without the rule for DHCPv6
        stub.files[PERMANENT_FILE] = formatRuleset(firewall).replace("\t\tip6 daddr fe80::/10 udp dport 546 accept\n", "");
        let state = await readFirewall();
        assert.deepEqual(state.firewall, firewall);
        assert.equal(state.outdated, true);

        stub.files[PERMANENT_FILE] = formatRuleset(firewall);
        assert.equal((await readFirewall()).outdated, false);

        // the zones in effect count, not the permanent ones behind them
        stub.files[TRANSIENT_FILE] = formatRuleset({ zones: [] });
        stub.files[PERMANENT_FILE] = formatRuleset(firewall) + "# my own\n";
        assert.equal((await readFirewall()).outdated, false);
        stub.files[TRANSIENT_FILE] = null;
        assert.equal((await readFirewall()).outdated, true);

        // what cannot be read is not judged
        stub.files[PERMANENT_FILE] = '# cockpit-nftables: {"version":2,"zones":[]}\n';
        state = await readFirewall();
        assert.equal(state.outdated, false);
    });

    test("a file that cannot be read is named, and is not taken for no zones", async () => {
        stub.files[PERMANENT_FILE] = '# cockpit-nftables: {"version":2,"zones":[]}\n';
        let state = await readFirewall();
        assert.deepEqual(state.firewall, { zones: [] });
        assert.equal(state.persistence, "permanent");
        assert.equal(state.unreadable, PERMANENT_FILE);

        // the zones in effect can be read, the permanent ones behind them cannot
        stub.files[TRANSIENT_FILE] = formatRuleset({ zones: [zone()] });
        state = await readFirewall();
        assert.deepEqual(state.firewall, { zones: [zone()] });
        assert.equal(state.persistence, "transient");
        assert.equal(state.unreadable, PERMANENT_FILE);

        stub.files[TRANSIENT_FILE] = "table inet cockpit_nftables {\n}\n";
        state = await readFirewall();
        assert.deepEqual(state.firewall, { zones: [] });
        assert.equal(state.unreadable, TRANSIENT_FILE);
    });

    test("the tables of nftables", async () => {
        stub.onSpawn(() => JSON.stringify({
            nftables: [
                { metainfo: { version: "1.1.6" } },
                { table: { family: "inet", name: "firewalld", handle: 1 } },
                { chain: { family: "inet", table: "firewalld", name: "filter_INPUT", handle: 2, type: "filter", hook: "input", prio: 10, policy: "accept" } },
                { chain: { family: "inet", table: "firewalld", name: "filter_IN_public", handle: 3 } },
                { rule: { family: "inet", table: "firewalld", chain: "filter_INPUT", handle: 4, expr: [] } },
                { rule: { family: "inet", table: "firewalld", chain: "filter_IN_public", handle: 5, expr: [] } },
                { rule: { family: "inet", table: "firewalld", chain: "filter_IN_public", handle: 6, expr: [] } },
                { table: { family: "ip", name: "nat", handle: 2 } },
            ]
        }));
        assert.deepEqual(await listTables(), [
            {
                family: "inet",
                name: "firewalld",
                rules: 3,
                chains: [
                    { name: "filter_INPUT", hook: "input", type: "filter", policy: "accept", rules: 1 },
                    { name: "filter_IN_public", hook: "", type: "", policy: "", rules: 2 },
                ],
            },
            { family: "ip", name: "nat", rules: 0, chains: [] },
        ]);
        assert.deepEqual(stub.spawns[0].argv, ["nft", "-j", "list", "ruleset"]);
    });

    test("no tables: for lack of access, of nft, or for another reason", async () => {
        stub.onSpawn(() => stub.fail({ problem: "access-denied" }));
        assert.equal(await listTables(), null);

        stub.onSpawn(() => stub.fail({ problem: "not-found" }));
        await assert.rejects(listTables(), { message: "nftables is not installed" });

        stub.onSpawn(() => stub.fail({ exit_status: 1, message: "Error: JSON support not compiled-in" }));
        await assert.rejects(listTables(), { message: "Error: JSON support not compiled-in" });
    });

    test("the interfaces, and what they are ports of", async () => {
        stub.onSpawn(() => JSON.stringify([
            { ifname: "lo", addr_info: [{ local: "127.0.0.1" }, { local: "::1" }] },
            { ifname: "enp1s0", master: "br0", addr_info: [] },
            { ifname: "br0", addr_info: [{ local: "192.168.1.10" }, {}] },
            { ifname: "wg0" },
        ]));
        assert.deepEqual(await listInterfaces(), [
            { name: "lo", addresses: ["127.0.0.1", "::1"] },
            { name: "enp1s0", addresses: [], master: "br0" },
            { name: "br0", addresses: ["192.168.1.10"] },
            { name: "wg0", addresses: [] },
        ]);
        assert.deepEqual(stub.spawns[0].argv, ["ip", "-j", "addr"]);
    });

    test("whether the host passes traffic on", async () => {
        assert.equal(await readForwarding(), false);
        stub.files["/proc/sys/net/ipv4/ip_forward"] = "1\n";
        assert.equal(await readForwarding(), true);
        stub.files["/proc/sys/net/ipv4/ip_forward"] = "0\n";
        assert.equal(await readForwarding(), false);
    });

    test("zones whose names match nothing that traffic arrives on", () => {
        const links = [
            { name: "lo", addresses: [] },
            { name: "enp1s0", addresses: [], master: "br0" },
            { name: "vt-a", addresses: [], master: "br0" },
            { name: "vt-b", addresses: [], master: "guests" },
            { name: "br0", addresses: [] },
            { name: "wg0", addresses: [] },
        ];
        const firewall = {
            zones: [
                zone({ name: "ok", interfaces: ["br0"] }),
                zone({ name: "port", interfaces: ["enp1s0"] }),
                zone({ name: "ports", interfaces: ["vt-*"] }),
                zone({ name: "gone", interfaces: ["eth7", "ve-*"] }),
                zone({ name: "shadowed", interfaces: ["w*"] }),
                zone({ name: "exact", interfaces: ["wg0"] }),
                zone({ name: "empty", interfaces: [] }),
                zone({ name: "rest", interfaces: ["*"] }),
            ]
        };
        const idle = name => idleZone(firewall, firewall.zones.find(z => z.name == name), links);
        assert.equal(idle("ok"), null);
        assert.deepEqual(idle("port"), { masters: ["br0"] });
        assert.deepEqual(idle("ports"), { masters: ["br0", "guests"] });
        assert.deepEqual(idle("gone"), { masters: [] });
        // wg0 is in the zone that has its full name
        assert.deepEqual(idle("shadowed"), { masters: [] });
        assert.equal(idle("exact"), null);
        assert.deepEqual(idle("empty"), { masters: [] });
        assert.equal(idle("rest"), null);

        assert.deepEqual(portNames("enp1s0, vt-* br0 eth7 w* *", links), [
            { name: "enp1s0", masters: ["br0"] },
            { name: "vt-*", masters: ["br0", "guests"] },
        ]);
        // a pattern that also has an interface of its own is fine
        assert.deepEqual(portNames("e* b*", [...links, { name: "eth0", addresses: [] }]), []);
        assert.deepEqual(portNames("", links), []);
    });
});

/*
 * The check of how this page is reached
 */

describe("addresses and ports of a connection", () => {
    test("is an address in a network", () => {
        assert.equal(inNetwork("10.0.0.5", "10.0.0.0/24"), true);
        assert.equal(inNetwork("10.0.1.5", "10.0.0.0/24"), false);
        assert.equal(inNetwork("192.168.1.2", "192.168.1.0/31"), false);
        assert.equal(inNetwork("192.168.1.1", "192.168.1.0/31"), true);
        assert.equal(inNetwork("10.0.0.5", "10.0.0.5"), true);
        assert.equal(inNetwork("10.0.0.6", "10.0.0.5"), false);
        assert.equal(inNetwork("1.2.3.4", "0.0.0.0/0"), true);
        assert.equal(inNetwork("fe80::1", "fe80::/10"), true);
        assert.equal(inNetwork("fec0::1", "fe80::/10"), false);
        assert.equal(inNetwork("2001:db9::1", "2001:db8::/32"), false);
        assert.equal(inNetwork("2001:DB8::1", "2001:db8::/32"), true);
        assert.equal(inNetwork("10.0.0.5", "::/0"), false);
        assert.equal(inNetwork("::1", "0.0.0.0/0"), false);
        // what is no address is in no network
        assert.equal(inNetwork("10.0.2.2", "010.0.0.0/8"), false);
        assert.equal(inNetwork("", "10.0.0.0/8"), false);

        assert.equal(bits("::").length, 128);
        assert.equal(bits("10.0.0.1"), "00001010000000000000000000000001");
        assert.equal(bits("::1"), "0".repeat(127) + "1");
        assert.equal(bits("1:2:3:4:5:6:7::"), bits("1:2:3:4:5:6:7:0"));
        assert.equal(bits("010.0.0.1"), null);
    });

    test("does a zone let a connection in", () => {
        const z = zone({ allowed: ["ssh", "cockpit@192.168.99.0/24", "8000-8100/tcp", "53/udp", "esp", "http@2001:db8::/32"] });
        assert.equal(allows(z, 22, "10.0.2.2"), true);
        assert.equal(allows(z, 9090, "192.168.99.7"), true);
        assert.equal(allows(z, 9090, "10.0.2.2"), false);
        assert.equal(allows(z, 8000, "10.0.2.2"), true);
        assert.equal(allows(z, 8050, "10.0.2.2"), true);
        assert.equal(allows(z, 8100, "10.0.2.2"), true);
        assert.equal(allows(z, 8101, "10.0.2.2"), false);
        // only UDP is allowed on 53, and a whole protocol opens no port of TCP
        assert.equal(allows(z, 53, "10.0.2.2"), false);
        assert.equal(allows(z, 50, "10.0.2.2"), false);
        assert.equal(allows(z, 80, "2001:db8::5"), true);
        assert.equal(allows(z, 80, "10.0.2.2"), false);
        assert.equal(allows(zone({ incoming: "accept" }), 9090, "10.0.2.2"), true);
        assert.equal(allows(zone({ incoming: "drop", allowed: ["cockpit"] }), 9090, "10.0.2.2"), true);
    });
});

/* What the host says about the connections to Cockpit and the way back to
 * their other ends: `connections` are lines of ss, `routes` say which
 * interface the way back to an address leaves through.
 */
function host({ connections = ["10.0.2.15:9090 10.0.2.2:51234"], routes = { "10.0.2.2": "enp0s2" } } = {}) {
    stub.onSpawn(argv => {
        if (argv[0] == "sh" && argv[2].includes("ss -Htn"))
            return connections.map(c => c + "\n").join("");
        if (argv[0] == "ip" && argv[2] == "route") {
            // "peer" for every way back to it, "peer from address" for the one from there only
            const dev = routes[argv.slice(4).join(" ")] ?? routes[argv[4]];
            return dev ? JSON.stringify([{ dst: argv[4], dev, flags: [], uid: 0, cache: [] }]) : stub.fail({ exit_status: 2, message: "RTNETLINK answers: Network is unreachable" });
        }
    });
}

const routeLookups = () => stub.spawns.filter(s => s.argv[0] == "ip").map(s => s.argv.join(" "));

describe("the check of how this page is reached", () => {
    beforeEach(() => stub.reset());

    const up = z => ({ zones: [zone({ name: "up", interfaces: ["enp0s2"], ...z })] });
    const refused = (firewall, inEffect) => assert.rejects(checkLockout(firewall, inEffect), error => {
        assert.ok(error instanceof LockoutError, `${error}`);
        return true;
    });

    test("a zone that does not allow the port of Cockpit from where the page comes", async () => {
        host();
        await assert.rejects(checkLockout(up({ allowed: ["ssh"] })), error => {
            assert.ok(error instanceof LockoutError);
            assert.equal(error.message, "A connection from 10.0.2.2 to port 9090 arrives through enp0s2. Zone up would have that interface and not allow the port from there. " +
                "If the connection is the one of this page, the change would shut the page out. Allow the port in the zone first.");
            return true;
        });
        assert.deepEqual(routeLookups(), ["ip -j route get 10.0.2.2 from 10.0.2.15"]);
        // nothing of this needs administrative access
        for (const { options } of stub.spawns)
            assert.equal(options.superuser, undefined);

        await checkLockout(up({ allowed: ["cockpit"] }));
        await refused(up({ allowed: ["cockpit@192.168.99.0/24"] }));
        await checkLockout(up({ allowed: ["cockpit@10.0.2.0/24"] }));
        await checkLockout(up({ allowed: ["9000-9100/tcp"] }));
        await refused(up({ allowed: ["9090/udp"] }));
        await refused(up({ incoming: "drop" }));
    });

    test("patterns, the zone of all others, and other interfaces", async () => {
        host();
        await refused({ zones: [zone({ interfaces: ["enp*"] })] });
        await refused({ zones: [zone({ interfaces: ["*"] })] });
        // a full name comes before a pattern and before the zone of all others
        await checkLockout({ zones: [zone({ interfaces: ["enp*"] }), zone({ name: "rest", interfaces: ["*"] }), zone({ name: "up", interfaces: ["enp0s2"], allowed: ["cockpit"] })] });
        // a zone for another interface does not matter
        await checkLockout({ zones: [zone({ interfaces: ["enp0s3"] })] });
    });

    test("the interface is the one that the way back leaves through, not the one with the address", async () => {
        // the address of enp1s0 was called through a tunnel
        host({ connections: ["192.168.1.10:9090 10.9.0.2:40000"], routes: { "10.9.0.2": "wg0" } });
        const zones = [zone({ name: "lan", interfaces: ["enp1s0"], allowed: ["ssh", "cockpit"] }), zone({ name: "rest", interfaces: ["*"] })];
        await assert.rejects(checkLockout({ zones }), /A connection from 10\.9\.0\.2 to port 9090 arrives through wg0\. Zone rest would/);
        await checkLockout({ zones: [zones[0], zone({ name: "vpn", interfaces: ["wg*"], allowed: ["cockpit"] }), zones[1]] });
    });

    test("connections from the host itself come through lo, which only a zone that names it filters", async () => {
        host({ connections: ["192.168.1.10:9090 192.168.1.10:40000", "127.0.0.1:9090 127.0.0.1:40002"], routes: { "192.168.1.10": "lo", "127.0.0.1": "lo" } });
        await checkLockout({ zones: [zone({ interfaces: ["*"] })] });
        await refused({ zones: [zone({ interfaces: ["lo"] })] });
    });

    test("addresses as ss prints them", async () => {
        // IPv4 on a socket for both
        host({ connections: ["[::ffff:10.0.2.15]:9090 [::ffff:10.0.2.2]:51234"] });
        await refused(up());
        await checkLockout(up({ allowed: ["cockpit@10.0.2.0/24"] }));
        assert.deepEqual([...new Set(routeLookups())], ["ip -j route get 10.0.2.2 from 10.0.2.15"]);

        // a link-local address names its interface
        stub.reset();
        host({ connections: ["[fe80::5054:ff:fe12:3456%enp0s2]:9090 [fe80::2%enp0s2]:51234"], routes: {} });
        await refused(up());
        await checkLockout(up({ allowed: ["cockpit@fe80::/10"] }));
        await checkLockout({ zones: [zone({ interfaces: ["enp0s3"] })] });
        assert.deepEqual(routeLookups(), []);

        stub.reset();
        host({ connections: ["[2001:db8::1]:9090 [2001:db8::2]:51234"], routes: { "2001:db8::2": "enp0s2" } });
        await refused(up({ allowed: ["cockpit@10.0.0.0/8"] }));
        await checkLockout(up({ allowed: ["cockpit@2001:db8::/64"] }));
        assert.equal(routeLookups()[0], "ip -j route get 2001:db8::2 from 2001:db8::1");
    });

    test("the SSH connection that the session came through counts as well", async () => {
        host({ connections: ["[10.0.2.15]:22 [10.0.2.2]:40022"] });
        await assert.rejects(checkLockout(up({ allowed: ["cockpit"] })), /A connection from 10\.0\.2\.2 to port 22 arrives through enp0s2/);
        await checkLockout(up({ allowed: ["ssh"] }));
    });

    test("every connection counts, and each way back is looked up once", async () => {
        host({
            connections: ["10.0.2.15:9090 10.0.2.2:51234", "10.0.2.15:9090 10.0.2.2:51235", "10.0.2.15:9090 10.0.2.2:51234", "10.0.3.15:9090 203.0.113.9:1234"],
            routes: { "10.0.2.2": "enp0s2", "203.0.113.9": "enp0s3" },
        });
        const zones = [zone({ name: "up", interfaces: ["enp0s2"], allowed: ["cockpit"] }), zone({ name: "wan", interfaces: ["enp0s3"], allowed: ["ssh"] })];
        await assert.rejects(checkLockout({ zones }), /A connection from 203\.0\.113\.9 to port 9090 arrives through enp0s3\. Zone wan would/);
        assert.deepEqual(routeLookups(), ["ip -j route get 10.0.2.2 from 10.0.2.15", "ip -j route get 203.0.113.9 from 10.0.3.15"]);
    });

    test("what the zones in effect shut out already is not held against a change", async () => {
        host({
            connections: ["10.0.2.15:9090 10.0.2.2:51234", "10.0.3.15:9090 203.0.113.9:1234"],
            routes: { "10.0.2.2": "enp0s2", "203.0.113.9": "enp0s3" },
        });
        const now = [zone({ name: "up", interfaces: ["enp0s2"], allowed: ["cockpit"] }), zone({ name: "wan", interfaces: ["enp0s3"], allowed: ["ssh"] })];
        const next = [{ ...now[0], allowed: ["cockpit", "http"] }, now[1]];
        await refused({ zones: next });
        await checkLockout({ zones: next }, { zones: now });
        // but what they let in now is
        await refused({ zones: [{ ...now[0], allowed: ["ssh"] }, now[1]] }, { zones: now });
        await refused({ zones: next }, { zones: [now[0]] });
    });

    test("when nothing can be found out, that is said", async () => {
        // no connection to Cockpit and no SSH: the page is served some other way
        host({ connections: [] });
        await assert.rejects(checkLockout(up()), error => {
            assert.ok(error instanceof LockoutError);
            assert.equal(error.message, "How this page is reached could not be found out, so it is not known whether the change would shut the page out.");
            return true;
        });

        // no ss
        stub.reset();
        stub.onSpawn(argv => argv[0] == "sh" ? stub.fail({ exit_status: NO_SS, message: "" }) : undefined);
        await assert.rejects(checkLockout(up()), error => {
            assert.ok(error instanceof LockoutError);
            assert.match(error.message, /^How this page is reached could not be found out, .* ss of iproute is needed/);
            return true;
        });

        // no way back to the other end
        stub.reset();
        host({ routes: {} });
        await assert.rejects(checkLockout(up({ allowed: ["cockpit"] })), error => {
            assert.ok(error instanceof LockoutError);
            assert.equal(error.message, "The interface that the connection from 10.0.2.2 to port 9090 arrives through could not be found out, " +
                "so it is not known whether the change would shut the page out.");
            return true;
        });
        assert.deepEqual(routeLookups(), ["ip -j route get 10.0.2.2 from 10.0.2.15", "ip -j route get 10.0.2.2"]);
    });

    test("the way back is asked for from the address that was called, and without it when that has no answer", async () => {
        // rules for routing send what comes from 10.0.3.15 back through enp0s3
        host({ connections: ["10.0.3.15:9090 203.0.113.9:1234"], routes: { "203.0.113.9": "enp0s2", "203.0.113.9 from 10.0.3.15": "enp0s3" } });
        await refused({ zones: [zone({ interfaces: ["enp0s3"] })] });
        await checkLockout({ zones: [zone({ interfaces: ["enp0s2"] })] });
        assert.deepEqual([...new Set(routeLookups())], ["ip -j route get 203.0.113.9 from 10.0.3.15"]);

        stub.reset();
        stub.onSpawn(argv => {
            if (argv[0] == "sh")
                return "10.0.3.15:9090 203.0.113.9:1234\n";
            if (argv[0] == "ip")
                return argv.includes("from") ? stub.fail({ exit_status: 2, message: "RTNETLINK answers: Invalid argument" }) : JSON.stringify([{ dst: argv[4], dev: "enp0s2" }]);
        });
        await refused({ zones: [zone({ interfaces: ["enp0s2"] })] });
        assert.deepEqual(routeLookups(), ["ip -j route get 203.0.113.9 from 10.0.3.15", "ip -j route get 203.0.113.9"]);
    });

    test("zones that turn nothing away need no look at the host", async () => {
        await checkLockout({ zones: [] });
        await checkLockout({ zones: [zone({ incoming: "accept" }), zone({ name: "rest", interfaces: ["*"], incoming: "accept" })] });
        assert.deepEqual(stub.calls, []);
    });
});

/*
 * A new connection, for the undo
 */

/* A WebSocket that opens, fails, or never answers */
class FakeSocket {
    static made = [];
    static outcome = "open";

    constructor(url, protocol) {
        Object.assign(this, { url, protocol, closed: false });
        FakeSocket.made.push(this);
        const outcome = FakeSocket.outcome;
        queueMicrotask(() => {
            if (outcome == "open")
                this.onopen?.();
            else if (outcome == "error")
                this.onerror?.();
            else if (outcome == "close")
                this.onclose?.();
        });
    }

    close() { this.closed = true }
}

const transport = { ...cockpit.transport };

function resetProbe() {
    FakeSocket.made = [];
    FakeSocket.outcome = "open";
    globalThis.WebSocket = FakeSocket;
    Object.assign(cockpit.transport, transport);
}

describe("a new connection to Cockpit", () => {
    beforeEach(() => {
        resetProbe();
        mock.timers.enable({ apis: ["setTimeout"] });
    });

    afterEach(() => mock.timers.reset());

    test("where it goes: to the Cockpit of this page, when that is on the host itself", () => {
        cockpit.transport.uri = suffix => "wss://host.example:9090/cockpit/" + suffix;
        assert.equal(probeUrl(), "wss://host.example:9090/cockpit/socket");
        cockpit.transport.uri = suffix => "wss://host.example/proxied/cockpit/" + suffix;
        assert.equal(probeUrl(), "wss://host.example/proxied/cockpit/socket");

        // the host was added to the Cockpit of another one
        cockpit.transport.host = "other.example";
        assert.equal(probeUrl(), null);
        cockpit.transport.host = "localhost";

        // the host was named at the login of another one
        cockpit.transport.uri = suffix => "wss://bastion.example:9090/cockpit+=other.example/" + suffix;
        assert.equal(probeUrl(), null);

        cockpit.transport.uri = () => { throw new Error("Cockpit must be used over http or https") };
        assert.equal(probeUrl(), null);

        cockpit.transport.uri = transport.uri;
        delete globalThis.WebSocket;
        assert.equal(probeUrl(), null);
    });

    test("it opens, and is closed again", async () => {
        await probeConnection("wss://host.example:9090/cockpit/socket");
        assert.equal(FakeSocket.made.length, 1);
        assert.equal(FakeSocket.made[0].url, "wss://host.example:9090/cockpit/socket");
        assert.equal(FakeSocket.made[0].protocol, "cockpit1");
        assert.equal(FakeSocket.made[0].closed, true);
    });

    test("it is turned away", async () => {
        for (const outcome of ["error", "close"]) {
            FakeSocket.outcome = outcome;
            await assert.rejects(probeConnection("wss://host.example:9090/cockpit/socket"), { message: "A new connection to this host did not get through." });
        }
    });

    test("it gets no answer", async () => {
        FakeSocket.outcome = "silence";
        let error = null;
        probeConnection("wss://host.example:9090/cockpit/socket").catch(ex => { error = ex });
        mock.timers.tick(3999);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(error, null);
        mock.timers.tick(1);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(error?.message, "A new connection to this host did not get through.");
        assert.equal(FakeSocket.made[0].closed, true);
    });
});

/*
 * A change
 */

/* Let a promise come to its end while the clock is moved on, one second at a time */
async function settle(promise) {
    let result = null;
    promise.then(value => { result = { value } }, error => { result = { error } });
    for (let elapsed = 0; ; elapsed += 1000) {
        for (let i = 0; i < 20; i++)
            await new Promise(resolve => setImmediate(resolve));
        if (result || elapsed > 120000)
            return { ...result, elapsed };
        mock.timers.tick(1000);
    }
}

/* What a change asked of the host, in short and in order */
function asked() {
    return stub.calls.map(({ argv, file, op }) => {
        if (file)
            return `${op} ${file}`;
        if (argv[0] != "sh")
            return argv.join(" ");
        if (argv[2].includes("unshare --net"))
            return LOADED;
        if (argv[1] == "-ec")
            return "prepare";
        if (argv[2].includes("ss -Htn"))
            return "connections";
        if (argv[2].includes("disable --now"))
            return "disable the unit";
        if (argv[2].includes("delete table"))
            return "delete the table";
        return argv.at(-1);
    });
}

const CHECK = ["mkdir -p /run/cockpit-nftables", "replace /run/cockpit-nftables/zones.check", "nft -c -f /run/cockpit-nftables/zones.check", "rm -f /run/cockpit-nftables/zones.check"];
const GUARD = ["connections", "ip -j route get 10.0.2.2 from 10.0.2.15"];
const FILES = [`read ${TRANSIENT_FILE}`, `read ${PERMANENT_FILE}`];
/* Are the rules loaded those of the zones in effect, for what they shut out already? */
const LOADED = "the rules in effect are those of the zones";
const isLoaded = argv => argv[0] == "sh" && argv[2].includes("unshare --net");
const UNDOING = "systemctl -q is-active cockpit-nftables-zones-rollback.timer cockpit-nftables-zones-rollback.service";

/* The host of a copy of the page that was installed without its package */
const noPackage = () => stub.onSpawn(argv => argv[0] == "test" && argv[2] == PACKAGED_UNIT ? stub.fail({ exit_status: 1 }) : undefined);

describe("a change of the zones", () => {
    const allowing = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["cockpit"] })] };
    const state = firewall => ({ firewall, persistence: "permanent", active: true, problem: null, unreadable: null, readError: null, outdated: false, failure: null, firewalld: false });

    beforeEach(() => {
        stub.reset();
        resetProbe();
        host();
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
    });

    afterEach(() => mock.timers.reset());

    test("zones that cannot be turned into rules are refused before the host is asked anything", async () => {
        for (const [zones, message] of [
            [[zone({ name: "x; flush ruleset" })], '"x; flush ruleset" cannot be the name of a zone'],
            [[zone({ interfaces: ['eth0"'] })], 'Zone lan: "eth0"" cannot be the name of an interface'],
            [[zone(), zone({ interfaces: ["eth1"] })], "There are two zones with the name lan"],
            [[zone({ interfaces: ["*"] }), zone({ name: "wan", interfaces: ["*"] })], "Interface * is in the zones lan and wan"],
            [[zone(), zone({ name: "wan" })], "Interface eth0 is in the zones lan and wan"],
            [[zone({ forwardTo: ["wan"] })], 'Zone lan forwards to "wan", which is not a zone'],
            [[zone({ incoming: "log" })], 'Zone lan: incoming connections can be accepted, rejected or dropped, not "log"'],
            [[zone({ blocked: ["1.2.3.4"] })], 'Zone lan: "1.2.3.4" is not a network with a prefix length'],
            [[zone({ allowed: ["80-70/tcp"] })], 'Zone lan: "80-70/tcp" is nothing that can be allowed'],
        ]) {
            for (const persistence of ["permanent", "transient"])
                await assert.rejects(applyFirewall({ zones }, persistence, { force: true }), { message });
        }
        assert.deepEqual(stub.calls, []);
    });

    test("rules that nft does not take: nothing is armed, written or undone", async () => {
        stub.onSpawn(argv => argv[0] == "nft" && argv[1] == "-c" ? stub.fail({ exit_status: 1, message: "zones.check:9:3-5: Error: syntax error" }) : undefined);
        const { error, elapsed } = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(error.message, "zones.check:9:3-5: Error: syntax error");
        assert.equal(elapsed, 0);
        assert.deepEqual(asked(), CHECK);
        assert.equal(stub.replaced["/run/cockpit-nftables/zones.check"], formatRuleset(allowing));
    });

    test("without nft", async () => {
        stub.onSpawn(argv => argv[0] == "nft" ? stub.fail({ problem: "not-found" }) : undefined);
        const { error } = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(error.message, "nftables is not installed");
        assert.deepEqual(asked(), CHECK);
    });

    test("zones that would shut the page out: nothing is armed or written, unless it is asked for", async () => {
        const closing = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["ssh"] })] };
        const { error, elapsed } = await settle(applyFirewall(closing, "permanent"));
        assert.ok(error instanceof LockoutError);
        assert.equal(elapsed, 0);
        assert.deepEqual(asked(), [...CHECK, ...GUARD]);

        stub.calls.length = 0;
        assert.equal((await settle(applyFirewall(closing, "permanent", { force: true }))).error, undefined);
        assert.equal(asked().includes("connections"), false);
        assert.equal(asked().includes("prepare"), true);
        assert.equal(stub.replaced[PERMANENT_FILE], formatRuleset(closing));
    });

    test("permanent zones, with the unit of the package", async () => {
        const { error, elapsed } = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(error, undefined);
        assert.equal(elapsed, 2000);
        assert.deepEqual(asked(), [
            // nft and the check of how the page is reached come before anything changes
            ...CHECK,
            ...GUARD,
            "prepare",
            "mkdir -p /run/cockpit-nftables /etc/nftables",
            `rm -f ${TRANSIENT_FILE}`,
            `replace ${PERMANENT_FILE}`,
            `test -e ${PACKAGED_UNIT}`,
            `read ${UNIT_FILE}`,
            "systemctl enable cockpit-nftables.service",
            "systemctl reload-or-restart cockpit-nftables.service",
            "check",
            "confirm",
        ]);
        assert.equal(stub.replaced[PERMANENT_FILE], formatRuleset(allowing));
        assert.equal(UNIT_FILE in stub.replaced, false);
        // the new connection was made before the undo was called off
        assert.equal(FakeSocket.made.length, 1);
        assert.equal(FakeSocket.made[0].url, "http://localhost/cockpit/socket");

        for (const { argv, options } of stub.spawns.filter(s => !["ip"].includes(s.argv[0]) && !(s.argv[0] == "sh" && s.argv[2].includes("ss -Htn"))))
            assert.equal(options.superuser, "require", argv.join(" "));
    });

    test("what the undo keeps and puts back", async () => {
        await settle(applyFirewall(allowing, "permanent"));
        const prepare = stub.spawns.find(s => s.argv[1] == "-ec");
        const change = { owner: "cockpit-nftables", name: "zones", files: [PERMANENT_FILE, TRANSIENT_FILE, UNIT_FILE], save: saveState(), restore: restoreState() };
        assert.deepEqual(prepare.argv, ["sh", "-ec", prepareScript(change), "sh", restoreScript(change), PERMANENT_FILE, TRANSIENT_FILE, UNIT_FILE]);
    });

    test("a unit that an earlier version of the page wrote gives way to the one of the package", async () => {
        stub.files[UNIT_FILE] = "# Written by cockpit-nftables\n[Unit]\nBefore=network-pre.target\n\n[Install]\nWantedBy=multi-user.target\n";
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.deepEqual(asked().slice(asked().indexOf(`replace ${PERMANENT_FILE}`) + 1, -2), [
            `test -e ${PACKAGED_UNIT}`,
            `read ${UNIT_FILE}`,
            `rm -f ${UNIT_FILE}`,
            "systemctl daemon-reload",
            // the unit of the package is wanted by another target
            "systemctl reenable cockpit-nftables.service",
            "systemctl reload-or-restart cockpit-nftables.service",
        ]);
        assert.equal(UNIT_FILE in stub.replaced, false);
    });

    test("a unit in /etc that the page did not write stays in front of the one of the package", async () => {
        stub.files[UNIT_FILE] = "[Unit]\nDescription=My own\n";
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.equal(asked().some(a => a.startsWith("rm -f /etc/systemd")), false);
        assert.equal(asked().includes("systemctl enable cockpit-nftables.service"), true);
        assert.equal(stub.files[UNIT_FILE], "[Unit]\nDescription=My own\n");
    });

    test("without the package, the page writes the unit", async () => {
        noPackage();
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.deepEqual(asked().slice(asked().indexOf(`replace ${PERMANENT_FILE}`) + 1, -2), [
            `test -e ${PACKAGED_UNIT}`,
            `read ${UNIT_FILE}`,
            `replace ${UNIT_FILE}`,
            "systemctl daemon-reload",
            "systemctl reenable cockpit-nftables.service",
            "systemctl reload-or-restart cockpit-nftables.service",
        ]);
        assert.equal(stub.replaced[UNIT_FILE], UNIT_TEXT);

        // the next time it is there already
        stub.calls.length = 0;
        stub.replaced = {};
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.deepEqual(asked().slice(asked().indexOf(`replace ${PERMANENT_FILE}`) + 1, -2), [
            `test -e ${PACKAGED_UNIT}`,
            `read ${UNIT_FILE}`,
            "systemctl enable cockpit-nftables.service",
            "systemctl reload-or-restart cockpit-nftables.service",
        ]);
        assert.equal(UNIT_FILE in stub.replaced, false);
    });

    test("without the package, a unit in /etc that the page did not write stays as well", async () => {
        noPackage();
        stub.files[UNIT_FILE] = "[Unit]\nDescription=My own\n";
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.equal(UNIT_FILE in stub.replaced, false);
        assert.equal(asked().includes("systemctl enable cockpit-nftables.service"), true);
        assert.equal(asked().includes("systemctl daemon-reload"), false);
    });

    test("without the package, the unit of an earlier version is replaced and enabled anew", async () => {
        noPackage();
        stub.files[UNIT_FILE] = "# Written by cockpit-nftables\n[Unit]\nBefore=network-pre.target\n\n[Install]\nWantedBy=multi-user.target\n";
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.equal(stub.replaced[UNIT_FILE], UNIT_TEXT);
        assert.equal(asked().includes("systemctl reenable cockpit-nftables.service"), true);
    });

    test("the last permanent zone goes: the unit is disabled, and the table deleted", async () => {
        assert.equal((await settle(applyFirewall({ zones: [] }, "permanent"))).error, undefined);
        assert.deepEqual(asked(), [
            ...CHECK,
            "prepare",
            "mkdir -p /run/cockpit-nftables /etc/nftables",
            `rm -f ${TRANSIENT_FILE}`,
            "disable the unit",
            "delete the table",
            "check",
            "confirm",
        ]);
        const script = stub.spawns.find(s => s.argv[0] == "sh" && s.argv[2].includes("disable --now")).argv[2];
        assert.match(script, /^systemctl disable --now cockpit-nftables\.service 2>\/dev\/null$/m);
        assert.match(script, /^rm -f \/etc\/nftables\/cockpit-nftables\.nft$/m);
        // only a unit that the page wrote goes with the zones
        assert.match(script, /^if \[ "\$\(head -n 1 \/etc\/systemd\/system\/cockpit-nftables\.service 2>\/dev\/null\)" = "# Written by cockpit-nftables" \]; then rm -f \/etc\/systemd\/system\/cockpit-nftables\.service; fi$/m);
        assert.equal(PERMANENT_FILE in stub.replaced, false);
    });

    test("zones until the next boot are loaded without the unit", async () => {
        assert.equal((await settle(applyFirewall(allowing, "transient"))).error, undefined);
        assert.deepEqual(asked(), [
            ...CHECK,
            ...GUARD,
            "prepare",
            "mkdir -p /run/cockpit-nftables /etc/nftables",
            `replace ${TRANSIENT_FILE}`,
            `nft -f ${TRANSIENT_FILE}`,
            "check",
            "confirm",
        ]);
        assert.equal(stub.replaced[TRANSIENT_FILE], formatRuleset(allowing));
    });

    test("no zones until the next boot stand in for permanent ones, when there are some", async () => {
        assert.equal((await settle(applyFirewall({ zones: [] }, "transient"))).error, undefined);
        assert.equal(stub.replaced[TRANSIENT_FILE], formatRuleset({ zones: [] }));
        assert.deepEqual(asked().slice(-5, -2), [`test -e ${PERMANENT_FILE}`, `replace ${TRANSIENT_FILE}`, `nft -f ${TRANSIENT_FILE}`]);

        stub.calls.length = 0;
        stub.replaced = {};
        stub.onSpawn(argv => argv[0] == "test" && argv[2] == PERMANENT_FILE ? stub.fail({ exit_status: 1 }) : undefined);
        assert.equal((await settle(applyFirewall({ zones: [] }, "transient"))).error, undefined);
        assert.deepEqual(stub.replaced, { "/run/cockpit-nftables/zones.check": formatRuleset({ zones: [] }) });
        assert.deepEqual(asked().slice(-5, -2), [`test -e ${PERMANENT_FILE}`, `rm -f ${TRANSIENT_FILE}`, "delete the table"]);
    });

    test("zones that someone else changed in the meantime are not written over", async () => {
        const shown = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["cockpit", "http"] })] };
        // someone took http away since the dialog was opened
        stub.files[PERMANENT_FILE] = formatRuleset(allowing);
        const noUndo = argv => argv[1] == "-q" && argv[2] == "is-active" ? stub.fail({ exit_status: 3 }) : undefined;
        stub.onSpawn(noUndo);
        const { error, elapsed } = await settle(applyFirewall({ zones: [...shown.zones, zone({ name: "dmz", interfaces: ["eth1"] })] }, "permanent", { from: state(shown) }));
        assert.equal(error.message, "The zones of this host have been changed in the meantime. Close this dialog to see them.");
        assert.equal(elapsed, 0);
        assert.deepEqual(asked(), [...CHECK, LOADED, ...GUARD, ...FILES, UNDOING]);
        assert.equal(stub.files[PERMANENT_FILE], formatRuleset(allowing));

        // the zones are as they were shown, whatever the order of their fields
        stub.calls.length = 0;
        const { name, ...others } = shown.zones[0];
        stub.files[PERMANENT_FILE] = formatRuleset({ zones: [{ ...others, blocked: [], name }] });
        // which are not the rules that this version makes of them
        assert.equal((await settle(applyFirewall(allowing, "permanent", { from: { ...state(shown), outdated: true } }))).error, undefined);
        assert.deepEqual(asked().slice(0, CHECK.length + GUARD.length + FILES.length + 1), [...CHECK, ...GUARD, ...FILES, "prepare"]);
        assert.equal(stub.files[PERMANENT_FILE], formatRuleset(allowing));
    });

    test("other zones that are a change about to be undone: that is said, as it passes", async () => {
        // the dialog tried this, the new connection did not get through, and the undo has not run yet
        stub.files[PERMANENT_FILE] = formatRuleset(allowing);
        const { error } = await settle(applyFirewall(allowing, "permanent", { from: state({ zones: [] }) }));
        assert.equal(error.message, "An earlier change is still waiting to be confirmed or undone. Try again in half a minute.");
        assert.equal(asked().at(-1), UNDOING);
    });

    test("zones until the next boot that someone else made, and a file that cannot be read anymore", async () => {
        const shown = { zones: [] };
        stub.onSpawn(argv => argv[1] == "-q" && argv[2] == "is-active" ? stub.fail({ exit_status: 3 }) : undefined);
        stub.files[TRANSIENT_FILE] = formatRuleset(allowing);
        assert.match((await settle(applyFirewall(allowing, "permanent", { from: state(shown) }))).error.message, /changed in the meantime/);

        stub.files[TRANSIENT_FILE] = null;
        stub.files[PERMANENT_FILE] = '# cockpit-nftables: {"version":2,"zones":[]}\n';
        assert.match((await settle(applyFirewall(allowing, "permanent", { from: state(shown) }))).error.message, /changed in the meantime/);
        assert.equal(asked().includes("prepare"), false);
    });

    test("what the zones in effect shut out already does not stop a change of them", async () => {
        const now = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["ssh"] })] };
        const next = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["ssh", "http"] })] };
        stub.files[PERMANENT_FILE] = formatRuleset(now);
        assert.equal((await settle(applyFirewall(next, "permanent", { from: state(now) }))).error, undefined);

        // zones that are not loaded shut nothing out: loading them is a change
        stub.files[PERMANENT_FILE] = formatRuleset(now);
        const { error } = await settle(applyFirewall(now, "permanent", { from: { ...state(now), active: false } }));
        assert.ok(error instanceof LockoutError);
    });

    test("a new connection that does not get through leaves the undo armed", async () => {
        FakeSocket.outcome = "error";
        const { error } = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(error.message, "The change is being undone. A new connection to this host did not get through.");
        // then only waits for the undo
        const steps = asked();
        const at = steps.lastIndexOf("systemctl reload-or-restart cockpit-nftables.service");
        assert.ok(at >= 0 && steps.slice(at + 1).every(step => step == "check"));

        stub.calls.length = 0;
        FakeSocket.outcome = "silence";
        const silent = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(silent.error.message, "The change is being undone. A new connection to this host did not get through.");
        assert.ok(silent.elapsed > 60000 && silent.elapsed < 70000, `${silent.elapsed}`);
        assert.equal(asked().includes("confirm"), false);
    });

    test("no new connection is tried when the page came through another host", async () => {
        cockpit.transport.host = "other.example";
        assert.equal((await settle(applyFirewall(allowing, "permanent"))).error, undefined);
        assert.equal(FakeSocket.made.length, 0);
        assert.deepEqual(asked().slice(-2), ["systemctl reload-or-restart cockpit-nftables.service", "confirm"]);
    });

    test("rewriting a changed ruleset cannot assume that the stored model already blocks the session", async () => {
        cockpit.transport.host = "other.example";
        host({ connections: ["[10.0.2.15]:22 [10.0.2.2]:40022"] });
        const closing = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["cockpit"] })] };
        stub.files[PERMANENT_FILE] = formatRuleset(closing).replace("tcp dport 9090 accept", "tcp dport { 22, 9090 } accept");
        const from = await readFirewall();
        assert.equal(from.active, true);
        assert.equal(from.outdated, true);
        assert.equal(probeUrl(), null);
        const { error } = await settle(applyFirewall(from.firewall, "permanent", { from }));
        assert.ok(error instanceof LockoutError, "a new connection to the active management port would be denied");
        assert.equal(asked().includes("prepare"), false);
    });

    test("over SSH, the rules in effect only count when they are known to be those of the zones", async () => {
        cockpit.transport.host = "other.example";
        host({ connections: ["[10.0.2.15]:22 [10.0.2.2]:40022"] });
        const closing = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["cockpit"] })] };
        const next = { zones: [zone({ interfaces: ["enp0s2"], allowed: ["cockpit", "http"] })] };
        const noUndo = argv => argv[1] == "-q" && argv[2] == "is-active" ? stub.fail({ exit_status: 3 }) : undefined;
        stub.onSpawn(noUndo);

        // the rules are those of the zones and loaded: what they shut out already does not count
        stub.files[PERMANENT_FILE] = formatRuleset(closing);
        let from = await readFirewall();
        assert.equal(from.outdated, false);
        assert.equal((await settle(applyFirewall(next, "permanent", { from }))).error, undefined);
        assert.equal(stub.replaced[PERMANENT_FILE], formatRuleset(next));

        // the table is gone by the time of the change
        stub.calls.length = 0;
        stub.replaced = {};
        stub.files[PERMANENT_FILE] = formatRuleset(closing);
        from = await readFirewall();
        stub.onSpawn(argv => isLoaded(argv) ? stub.fail({ exit_status: 1 }) : undefined);
        let result = await settle(applyFirewall(next, "permanent", { from }));
        assert.ok(result.error instanceof LockoutError, `${result.error}`);
        assert.equal(asked().includes("prepare"), false);
        // and nothing is written unless it is asked for
        assert.equal(stub.replaced[PERMANENT_FILE], undefined);
        assert.equal((await settle(applyFirewall(next, "permanent", { from, force: true }))).error, undefined);
        assert.equal(stub.replaced[PERMANENT_FILE], formatRuleset(next));

        // the unit that loads them has failed
        stub.reset();
        host({ connections: ["[10.0.2.15]:22 [10.0.2.2]:40022"] });
        stub.onSpawn(noUndo);
        stub.files[PERMANENT_FILE] = formatRuleset(closing);
        from = { ...await readFirewall(), failure: "" };
        result = await settle(applyFirewall(next, "permanent", { from }));
        assert.ok(result.error instanceof LockoutError, `${result.error}`);

        // someone changed the rules below the zones since the page read them
        stub.calls.length = 0;
        from = await readFirewall();
        stub.files[PERMANENT_FILE] = formatRuleset(closing).replace("tcp dport 9090 accept", "tcp dport { 22, 9090 } accept");
        result = await settle(applyFirewall(next, "permanent", { from }));
        assert.equal(result.error?.message, "The zones of this host have been changed in the meantime. Close this dialog to see them.");
        assert.equal(asked().includes("prepare"), false);
    });

    test("a rules file that cannot be read when the page loads is named with why, and not taken for no zones", async () => {
        for (const path of [PERMANENT_FILE, TRANSIENT_FILE]) {
            stub.reset();
            stub.files[PERMANENT_FILE] = formatRuleset({ zones: [zone({ interfaces: ["enp0s3"] })] });
            stub.onRead(p => p == path ? stub.fail({ problem: "access-denied", message: "Permission denied" }) : undefined);
            const from = await readFirewall();
            assert.equal(from.unreadable, path);
            assert.equal(from.readError, "Permission denied");
            assert.equal(from.outdated, false);
        }
        // a file that is not there is no zones
        stub.reset();
        const state = await readFirewall();
        assert.equal(state.unreadable, null);
        assert.equal(state.readError, null);
    });

    test("a rules file that cannot be read right before the change stops it", async () => {
        stub.files[PERMANENT_FILE] = formatRuleset(allowing);
        const from = await readFirewall();
        assert.equal(from.unreadable, null);
        let failing = null;
        stub.onRead(p => p == failing ? stub.fail({ problem: "access-denied", message: "Permission denied" }) : undefined);
        for (const path of [PERMANENT_FILE, TRANSIENT_FILE]) {
            stub.calls.length = 0;
            failing = path;
            const { error } = await settle(applyFirewall({ zones: [...allowing.zones, zone({ name: "dmz", interfaces: ["eth1"] })] }, "permanent", { from }));
            assert.equal(error?.message, `${path} could not be read, so the zones are not changed: Permission denied`);
            assert.equal(asked().includes("prepare"), false);
            assert.equal(stub.replaced[PERMANENT_FILE], undefined);
            assert.equal(stub.files[PERMANENT_FILE], formatRuleset(allowing));
        }
    });

    test("the first zones on a host without any are written", async () => {
        const from = await readFirewall();
        assert.equal(from.unreadable, null);
        assert.equal(from.persistence, null);
        assert.equal((await settle(applyFirewall(allowing, "permanent", { from }))).error, undefined);
        assert.equal(stub.replaced[PERMANENT_FILE], formatRuleset(allowing));
    });

    test("an undo that cannot save the state stops the change before anything is written", async () => {
        stub.onSpawn(argv => argv[1] == "-ec" ? stub.fail({ exit_status: 1, message: "netlink: Error: Could not process rule" }) : undefined);
        const { error } = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(error?.message, "netlink: Error: Could not process rule");
        assert.equal(asked().at(-1), "prepare");
        assert.equal(stub.replaced[PERMANENT_FILE], undefined);
    });

    test("a failure reading a rules file must prevent writing a replacement", async () => {
        stub.files[PERMANENT_FILE] = formatRuleset({ zones: [zone({ interfaces: ["enp0s3"] })] });
        stub.onRead(path => path == PERMANENT_FILE ? stub.fail({ problem: "access-denied" }) : undefined);
        const from = await readFirewall();
        if (!from.unreadable)
            await settle(applyFirewall(allowing, "permanent", { from }));
        assert.equal(stub.replaced[PERMANENT_FILE], undefined);
    });

    test("a change that fails on the host is undone at once", async () => {
        stub.onSpawn(argv => argv[1] == "reload-or-restart" ? stub.fail({ exit_status: 1, message: "Job for cockpit-nftables.service failed" }) : undefined);
        const { error } = await settle(applyFirewall(allowing, "permanent"));
        assert.equal(error.message, "Job for cockpit-nftables.service failed");
        assert.equal(asked().at(-1), "undo");
        assert.equal(FakeSocket.made.length, 0);
    });
});

/*
 * What the undo of a change keeps and puts back, run for real with stand-ins
 * for nft and systemctl that write down how they were called
 */

const NFT = `#!/bin/sh
echo "nft $*" >> "$STUB/log"
case "$1" in
list) if [ "$2" = tables ]; then [ ! -e "$STUB/table" ] || echo "table inet cockpit_nftables"; else [ -e "$STUB/table" ] && cat "$STUB/table"; fi;;
-f) [ ! -e "$STUB/nft-fails" ] && if [ "$2" = - ]; then cat > "$STUB/loaded"; else cp "$2" "$STUB/loaded"; fi;;
esac
`;

const SYSTEMCTL = `#!/bin/sh
echo "systemctl $*" >> "$STUB/log"
case "$1" in
is-enabled) cat "$STUB/enabled"; grep -qx enabled "$STUB/enabled";;
is-active) cat "$STUB/active"; grep -qx active "$STUB/active";;
start) [ ! -e "$STUB/start-fails" ] && echo active > "$STUB/active" && rm -f "$ROOT/run/cockpit-nftables/zones.nft";;
stop) ! grep -qx ExecStop= "$ROOT/run/systemd/system/$2.d/zz-cockpit-nftables-keep.conf" 2>/dev/null || echo "without ExecStop" >> "$STUB/log"
      echo inactive > "$STUB/active";;
esac
`;

describe("the undo of a change of the zones", () => {
    const TABLE = "table inet cockpit_nftables {\n\tchain input {\n\t\ttype filter hook input priority filter; policy accept;\n\t}\n}\n";
    const HEAD = "table inet cockpit_nftables\ndelete table inet cockpit_nftables\n";
    let tmp;

    function sh(script) {
        const result = spawnSync("sh", ["-ec", `dir="${tmp}/state"\n${script}`], {
            encoding: "utf8",
            env: { PATH: `${tmp}/bin:${process.env.PATH}`, STUB: `${tmp}/stub`, ROOT: tmp },
        });
        return { status: result.status, stderr: result.stderr };
    }
    const save = () => sh(saveState(tmp));
    // as the undo runs it: in a shell of its own, where its end is what counts
    const restore = () => sh(`(\n${restoreState(tmp)}\n)`);
    const kept = name => fs.existsSync(`${tmp}/state/${name}`) ? fs.readFileSync(`${tmp}/state/${name}`, "utf8") : null;
    const set = (name, content) => fs.writeFileSync(`${tmp}/stub/${name}`, content);
    const log = () => fs.readFileSync(`${tmp}/stub/log`, "utf8").trim()
            .split("\n");
    const transient = () => `${tmp}/run/cockpit-nftables/zones.nft`;

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-nftables-"));
        for (const d of ["bin", "stub", "state", "run/cockpit-nftables"])
            fs.mkdirSync(`${tmp}/${d}`, { recursive: true });
        fs.writeFileSync(`${tmp}/bin/nft`, NFT, { mode: 0o755 });
        fs.writeFileSync(`${tmp}/bin/systemctl`, SYSTEMCTL, { mode: 0o755 });
        set("enabled", "disabled\n");
        set("active", "inactive\n");
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    test("the rules are kept as one file that puts them back in one go", () => {
        set("table", TABLE);
        set("enabled", "enabled\n");
        set("active", "active\n");
        fs.writeFileSync(transient(), "until the next boot\n");
        assert.deepEqual(save(), { status: 0, stderr: "" });
        assert.equal(kept("table"), HEAD + TABLE);
        assert.equal(kept("enabled"), "enabled\n");
        assert.equal(kept("active"), "active\n");
        assert.equal(kept("transient"), "until the next boot\n");
    });

    test("no table, no unit: what is kept deletes the table", () => {
        set("enabled", "not-found\n");
        assert.deepEqual(save(), { status: 0, stderr: "" });
        assert.equal(kept("table"), HEAD);
        assert.equal(kept("enabled"), "not-found\n");
        assert.equal(kept("active"), "inactive\n");
        assert.equal(kept("transient"), null);
    });

    test("a first permanent change is undone: the unit is disabled and stopped, and the table goes", () => {
        save();
        // the change
        set("enabled", "enabled\n");
        set("active", "active\n");
        fs.rmSync(`${tmp}/stub/log`);

        assert.deepEqual(restore(), { status: 0, stderr: "" });
        assert.deepEqual(log(), [
            "systemctl daemon-reload",
            "systemctl disable cockpit-nftables.service",
            "systemctl stop cockpit-nftables.service",
            "nft -f -",
        ]);
        assert.equal(fs.readFileSync(`${tmp}/stub/loaded`, "utf8"), HEAD);
    });

    test("with rules to come back the unit is stopped without deleting them", () => {
        set("table", TABLE);
        save();
        set("enabled", "enabled\n");
        set("active", "active\n");
        fs.rmSync(`${tmp}/stub/log`);

        assert.deepEqual(restore(), { status: 0, stderr: "" });
        assert.deepEqual(log(), [
            "systemctl daemon-reload",
            "systemctl disable cockpit-nftables.service",
            "systemctl -q is-active cockpit-nftables.service",
            "systemctl daemon-reload",
            "systemctl stop cockpit-nftables.service",
            "without ExecStop",
            "systemctl daemon-reload",
            "nft -f -",
        ]);
        assert.equal(fs.existsSync(`${tmp}/run/systemd/system/cockpit-nftables.service.d`), false);
        assert.equal(fs.readFileSync(`${tmp}/stub/active`, "utf8"), "inactive\n");
        assert.equal(fs.readFileSync(`${tmp}/stub/loaded`, "utf8"), HEAD + TABLE);
    });

    test("the last permanent zone comes back: the unit is enabled anew and started, then the old rules are loaded", () => {
        set("table", TABLE);
        set("enabled", "enabled\n");
        set("active", "active\n");
        fs.writeFileSync(transient(), "until the next boot\n");
        save();
        // the change, and the files as the undo has put them back by now
        set("enabled", "disabled\n");
        set("active", "inactive\n");
        fs.rmSync(`${tmp}/stub/log`);

        assert.deepEqual(restore(), { status: 0, stderr: "" });
        assert.deepEqual(log(), [
            "systemctl daemon-reload",
            "systemctl reenable cockpit-nftables.service",
            "systemctl start cockpit-nftables.service",
            "nft -f -",
        ]);
        // starting the unit removed the zones until the next boot, and they are back
        assert.equal(fs.readFileSync(transient(), "utf8"), "until the next boot\n");
        assert.equal(fs.readFileSync(`${tmp}/stub/loaded`, "utf8"), HEAD + TABLE);
    });

    test("rules that do not load again fail the undo, after it has done the rest", () => {
        set("table", TABLE);
        set("enabled", "enabled\n");
        set("active", "active\n");
        save();
        set("active", "failed\n");
        set("nft-fails", "");
        fs.rmSync(`${tmp}/stub/log`);
        assert.equal(restore().status, 1);
        assert.deepEqual(log().map(l => l.split(" ").slice(0, 2)
                .join(" ")), ["systemctl daemon-reload", "systemctl reenable", "systemctl start", "nft -f"]);
    });

    test("a failed table dump must not produce an undo that only deletes the table", () => {
        set("table", TABLE);
        set("enabled", "enabled\n");
        set("active", "active\n");
        fs.writeFileSync(`${tmp}/bin/nft`, NFT.replace('list) ', 'list) echo "netlink I/O error" >&2; exit 1; '));
        const saved = save();
        if (saved.status == 0) {
            assert.equal(restore().status, 0);
            assert.equal(fs.readFileSync(`${tmp}/stub/loaded`, "utf8"), HEAD + TABLE);
        }
    });

    test("a table that is there and cannot be saved as a whole stops the change", () => {
        set("table", TABLE);
        // the table is listed, but its rules cannot be read
        fs.writeFileSync(`${tmp}/bin/nft`, NFT.replace('else [ -e "$STUB/table" ]', 'else echo "netlink: Error: Could not receive tables from kernel" >&2; exit 1; [ -e "$STUB/table" ]'));
        let saved = save();
        assert.notEqual(saved.status, 0);
        assert.match(saved.stderr, /Could not receive tables/);

        // only half of them come
        fs.writeFileSync(`${tmp}/bin/nft`, NFT);
        set("table", TABLE.split("\n").slice(0, 3)
                .join("\n") + "\n");
        saved = save();
        assert.deepEqual(saved, { status: SAVE_INCOMPLETE, stderr: "" });

        // the tables cannot be listed at all
        fs.writeFileSync(`${tmp}/bin/nft`, NFT.replace("list) ", 'list) echo "netlink: Error: Operation not permitted" >&2; exit 1; '));
        set("table", TABLE);
        assert.notEqual(save().status, 0);
    });

    test("a unit that does not start again does not fail the undo: the rules are back", () => {
        set("table", TABLE);
        set("enabled", "enabled\n");
        set("active", "active\n");
        save();
        set("active", "failed\n");
        set("start-fails", "");
        assert.deepEqual(restore(), { status: 0, stderr: "" });
        assert.equal(fs.readFileSync(`${tmp}/stub/loaded`, "utf8"), HEAD + TABLE);
    });
});

/*
 * The unit
 */

test("the unit that the page writes is the one of the package", t => {
    let packaged;
    try {
        packaged = fs.readFileSync(new URL("../../packaging/cockpit-nftables.service", import.meta.url), "utf8");
    } catch (ex) {
        t.skip("packaging/cockpit-nftables.service is not there yet: " + ex.message);
        return;
    }
    const rest = text => text.slice(text.indexOf("\n") + 1);
    assert.equal(packaged.split("\n")[0], "# Shipped by cockpit-nftables");
    assert.equal(UNIT_TEXT.split("\n")[0], "# Written by cockpit-nftables");
    assert.equal(rest(UNIT_TEXT), rest(packaged));
});

test("the unit: before the network, after and with nftables.service, and it forgets the zones until the next boot", () => {
    for (const line of [
        "DefaultDependencies=no",
        "Before=network-pre.target shutdown.target",
        "Conflicts=shutdown.target",
        "After=nftables.service",
        "PartOf=nftables.service",
        "ReloadPropagatedFrom=nftables.service",
        `ConditionPathExists=${PERMANENT_FILE}`,
        `ExecStartPre=-/usr/bin/rm -f ${TRANSIENT_FILE}`,
        `ExecStart=/usr/sbin/nft -f ${PERMANENT_FILE}`,
        `ExecReload=-/usr/bin/rm -f ${TRANSIENT_FILE}`,
        `ExecReload=/usr/sbin/nft -f ${PERMANENT_FILE}`,
        "ExecStop=-/usr/sbin/nft delete table inet cockpit_nftables",
        "WantedBy=sysinit.target",
    ])
        assert.equal(UNIT_TEXT.split("\n").includes(line), true, line);
    assert.equal(UNIT_TEXT.endsWith("\n"), true);
});

describe("the firewall of builds before 0.6", () => {
    beforeEach(() => stub.reset());

    test("its table is enough to know", async () => {
        assert.equal(await legacyFirewallLeft([{ family: "inet", name: "cockpit_machined", chains: [], rules: 3 }]), true);
        assert.equal(stub.spawns.length, 0);
    });

    test("without its table its files are looked for", async () => {
        stub.onSpawn(() => "/etc/nftables/cockpit-machined.nft\n");
        assert.equal(await legacyFirewallLeft([]), true);
        stub.reset();
        stub.onSpawn(() => "");
        assert.equal(await legacyFirewallLeft([{ family: "inet", name: "cockpit_nftables", chains: [], rules: 1 }]), false);
        // not knowing the tables is not knowing anything
        stub.reset();
        assert.equal(await legacyFirewallLeft(null), false);
        assert.equal(await legacyFirewallLeft(undefined), false);
        assert.equal(stub.spawns.length, 0);
    });

    test("removing it stops the unit, deletes its files & its table", async () => {
        stub.onSpawn(() => "");
        await removeLegacyFirewall();
        const { argv, options } = stub.spawns[0];
        assert.equal(options.superuser, "require");

        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-"));
        const bin = path.join(dir, "bin");
        fs.mkdirSync(bin);
        const log = path.join(dir, "log");
        for (const tool of ["systemctl", "nft"])
            fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho ${tool} "$@" >> ${log}\n`, { mode: 0o755 });
        const files = [path.join(dir, "cockpit-machined.nft"), path.join(dir, "cockpit-machined-firewall.service")];
        files.forEach(f => fs.writeFileSync(f, ""));
        const [shell, flags, script] = argv;
        assert.deepEqual(argv.slice(4), ["/etc/nftables/cockpit-machined.nft", "/etc/systemd/system/cockpit-machined-firewall.service"]);
        const run = spawnSync(shell, [flags, script, "sh", ...files], { env: { PATH: bin + ":/usr/bin:/bin" } });
        assert.equal(run.status, 0, run.stderr.toString());
        assert.equal(files.some(f => fs.existsSync(f)), false);
        assert.deepEqual(fs.readFileSync(log, "utf8").trim()
                .split("\n"), [
            "systemctl disable --now cockpit-machined-firewall.service",
            "systemctl daemon-reload",
            "nft list table inet cockpit_machined",
            "nft delete table inet cockpit_machined",
        ]);
        fs.rmSync(dir, { recursive: true });
    });
});
