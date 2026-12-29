/* From what someone wants to rules, and where those go. */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { blocks, covers, follow, formatRule, fromZones, invalidRuleset, typicalHost } from '../../src/nftables/rules.ts';
import { addedLines, describe as inWords, moveRule, plan, portNames, renameSet, usersOfChain, usersOfSet, wishErrors } from '../../src/nftables/wizard.ts';

const EMPTY = { sets: [], chains: [] };
const SETS = [
    { name: "lan", type: "addresses", elements: ["192.168.1.0/24"] },
    { name: "guests", type: "interfaces", elements: ["vm*"] },
    { name: "web", type: "ports", elements: ["http", "https"] },
];
const any = { kind: "any", value: "" };
const host = { kind: "host", value: "" };
const link = value => ({ kind: "interface", value });
const address = value => ({ kind: "address", value });
const set = value => ({ kind: "set", value });
const wish = w => ({ from: any, to: host, services: "", action: "accept", both: false, comment: "", ...w });
const REPLIES = "ct state established,related counter accept";

const make = (before, w) => {
    const full = wish(w);
    assert.deepEqual(wishErrors(before, full), {});
    const copy = structuredClone(before);
    const result = plan(before, full);
    assert.deepEqual(before, copy, "what was there is not changed");
    assert.equal(invalidRuleset(result.ruleset), null);
    return result;
};
const lines = (ruleset, chain) => ruleset.chains.find(c => c.name == chain).rules.flatMap((rule, i) => formatRule(rule, `${chain} ${i + 1}`));

describe("the chain of a wish", () => {
    test("to this host, from it, and through it", () => {
        const chains = w => addedLines(make({ ...EMPTY, sets: SETS }, w));
        assert.deepEqual(chains({ from: address("10.0.0.5, 10.1.0.0/16"), services: "ssh 443/tcp" }),
                         [{ chain: "input", lines: [REPLIES, "ip saddr { 10.0.0.5, 10.1.0.0/16 } tcp dport { 22, 443 } counter accept"] }]);
        assert.deepEqual(chains({ from: host, to: set("lan"), action: "drop" }),
                         [{ chain: "output", lines: [REPLIES, "ip daddr @lan_ip counter drop", "ip6 daddr @lan_ip6 counter drop"] }]);
        assert.deepEqual(chains({ from: set("guests"), to: link("eth0"), services: "@web", comment: " out " }),
                         [{ chain: "forward", lines: [REPLIES, 'iifname @guests oifname "eth0" meta l4proto . th dport @web counter accept comment "out"'] }]);
    });

    test("both directions", () => {
        const both = make(EMPTY, { from: link("br0"), to: address("10.0.0.5"), both: true });
        assert.deepEqual(lines(both.ruleset, "forward"), [REPLIES, 'iifname "br0" ip daddr 10.0.0.5 counter accept', 'oifname "br0" ip saddr 10.0.0.5 counter accept']);
        const self = make(EMPTY, { from: address("10.0.0.5"), services: "ssh", both: true });
        assert.deepEqual(addedLines(self), [
            { chain: "input", lines: [REPLIES, "ip saddr 10.0.0.5 tcp dport 22 counter accept"] },
            { chain: "output", lines: [REPLIES, "ip daddr 10.0.0.5 tcp dport 22 counter accept"] },
        ]);
        assert.deepEqual(self.created, ["input", "output"]);
        // any to any is the same rule both ways
        assert.equal(make(EMPTY, { to: any, both: true }).added.length, 2);
    });
});

describe("the place of a rule", () => {
    test("what lets in goes to the end, what turns away in front of it", () => {
        const open = make(typicalHost(), { services: "http" }).ruleset;
        assert.equal(lines(open, "input").at(-1), "tcp dport 80 counter accept");
        const closed = make(open, { from: address("10.0.0.5"), action: "reject" }).ruleset;
        assert.deepEqual(lines(closed, "input").slice(0, 4), [REPLIES, 'iifname "lo" counter accept', "ip saddr 10.0.0.5 counter reject with icmpx type admin-prohibited", "meta l4proto { icmp, ipv6-icmp } counter accept"]);
        // and that is what happens
        const at = { link: "eth0", address: "192.168.1.2", port: 22, peer: "10.0.0.5" };
        assert.equal(blocks(open, at), null);
        assert.equal(blocks(closed, at).action, "reject");
        assert.equal(blocks(closed, { ...at, peer: "10.0.0.6" }), null);
    });

    test("before the last word of a chain, and before the chains of converted zones", () => {
        const last = { sets: [], chains: [{ name: "input", rules: [{ ct: "replies", action: { type: "accept" } }, { services: ["ssh"], action: { type: "accept" } }, { action: { type: "drop" } }] }] };
        assert.deepEqual(lines(make(last, { services: "http" }).ruleset, "input"), [REPLIES, "tcp dport 22 counter accept", "tcp dport 80 counter accept", "counter drop"]);

        const zones = fromZones({ zones: [{ name: "lan", interfaces: ["eth0"], incoming: "reject", allowed: ["ssh"], forwardTo: [], masquerade: false }] });
        const at = { link: "eth0", address: "192.168.1.2", port: 80, peer: "10.0.0.5" };
        assert.equal(blocks(zones, at).chain, "in_lan");
        assert.equal(blocks(make(zones, { services: "http" }).ruleset, at), null);
        const way = { iif: "eth0", oif: "eth1", from: "10.0.0.5", to: "1.1.1.1", port: 443, open: false };
        assert.equal(follow(zones, "forward", way).action, "reject");
        assert.equal(follow(make(zones, { from: link("eth0"), to: link("eth1") }).ruleset, "forward", way).action, "accept");
    });

    test("before a rule that has all of its traffic already", () => {
        const blocked = make({ ...EMPTY, sets: SETS }, { from: link("eth*"), action: "reject" }).ruleset;
        const order = w => lines(make(blocked, w).ruleset, "input").map(l => l.split(" ").at(-1) == "accept" ? "accept" : "reject");
        // of one interface that is blocked: in front, or it would do nothing
        assert.deepEqual(order({ from: link("eth0"), services: "ssh" }), ["accept", "accept", "reject"]);
        // of others as well: it counts for those, and the block stays a block
        assert.deepEqual(order({ services: "ssh" }), ["accept", "reject", "accept"]);

        const ruleset = { sets: SETS, chains: [] };
        const takes = (rule, other) => covers(ruleset, { action: { type: "drop" }, ...rule }, { action: { type: "accept" }, ...other });
        assert.equal(takes({}, { services: ["ssh"] }), true);
        assert.equal(takes({ ct: "replies" }, {}), false);
        assert.equal(takes({ from: ["10.0.0.0/8"] }, { from: ["10.1.0.0/16", "10.2.0.1"] }), true);
        assert.equal(takes({ from: ["10.1.0.0/16"] }, { from: ["10.0.0.0/8"] }), false);
        assert.equal(takes({ from: ["10.0.0.1"] }, { from: ["10.0.0.1/8"] }), false);
        assert.equal(takes({ from: ["@lan"] }, { from: ["192.168.1.7"], services: ["ssh"] }), true);
        assert.equal(takes({ from: ["@lan"] }, {}), false);
        assert.equal(takes({ services: ["@web"] }, { services: ["443/tcp"] }), true);
        assert.equal(takes({ services: ["8000-8010/tcp"] }, { services: ["8005-8006/tcp"] }), true);
        assert.equal(takes({ services: ["8000-8010/tcp"] }, { services: ["8005/udp"] }), false);
        assert.equal(takes({ iif: ["@guests"] }, { iif: ["vm1"] }), true);
        assert.equal(takes({ family: "ip" }, {}), false);
    });

    test("replies come back without the other direction, and turning away leaves them alone", () => {
        const before = { sets: [], chains: [{ name: "forward", policy: "drop", rules: [] }] };
        const { ruleset } = make(before, { from: link("br0"), to: link("eth0") });
        const back = { iif: "eth0", oif: "br0", from: "1.1.1.1", to: "10.0.0.5" };
        assert.equal(follow(ruleset, "forward", { ...back, open: true }).action, "accept");
        assert.equal(follow(ruleset, "forward", { ...back, open: false }).action, "drop");

        const denied = make(EMPTY, { from: link("eth0"), to: link("br0"), action: "drop" }).ruleset;
        assert.equal(follow(denied, "forward", { ...back, open: true }).action, "accept");
        assert.equal(follow(denied, "forward", { ...back, open: false }).action, "drop");
    });

    test("a rule for replies that logs is one as well", () => {
        const before = { sets: [], chains: [{ name: "input", policy: "drop", rules: [{ ct: "replies", action: { type: "accept" }, log: true }] }] };
        assert.equal(make(before, { services: "ssh" }).added.length, 1);
    });

    test("new chains come in the order that a packet meets them", () => {
        const before = { sets: [], chains: [{ name: "output", rules: [] }, { name: "own", rules: [] }] };
        assert.deepEqual(make(before, { to: any }).ruleset.chains.map(c => c.name), ["forward", "output", "own"]);
    });

    test("a rule that changes nothing says so", () => {
        assert.match(make(EMPTY, { services: "ssh" }).notes[0], /policy of chain input is accept/);
        assert.deepEqual(make(typicalHost(), { services: "http" }).notes, []);
        assert.deepEqual(make(EMPTY, { services: "ssh", action: "drop" }).notes, ["Open connections are not closed"]);
        // in front of the rule for replies, it stops those as well
        const before = { sets: [], chains: [{ name: "input", rules: [{ services: ["ssh"], action: { type: "accept" } }, { ct: "replies", action: { type: "accept" } }] }] };
        assert.deepEqual(make(before, { from: any, services: "", action: "drop" }).notes, []);
    });
});

describe("what is wrong with the fields", () => {
    const wrong = w => Object.keys(wishErrors({ ...EMPTY, sets: SETS }, wish(w)));
    test("each names its own", () => {
        assert.deepEqual(wrong({ from: link("") }), ["from"]);
        assert.deepEqual(wrong({ from: link("eth0;") }), ["from"]);
        assert.deepEqual(wrong({ from: address("10.0.0.300"), to: address("") }), ["from", "to"]);
        assert.deepEqual(wrong({ from: set("lost") }), ["from"]);
        assert.deepEqual(wrong({ from: set("web") }), ["from"]);
        assert.deepEqual(wrong({ from: host }), ["to"]);
        assert.deepEqual(wrong({ services: "ssh nothing" }), ["services"]);
        assert.deepEqual(wrong({ services: "@lan" }), ["services"]);
        assert.deepEqual(wrong({ comment: 'a "b"' }), ["comment"]);
        assert.deepEqual(wrong({ from: address("10.0.0.1"), to: address("fd00::1") }), ["to"]);
    });

    test("ports of a bridge", () => {
        const links = [{ name: "enp1s0", addresses: [], master: "br0" }, { name: "vt-a", addresses: [], master: "br0" }, { name: "vt-b", addresses: [], master: "guests" }, { name: "br0", addresses: [] }];
        assert.deepEqual(portNames(["enp1s0", "vt-*", "br0", "eth7"], links), [{ name: "enp1s0", masters: ["br0"] }, { name: "vt-*", masters: ["br0", "guests"] }]);
    });
});

describe("in words", () => {
    const say = rule => {
        const { action, what, where } = inWords(rule);
        return [action, what, ...where].join(" | ");
    };
    test("rules", () => {
        assert.equal(say({ action: { type: "accept" } }), "Accept | everything");
        assert.equal(say({ ct: "replies", action: { type: "accept" } }), "Accept | replies and open connections");
        assert.equal(say({ iif: ["eth0"], from: ["@lan", "10.0.0.1"], services: ["ssh", "@web"], action: { type: "drop" } }), "Drop | ssh, set web | from set lan, 10.0.0.1 | in through eth0");
        assert.equal(say({ services: ["80/tcp"], action: { type: "dnat", address: "10.0.0.5", port: 8080 } }), "Forward to 10.0.0.5, port 8080 | 80/tcp");
        assert.equal(say({ family: "ip", oif: ["eth0"], action: { type: "masquerade" } }), "Masquerade | everything | out through eth0 | IPv4 only");
        assert.equal(say({ action: { type: "jump", chain: "extra" } }), "Jump to chain extra | everything");
    });
});

describe("changes to what is there", () => {
    const ruleset = {
        sets: SETS,
        chains: [
            { name: "input", rules: [{ from: ["@lan"], action: { type: "accept" } }, { services: ["@web"], action: { type: "jump", chain: "own" } }, { action: { type: "drop" } }] },
            { name: "own", rules: [] },
        ],
    };
    test("another place", () => {
        const order = r => r.chains[0].rules.map(rule => rule.action.type);
        assert.deepEqual(order(moveRule(ruleset, "input", 0, 1)), ["jump", "accept", "drop"]);
        assert.deepEqual(order(moveRule(ruleset, "input", 2, 0)), ["drop", "accept", "jump"]);
        assert.deepEqual(order(moveRule(ruleset, "input", 0, -1)), ["accept", "jump", "drop"]);
        assert.deepEqual(order(ruleset), ["accept", "jump", "drop"]);
    });
    test("who uses a set or a chain", () => {
        assert.deepEqual(usersOfSet(ruleset, "lan"), ["input"]);
        assert.deepEqual(usersOfSet(ruleset, "guests"), []);
        assert.deepEqual(usersOfChain(ruleset, "own"), ["input"]);
    });
    test("another name for a set", () => {
        const next = renameSet(ruleset, "lan", "home");
        assert.equal(invalidRuleset(next), null);
        assert.deepEqual(next.chains[0].rules[0], { from: ["@home"], action: { type: "accept" } });
    });
});
