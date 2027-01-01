/* The Networking page: the files that it writes for systemd-networkd and
 * what it reads from them, what it checks before a change, where the
 * drop-ins for VLANs go, what it makes of the outcome of a change, and the
 * scripts that save and put back the addresses of an interface, run for real
 * with a stand-in for "ip".
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import {
    applyChanges, containersOnBridge, currentGateways, defaultLinkSettings, fileInTheWay, filePath, filesOutcome, findFile, formatNetdev,
    formatNetwork, formatPort, withVlans, formatRouteList, hasSettingsHere, holdsSecret, iniValues, isNetplan, isWritable,
    linkOutcome, linkUsers, listFiles, listLinks, lostSettings, madeHere, matchesOnly, matchUnclear, mayMatch, parseLinkSettings, parseRouteList,
    parseRoutes, persistenceOf, portFiles, readLinkForm, readLinkSettings, relativePath, reloadScript, removeLink, saveFile,
    saveLink, saveStateScript, SECRET_MODE_LINK, SECRET_MODE_SCRIPT, settingsErrors, settingsFromState, unusedFiles, validAddress, validLinkName,
    validLinkPattern, validPrefixedAddress, vlanParentChange, validRoute, routeLines, keepRouteExtras, routesDropin, readDropinRoutes, saveDropinRoutes, formatRoutesDropin, fileForOne, routesToAdd,
} from '../../src/machinedApi/network.ts';
import { prepareScript, restoreScript } from '../../src/shared/rollback.ts';

const stub = globalThis.cockpitStub;

const ETC = "/etc/systemd/network";
const RUN = "/run/systemd/network";
const LIB = "/usr/lib/systemd/network";
const MARK = "# Written by cockpit-machined";

const settings = more => ({ ...defaultLinkSettings(), ...more });

/* An interface as listLinks() gives it */
const link = (name, more = {}) => ({
    index: 2,
    name,
    type: "ether",
    kind: "",
    managed: !!more.networkFile,
    setupState: more.networkFile ? "configured" : "unmanaged",
    operationalState: "routable",
    mac: "",
    mtu: 1500,
    driver: "",
    model: "",
    addresses: [],
    dns: [],
    networkFile: "",
    master: 0,
    files: more.networkFile ? [more.networkFile] : [],
    leases: null,
    ...more,
});

/* A bridge that this page made, and settings with an address */
const BRIDGE = { kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network", files: [ETC + "/50-cockpit-br0.netdev"] };
const addressed = more => settings({ addresses: ["192.0.2.1/24"], ...more });

/*
 * The files
 */

describe("the file for an interface", () => {
    test("a bridge for guests with all that the dialog has", () => {
        const bridge = settings({
            addresses: ["172.31.251.1/24"],
            gateways: ["172.31.251.254"],
            dns: ["9.9.9.9", "2620:fe::fe"],
            mtu: "1400",
            dhcpServer: true,
            nat: true,
            ports: ["vt-*", "ve-*"],
            routes: [{ destination: "10.0.0.0/8", gateway: "172.31.251.2" }, { destination: "192.168.7.0/24", gateway: "" }],
        });
        assert.equal(formatNetwork("br0", bridge, "bridge"), `${MARK}
[Match]
Name=br0

[Link]
RequiredForOnline=no
MTUBytes=1400

[Network]
ConfigureWithoutCarrier=yes
Address=172.31.251.1/24
Gateway=172.31.251.254
DNS=9.9.9.9
DNS=2620:fe::fe
DHCPServer=yes
IPMasquerade=ipv4

[DHCPServer]
DNS=9.9.9.9

[Route]
Destination=10.0.0.0/8
Gateway=172.31.251.2

[Route]
Destination=192.168.7.0/24
`);
    });

    test("the DHCP server is left to hand out the DNS servers of the host when none are given", () => {
        const text = formatNetwork("br0", settings({ addresses: ["10.9.0.1/24"], dhcpServer: true }), "bridge");
        assert.ok(text.includes("DHCPServer=yes\n"));
        assert.ok(!text.includes("[DHCPServer]"));
        assert.ok(!text.includes("_server_address"));
        // a DHCP server for IPv4 has no use for an IPv6 one
        const six = formatNetwork("br0", settings({ addresses: ["10.9.0.1/24"], dhcpServer: true, dns: ["2620:fe::fe"] }), "bridge");
        assert.ok(!six.includes("[DHCPServer]"));
    });

    test("DHCP on an interface with a cable", () => {
        const dhcp = settings({
            method: "dhcp",
            addresses: ["10.0.0.5/24"],
            gateways: ["10.0.0.1"],
            dns: ["1.1.1.1"],
            dhcpServer: true,
            nat: true,
            routes: [{ destination: "10.1.0.0/16", gateway: "" }],
        });
        assert.equal(formatNetwork("enp1s0", dhcp, ""), `${MARK}
[Match]
Name=enp1s0

[Link]

[Network]
DHCP=ipv4
DNS=1.1.1.1

[Route]
Destination=10.1.0.0/16
`);
        // what a file said about the kinds of DHCP is kept
        assert.ok(formatNetwork("enp1s0", settings({ method: "dhcp", dhcp: "yes" }), "").includes("\nDHCP=yes\n"));
        assert.ok(formatNetwork("enp1s0", settings({ method: "dhcp", dhcp: "ipv6" }), "").includes("\nDHCP=ipv6\n"));
    });

    test("no addresses means none, also not those that IPv6 makes up", () => {
        const none = settings({
            method: "none",
            addresses: ["10.0.0.5/24"],
            dns: ["1.1.1.1"],
            routes: [{ destination: "10.1.0.0/16", gateway: "" }],
        });
        assert.equal(formatNetwork("v10", none, "vlan"), `${MARK}
[Match]
Name=v10

[Link]
RequiredForOnline=no

[Network]
ConfigureWithoutCarrier=yes
LinkLocalAddressing=no
IPv6AcceptRA=no
`);
    });

    test("only what does not tell whether the host is online is left out of waiting for the network", () => {
        const required = (kind, more) => !formatNetwork("x0", settings({ addresses: ["10.0.0.1/24"], ...more }), kind)
                .includes("RequiredForOnline=no");
        // a bridge that waits for guests
        assert.equal(required("bridge", {}), false);
        assert.equal(required("bridge", { ports: ["vt-*", "ve-*"] }), false);
        // the uplink of a host in its usual forms
        assert.equal(required("bridge", { ports: ["vt-*", "enp1s0"] }), true);
        assert.equal(required("bond", { ports: ["enp1s0", "enp2s0"] }), true);
        assert.equal(required("bond", {}), true);
        assert.equal(required("vlan", {}), true);
        assert.equal(required("", {}), true);
        assert.equal(required("", { method: "dhcp" }), true);
        // without addresses an interface never gets further than having a carrier
        for (const kind of ["bridge", "bond", "vlan", ""])
            assert.equal(required(kind, { method: "none", ports: ["enp1s0"] }), false);
    });

    test("the files that make an interface", () => {
        assert.equal(formatNetdev("v10", { kind: "vlan", id: 10, parent: link("enp1s0") }),
                     `${MARK}\n[NetDev]\nName=v10\nKind=vlan\n\n[VLAN]\nId=10\n`);
        assert.equal(formatNetdev("bd0", { kind: "bond", mode: "802.3ad" }),
                     `${MARK}\n[NetDev]\nName=bd0\nKind=bond\n\n[Bond]\nMode=802.3ad\nMIIMonitorSec=1s\n`);
        assert.equal(formatNetdev("br0", { kind: "bridge" }), `${MARK}\n[NetDev]\nName=br0\nKind=bridge\n`);
    });

    test("the file for the ports", () => {
        assert.equal(formatPort("Bridge", "br0", ["vt-*", "ve-*"]), `${MARK}
[Match]
Name=vt-* ve-*

[Link]
RequiredForOnline=no

[Network]
Bridge=br0
LinkLocalAddressing=no
`);
        assert.ok(formatPort("Bond", "bd0", ["enp1s0"]).includes("\nBond=bd0\n"));
    });
});

describe("a bridge that keeps VLANs apart", () => {
    test("it and its ports carry the VLANs, and what has no tag stays VLAN 1", () => {
        const all = addressed({ ports: ["enp1s0"], vlans: ["10", "20-29"] });
        const lines = "\n\n[BridgeVLAN]\nPVID=1\nEgressUntagged=1\nVLAN=10\nVLAN=20-29\n";
        const network = formatNetwork("br0", all, "bridge");
        const port = formatPort("Bridge", "br0", all.ports, all);
        assert.ok(network.endsWith(lines) && port.endsWith(lines));
        assert.deepEqual(parseLinkSettings(network, port), all);
        const none = addressed({ vlans: [] });
        assert.deepEqual(parseLinkSettings(formatNetwork("br0", none, "bridge"), ""), none);
        assert.doesNotMatch(formatNetwork("enp1s0", all, ""), /BridgeVLAN/);
    });

    test("only numbers and ranges, and no patterns that would let every VM into all of them", () => {
        const errors = more => settingsErrors(addressed(more));
        assert.deepEqual(errors({ vlans: ["1", "4094", "20-29"], ports: ["enp1s0"] }), {});
        for (const bad of ["0", "4095", "29-20", "10,20", "10\nPVID=5", "a", "", "010", "10-020"])
            assert.ok(errors({ vlans: [bad] }).vlans, bad);
        assert.ok(errors({ vlans: ["10"], ports: ["enp1s0", "vt-*"] }).ports);
        // their own files, which come later, would have no effect
        for (const port of ["vt-*", "vt-a*", "v*"])
            assert.ok(errors({ vlans: [], ports: [port] }).ports, port);
        assert.deepEqual(errors({ vlans: [], ports: ["ve-*"] }), {});
        assert.deepEqual(errors({ ports: ["vt-*"] }), {});
    });

    test("the file that made the bridge is changed, with what else it says", () => {
        const own = formatNetdev("br0", { kind: "bridge" });
        assert.equal(withVlans(own, true), own + "\n[Bridge]\nVLANFiltering=yes\n");
        assert.equal(withVlans(own + "\n[Bridge]\nSTP=yes\nVLANFiltering = yes\n", false), own + "\n[Bridge]\nVLANFiltering=no\nSTP=yes\n");
    });

    test("another VLAN for what has no tag stays", () => {
        const text = "[Match]\nName=br0\n\n[Network]\nDHCP=ipv4\n\n[BridgeVLAN]\nPVID=10\nEgressUntagged=10\nVLAN=20\n";
        const read = parseLinkSettings(text, "");
        assert.deepEqual(read.vlans, ["20"]);
        assert.ok(formatNetwork("br0", read, "bridge").endsWith("\n[BridgeVLAN]\nPVID=10\nEgressUntagged=10\nVLAN=20\n"));
    });

    test("a change to the VLANs is more than a route", () => {
        const found = { shared: false, fixed: [], routes: [] };
        const routes = [{ destination: "198.51.100.0/24", gateway: "192.0.2.9" }];
        assert.deepEqual(routesToAdd(addressed({ vlans: ["10"] }), addressed({ vlans: ["10"], routes }), found), routes);
        assert.equal(routesToAdd(addressed({ vlans: ["10"] }), addressed({ vlans: null, routes }), found), null);
    });

    test("a setting that was typed into the file is shown", async () => {
        fakeHost([]);
        stub.files[ETC + "/50-cockpit-br0.network"] = formatNetwork("br0", addressed(), "bridge");
        stub.files[ETC + "/50-cockpit-br0.netdev"] = withVlans(formatNetdev("br0", { kind: "bridge" }), true);
        assert.deepEqual((await readLinkSettings(link("br0", BRIDGE))).settings.vlans, []);
        // also when the settings are in the file of someone else
        delete stub.files[ETC + "/50-cockpit-br0.network"];
        stub.files[ETC + "/60-br0.network"] = "[Match]\nName=br0\n\n[Network]\nDHCP=yes\n";
        assert.deepEqual((await readLinkSettings(link("br0", { ...BRIDGE, networkFile: ETC + "/60-br0.network" }))).settings.vlans, []);
    });
});

describe("reading a file", () => {
    test("what was written is read back as it was", () => {
        const all = settings({
            addresses: ["172.31.251.1/24", "fd00::1/64"],
            gateways: ["172.31.251.254"],
            dns: ["9.9.9.9", "1.1.1.1"],
            mtu: "1400",
            dhcpServer: true,
            nat: true,
            ports: ["vt-*", "enp1s0"],
            routes: [{ destination: "10.0.0.0/8", gateway: "172.31.251.2" }, { destination: "192.168.7.0/24", gateway: "" }],
        });
        const text = formatNetwork("br0", all, "bridge");
        // the DNS servers for the clients are not servers of the interface
        assert.ok(text.includes("[DHCPServer]\nDNS=9.9.9.9 1.1.1.1\n"));
        assert.deepEqual(parseLinkSettings(text, formatPort("Bridge", "br0", all.ports)), all);

        for (const some of [settings({ method: "dhcp", dhcp: "yes", dns: ["1.1.1.1"] }), settings({ method: "none" })])
            assert.deepEqual(parseLinkSettings(formatNetwork("x0", some, ""), ""), some);
    });

    test("a file as people write it", () => {
        const text = `
# the uplink
[Match]
Name = enp1s0

[Network]
Address = 10.0.0.5/24
Address=10.0.0.6/24
Gateway = 10.0.0.1
DNS=1.1.1.1 8.8.8.8
DNS = 9.9.9.9
DHCPServer = true
IPMasquerade=both
IPv6AcceptRA=no

[Link]
MTUBytes = 9000

[Route]
Gateway=10.0.0.2
Destination=10.1.0.0/16

[Route]
Metric=5

[Route]
Destination = 10.2.0.0/16
`;
        assert.deepEqual(parseLinkSettings(text, ""), settings({
            addresses: ["10.0.0.5/24", "10.0.0.6/24"],
            gateways: ["10.0.0.1"],
            dns: ["1.1.1.1", "8.8.8.8", "9.9.9.9"],
            mtu: "9000",
            dhcpServer: true,
            nat: true,
            routes: [{ destination: "10.1.0.0/16", gateway: "10.0.0.2" }, { destination: "10.2.0.0/16", gateway: "" }],
        }));
        assert.deepEqual(iniValues(text, "Network", "Address"), ["10.0.0.5/24", "10.0.0.6/24"]);
        // nothing as the value forgets what came before, as for systemd
        assert.deepEqual(iniValues("[Network]\nDNS=1.1.1.1\nDNS=\nDNS=9.9.9.9\n", "Network", "DNS"), ["9.9.9.9"]);
        // a line can go on in the next one, with comments in between
        assert.deepEqual(parseLinkSettings("[Network]\nDNS=192.0.2.53 \\\n# the second \\\n  192.0.2.54\nGateway=192.0.2.1\n", ""),
                         settings({ method: "none", dns: ["192.0.2.53", "192.0.2.54"], gateways: ["192.0.2.1"] }));
        assert.deepEqual(parseRoutes("[Route]\nGateway=10.0.0.2\n\n[Network]\nDestination=10.0.0.0/8\n"), []);
    });

    test("the kinds of DHCP", () => {
        const dhcp = value => parseLinkSettings(`[Network]\nDHCP=${value}\nAddress=10.0.0.5/24\n`, "");
        for (const [value, kind] of [["yes", "yes"], ["true", "yes"], ["both", "yes"], ["ipv4", "ipv4"], ["ipv6", "ipv6"]]) {
            assert.equal(dhcp(value).method, "dhcp", value);
            assert.equal(dhcp(value).dhcp, kind, value);
        }
        for (const value of ["no", "false", "none", ""])
            assert.equal(dhcp(value).method, "manual", value);
        assert.equal(parseLinkSettings("[Network]\nDHCP=no\n", "").method, "none");
    });

    test("the settings of a file that there is no field for", () => {
        const text = `[Match]
Name=guestbr
Type=bridge

[Link]
RequiredForOnline=no

[Network]
Address=172.31.250.1/24
DNS=1.1.1.1 8.8.8.8
DHCPServer=true
IPMasquerade=ipv4
LinkLocalAddressing=no
IPv6AcceptRA=no

[DHCPServer]
PersistLeases=runtime
DNS=_server_address

[Route]
Destination=10.0.0.0/8
Metric=5
Protocol=static
`;
        const written = formatNetwork("guestbr", parseLinkSettings(text, ""), "bridge");
        assert.deepEqual(lostSettings(text, written, false),
                         ["Type=bridge", "LinkLocalAddressing=no", "IPv6AcceptRA=no", "PersistLeases=runtime", "DNS=_server_address"]);
        // a route keeps what it has, also what there is no field for
        assert.match(written, /\[Route\]\nDestination=10\.0\.0\.0\/8\nMetric=5\nProtocol=static\n/);
        // in a file of this page, not what earlier versions wrote into every file
        assert.deepEqual(lostSettings(text, written, true),
                         ["Type=bridge", "LinkLocalAddressing=no", "IPv6AcceptRA=no", "PersistLeases=runtime"]);

        // what this page writes has nothing that it does not read
        const own = formatNetwork("br0", settings({ addresses: ["10.0.0.1/24"], dns: ["9.9.9.9"], dhcpServer: true, nat: true }), "bridge");
        assert.deepEqual(lostSettings(own, own, true), []);
        const none = formatNetwork("v10", settings({ method: "none" }), "vlan");
        assert.deepEqual(lostSettings(none, formatNetwork("v10", parseLinkSettings(none, ""), "vlan"), true), []);

        // settings that are read, with a value that is not kept
        assert.deepEqual(lostSettings("[Network]\nIPMasquerade=both\nDHCP=ipv4\nAddress=10.0.0.1/24\n",
                                      formatNetwork("x0", parseLinkSettings("[Network]\nIPMasquerade=both\nDHCP=ipv4\nAddress=10.0.0.1/24\n", ""), ""),
                                      false),
                         ["IPMasquerade=both", "Address=10.0.0.1/24"]);
    });

    test("what an interface has now, for one that systemd-networkd takes over", () => {
        const address = (address, more) => ({ address, prefix: 24, scope: "global", source: "foreign", permanent: true, ...more });
        // set up by hand: the addresses are kept, and the default route
        assert.deepEqual(settingsFromState(link("eth0", { addresses: [address("10.0.0.5"), address("fe80::1", { scope: "link" })] }), ["10.0.0.1"]),
                         settings({ addresses: ["10.0.0.5/24"], gateways: ["10.0.0.1"] }));
        // an address that came with a lease is not written down as one to keep
        assert.deepEqual(settingsFromState(link("eth0", { addresses: [address("10.0.0.77", { permanent: false })] }), ["10.0.0.1"]),
                         settings({ method: "dhcp", dhcp: "ipv4" }));
        assert.deepEqual(settingsFromState(link("eth0", {
            addresses: [address("10.0.0.77", { permanent: false }), address("2001:db8::77", { permanent: false })]
        }), []), settings({ method: "dhcp", dhcp: "yes" }));
        assert.deepEqual(settingsFromState(link("eth0", { addresses: [address("2001:db8::77", { permanent: false })] }), []),
                         settings({ method: "dhcp", dhcp: "ipv6" }));
        assert.deepEqual(settingsFromState(link("eth0", {
            addresses: [address("10.0.0.5"), address("2001:db8::77", { permanent: false })]
        }), []), settings({ addresses: ["10.0.0.5/24"], dhcp: "ipv6" }));
        assert.deepEqual(settingsFromState(link("eth0"), ["10.0.0.1"]), settings({ method: "none" }));
        // a gateway stays with a fixed address of its family
        const gateways = ["10.0.0.1", "2001:db8::1"];
        const both = [address("10.0.0.5"), address("2001:db8::5", { prefix: 64 })];
        assert.deepEqual(settingsFromState(link("eth0", { addresses: both }), gateways),
                         settings({ addresses: ["10.0.0.5/24", "2001:db8::5/64"], gateways }));
        assert.deepEqual(settingsFromState(link("eth0", { addresses: [both[1]] }), gateways).gateways, ["2001:db8::1"]);
    });
});

/*
 * What is typed
 */

describe("what is typed into the dialog", () => {
    test("names of interfaces", () => {
        for (const name of ["br0", "a", "cmtest-br1", "vlan.10", "v_1", "a23456789012345", "0a"])
            assert.equal(validLinkName(name), true, name);
        for (const name of ["", "a234567890123456", "-x", ".x", "a b", "a/b", "a'b", "a*", "100", "0", "all", "default", "a\nb"])
            assert.equal(validLinkName(name), false, name);
        for (const pattern of ["vt-*", "enp1s0", "e*"])
            assert.equal(validLinkPattern(pattern), true, pattern);
        for (const pattern of ["*", "vt-**", "v*t", "", "a b", "vt-?"])
            assert.equal(validLinkPattern(pattern), false, pattern);
    });

    test("addresses", () => {
        for (const address of ["10.0.0.1", "0.0.0.0", "255.255.255.255", "::", "::1", "fe80::1", "1::", "2001:db8::8:800:200c:417a",
            "1:2:3:4:5:6:7:8", "1:2:3:4:5:6:7::", "::ffff:10.0.0.1", "64:ff9b::192.0.2.33", "1:2:3:4:5:6:1.2.3.4", "FE80::A"])
            assert.equal(validAddress(address), true, address);
        for (const address of ["", ":", ":::", "1::2::3", "1:2", "1:2:3:4:5:6:7", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7:8::", "12345::1",
            "g::1", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "1.2.3.4::", "1.2.3.4:1::", "::1.2.3", "fe80::1%eth0", "10.0.0.1/24",
            " 10.0.0.1", "1:2:3:4:5:6:7:1.2.3.4"])
            assert.equal(validAddress(address), false, address);

        for (const address of ["10.0.0.1/24", "10.0.0.0/8", "0.0.0.0/0", "10.0.0.1/32", "fe80::1/64", "::/0", "2001:db8::1/128"])
            assert.equal(validPrefixedAddress(address), true, address);
        for (const address of ["10.0.0.1", "10.0.0.1/", "10.0.0.1/33", "fe80::1/129", "10.0.0.1/24/1", ":::/64", "/24", "10.0.0.1/-1",
            "10.0.0.1/2 4"])
            assert.equal(validPrefixedAddress(address), false, address);
    });

    test("routes", () => {
        assert.deepEqual(parseRouteList("10.0.0.0/8 via 192.0.2.1, 10.9.0.0/16 ,, fd00::/8   via   fe80::1 "), [
            { destination: "10.0.0.0/8", gateway: "192.0.2.1" },
            { destination: "10.9.0.0/16", gateway: "" },
            { destination: "fd00::/8", gateway: "fe80::1" },
        ]);
        assert.deepEqual(parseRouteList(""), []);
        // not a route without a gateway
        assert.equal(parseRouteList("10.0.0.0/8 192.168.1.1"), null);
        assert.equal(parseRouteList("10.0.0.0/8 via"), null);
        assert.equal(parseRouteList("10.0.0.0/8 via 192.0.2.1 dev eth0"), null);
        assert.equal(parseRouteList("10.0.0.0/8 dev eth0"), null);
        const routes = [{ destination: "10.0.0.0/8", gateway: "192.0.2.1" }, { destination: "10.9.0.0/16", gateway: "" }];
        assert.deepEqual(parseRouteList(formatRouteList(routes)), routes);
    });

    test("routes with metric, table, scope and onlink", () => {
        const typed = "198.18.5.0/24 via 192.0.2.254 metric 1, 0.0.0.0/0 scope link metric 10, " +
            "203.0.113.0/24 via 192.0.2.1 table 112, 10.5.0.0/16 via 10.9.9.9 onlink";
        const routes = [
            { destination: "198.18.5.0/24", gateway: "192.0.2.254", metric: "1" },
            { destination: "0.0.0.0/0", gateway: "", scope: "link", metric: "10" },
            { destination: "203.0.113.0/24", gateway: "192.0.2.1", table: "112" },
            { destination: "10.5.0.0/16", gateway: "10.9.9.9", onlink: true },
        ];
        assert.deepEqual(parseRouteList(typed), routes);
        assert.deepEqual(parseRouteList(formatRouteList(routes)), routes);
        assert.ok(routes.every(validRoute));
        // twice the same, or a word without its value
        assert.equal(parseRouteList("10.0.0.0/8 metric 1 metric 2"), null);
        assert.equal(parseRouteList("10.0.0.0/8 metric"), null);

        for (const bad of ["10.0.0.0/8 via fe80::1", "10.0.0.0/8 metric x", "10.0.0.0/8 metric 4294967296", "10.0.0.0/8 scope nowhere",
            "10.0.0.0/8 onlink", "10.0.0.0/8 table 1;2"])
            assert.equal(parseRouteList(bad).every(validRoute), false, bad);
        const errors = readLinkForm(form({ addresses: "10.0.0.1/24", routes: "10.0.0.0/8 scope nowhere" }), null, "", []).errors;
        assert.ok(errors.routes);

        // the file and back, with what there is no field for kept
        const text = "[Route]\nDestination=10.1.0.0/16\nGateway=10.0.0.1\nMetric=100\nTable=112\nScope=global\n" +
            "GatewayOnLink=yes\nProtocol=static\nInitialCongestionWindow=30\n";
        const read = parseRoutes(text);
        assert.deepEqual(read, [{
            destination: "10.1.0.0/16",
            gateway: "10.0.0.1",
            metric: "100",
            table: "112",
            scope: "global",
            onlink: true,
            extra: ["Protocol=static", "InitialCongestionWindow=30"],
        }]);
        assert.equal("[Route]\n" + routeLines(read[0]).join("\n") + "\n", text);
        assert.deepEqual(parseRoutes("[Route]\nDestination=10.1.0.0/16\nGatewayOnLink=no\n"), [{ destination: "10.1.0.0/16", gateway: "" }]);

        // typed again, a route keeps what it had besides; a changed one does not
        const again = readLinkForm(form({ addresses: "10.0.0.1/24", routes: "10.1.0.0/16 via 10.0.0.1 metric 5 table 112, 10.2.0.0/16" }),
                                   null, "", [], read).settings.routes;
        assert.deepEqual(again[0].extra, ["Protocol=static", "InitialCongestionWindow=30"]);
        assert.equal(again[0].metric, "5");
        assert.equal(again[1].extra, undefined);
        assert.deepEqual(keepRouteExtras([{ destination: "10.1.0.0/16", gateway: "10.0.0.2" }], read), [{ destination: "10.1.0.0/16", gateway: "10.0.0.2" }]);
    });

    const form = more => ({
        name: "",
        vlanId: "",
        method: "manual",
        dhcp: "ipv4",
        addresses: "10.0.0.1/24",
        gateway: "",
        dns: "",
        mtu: "",
        dhcpServer: false,
        nat: false,
        ports: "",
        routes: "",
        ...more,
    });

    test("a form that is fine becomes settings", () => {
        const read = readLinkForm(form({
            name: "br0",
            addresses: "10.0.0.1/24, fd00::1/64",
            gateway: " 10.0.0.254 , fd00::fe ",
            dns: "9.9.9.9 1.1.1.1",
            mtu: " 1400",
            dhcpServer: true,
            ports: "vt-*, enp1s0",
            routes: "10.9.0.0/16 via 10.0.0.2",
        }), "bridge", "bridge", ["enp1s0"]);
        assert.deepEqual(read.errors, {});
        assert.deepEqual(read.settings, settings({
            addresses: ["10.0.0.1/24", "fd00::1/64"],
            gateways: ["10.0.0.254", "fd00::fe"],
            dns: ["9.9.9.9", "1.1.1.1"],
            mtu: "1400",
            dhcpServer: true,
            ports: ["vt-*", "enp1s0"],
            routes: [{ destination: "10.9.0.0/16", gateway: "10.0.0.2" }],
        }));
        // only a bridge or bond has ports
        assert.deepEqual(readLinkForm(form({ ports: "enp1s0" }), null, "", []).settings.ports, []);
    });

    test("what is wrong is told by field", () => {
        const wrong = (more, create = null, kind = "", taken = []) => Object.keys(readLinkForm(form(more), create, kind, taken).errors);
        assert.deepEqual(wrong({}), []);
        assert.deepEqual(wrong({ addresses: "" }), ["addresses"]);
        assert.deepEqual(wrong({ addresses: "10.0.0.1" }), ["addresses"]);
        assert.deepEqual(wrong({ gateway: "10.0.0" }), ["gateway"]);
        assert.deepEqual(wrong({ gateway: "10.0.0.254, 10.0.0.253" }), []);
        assert.deepEqual(wrong({ gateway: "10.0.0.254, fd00::1" }), []);
        assert.deepEqual(wrong({ dns: "dns.example.com" }), ["dns"]);
        assert.deepEqual(wrong({ mtu: "67" }), ["mtu"]);
        assert.deepEqual(wrong({ mtu: "65536" }), ["mtu"]);
        assert.deepEqual(wrong({ routes: "10.0.0.0/8 192.168.1.1" }), ["routes"]);
        assert.deepEqual(wrong({ routes: "10.0.0.0 via 192.168.1.1" }), ["routes"]);
        assert.deepEqual(wrong({ routes: "10.0.0.0/8 via 192.0.2" }), ["routes"]);
        assert.deepEqual(wrong({ ports: "en p*1" }, null, "bridge"), ["ports"]);
        assert.deepEqual(wrong({ name: "100" }, "bridge", "bridge"), ["name"]);
        assert.deepEqual(wrong({ name: "enp1s0" }, "bridge", "bridge", ["enp1s0"]), ["name"]);
        assert.deepEqual(wrong({ name: "v10", vlanId: "0" }, "vlan", "vlan"), ["vlanId"]);
        assert.deepEqual(wrong({ name: "v10", vlanId: "4095" }, "vlan", "vlan"), ["vlanId"]);
        assert.deepEqual(wrong({ name: "v10", vlanId: "10" }, "vlan", "vlan"), []);
        // the name and the VLAN ID are only asked for a new interface
        assert.deepEqual(wrong({ name: "", vlanId: "" }, null, "vlan"), []);
        // what is not written is not looked at
        assert.deepEqual(wrong({ method: "dhcp", addresses: "x", gateway: "x" }), []);
        assert.deepEqual(wrong({ method: "none", addresses: "x", gateway: "x", dns: "x", routes: "x y" }), []);
        assert.equal(readLinkForm(form({ gateway: "10.0.0" }), null, "", []).settings, null);
    });

    test("settings are looked at again where they are written", async () => {
        stub.reset();
        const bad = [
            settings({ addresses: ["10.0.0.1/24\nDHCPServer=yes"] }),
            settings({ addresses: ["10.0.0.1/24"], gateways: ["10.0.0.254\n[DHCPServer]"] }),
            settings({ addresses: ["10.0.0.1/24"], mtu: "1500\nMACAddress=00:00:00:00:00:01" }),
            settings({ method: "dhcp", dhcp: "yes\nAddress=10.0.0.1/24" }),
            settings({ method: "dhcp", routes: [{ destination: "10.0.0.0/8\n", gateway: "" }] }),
        ];
        for (const some of bad)
            await assert.rejects(saveLink("br0", some, "permanent", { kind: "bridge" }, "bridge"));
        assert.deepEqual(settingsErrors(settings({ addresses: ["10.0.0.1/24"], ports: ["a\nb"] })).ports !== undefined, true);
        await assert.rejects(saveLink("bd0", settings({ method: "none" }), "permanent", { kind: "bond", mode: "x\ny" }, "bond"));
        await assert.rejects(saveLink("v10", settings({ method: "none" }), "permanent", { kind: "vlan", id: 0, parent: link("e0") }, "vlan"));
        await assert.rejects(saveLink("a b", settings({ method: "none" }), "permanent", null, ""));
        await assert.rejects(applyChanges([{ path: "/etc/systemd/system/x.service", content: "" }]),
                             /cannot be changed here/);
        await assert.rejects(applyChanges([{ path: ETC + "/../system/x.service", content: "" }]), /cannot be changed here/);
        await assert.rejects(applyChanges([], { created: ["a'b"] }), /is not valid/);
        // none of this got as far as the host
        assert.deepEqual(stub.spawns, []);
        assert.deepEqual(stub.replaced, {});
    });
});

/*
 * Paths
 */

describe("the files of systemd-networkd", () => {
    test("which can be changed and how long they stay", () => {
        const dropin = ETC + "/10-wan.network.d/50-cockpit-vlan-v10.conf";
        assert.equal(isWritable(dropin), true);
        assert.equal(persistenceOf(dropin), "permanent");
        assert.equal(relativePath(dropin), "10-wan.network.d/50-cockpit-vlan-v10.conf");
        assert.equal(persistenceOf(RUN + "/40-cockpit-br0.network"), "transient");

        assert.equal(isWritable(LIB + "/80-wired.network"), false);
        assert.equal(relativePath(LIB + "/80-wired.network"), "80-wired.network");
        assert.equal(isWritable(ETC + "/../system/x.service"), false);
        assert.equal(isWritable("/etc/systemd/networkd.conf"), false);
        assert.equal(filePath("transient", "60-x.network"), RUN + "/60-x.network");

        assert.equal(isNetplan(RUN + "/10-netplan-enp1s0.network"), true);
        assert.equal(isNetplan(ETC + "/10-netplan-enp1s0.network"), false);
        assert.equal(isNetplan(RUN + "/10-netplan-enp1s0.network.d/x.conf"), false);
    });

    test("the files that this page made for an interface", () => {
        const files = [ETC + "/50-cockpit-br0.network", ETC + "/50-cockpit-br0.netdev", RUN + "/40-cockpit-bd0-port.network",
            ETC + "/10-wan.network", ETC + "/10-wan.network.d/50-cockpit-vlan-v10.conf"];
        assert.equal(hasSettingsHere(link("br0"), files), true);
        assert.equal(hasSettingsHere(link("bd0"), files), true);
        // a drop-in for a VLAN on it, or the file for the ports of its bridge, are not settings of it
        assert.equal(hasSettingsHere(link("enp1s0", { files: [ETC + "/10-wan.network", files[4]] }), files), false);
        assert.equal(hasSettingsHere(link("vt-x", { files: [RUN + "/40-cockpit-bd0-port.network"] }), files), false);

        assert.equal(madeHere(link("br0", { files: [ETC + "/50-cockpit-br0.netdev", ETC + "/50-cockpit-br0.network"] })), true);
        assert.equal(madeHere(link("br0", { files: [RUN + "/40-cockpit-br0.netdev"] })), true);
        assert.equal(madeHere(link("br0", { files: [ETC + "/50-cockpit-br0.network"] })), false);
        assert.equal(madeHere(link("dm0", { files: [RUN + "/45-cockpit-dm0.netdev"] })), false);
    });

    test("files that no interface uses", () => {
        const files = [ETC + "/10-wan.network", ETC + "/50-cockpit-br0-port.network", ETC + "/70-names.link"];
        assert.deepEqual(unusedFiles(files, [link("enp1s0", { networkFile: files[0] }), link("lo")]), files.slice(1));
        // the file for the ports of a bridge that is there belongs to the bridge, with or without ports
        const bridge = link("br0", { kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" });
        assert.deepEqual(portFiles(bridge, files), [files[1]]);
        assert.deepEqual(portFiles(link("enp1s0"), files), []);
        assert.deepEqual(unusedFiles(files, [link("enp1s0", { networkFile: files[0] }), bridge]), [files[2]]);
    });

    test("a file that comes before the settings made here", () => {
        const uplink = link("enp1s0", { networkFile: RUN + "/10-netplan-enp1s0.network" });
        assert.equal(fileInTheWay(uplink, "permanent"), uplink.networkFile);
        assert.equal(fileInTheWay(uplink, "transient"), uplink.networkFile);
        // between the names of the two kinds of files of this page
        const between = link("enp1s0", { networkFile: ETC + "/45-enp1s0.network" });
        assert.equal(fileInTheWay(between, "permanent"), between.networkFile);
        assert.equal(fileInTheWay(between, "transient"), "");
        // a port of a bridge of this page
        assert.equal(fileInTheWay(link("eth1", { networkFile: ETC + "/50-cockpit-br0-port.network" }), "permanent"),
                     ETC + "/50-cockpit-br0-port.network");
        assert.equal(fileInTheWay(link("eth1", { networkFile: ETC + "/50-cockpit-lan-port.network" }), "permanent"), "");

        assert.equal(fileInTheWay(link("enp1s0", { networkFile: LIB + "/80-wired.network" }), "permanent"), "");
        assert.equal(fileInTheWay(link("enp1s0", { networkFile: ETC + "/50-cockpit-enp1s0.network" }), "transient"), "");
        assert.equal(fileInTheWay(link("enp1s0", { networkFile: RUN + "/40-cockpit-enp1s0.network" }), "permanent"), "");
        assert.equal(fileInTheWay(link("enp1s0"), "permanent"), "");
    });

    test("keys are kept from other users", () => {
        assert.equal(holdsSecret("[NetDev]\nName=wg0\nKind=wireguard\n\n[WireGuard]\nPrivateKey=abc=\n"), true);
        assert.equal(holdsSecret("[WireGuardPeer]\n  PresharedKey = abc=\n"), true);
        assert.equal(holdsSecret("[MACsecReceiveAssociation]\nKey=0123\n"), true);
        assert.equal(holdsSecret("[WireGuard]\nPrivateKeyFile=/etc/wg.key\n[WireGuardPeer]\nPublicKey=abc=\n"), false);
        assert.equal(holdsSecret("# PrivateKey=abc=\n"), false);
        assert.equal(holdsSecret(formatNetwork("br0", settings({ addresses: ["10.0.0.1/24"] }), "bridge")), false);
    });

    test("the containers on a bridge", () => {
        const output = `/etc/systemd/nspawn/web.nspawn:Bridge=br0
/etc/systemd/nspawn/db.nspawn:  Bridge = br0
/etc/systemd/nspawn/other.nspawn:Bridge=br1
/etc/systemd/nspawn/moved.nspawn:Bridge=br0
/etc/systemd/nspawn/moved.nspawn:Bridge=br1
/etc/systemd/nspawn/a.b.nspawn:Bridge=br0
`;
        assert.deepEqual(containersOnBridge(output, "br0"), ["a.b", "db", "web"]);
        assert.deepEqual(containersOnBridge(output, "br1"), ["moved", "other"]);
        assert.deepEqual(containersOnBridge("", "br0"), []);
    });
});

/*
 * VLANs
 */

describe("which interfaces a .network file is for", () => {
    const eth = link("enp1s0", { mac: "52:54:00:12:34:56", driver: "virtio_net" });

    test("by name, type, kind, driver and address", () => {
        const may = text => mayMatch(text, eth);
        assert.equal(may("[Match]\nName=enp1s0\n"), true);
        assert.equal(may("[Match]\nName=enp*\n"), true);
        assert.equal(may("[Match]\nName=en?1s[0-9]\n"), true);
        assert.equal(may("[Match]\nName=enp2s0 enp1s0\n"), true);
        assert.equal(may("[Match]\nName=enp2s0\nName=enp1s0\n"), true);
        assert.equal(may("[Match]\nName=enp1s0\nName=\nName=enp2s0\n"), false);
        assert.equal(may("[Match]\nName=!enp1s0\n"), false);
        assert.equal(may("[Match]\nName=!vt-* ve-*\n"), true);
        assert.equal(may("[Match]\nName=en[!p]*\n"), false);
        assert.equal(may("[Match]\nName=e.p1s0\n"), false);
        assert.equal(may("[Match]\nName=enp*\nType=wlan\n"), false);
        assert.equal(may("[Match]\nType=ether\nDriver=virtio*\n"), true);
        assert.equal(may("[Match]\nKind=bridge\n"), false);
        assert.equal(may("[Match]\nMACAddress=52:54:00:12:34:56\n"), true);
        assert.equal(may("[Match]\nMACAddress=52:54:00:12:34:57\n"), false);
        // every interface, and what the page cannot tell
        assert.equal(may("[Network]\nDHCP=yes\n"), true);
        assert.equal(may("[Match]\nPath=pci-0000:01:00.0\n"), true);
        assert.equal(may("[Match]\nName=vt-*\nPath=pci-0000:01:00.0\n"), false);
    });

    test("files for which the page cannot tell", () => {
        assert.equal(matchUnclear(ETC + "/20-uplink.network", "[Match]\nName=enp1s0\n"), false);
        assert.equal(matchUnclear(ETC + "/20-uplink.network", "[Network]\nDHCP=yes\n"), false);
        assert.equal(matchUnclear(ETC + "/20-uplink.network", "[Match]\nName=en*\nPath=pci-*\n"), true);
        assert.equal(matchUnclear(ETC + "/20-uplink.network.d/x.conf", "[Network]\nMTUBytes=1400\n"), false);
        assert.equal(matchUnclear(ETC + "/20-uplink.network.d/x.conf", "[Match]\nName=en*\n"), true);
        assert.equal(matchUnclear(ETC + "/20-wg0.netdev", "[Match]\nHost=x\n"), false);
    });
});

describe("where a VLAN is asked for", () => {
    const wired = "[Match]\nName=en*\n\n[Network]\nDHCP=yes\n";
    const dropin = "# Written by cockpit-machined\n[Network]\nVLAN=cmtest-v12\n";

    test("a file is for one interface alone", () => {
        assert.equal(matchesOnly("[Match]\nName=enp0s3\n\n[Network]\nDHCP=yes\n", "enp0s3"), true);
        assert.equal(matchesOnly("# x\n[Match]\n Name = enp0s3 \n[Network]\n", "enp0s3"), true);
        assert.equal(matchesOnly(wired, "enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nName=enp0s3 enp0s2\n", "enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nName=enp0s2\n", "enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nName=!enp0s3\n", "!enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nName=enp0s3\nType=ether\n", "enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nMACAddress=52:54:00:12:34:56\n", "enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nName=enp0s3\n\n[Network]\n\n[Match]\nName=enp0s2\n", "enp0s3"), false);
        assert.equal(matchesOnly("[Network]\nDHCP=yes\n", "enp0s3"), false);
        assert.equal(matchesOnly("[Match]\nName=en*\n", "en*"), false);
    });

    test("not on a file that other interfaces use as well", () => {
        // the test host: 80-wired.network is for en*, and the VLAN ended up on the other card
        const parent = link("enp0s3", { networkFile: LIB + "/80-wired.network" });
        assert.throws(() => vlanParentChange("cmtest-v12", parent, "transient", wired),
                      /80-wired\.network configures enp0s3 and other interfaces.*Edit the settings of enp0s3 here first/);
    });

    test("on a file of this page for the interface", () => {
        const own = formatNetwork("enp0s3", settings({ method: "dhcp" }), "");
        const parent = link("enp0s3", { networkFile: RUN + "/40-cockpit-enp0s3.network" });
        assert.deepEqual(vlanParentChange("cmtest-v12", parent, "transient", own),
                         { path: RUN + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-cmtest-v12.conf", content: dropin });
        const kept = link("enp0s3", { networkFile: ETC + "/50-cockpit-enp0s3.network" });
        assert.equal(vlanParentChange("cmtest-v12", kept, "permanent", own).path,
                     ETC + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-cmtest-v12.conf");
        assert.equal(vlanParentChange("cmtest-v12", kept, "transient", own).path,
                     RUN + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-cmtest-v12.conf");
        // its name is not enough: what it matches counts, also after an edit of it as it is or by a drop-in
        assert.throws(() => vlanParentChange("cmtest-v12", kept, "permanent", wired), /and other interfaces, which/);
        assert.throws(() => vlanParentChange("cmtest-v12", kept, "permanent", own + "\n[Match]\nName=enp0s2\n"), /and other interfaces, which/);
        assert.throws(() => vlanParentChange("cmtest-v12", kept, "permanent", own, [kept, link("enp0s2", { networkFile: kept.networkFile })]),
                      /and other interfaces, which/);
        // other interfaces with other files do not matter
        assert.equal(vlanParentChange("cmtest-v12", kept, "permanent", own, [kept, link("enp0s2", { networkFile: LIB + "/80-wired.network" })]).path,
                     ETC + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-cmtest-v12.conf");
        // the file of this page for another interface is not one for this interface
        const port = link("enp0s3", { networkFile: ETC + "/50-cockpit-br0-port.network" });
        assert.throws(() => vlanParentChange("cmtest-v12", port, "permanent", "[Match]\nName=enp0s3 vt-*\n"), /and other interfaces, which/);
    });

    test("on a file of someone else that is for the interface alone", () => {
        const parent = link("enp0s3", { networkFile: ETC + "/10-lan.network" });
        assert.deepEqual(vlanParentChange("cmtest-v12", parent, "permanent", "[Match]\nName=enp0s3\n\n[Network]\nDHCP=yes\n"),
                         { path: ETC + "/10-lan.network.d/50-cockpit-vlan-cmtest-v12.conf", content: dropin });
        // also below /usr/lib, and for netplan's
        const stock = link("enp0s3", { networkFile: LIB + "/70-enp0s3.network" });
        assert.equal(vlanParentChange("v1", stock, "transient", "[Match]\nName=enp0s3\n").path,
                     RUN + "/70-enp0s3.network.d/50-cockpit-vlan-v1.conf");
        const netplan = link("enp0s3", { networkFile: RUN + "/10-netplan-enp0s3.network" });
        assert.equal(vlanParentChange("v1", netplan, "permanent", "[Match]\nName=enp0s3\n").path,
                     ETC + "/10-netplan-enp0s3.network.d/50-cockpit-vlan-v1.conf");
    });

    test("not for good on settings that are gone with the next boot", () => {
        const parent = link("enp0s3", { networkFile: RUN + "/40-cockpit-enp0s3.network" });
        assert.throws(() => vlanParentChange("cmtest-v12", parent, "permanent", "[Match]\nName=enp0s3\n"), /only kept until the next reboot/);
    });

    test("not on an interface that systemd-networkd does not set up", () => {
        assert.throws(() => vlanParentChange("cmtest-v12", link("enp0s3"), "transient", ""), /systemd-networkd does not manage enp0s3/);
    });
});

/*
 * What systemd-networkd made of a change
 */

describe("the outcome of a change", () => {
    const network = ETC + "/50-cockpit-br0.network";
    const port = ETC + "/50-cockpit-br0-port.network";
    const expected = more => ({ name: "br0", created: false, network, port, ports: [], ...more });
    const bridge = more => link("br0", { kind: "bridge", networkFile: network, ...more });

    test("the interface uses the file that was written, and is set up", () => {
        assert.deepEqual(linkOutcome([bridge()], expected()), { problem: null, wait: false });
        // still busy: look again, but it is no failure when it stays that way, as with DHCP and no server
        assert.deepEqual(linkOutcome([bridge({ setupState: "configuring" })], expected()), { problem: null, wait: true });
    });

    test("an interface that was not made", () => {
        const outcome = linkOutcome([link("enp1s0")], expected({ created: true }));
        assert.match(outcome.problem, /systemd-networkd did not create br0/);
        assert.equal(outcome.wait, true);
        // one that was there before and is gone is not the business of the change
        assert.deepEqual(linkOutcome([link("enp1s0")], expected()), { problem: null, wait: false });
    });

    test("another file comes first", () => {
        const outcome = linkOutcome([bridge({ networkFile: ETC + "/10-br0.network" })], expected());
        assert.equal(outcome.problem, `${ETC}/10-br0.network overrides the settings made here. Edit that file instead.`);
        assert.equal(outcome.wait, true);
        // also a file of this page that is for something else
        assert.match(linkOutcome([link("eth1", { networkFile: port })],
                                 expected({ name: "eth1", network: ETC + "/50-cockpit-eth1.network" })).problem,
                     /50-cockpit-br0-port\.network overrides the settings made here/);
        assert.match(linkOutcome([bridge({ networkFile: RUN + "/10-netplan-br0.network" })], expected()).problem,
                     /netplan configures br0 with .*10-netplan-br0\.network.*\/etc\/netplan/);
        assert.match(linkOutcome([bridge({ networkFile: "" })], expected()).problem, /does not use .*50-cockpit-br0\.network for br0/);
    });

    test("the interface failed with the file", () => {
        assert.deepEqual(linkOutcome([bridge({ setupState: "failed" })], expected()),
                         { problem: "br0 failed with these settings. See the journal of systemd-networkd for details.", wait: false });
    });

    test("ports with a full name use the file for the ports", () => {
        const links = [bridge(), link("enp1s0", { networkFile: port }), link("enp2s0", { networkFile: ETC + "/10-wan.network" }),
            link("vt-a", { networkFile: LIB + "/80-vm-vt.network" })];
        assert.deepEqual(linkOutcome(links, expected({ ports: ["enp1s0"] })), { problem: null, wait: false });
        const outcome = linkOutcome(links, expected({ ports: ["enp1s0", "enp2s0"] }));
        assert.match(outcome.problem, /enp2s0 did not join br0, because .*10-wan\.network overrides/);
        // a port that is not there cannot be looked at
        assert.deepEqual(linkOutcome(links, expected({ ports: ["enp9s0"] })), { problem: null, wait: false });
        // a failure counts before something that may still change
        const failed = linkOutcome([bridge({ networkFile: "" }), link("enp1s0", { networkFile: port, setupState: "failed" })],
                                   expected({ ports: ["enp1s0"] }));
        assert.match(failed.problem, /enp1s0 failed/);
        assert.equal(failed.wait, false);
    });

    test("a file that was written as it is", () => {
        const file = ETC + "/60-x.network";
        assert.deepEqual(filesOutcome([link("a", { networkFile: file }), link("b", { setupState: "failed" })], [file]),
                         { problem: null, wait: false });
        assert.match(filesOutcome([link("a", { networkFile: file, setupState: "failed" })], [file]).problem, /a failed with these settings/);
        assert.deepEqual(filesOutcome([link("a", { networkFile: file, setupState: "configuring" })], [file]), { problem: null, wait: true });
        assert.deepEqual(filesOutcome([], [file]), { problem: null, wait: false });
        // an interface that a .netdev file made and nothing configures stays as it is
        assert.deepEqual(filesOutcome([link("dm0", { files: [RUN + "/45-dm0.netdev"] })], [RUN + "/45-dm0.netdev"]),
                         { problem: null, wait: false });
    });
});

/*
 * The host, as far as the page asks it
 */

/* What the stub answers for a host with these interfaces and the files of
 * stub.files.  `host.reload` is called for "networkctl reload" and can
 * change the interfaces to what systemd-networkd would make of the files.
 */
function fakeHost(links) {
    const host = { links, reload: () => {}, removed: [] };
    const raw = l => ({
        Index: l.index,
        Name: l.name,
        Type: l.type,
        ...(l.kind ? { Kind: l.kind } : {}),
        AdministrativeState: l.setupState,
        OperationalState: l.operationalState,
        ...(l.master ? { MasterInterfaceIndex: l.master } : {}),
        ...(l.networkFile ? { NetworkFile: l.networkFile } : {}),
        ...(l.netdevFile ? { NetDevFile: l.netdevFile } : {}),
        NetworkFileDropins: l.dropins ?? [],
    });
    const glob = pattern => new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$");
    stub.onSpawn(argv => {
        if (argv[0] == "networkctl" && argv[1] == "status")
            return JSON.stringify({ Interfaces: host.links.map(raw) });
        if (argv[0] == "networkctl" && argv[1] == "reload")
            host.reload();
        if (argv[0] == "sh" && argv[2].startsWith("find ")) {
            const dirs = argv.slice(4, argv.indexOf("-type"));
            const name = glob(argv.at(-1));
            return Object.keys(stub.files)
                    .filter(f => dirs.some(d => f.startsWith(d + "/")) && name.test(f.split("/").pop()))
                    .join("\n");
        }
        if (argv[0] == "sh" && argv[2].startsWith("rm -f ")) {
            host.removed.push(argv[4]);
            delete stub.files[argv[4]];
        }
        if (argv[0] == "sh" && argv[2].startsWith("name=$1")) {
            return argv.slice(5).map(dir => `${dir}/${argv[4]}`)
                    .filter(f => f in stub.files)
                    .join("\n");
        }
        return undefined;
    });
    return host;
}

/* Let a promise come to its end while the clock is moved on, a second at a time */
async function settle(promise) {
    let result = null;
    promise.then(value => { result = { value } }, error => { result = { error } });
    let elapsed = 0;
    for (;;) {
        for (let i = 0; i < 20; i++)
            await new Promise(resolve => setImmediate(resolve));
        if (result || elapsed > 120000)
            return { ...result, elapsed };
        mock.timers.tick(1000);
        elapsed += 1000;
    }
}

/* What the page asked of the undo, in short */
const undoSteps = () => stub.spawns.filter(({ argv }) => argv[0] == "sh" && (argv[1] == "-ec" || ["confirm", "undo", "check"].includes(argv.at(-1))))
        .map(({ argv }) => argv[1] == "-ec" ? "prepare" : argv.at(-1));
const prepared = () => stub.spawns.find(({ argv }) => argv[1] == "-ec").argv;

describe("changes on the host", () => {
    beforeEach(() => {
        stub.reset();
        mock.timers.enable({ apis: ["setTimeout", "Date"] });
    });

    afterEach(() => mock.timers.reset());

    test("what networkctl tells about the interfaces", async () => {
        stub.onSpawn(argv => argv[0] == "networkctl"
            ? JSON.stringify({
                Interfaces: [{
                    Index: 2,
                    Name: "enp0s2",
                    Type: "ether",
                    AdministrativeState: "configured",
                    OperationalState: "routable",
                    HardwareAddress: [82, 84, 0, 18, 52, 86],
                    MTU: 1500,
                    NetworkFile: LIB + "/80-wired.network",
                    NetworkFileDropins: [ETC + "/80-wired.network.d/x.conf"],
                    LinkFile: LIB + "/99-default.link",
                    DNS: [{ AddressString: "10.0.2.3", ConfigSource: "DHCPv4" }],
                    Addresses: [
                        { AddressString: "10.0.2.15", PrefixLength: 24, ConfigSource: "DHCPv4", ScopeString: "global", FlagsString: null },
                        { AddressString: "fe80::1", PrefixLength: 64, ConfigSource: "foreign", ScopeString: "link", FlagsString: "permanent" },
                    ],
                }, { Index: 5, Name: "vt-a", Kind: "tun", MasterInterfaceIndex: 4 }],
            })
            : undefined);
        const [uplink, port] = await listLinks();
        assert.equal(uplink.networkFile, LIB + "/80-wired.network");
        assert.equal(uplink.managed, true);
        assert.equal(uplink.mac, "52:54:00:12:34:56");
        assert.deepEqual(uplink.files, [LIB + "/80-wired.network", ETC + "/80-wired.network.d/x.conf", LIB + "/99-default.link"]);
        assert.deepEqual(uplink.addresses.map(a => a.permanent), [false, true]);
        assert.equal(uplink.master, 0);
        assert.equal(port.master, 4);
        assert.equal(port.networkFile, "");
        assert.equal(port.managed, false);
    });

    test("a directory that is not there does not hide the files of the other", async () => {
        fakeHost([]);
        stub.files[ETC + "/10-wan.network"] = "x";
        stub.files[ETC + "/10-wan.network.d/mtu.conf"] = "x";
        stub.files[ETC + "/.10-wan.network.swp"] = "x";
        stub.files[RUN + "/60-x.netdev"] = "x";
        assert.deepEqual(await listFiles(), [ETC + "/10-wan.network", ETC + "/10-wan.network.d/mtu.conf", RUN + "/60-x.netdev"]);
        // find ends with a failure for a missing directory, and has printed what the others have
        const find = stub.spawns[0];
        assert.deepEqual(find.argv.slice(0, 6), ["sh", "-c", 'find "$@" 2> /dev/null; true', "sh", ETC, RUN]);
        assert.equal(find.options.superuser, "try");
    });

    test("a new bridge: its files, and the look at the outcome", async () => {
        const host = fakeHost([link("enp1s0", { networkFile: LIB + "/80-wired.network" })]);
        host.reload = () => host.links.push(link("br0", { index: 7, kind: "bridge", networkFile: RUN + "/40-cockpit-br0.network" }));
        const bridge = settings({ addresses: ["172.31.251.1/24"], dhcpServer: true, ports: ["vt-*"] });
        const { error, elapsed } = await settle(saveLink("br0", bridge, "transient", { kind: "bridge" }, "bridge"));
        assert.equal(error, undefined);
        assert.deepEqual(stub.replaced, {
            [RUN + "/40-cockpit-br0.network"]: formatNetwork("br0", bridge, "bridge"),
            [RUN + "/40-cockpit-br0-port.network"]: formatPort("Bridge", "br0", ["vt-*"]),
            [RUN + "/40-cockpit-br0.netdev"]: formatNetdev("br0", { kind: "bridge" }),
        });
        // a second for the look, two until the confirmation
        assert.equal(elapsed, 3000);
        assert.deepEqual(undoSteps(), ["prepare", "confirm"]);
        // the undo knows the files, and takes the new interface away again
        assert.deepEqual(prepared().slice(5), Object.keys(stub.replaced));
        assert.ok(prepared()[4].includes("networkctl delete 'br0' 2>/dev/null || true\nnetworkctl reload\n"));
        assert.ok(!prepared()[2].includes("ip addr save"));
    });

    test("a file that is there keeps its owner and mode, a new one with a key gets them", async () => {
        const host = fakeHost([]);
        stub.files[ETC + "/60-wg0.netdev"] = "[NetDev]\nName=wg0\nKind=wireguard\n\n[WireGuard]\nPrivateKey=old=\n";
        const text = "[NetDev]\nName=wg0\nKind=wireguard\n\n[WireGuard]\nPrivateKey=new=\n";
        assert.equal((await settle(saveFile(ETC + "/60-wg0.netdev", text))).error, undefined);
        assert.equal((await settle(saveFile(ETC + "/61-wg1.netdev", text))).error, undefined);
        assert.equal((await settle(saveFile(ETC + "/62-dm0.netdev", "[NetDev]\nName=dm0\nKind=dummy\n"))).error, undefined);
        assert.equal(host.removed.length, 0);

        const writes = stub.calls.filter(c => c.file && c.op != "read");
        // modify() of Cockpit replaces a file with the tag of what it read, which keeps owner, mode and label
        assert.deepEqual(writes.map(c => [c.op, c.file, c.options.superuser]), [
            ["modify", ETC + "/60-wg0.netdev", "require"],
            ["modify", ETC + "/61-wg1.netdev", "require"],
            ["modify", ETC + "/62-dm0.netdev", "require"],
        ]);
        const installs = stub.spawns.filter(({ argv }) => argv[0] == "sh" && argv[2].includes("install "));
        assert.deepEqual(installs.map(({ argv }) => argv.slice(2)), [
            [SECRET_MODE_SCRIPT, "sh", ETC + "/60-wg0.netdev"],
            [SECRET_MODE_SCRIPT, "sh", ETC + "/61-wg1.netdev"],
        ]);
        // the empty file is made before the key is written into it
        const order = stub.calls.map(c => c.argv?.[2]?.includes("install ") ? "install" : c.op == "modify" ? "modify" : null).filter(Boolean);
        assert.deepEqual(order, ["install", "modify", "install", "modify", "modify"]);
    });

    test("a VLAN on the test host: refused on the file for en*, and nothing is written", async () => {
        const parent = link("enp0s3", { networkFile: LIB + "/80-wired.network" });
        fakeHost([link("enp0s2", { networkFile: LIB + "/80-wired.network" }), parent]);
        stub.files[LIB + "/80-wired.network"] = "[Match]\nName=en*\n\n[Network]\nDHCP=yes\n";
        const { error } = await settle(saveLink("cmtest-v12", settings({ method: "none" }), "transient",
                                                { kind: "vlan", id: 12, parent }, "vlan"));
        assert.match(error.message, /80-wired\.network configures enp0s3 and other interfaces/);
        assert.deepEqual(stub.replaced, {});
        assert.deepEqual(undoSteps(), []);
    });

    test("routes in a drop-in for a file of the image that comes first", async () => {
        const uplink = link("enp1s0", { networkFile: LIB + "/10-wan.network" });
        const host = fakeHost([uplink]);
        stub.files[LIB + "/10-wan.network"] = "[Match]\nName=enp1s0\n\n[Network]\nDHCP=yes\n\n[Route]\nDestination=10.8.0.0/16\nGateway=198.51.100.1\n";
        assert.equal(fileInTheWay(uplink, "permanent"), LIB + "/10-wan.network");
        const dropin = ETC + "/10-wan.network.d/50-cockpit-routes.conf";
        assert.equal(routesDropin("permanent", uplink.networkFile), dropin);
        assert.equal(routesDropin("transient", uplink.networkFile), RUN + "/10-wan.network.d/40-cockpit-routes.conf");

        let found = await readDropinRoutes(uplink, [uplink]);
        assert.deepEqual(found, { routes: [], persistence: "permanent", fixed: [{ destination: "10.8.0.0/16", gateway: "198.51.100.1" }], permanent: false, shared: false });

        host.reload = () => { host.links = [{ ...uplink, dropins: [dropin] }] };
        const routes = [{ destination: "198.18.5.0/24", gateway: "192.0.2.254", metric: "1" }];
        const { error } = await settle(saveDropinRoutes(uplink, routes, "permanent"));
        assert.equal(error, undefined);
        assert.equal(stub.replaced[dropin], `${MARK}\n\n[Route]\nDestination=198.18.5.0/24\nGateway=192.0.2.254\nMetric=1\n`);
        assert.deepEqual(parseRoutes(formatRoutesDropin(routes)), routes);

        // kept for good: a change until the next boot is refused, before anything is written
        stub.files[dropin] = stub.replaced[dropin];
        found = await readDropinRoutes({ ...uplink, files: [uplink.networkFile, dropin] }, [uplink]);
        assert.deepEqual(found.routes, routes);
        assert.equal(found.permanent, true);
        assert.deepEqual(found.fixed, [{ destination: "10.8.0.0/16", gateway: "198.51.100.1" }]);
        stub.replaced = {};
        const refused = await settle(saveDropinRoutes(uplink, [], "transient"));
        assert.match(refused.error.message, /permanently/);
        assert.deepEqual(stub.replaced, {});
        assert.match((await settle(saveDropinRoutes(uplink, [{ destination: "10.0.0.0/8", gateway: "", scope: "nowhere" }], "permanent"))).error.message,
                     /^Enter routes such as/);
    });

    test("a drop-in that systemd-networkd does not take is undone", async () => {
        const uplink = link("enp1s0", { networkFile: LIB + "/10-wan.network" });
        fakeHost([uplink]);
        stub.files[uplink.networkFile] = "[Match]\nName=enp1s0\n";
        const { error } = await settle(saveDropinRoutes(uplink, [{ destination: "10.9.0.0/16", gateway: "" }], "transient"));
        assert.match(error.message, /does not use .*40-cockpit-routes\.conf for enp1s0/);
    });

    test("no routes in a drop-in for a file that other interfaces use, or may use", async () => {
        const wired = link("enp1s0", { networkFile: LIB + "/10-wired.network" });
        const other = link("enp2s0", { networkFile: LIB + "/10-wired.network" });
        const route = [{ destination: "10.9.0.0/16", gateway: "" }];
        for (const [match, links] of [["Name=en*", [wired]], ["Name=enp1s0 enp2s0", [wired]], ["MACAddress=52:54:00:12:34:56 52:54:00:12:34:57", [wired]],
            ["Name=enp1s0", [wired, other]]]) {
            fakeHost(links);
            stub.files[wired.networkFile] = `[Match]\n${match}\n`;
            assert.equal((await readDropinRoutes(wired, links)).shared, true, match);
            const { error } = await settle(saveDropinRoutes(wired, route, "permanent"));
            assert.match(error.message, /and other interfaces, which/, match);
            assert.deepEqual(stub.replaced, {});
        }
        // more to match by than the name is still for the one
        assert.equal(fileForOne("[Match]\nName=enp1s0\nKind=bridge\n", wired, [wired]), true);
        // one card by its address, unless something on top of it, such as a VLAN, uses the file as well
        const card = { ...wired, mac: "52:54:00:12:34:56" };
        assert.equal(fileForOne("[Match]\nMACAddress=52:54:00:12:34:56\n", card, [card]), true);
        assert.equal(fileForOne("[Match]\nPermanentMACAddress=52:54:00:12:34:56\n", card, [card]), true);
        assert.equal(fileForOne("[Match]\nMACAddress=52:54:00:12:34:57\n", card, [card]), false);
        assert.equal(fileForOne("[Match]\nMACAddress=52:54:00:12:34:56\n", card, [card, other]), false);
        assert.equal(fileForOne("[Match]\nType=ether\n", card, [card]), false);
    });

    test("only routes changed: a drop-in; anything else: a file of its own", () => {
        const fixed = [{ destination: "10.8.0.0/16", gateway: "10.0.0.1" }];
        const mine = [{ destination: "10.9.0.0/16", gateway: "10.0.0.1", metric: "5" }];
        const found = { routes: mine, fixed, persistence: "permanent", permanent: true, shared: false };
        const before = settings({ addresses: ["10.0.0.5/24"], routes: [...fixed, ...mine] });
        const more = { destination: "10.10.0.0/16", gateway: "" };
        assert.deepEqual(routesToAdd(before, { ...before, routes: [...fixed, ...mine, more] }, found), [...mine, more]);
        assert.deepEqual(routesToAdd(before, { ...before, routes: fixed }, found), []);
        // nothing changed, a route of the file changed or gone, or another setting
        assert.equal(routesToAdd(before, before, found), null);
        assert.equal(routesToAdd(before, { ...before, routes: mine }, found), null);
        assert.equal(routesToAdd(before, { ...before, mtu: "1400", routes: fixed }, found), null);
        assert.equal(routesToAdd(before, { ...before, routes: fixed }, { ...found, shared: true }), null);
    });

    test("a file of its own takes the routes of the drop-in with it", async () => {
        const br = link("guests0", { kind: "bridge", networkFile: LIB + "/50-guests0.network" });
        const host = fakeHost([br]);
        const dropin = ETC + "/50-guests0.network.d/50-cockpit-routes.conf";
        stub.files[br.networkFile] = "[Match]\nName=guests0\n";
        stub.files[dropin] = "[Route]\nDestination=10.9.0.0/16\n";
        host.reload = () => { host.links = [link("guests0", { kind: "bridge", networkFile: ETC + "/50-cockpit-guests0.network" })] };
        const { error } = await settle(saveLink("guests0", settings({ addresses: ["10.0.0.1/24"], routes: parseRoutes(stub.files[dropin]) }),
                                                "permanent", null, "bridge"));
        assert.equal(error, undefined);
        assert.ok(host.removed.includes(dropin));
        assert.match(stub.replaced[ETC + "/50-cockpit-guests0.network"], /Destination=10\.9\.0\.0\/16/);
    });

    test("a VLAN on an interface with settings of this page", async () => {
        const parent = link("enp0s3", { networkFile: RUN + "/40-cockpit-enp0s3.network" });
        const host = fakeHost([parent]);
        stub.files[parent.networkFile] = formatNetwork("enp0s3", settings({ method: "dhcp" }), "");
        host.reload = () => host.links.push(link("cmtest-v12", { index: 9, kind: "vlan", networkFile: RUN + "/40-cockpit-cmtest-v12.network" }));
        const { error } = await settle(saveLink("cmtest-v12", settings({ method: "none" }), "transient",
                                                { kind: "vlan", id: 12, parent }, "vlan"));
        assert.equal(error, undefined);
        assert.equal(stub.replaced[RUN + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-cmtest-v12.conf"],
                     `${MARK}\n[Network]\nVLAN=cmtest-v12\n`);
        assert.ok(stub.replaced[RUN + "/40-cockpit-cmtest-v12.netdev"].includes("[VLAN]\nId=12\n"));
        assert.deepEqual(Object.keys(stub.replaced).length, 3);
    });

    test("the VLANs follow when an interface gets a file of this page", async () => {
        // by the file that systemd-networkd used so far, not by what the kernel has
        const before = ETC + "/60-enp0s3.network";
        const host = fakeHost([link("enp0s3", { networkFile: before })]);
        stub.files[before] = "[Match]\nName=enp0s3\n\n[Network]\nDHCP=yes\n";
        stub.files[before + ".d/50-cockpit-vlan-v12.conf"] = "VLAN=v12";
        stub.files[RUN + "/60-enp0s3.network.d/50-cockpit-vlan-v13.conf"] = "VLAN=v13";
        stub.files[before + ".d/10-mtu.conf"] = "MTU";
        stub.files[ETC + "/80-other.network.d/50-cockpit-vlan-v99.conf"] = "VLAN=v99";

        // until the next boot: the old file is in charge again after it, and keeps what it has
        host.reload = () => { host.links[0].networkFile = RUN + "/40-cockpit-enp0s3.network" };
        assert.equal((await settle(saveLink("enp0s3", settings({ method: "dhcp" }), "transient", null, ""))).error, undefined);
        assert.equal(stub.replaced[RUN + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-v12.conf"], "VLAN=v12");
        assert.equal(stub.replaced[RUN + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-v13.conf"], "VLAN=v13");
        assert.deepEqual(Object.keys(stub.replaced).length, 3);
        assert.deepEqual(host.removed, [RUN + "/40-cockpit-enp0s3-port.network"]);

        // for good, from the file until the next boot: they move, each staying as long as it did
        // on the file that was in charge before, and the copies go
        stub.replaced = {};
        host.removed = [];
        host.reload = () => { host.links[0].networkFile = ETC + "/50-cockpit-enp0s3.network" };
        assert.equal((await settle(saveLink("enp0s3", settings({ method: "dhcp" }), "permanent", null, ""))).error, undefined);
        assert.equal(stub.replaced[ETC + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-v12.conf"], "VLAN=v12");
        assert.equal(stub.replaced[RUN + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-v13.conf"], "VLAN=v13");
        assert.deepEqual(Object.keys(stub.replaced).length, 3);
        assert.ok(host.removed.includes(RUN + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-v12.conf"));
        assert.ok(host.removed.includes(RUN + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-v13.conf"));
        assert.ok(host.removed.includes(before + ".d/50-cockpit-vlan-v12.conf"));
        assert.ok(host.removed.includes(RUN + "/40-cockpit-enp0s3.network"));
        // what is only until the next boot stays on the file of someone else, and is gone with it
        assert.equal(stub.files[RUN + "/60-enp0s3.network.d/50-cockpit-vlan-v13.conf"], "VLAN=v13");
        assert.equal(stub.files[before + ".d/10-mtu.conf"], "MTU");
        assert.equal(stub.files[ETC + "/80-other.network.d/50-cockpit-vlan-v99.conf"], "VLAN=v99");
    });

    test("the VLANs move for good from the file of someone else", async () => {
        const before = ETC + "/60-enp0s3.network";
        const host = fakeHost([link("enp0s3", { networkFile: before })]);
        stub.files[before + ".d/50-cockpit-vlan-v12.conf"] = "VLAN=v12";
        stub.files[RUN + "/60-enp0s3.network.d/50-cockpit-vlan-v13.conf"] = "VLAN=v13";
        host.reload = () => { host.links[0].networkFile = ETC + "/50-cockpit-enp0s3.network" };
        assert.equal((await settle(saveLink("enp0s3", settings({ method: "dhcp" }), "permanent", null, ""))).error, undefined);
        assert.equal(stub.replaced[ETC + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-v12.conf"], "VLAN=v12");
        assert.equal(stub.replaced[RUN + "/50-cockpit-enp0s3.network.d/50-cockpit-vlan-v13.conf"], "VLAN=v13");
        assert.ok(host.removed.includes(before + ".d/50-cockpit-vlan-v12.conf"));
        assert.ok(host.removed.includes(RUN + "/60-enp0s3.network.d/50-cockpit-vlan-v13.conf"));
    });

    test("an interface that was made until the next boot is kept for good, with all that it needs", async () => {
        const host = fakeHost([
            link("br1", { kind: "bridge", networkFile: RUN + "/40-cockpit-br1.network" }),
            link("v10", { index: 3, kind: "vlan", networkFile: RUN + "/40-cockpit-v10.network" }),
        ]);
        stub.files[RUN + "/40-cockpit-br1.network"] = "old";
        stub.files[RUN + "/40-cockpit-br1.netdev"] = "the netdev";
        stub.files[RUN + "/40-cockpit-br1-port.network"] = formatPort("Bridge", "br1", ["vt-*"]);
        stub.files[RUN + "/40-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"] = "VLAN=v10";
        host.reload = () => { host.links[0].networkFile = ETC + "/50-cockpit-br1.network" };
        const bridge = settings({ addresses: ["172.31.251.1/24"], ports: ["vt-*"] });
        assert.equal((await settle(saveLink("br1", bridge, "permanent", null, "bridge"))).error, undefined);
        assert.deepEqual(stub.replaced, {
            [ETC + "/50-cockpit-br1.network"]: formatNetwork("br1", bridge, "bridge"),
            [ETC + "/50-cockpit-br1-port.network"]: formatPort("Bridge", "br1", ["vt-*"]),
            // the VLAN on it is still one until the next boot
            [RUN + "/50-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"]: "VLAN=v10",
            [ETC + "/50-cockpit-br1.netdev"]: "the netdev",
        });
        assert.deepEqual(host.removed.sort(), [
            RUN + "/40-cockpit-br1-port.network",
            RUN + "/40-cockpit-br1.netdev",
            RUN + "/40-cockpit-br1.network",
            RUN + "/40-cockpit-br1.network.d/50-cockpit-vlan-v10.conf",
        ]);

        // and then the VLAN: what asks for it on the bridge is kept for good as well
        stub.replaced = {};
        host.removed = [];
        stub.files[RUN + "/40-cockpit-v10.netdev"] = "the vlan";
        host.reload = () => { host.links[1].networkFile = ETC + "/50-cockpit-v10.network" };
        assert.equal((await settle(saveLink("v10", settings({ method: "none" }), "permanent", null, "vlan"))).error, undefined);
        assert.equal(stub.replaced[ETC + "/50-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"], "VLAN=v10");
        assert.equal(stub.replaced[ETC + "/50-cockpit-v10.netdev"], "the vlan");
        assert.ok(host.removed.includes(RUN + "/50-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"));
    });

    test("a VLAN is not kept for good on settings that are gone with the next boot", async () => {
        fakeHost([link("v10", { kind: "vlan", networkFile: RUN + "/40-cockpit-v10.network" })]);
        stub.files[RUN + "/40-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"] = "VLAN=v10";
        const { error } = await settle(saveLink("v10", settings({ method: "none" }), "permanent", null, "vlan"));
        assert.match(error.message, /only kept until the next reboot/);
        assert.deepEqual(stub.replaced, {});
        assert.deepEqual(undoSteps(), []);
    });

    test("a VLAN that is there for good stays so while the interface below has other settings until the next boot", async () => {
        const host = fakeHost([link("v10", { kind: "vlan", networkFile: ETC + "/50-cockpit-v10.network" })]);
        // asked for on the file that is there for good, and a copy of that on the one until the next boot
        stub.files[ETC + "/50-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"] = "VLAN=v10";
        stub.files[RUN + "/40-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"] = "VLAN=v10";
        const { error } = await settle(saveLink("v10", settings({ addresses: ["10.0.0.1/24"] }), "permanent", null, "vlan"));
        assert.equal(error, undefined);
        assert.deepEqual(Object.keys(stub.replaced), [ETC + "/50-cockpit-v10.network"]);
        assert.ok(!host.removed.some(f => f.endsWith(".conf")));
    });

    test("ports that were added for good are not dropped until the next boot", async () => {
        fakeHost([link("br0", { kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" })]);
        stub.files[ETC + "/50-cockpit-br0-port.network"] = formatPort("Bridge", "br0", ["vt-*", "enp1s0"]);
        const { error } = await settle(saveLink("br0", settings({ addresses: ["10.0.0.1/24"], ports: ["vt-*"] }), "transient", null, "bridge"));
        assert.match(error.message, /Ports that were added permanently/);
        assert.deepEqual(stub.replaced, {});
        assert.deepEqual(undoSteps(), []);
    });

    test("the name of an interface that is there cannot be used again", async () => {
        fakeHost([link("enp0s3")]);
        const { error } = await settle(saveLink("enp0s3", settings({ addresses: ["10.0.0.1/24"] }), "permanent", { kind: "bridge" }, "bridge"));
        assert.equal(error.message, "The interface enp0s3 already exists.");
        assert.deepEqual(undoSteps(), []);
    });

    test("an interface that systemd-networkd refuses to make is undone", async () => {
        fakeHost([link("enp1s0", { networkFile: LIB + "/80-wired.network" })]);
        const { error, elapsed } = await settle(saveLink("br0", settings({ addresses: ["10.0.0.1/24"] }), "transient", { kind: "bridge" }, "bridge"));
        assert.match(error.message, /systemd-networkd did not create br0/);
        // it was given five seconds to show up
        assert.equal(elapsed, 7000);
        assert.deepEqual(undoSteps(), ["prepare", "undo"]);
    });

    test("a new bridge keeps VLANs apart when that is asked for", async () => {
        const host = fakeHost([]);
        host.reload = () => host.links.push(link("br0", BRIDGE));
        const own = formatNetdev("br0", { kind: "bridge" });
        for (const [vlans, netdev] of [[[], withVlans(own, true)], [null, own]]) {
            host.links = [];
            assert.equal((await settle(saveLink("br0", addressed({ vlans }), "permanent", { kind: "bridge" }, "bridge"))).error, undefined);
            assert.equal(stub.files[ETC + "/50-cockpit-br0.netdev"], netdev);
        }
    });

    test("VLANs are kept apart on a bridge that is there, and the undo turns it off again", async () => {
        fakeHost([link("br0", BRIDGE)]);
        const own = formatNetdev("br0", { kind: "bridge" });
        stub.files[ETC + "/50-cockpit-br0.netdev"] = own;
        assert.equal((await settle(saveLink("br0", addressed({ vlans: ["10"] }), "permanent", null, "bridge"))).error, undefined);
        assert.equal(stub.replaced[ETC + "/50-cockpit-br0.netdev"], withVlans(own, true));
        assert.ok(prepared()[4].includes("ip link set dev 'br0' type bridge vlan_filtering 0 || true\nnetworkctl reload"));
    });

    test("VLANs are kept apart until the next boot, and then for good", async () => {
        fakeHost([link("br0", { ...BRIDGE, networkFile: RUN + "/40-cockpit-br0.network" })]);
        const own = formatNetdev("br0", { kind: "bridge" });
        stub.files[ETC + "/50-cockpit-br0.netdev"] = own;
        assert.equal((await settle(saveLink("br0", addressed({ vlans: [] }), "transient", null, "bridge"))).error, undefined);
        assert.equal(stub.replaced[RUN + "/40-cockpit-br0.netdev"], withVlans(own, true));
        assert.equal(ETC + "/50-cockpit-br0.netdev" in stub.replaced, false);
        fakeHost([link("br0", BRIDGE)]);
        assert.equal((await settle(saveLink("br0", addressed({ vlans: [] }), "permanent", null, "bridge"))).error, undefined);
        assert.equal(stub.files[ETC + "/50-cockpit-br0.netdev"], withVlans(own, true));
    });

    test("a port that another file configures: undone, and the file is named", async () => {
        const host = fakeHost([link("enp1s0", { networkFile: ETC + "/10-wan.network" })]);
        host.reload = () => host.links.push(link("br0", { index: 7, kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" }));
        const bridge = settings({ addresses: ["10.0.0.1/24"], ports: ["enp1s0", "vt-*"] });
        const { error } = await settle(saveLink("br0", bridge, "permanent", { kind: "bridge" }, "bridge"));
        assert.match(error.message, /enp1s0 did not join br0, because \/etc\/systemd\/network\/10-wan\.network overrides/);
        assert.deepEqual(undoSteps(), ["prepare", "undo"]);
    });

    test("settings that make the interface fail are undone at once", async () => {
        const host = fakeHost([link("enp1s0", { networkFile: ETC + "/50-cockpit-enp1s0.network" })]);
        host.reload = () => { host.links[0].setupState = "failed" };
        const { error, elapsed } = await settle(saveLink("enp1s0", settings({ addresses: ["10.0.0.5/24"], gateways: ["192.168.1.1"] }),
                                                         "permanent", null, ""));
        assert.equal(error.message, "enp1s0 failed with these settings. See the journal of systemd-networkd for details.");
        assert.equal(elapsed, 3000);
        assert.deepEqual(undoSteps(), ["prepare", "undo"]);
    });

    test("an interface that systemd-networkd takes over has its addresses saved for the undo", async () => {
        const host = fakeHost([link("eth0"), link("eth1", { index: 3 }), link("eth2", { index: 4, networkFile: LIB + "/80-wired.network" })]);
        host.reload = () => { host.links[0].networkFile = ETC + "/50-cockpit-eth0.network"; host.links[0].setupState = "configured" };
        assert.equal((await settle(saveLink("eth0", settings({ addresses: ["10.0.0.5/24"] }), "permanent", null, ""))).error, undefined);
        const [, , prepare, , restore] = prepared();
        assert.ok(prepare.includes(saveStateScript(["eth0"])));
        assert.ok(restore.includes(reloadScript(["eth0"])));
        assert.ok(restore.includes("\nnetworkctl reload || status=1\nput_back 'eth0' \"$dir/link0\" flush || status=1\nsleep 3\n"));

        // the same for ports with a full name that were not configured so far, and only for those
        stub.spawns = [];
        host.reload = () => {
            host.links.push(link("br0", { index: 7, kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" }));
            host.links[1].networkFile = host.links[2].networkFile = ETC + "/50-cockpit-br0-port.network";
        };
        const bridge = settings({ addresses: ["10.0.0.1/24"], ports: ["eth1", "eth2", "eth9", "vt-*"] });
        assert.equal((await settle(saveLink("br0", bridge, "permanent", { kind: "bridge" }, "bridge"))).error, undefined);
        // eth2 had a file before, which is in charge again after an undo
        assert.ok(prepared()[2].includes(saveStateScript(["eth1"])));
        assert.ok(!prepared()[2].includes("eth2"));
        assert.ok(prepared()[4].includes("networkctl delete 'br0' 2>/dev/null || true\n" + reloadScript(["eth1"])));
    });

    test("an interface with VLANs of this page on it is not removed", async () => {
        const bridge = link("br1", { kind: "bridge", networkFile: ETC + "/50-cockpit-br1.network", files: [ETC + "/50-cockpit-br1.netdev"] });
        fakeHost([bridge]);
        stub.files[ETC + "/50-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"] = `${MARK}\n[Network]\nVLAN=v10\n`;
        stub.files[RUN + "/50-cockpit-br1.network.d/50-cockpit-vlan-v11.conf"] = `${MARK}\n[Network]\nVLAN=v11\n`;
        stub.files[ETC + "/50-cockpit-v10.netdev"] = "x";
        stub.files[RUN + "/40-cockpit-v11.netdev"] = "x";
        const { error } = await settle(removeLink(bridge));
        assert.equal(error.message, "The VLANs v10, v11 use br1. Delete them first.");
        assert.deepEqual(undoSteps(), []);

        delete stub.files[RUN + "/40-cockpit-v11.netdev"];
        assert.equal((await settle(removeLink(bridge))).error.message, "The VLAN v10 uses br1. Delete it first.");

        // also when the file of someone else configures the interface that goes away
        const other = link("br2", { kind: "bridge", networkFile: ETC + "/10-br2.network", files: [ETC + "/50-cockpit-br2.netdev"] });
        stub.files[ETC + "/10-br2.network.d/50-cockpit-vlan-v10.conf"] = `${MARK}\n[Network]\nVLAN=v10\n`;
        assert.equal((await settle(removeLink(other))).error.message, "The VLAN v10 uses br2. Delete it first.");
        assert.deepEqual(undoSteps(), []);
    });

    test("removing an interface takes its files, their drop-ins and what asks for it as a VLAN", async () => {
        const vlan = link("v10", { kind: "vlan", networkFile: RUN + "/40-cockpit-v10.network", files: [RUN + "/40-cockpit-v10.netdev"] });
        const host = fakeHost([vlan]);
        // on the interface below it
        stub.files[ETC + "/10-lan.network.d/50-cockpit-vlan-v10.conf"] = `${MARK}\n[Network]\nVLAN=v10\n`;
        stub.files[RUN + "/40-cockpit-br1.network.d/50-cockpit-vlan-v10.conf"] = `${MARK}\n[Network]\nVLAN=v10\n`;
        // left behind on its own file by a VLAN that is gone
        stub.files[RUN + "/40-cockpit-v10.network.d/50-cockpit-vlan-gone.conf"] = `${MARK}\n[Network]\nVLAN=gone\n`;
        assert.equal((await settle(removeLink(vlan))).error, undefined);
        assert.deepEqual(host.removed, [
            RUN + "/40-cockpit-v10.network.d/50-cockpit-vlan-gone.conf",
            ETC + "/10-lan.network.d/50-cockpit-vlan-v10.conf",
            RUN + "/40-cockpit-br1.network.d/50-cockpit-vlan-v10.conf",
            RUN + "/40-cockpit-v10.network", RUN + "/40-cockpit-v10-port.network", RUN + "/40-cockpit-v10.netdev",
            ETC + "/50-cockpit-v10.network", ETC + "/50-cockpit-v10-port.network", ETC + "/50-cockpit-v10.netdev",
        ]);
        // a directory of drop-ins goes with its last file
        assert.ok(stub.spawns.find(({ argv }) => argv[4] == host.removed[0]).argv[2].includes("rmdir --ignore-fail-on-non-empty"));
        assert.deepEqual(stub.spawns.find(({ argv }) => argv[0] == "networkctl" && argv[1] == "delete").argv, ["networkctl", "delete", "--", "v10"]);

        // settings of an interface that this page did not make: the interface stays
        stub.spawns = [];
        const uplink = link("enp1s0", { networkFile: ETC + "/50-cockpit-enp1s0.network" });
        assert.equal((await settle(removeLink(uplink))).error, undefined);
        assert.equal(stub.spawns.some(({ argv }) => argv[0] == "networkctl" && argv[1] == "delete"), false);
    });

    test("the settings for the dialog: of this page, of the file of someone else, or what the interface has", async () => {
        fakeHost([]);
        const own = formatNetwork("br0", settings({ addresses: ["10.0.0.1/24"], ports: ["vt-*"] }), "bridge");
        stub.files[ETC + "/50-cockpit-br0.network"] = own + "\n[Network]\nIPv6AcceptRA=no\n";
        stub.files[ETC + "/50-cockpit-br0-port.network"] = formatPort("Bridge", "br0", ["vt-*"]);
        const bridge = link("br0", { kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" });
        assert.deepEqual(await readLinkSettings(bridge), {
            settings: settings({ addresses: ["10.0.0.1/24"], ports: ["vt-*"] }),
            persistence: "permanent",
            file: ETC + "/50-cockpit-br0.network",
            ours: true,
            lost: ["IPv6AcceptRA=no"],
        });

        // until the next boot on top, with the ports that are there for good
        stub.files[RUN + "/40-cockpit-br0.network"] = formatNetwork("br0", settings({ method: "dhcp" }), "bridge");
        const transient = await readLinkSettings(bridge);
        assert.equal(transient.persistence, "transient");
        assert.equal(transient.settings.method, "dhcp");
        assert.deepEqual(transient.settings.ports, ["vt-*"]);
        assert.deepEqual(transient.lost, []);

        // the hand-written NAT bridge: read from its file, and what is lost is told
        stub.files[ETC + "/50-guestbr.network"] =
            "[Match]\nName=guestbr\n\n[Network]\nAddress=172.31.250.1/24\nDHCPServer=yes\nIPMasquerade=ipv4\nIPv6AcceptRA=no\n\n[DHCPServer]\nPersistLeases=runtime\n";
        const guests = await readLinkSettings(link("guestbr", { kind: "bridge", networkFile: ETC + "/50-guestbr.network" }));
        assert.deepEqual(guests, {
            settings: settings({ addresses: ["172.31.250.1/24"], dhcpServer: true, nat: true }),
            persistence: "permanent",
            file: ETC + "/50-guestbr.network",
            ours: false,
            lost: ["IPv6AcceptRA=no", "PersistLeases=runtime"],
        });

        // not configured by systemd-networkd so far, or by a file that cannot be read
        stub.onSpawn(argv => argv[0] == "ip" && argv.includes("-4") ? JSON.stringify([{ dst: "default", gateway: "10.0.0.1" }]) : undefined);
        const address = { address: "10.0.0.5", prefix: 24, scope: "global", source: "foreign", permanent: true };
        for (const more of [{}, { networkFile: ETC + "/10-secret.network" }]) {
            assert.deepEqual(await readLinkSettings(link("eth0", { addresses: [address], ...more })), {
                settings: settings({ addresses: ["10.0.0.5/24"], gateways: ["10.0.0.1"] }),
                persistence: "permanent",
                file: "",
                ours: false,
                lost: [],
            });
        }
    });

    test("the gateways of both families are read and written", async () => {
        fakeHost([]);
        const gateways = ["192.0.2.1", "2001:db8::1"];
        const wanted = settings({ addresses: ["192.0.2.5/24", "2001:db8::5/64"], gateways });
        stub.files[ETC + "/10-lan.network"] = formatNetwork("eth0", wanted, "");
        const found = await readLinkSettings(link("eth0", { networkFile: ETC + "/10-lan.network" }));
        assert.deepEqual([found.settings, found.lost], [wanted, []]);

        // of the host, without what a router announced
        let protocol = "static";
        stub.onSpawn(argv => argv[0] != "ip"
            ? undefined
            : JSON.stringify(argv.includes("-6") ? [{ gateway: "fe80::9", protocol: "ra" }, { gateway: gateways[1], protocol }] : [{ gateway: gateways[0] }]));
        assert.deepEqual(await currentGateways("eth0"), gateways);
        protocol = "ra";
        assert.deepEqual(await currentGateways("eth0"), [gateways[0]]);
    });

    test("a name for a new file that is taken, in any of the directories", async () => {
        fakeHost([]);
        stub.files[LIB + "/80-wired.network"] = "x";
        stub.files[RUN + "/10-wan.network"] = "x";
        stub.files[ETC + "/10-wan.network"] = "x";
        assert.equal(await findFile("80-wired.network"), LIB + "/80-wired.network");
        // the one that systemd-networkd reads
        assert.equal(await findFile("10-wan.network"), ETC + "/10-wan.network");
        assert.equal(await findFile("60-new.network"), null);
        assert.deepEqual(stub.spawns[0].argv.slice(4), ["80-wired.network", ETC, RUN, "/usr/local/lib/systemd/network", LIB]);
    });

    test("a file that was typed and makes an interface fail is undone", async () => {
        const file = ETC + "/60-x.network";
        const host = fakeHost([link("dm0", { networkFile: file })]);
        host.reload = () => { host.links[0].setupState = "failed" };
        const { error } = await settle(saveFile(file, "[Match]\nName=dm0\n\n[Network]\nGateway=10.0.0.1\n"));
        assert.match(error.message, /dm0 failed with these settings/);
        assert.deepEqual(undoSteps(), ["prepare", "undo"]);

        // removing a file is not looked at afterwards
        stub.spawns = [];
        assert.equal((await settle(saveFile(file, null, ["dm0"]))).error, undefined);
        assert.deepEqual(host.removed, [file]);
        assert.deepEqual(undoSteps(), ["prepare", "confirm"]);
        assert.ok(stub.spawns.some(({ argv }) => argv.join(" ") == "networkctl delete -- dm0"));
    });

    test("what uses a bridge", async () => {
        fakeHost([]);
        stub.onSpawn(argv => argv[0] == "sh" && argv[2].startsWith("grep ")
            ? "/etc/systemd/nspawn/web.nspawn:Bridge=br0\n/etc/systemd/nspawn/db.nspawn:Bridge=br1\n"
            : undefined);
        const bridge = link("br0", { index: 7, kind: "bridge" });
        const links = [bridge, link("vt-a", { master: 7 }), link("enp1s0", { master: 7 }), link("vt-b", { master: 8 }), link("enp2s0")];
        assert.deepEqual(await linkUsers(bridge, links), { ports: ["vt-a", "enp1s0"], containers: ["web"] });
        // a bond has ports, and no containers
        stub.spawns = [];
        assert.deepEqual(await linkUsers(link("bd0", { index: 8, kind: "bond" }), links), { ports: ["vt-b"], containers: [] });
        assert.deepEqual(stub.spawns, []);
    });

    test("adding a private key to an existing public file limits access before modify", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-mode-"));
        try {
            const file = path.join(tmp, "60-wg0.netdev");
            const target = ETC + "/60-wg0.netdev";
            const base = "[NetDev]\nName=wg0\nKind=wireguard\n";
            fs.writeFileSync(file, base);
            fs.chmodSync(file, 0o644);
            fakeHost([]);
            stub.files[target] = base;
            stub.onSpawn(argv => {
                if (argv[0] == "sh" && argv[1] == "-c" && argv[4] == target && argv[2].includes("install ")) {
                    const result = spawnSync("sh", ["-c", argv[2], "sh", file], { encoding: "utf8" });
                    assert.equal(result.status, 0, result.stderr);
                    return "";
                }
            });
            const { error } = await settle(saveFile(target, base + "\n[WireGuard]\nPrivateKey=dummy=\n"));
            assert.equal(error, undefined);
            assert.equal(fs.statSync(file).mode & 0o007, 0, "other users can still read the file");
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });

    test("a file for a secret: stricter modes stay, and a mode that cannot be fixed stops the write", async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-mode-"));
        const run = file => spawnSync("sh", ["-c", SECRET_MODE_SCRIPT, "sh", file], { encoding: "utf8" });
        try {
            const file = path.join(tmp, "60-wg0.netdev");
            // what the owner and the group may do stays, the group just loses writing
            for (const [before, after] of [[0o600, 0o600], [0o640, 0o640], [0o400, 0o400], [0o664, 0o640], [0o606, 0o600]]) {
                fs.rmSync(file, { force: true });
                fs.writeFileSync(file, "x");
                fs.chmodSync(file, before);
                assert.equal(run(file).status, 0);
                assert.equal(fs.statSync(file).mode & 0o777, after, before.toString(8));
            }
            // a link: what it points to keeps its mode, and nothing is written
            const target = path.join(tmp, "target");
            fs.writeFileSync(target, "x");
            fs.chmodSync(target, 0o644);
            const linked = path.join(tmp, "61-wg1.netdev");
            fs.symlinkSync(target, linked);
            const refused = run(linked);
            assert.equal(refused.status, SECRET_MODE_LINK);
            assert.equal(refused.stderr, "");
            assert.equal(fs.statSync(target).mode & 0o777, 0o644);
            // a file of root gets the group of systemd-network, which this user cannot give
            const result = spawnSync("sh", ["-c", SECRET_MODE_SCRIPT.replace('= 0 ]', '= "$(id -u)" ]'), "sh", file], { encoding: "utf8" });
            if (process.getuid() != 0)
                assert.notEqual(result.status, 0);
            // a mode that does not change
            fs.rmSync(file);
            fs.writeFileSync(file, "x");
            fs.chmodSync(file, 0o644);
            const stuck = spawnSync("sh", ["-c", "chmod() { :; }\n" + SECRET_MODE_SCRIPT, "sh", file], { encoding: "utf8" });
            assert.notEqual(stuck.status, 0);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }

        // the secret is not written when that fails, and the change is undone
        const target = ETC + "/60-wg0.netdev";
        fakeHost([]);
        stub.files[target] = "[NetDev]\nName=wg0\nKind=wireguard\n";
        stub.onSpawn(argv => argv[0] == "sh" && argv[2] == SECRET_MODE_SCRIPT ? stub.fail({ exit_status: 1, message: "chgrp: Operation not permitted" }) : undefined);
        const { error } = await settle(saveFile(target, stub.files[target] + "\n[WireGuard]\nPrivateKey=dummy=\n"));
        assert.match(error.message, /The secret was not saved, because access to .*60-wg0\.netdev could not be limited to root and systemd-network: chgrp: Operation not permitted/);
        assert.equal(stub.calls.some(c => c.op == "modify"), false);
        assert.deepEqual(undoSteps(), ["prepare", "undo"]);

        // a link is said in words of the page
        stub.reset();
        fakeHost([]);
        stub.files[target] = "[NetDev]\nName=wg0\nKind=wireguard\n";
        stub.onSpawn(argv => argv[0] == "sh" && argv[2] == SECRET_MODE_SCRIPT ? stub.fail({ exit_status: SECRET_MODE_LINK, message: "" }) : undefined);
        const linked = await settle(saveFile(target, stub.files[target] + "\n[WireGuard]\nPrivateKey=dummy=\n"));
        assert.match(linked.error.message, /The secret was not saved.*: .*\/60-wg0\.netdev is a symbolic link$/);
        assert.equal(stub.calls.some(c => c.op == "modify"), false);
    });

    test("editing a .network file directly must also back up a newly managed interface", async () => {
        const file = ETC + "/20-uplink.network";
        const host = fakeHost([link("enp1s0", { networkFile: "" })]);
        host.reload = () => {
            host.links[0].networkFile = file;
            host.links[0].files = [file];
        };
        const { error } = await settle(saveFile(file, "[Match]\nName=enp1s0\n\n[Network]\nDHCP=yes\n"));
        assert.equal(error, undefined);
        assert.match(prepared()[2], /ip addr save dev 'enp1s0'/);
    });

    test("undo should cover an existing unmanaged interface matched by a port wildcard", async () => {
        const host = fakeHost([link("enp1s0", { networkFile: "" })]);
        host.reload = () => {
            host.links[0].networkFile = ETC + "/50-cockpit-br0-port.network";
            host.links.push(link("br0", { kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" }));
        };
        const bridge = settings({ addresses: ["10.0.0.1/24"], ports: ["enp*"] });
        const { error } = await settle(saveLink("br0", bridge, "permanent", { kind: "bridge" }, "bridge"));
        assert.equal(error, undefined);
        assert.match(prepared()[2], /ip addr save dev 'enp1s0'/);
    });

    test("removing just settings should leave the admin's separate drop-in alone", async () => {
        const eth = link("enp0s3", { networkFile: ETC + "/50-cockpit-enp0s3.network" });
        fakeHost([eth]);
        const path = eth.networkFile + ".d/10-admin.conf";
        stub.files[path] = "[Link]\nMTUBytes=1492\n";
        assert.equal((await settle(removeLink(eth))).error, undefined);
        assert.ok(stub.files[path]);
    });

    test("a permanent VLAN should follow its parent across a temporary edit and a later permanent save, including after reboot", async () => {
        const before = ETC + "/60-enp0s3.network";
        const host = fakeHost([link("enp0s3", { networkFile: before })]);
        stub.files[before] = "[Match]\nName=enp0s3\n\n[Network]\nDHCP=yes\n";
        const v = ".d/50-cockpit-vlan-v12.conf";
        const request = MARK + "\n[Network]\nVLAN=v12\n";
        stub.files[before + v] = request;
        stub.files[ETC + "/50-cockpit-v12.netdev"] = "[NetDev]\nName=v12\nKind=vlan\n[VLAN]\nId=12\n";
        host.reload = () => { host.links[0].networkFile = RUN + "/40-cockpit-enp0s3.network" };
        assert.equal((await settle(saveLink("enp0s3", settings({ method: "dhcp" }), "transient", null, ""))).error, undefined);
        host.reload = () => { host.links[0].networkFile = ETC + "/50-cockpit-enp0s3.network" };
        assert.equal((await settle(saveLink("enp0s3", settings({ method: "dhcp" }), "permanent", null, ""))).error, undefined);
        // A reboot clears /run. The permanent file that now wins must request v12.
        for (const f of Object.keys(stub.files)) {
            if (f.startsWith(RUN))
                delete stub.files[f];
        }
        assert.equal(stub.files[host.links[0].networkFile + v], request);
    });

    test("a shared match in a file edited here cannot be a single VLAN parent", async () => {
        const file = ETC + "/50-cockpit-enp0s3.network";
        const parent = link("enp0s3", { networkFile: file });
        const host = fakeHost([link("enp0s2", { networkFile: file }), parent]);
        stub.files[file] = "[Match]\nName=en*\n\n[Network]\nDHCP=yes\n";
        host.reload = () => host.links.push(link("v12", { index: 9, kind: "vlan", networkFile: RUN + "/40-cockpit-v12.network" }));
        const { error } = await settle(saveLink("v12", settings({ method: "none" }), "transient",
                                                { kind: "vlan", id: 12, parent }, "vlan"));
        assert.match(error?.message ?? "", /and other interfaces, which/);
        assert.deepEqual(stub.replaced, {});
    });

    test("a drop-in that changes the match of the file below a VLAN: nothing is written", async () => {
        const file = ETC + "/50-cockpit-enp0s3.network";
        const dropin = ETC + "/50-cockpit-enp0s3.network.d/10-match.conf";
        const parent = link("enp0s3", { networkFile: file, files: [file, dropin], dropins: [dropin] });
        fakeHost([parent]);
        stub.files[file] = formatNetwork("enp0s3", settings({ method: "dhcp" }), "");
        stub.files[dropin] = "[Match]\nName=enp0s2\n";
        const { error } = await settle(saveLink("v12", settings({ method: "none" }), "transient",
                                                { kind: "vlan", id: 12, parent }, "vlan"));
        assert.match(error?.message ?? "", /and other interfaces, which/);
        assert.deepEqual(stub.replaced, {});
        assert.deepEqual(undoSteps(), []);
    });

    test("removing settings takes the drop-ins of this page in both directories, and only those", async () => {
        const eth = link("enp0s3", { networkFile: ETC + "/50-cockpit-enp0s3.network" });
        const host = fakeHost([eth]);
        const own = `${MARK}\n[Network]\nVLAN=gone\n`;
        for (const dir of [ETC, RUN]) {
            for (const file of ["40-cockpit-enp0s3.network", "50-cockpit-enp0s3.network"]) {
                stub.files[`${dir}/${file}.d/10-admin.conf`] = "[Link]\nMTUBytes=1492\n";
                // a name like those of this page, without its mark
                stub.files[`${dir}/${file}.d/50-cockpit-vlan-v7.conf`] = "[Network]\nVLAN=v7\n";
                stub.files[`${dir}/${file}.d/50-cockpit-vlan-gone.conf`] = own;
            }
        }
        // a request for this interface as a VLAN that the admin wrote
        stub.files[ETC + "/10-lan.network.d/50-cockpit-vlan-enp0s3.conf"] = "[Network]\nVLAN=enp0s3\n";
        assert.equal((await settle(removeLink(eth))).error, undefined);
        const dropins = host.removed.filter(f => f.endsWith(".conf"));
        assert.deepEqual(dropins.sort(), [ETC, RUN].flatMap(dir => ["40-cockpit-enp0s3.network", "50-cockpit-enp0s3.network"]
                .map(file => `${dir}/${file}.d/50-cockpit-vlan-gone.conf`)).sort());
        assert.ok(stub.files[RUN + "/50-cockpit-enp0s3.network.d/10-admin.conf"]);
        assert.ok(stub.files[ETC + "/40-cockpit-enp0s3.network.d/50-cockpit-vlan-v7.conf"]);
        assert.ok(stub.files[ETC + "/10-lan.network.d/50-cockpit-vlan-enp0s3.conf"]);
        // the files of this page by their names go as before
        assert.ok(host.removed.includes(ETC + "/50-cockpit-enp0s3.network"));
    });

    test("a direct edit backs up only the interfaces that it may take over", async () => {
        const file = ETC + "/20-uplink.network";
        fakeHost([link("enp1s0"), link("enp2s0", { index: 3 }), link("wlan0", { index: 4, type: "wlan" }),
            link("enp3s0", { index: 5, networkFile: LIB + "/80-wired.network" })]);
        const save = async text => {
            stub.spawns = [];
            assert.equal((await settle(saveFile(file, text))).error, undefined);
            return prepared()[2];
        };
        const typed = await save("[Match]\nName=enp*\nType=ether\n\n[Network]\nDHCP=yes\n");
        assert.ok(typed.includes(saveStateScript(["enp1s0", "enp2s0"])));
        assert.ok(!typed.includes("wlan0") && !typed.includes("enp3s0"));
        // what the page cannot tell counts as a match, and a file without [Match] is for all
        assert.ok((await save("[Match]\nPath=pci-*\n\n[Network]\nDHCP=yes\n")).includes(saveStateScript(["enp1s0", "enp2s0", "wlan0"])));
        assert.ok((await save("[Network]\nDHCP=yes\n")).includes(saveStateScript(["enp1s0", "enp2s0", "wlan0"])));
        // a drop-in or a .netdev only with a [Match] of its own
        stub.spawns = [];
        assert.equal((await settle(saveFile(ETC + "/80-wired.network.d/mtu.conf", "[Link]\nMTUBytes=1400\n"))).error, undefined);
        assert.ok(!prepared()[2].includes("ip addr save"));
        stub.spawns = [];
        assert.equal((await settle(saveFile(ETC + "/80-wired.network.d/m.conf", "[Match]\nName=wlan0\n"))).error, undefined);
        assert.ok(prepared()[2].includes(saveStateScript(["enp1s0", "enp2s0", "wlan0"])));
        stub.spawns = [];
        assert.equal((await settle(saveFile(ETC + "/60-dm0.netdev", "[NetDev]\nName=dm0\nKind=dummy\n"))).error, undefined);
        assert.ok(!prepared()[2].includes("ip addr save"));
    });

    test("a port pattern takes only the interfaces without settings, and looks at them afterwards", async () => {
        const host = fakeHost([link("enp1s0"), link("enp2s0", { index: 3, networkFile: ETC + "/10-wan.network" }), link("vt-a", { index: 4 })]);
        host.reload = () => {
            host.links.push(link("br0", { index: 7, kind: "bridge", networkFile: ETC + "/50-cockpit-br0.network" }));
        };
        const bridge = settings({ addresses: ["10.0.0.1/24"], ports: ["enp*"] });
        const { error } = await settle(saveLink("br0", bridge, "permanent", { kind: "bridge" }, "bridge"));
        // enp1s0 did not join: systemd-networkd did not use the file for the ports for it
        assert.match(error?.message ?? "", /does not use .*50-cockpit-br0-port\.network for enp1s0/);
        assert.ok(prepared()[2].includes(saveStateScript(["enp1s0"])));
        assert.ok(!prepared()[2].includes("enp2s0") && !prepared()[2].includes("vt-a"));
        assert.deepEqual(undoSteps(), ["prepare", "undo"]);
    });
});

/*
 * The addresses of an interface that systemd-networkd takes over
 */

/* "ip" writes down how it was called.  It saves a line that says what was
 * saved, puts back what it reads, and fails for what $STUB/fail names.
 */
const IP = `#!/bin/sh
echo "ip $*" >> "$STUB/log"
if [ -e "$STUB/fail" ] && grep -q -x -F -e "$*" "$STUB/fail"; then echo "ip: failed" >&2; exit 2; fi
case "$*" in
*" save "*) echo "saved by: ip $*";;
*" restore") cat >> "$STUB/restored";;
"link show dev gone") exit 1;;
"-o link show dev "*" up") [ ! -e "$STUB/down" ] || exit 0; echo "2: $5: <UP>";;
esac
`;

const LOGGED = name => `#!/bin/sh\necho "${name} $*" >> "$STUB/log"\n`;

describe("the addresses and routes of an interface that is taken over", () => {
    let tmp;
    let rollback;

    function sh(script, ...args) {
        const result = spawnSync("sh", ["-ec", script, "sh", ...args], {
            encoding: "utf8",
            env: { PATH: `${tmp}/bin:${process.env.PATH}`, STUB: `${tmp}/stub` },
        });
        return { status: result.status, stderr: result.stderr };
    }

    const state = () => `${tmp}/run/cmtest/net-rollback`;
    const log = () => fs.readFileSync(`${tmp}/stub/log`, "utf8").trim()
            .split("\n")
            .filter(line => !line.startsWith("systemctl") && !line.startsWith("systemd-run"));
    const prepare = () => sh(prepareScript(rollback, `${tmp}/run`), restoreScript(rollback, `${tmp}/run`));
    const restore = () => sh(`sh "${state()}/restore"`);

    /* As applyChanges() puts the undo together */
    const undoFor = (links, created = []) => ({
        owner: "cmtest",
        name: "net",
        files: [],
        save: saveStateScript(links),
        restore: [...created.map(l => `networkctl delete '${l}' 2>/dev/null || true`), reloadScript(links)].join("\n"),
    });

    beforeEach(() => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-network-"));
        for (const d of ["bin", "stub", "run"])
            fs.mkdirSync(`${tmp}/${d}`);
        fs.writeFileSync(`${tmp}/bin/ip`, IP, { mode: 0o755 });
        for (const name of ["networkctl", "sleep", "systemctl", "systemd-run"])
            fs.writeFileSync(`${tmp}/bin/${name}`, LOGGED(name), { mode: 0o755 });
        // systemctl is-active has to say no for the undo to be armed
        fs.writeFileSync(`${tmp}/bin/systemctl`, LOGGED("systemctl") + 'case "$*" in *is-active*) exit 3;; esac\n', { mode: 0o755 });
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    test("saved with the files, and put back after systemd-networkd has let go", () => {
        rollback = undoFor(["eth0"], ["br0"]);
        assert.equal(prepare().status, 0);
        assert.deepEqual(log(), [
            "ip link show dev eth0",
            "ip addr save dev eth0",
            "ip -4 route save table all type unicast dev eth0",
            "ip -6 route save table all type unicast dev eth0",
            "ip -o link show dev eth0 up",
        ]);
        assert.equal(fs.readFileSync(`${state()}/link0.addr`, "utf8"), "saved by: ip addr save dev eth0\n");
        assert.equal(fs.readFileSync(`${state()}/link0.route4`, "utf8"), "saved by: ip -4 route save table all type unicast dev eth0\n");
        assert.equal(fs.readFileSync(`${state()}/link0.route6`, "utf8"), "saved by: ip -6 route save table all type unicast dev eth0\n");
        assert.ok(fs.existsSync(`${state()}/link0.up`));

        fs.rmSync(`${tmp}/stub/log`);
        assert.deepEqual(restore(), { status: 0, stderr: "" });
        assert.deepEqual(log(), [
            "networkctl delete br0",
            "networkctl reload",
            // what the interface has now goes, what was saved comes back
            "ip link set dev eth0 up",
            "ip addr flush dev eth0 scope global",
            "ip -4 route flush table all type unicast dev eth0",
            "ip -6 route flush table all type unicast dev eth0",
            "ip addr restore",
            "ip -4 route restore",
            "ip -6 route restore",
            // and once more, for what systemd-networkd took away in between
            "sleep 3",
            "ip link set dev eth0 up",
            "ip addr restore",
            "ip -4 route restore",
            "ip -6 route restore",
        ]);
        assert.equal(fs.readFileSync(`${tmp}/stub/restored`, "utf8"), [
            "saved by: ip addr save dev eth0", "saved by: ip -4 route save table all type unicast dev eth0", "saved by: ip -6 route save table all type unicast dev eth0",
            "saved by: ip addr save dev eth0", "saved by: ip -4 route save table all type unicast dev eth0", "saved by: ip -6 route save table all type unicast dev eth0", "",
        ].join("\n"));
        // done with it
        assert.equal(fs.existsSync(state()), false);
    });

    test("an interface that was down stays down, and one without IPv6 has no routes of it", () => {
        fs.writeFileSync(`${tmp}/stub/down`, "");
        fs.writeFileSync(`${tmp}/stub/fail`, "-6 route save table all type unicast dev eth0\n");
        rollback = undoFor(["eth0"]);
        assert.equal(prepare().status, 0);
        assert.equal(fs.existsSync(`${state()}/link0.up`), false);
        assert.equal(fs.existsSync(`${state()}/link0.route6`), false);
        fs.rmSync(`${tmp}/stub/log`);
        assert.equal(restore().status, 0);
        assert.ok(!log().some(line => line.includes("link set") || line.includes("-6 route restore")));
        assert.equal(log().filter(line => line == "ip addr restore").length, 2);
    });

    test("several interfaces, also with names that a shell would read differently", () => {
        rollback = undoFor(["eth0", "it's", "gone"]);
        assert.equal(prepare().status, 0);
        assert.ok(log().includes("ip addr save dev it's"));
        assert.ok(fs.existsSync(`${state()}/link1.addr`));
        // an interface that is not there has nothing to save, and is no failure
        assert.equal(fs.existsSync(`${state()}/link2.addr`), false);
        fs.rmSync(`${tmp}/stub/log`);
        assert.equal(restore().status, 0);
        assert.ok(log().includes("ip addr flush dev it's scope global"));
        assert.ok(!log().some(line => line.includes("gone")));
    });

    test("addresses that cannot be saved stop the change before it begins", () => {
        fs.writeFileSync(`${tmp}/stub/fail`, "addr save dev eth0\n");
        rollback = undoFor(["eth0"]);
        const { status, stderr } = prepare();
        assert.notEqual(status, 0);
        assert.match(stderr, /ip: failed/);
        assert.ok(!fs.readFileSync(`${tmp}/stub/log`, "utf8").includes("systemd-run"));
    });

    test("addresses that cannot be put back: said, and what was saved is kept", () => {
        rollback = undoFor(["eth0", "eth1"]);
        assert.equal(prepare().status, 0);
        fs.writeFileSync(`${tmp}/stub/fail`, "-4 route restore\n");
        fs.rmSync(`${tmp}/stub/log`);
        const { status, stderr } = restore();
        assert.equal(status, 1);
        assert.match(stderr, /could not be put back completely/);
        assert.ok(fs.existsSync(`${state()}/link0.addr`));
        // the other interface was still tried
        assert.ok(log().includes("ip addr flush dev eth1 scope global"));
    });

    test("a reload that fails is a failure of the undo, and the addresses are put back all the same", () => {
        fs.writeFileSync(`${tmp}/bin/networkctl`, LOGGED("networkctl") + "exit 1\n", { mode: 0o755 });
        for (const links of [["eth0"], []]) {
            rollback = undoFor(links);
            assert.equal(prepare().status, 0);
            fs.rmSync(`${tmp}/stub/log`, { force: true });
            const { status, stderr } = restore();
            assert.equal(status, 1);
            assert.match(stderr, /could not be put back completely/);
            assert.equal(log().filter(line => line == "ip addr restore").length, links.length * 2);
            // what was saved is kept for a look
            assert.ok(fs.existsSync(`${state()}/paths`));
        }
    });
});

describe("restoring a link in a private network namespace", () => {
    const available = spawnSync("unshare", ["-Urn", "--", "sh", "-c", "ip link add cmtest0 type dummy"]).status === 0;

    test("a route in a policy table survives a takeover and undo", { skip: !available }, () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-routes-"));
        try {
            const script = `
                set -e
                networkctl() { return 0; }
                sleep() { return 0; }
                ip link add cmtest0 type dummy
                ip link set cmtest0 up
                ip addr add 192.0.2.2/24 dev cmtest0
                ip route add default via 192.0.2.1 dev cmtest0 table 88 src 192.0.2.2
                ip -4 route show table 88 | grep -q 'via 192.0.2.1'
                ${saveStateScript(["cmtest0"])}
                ip addr flush dev cmtest0 scope global
                ip addr add 198.51.100.1/24 dev cmtest0
                ( ${reloadScript(["cmtest0"])} )
                ip -4 addr show dev cmtest0 | grep -q '192.0.2.2/24'
                ip -4 route show table 88
            `;
            const result = spawnSync("unshare", ["-Urn", "--", "sh", "-c", script], {
                encoding: "utf8",
                env: { dir, PATH: process.env.PATH },
            });
            assert.equal(result.status, 0, result.stderr);
            assert.match(result.stdout, /default via 192\.0\.2\.1 dev cmtest0 src 192\.0\.2\.2/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test("IPv6 routes in a policy table come back as well, and other interfaces and tables are left alone", { skip: !available }, () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-routes-"));
        try {
            const script = `
                set -e
                networkctl() { return 0; }
                sleep() { return 0; }
                ip link add cmtest0 type dummy
                ip link add cmtest1 type dummy
                ip link set cmtest0 up
                ip link set cmtest1 up
                ip addr add 192.0.2.2/24 dev cmtest0
                ip addr add 2001:db8::2/64 dev cmtest0 nodad
                ip addr add 203.0.113.2/24 dev cmtest1
                ip route add default via 192.0.2.1 dev cmtest0 table 88 src 192.0.2.2
                ip -6 route add default via 2001:db8::1 dev cmtest0 table 88 src 2001:db8::2
                ip route add 10.9.0.0/16 via 192.0.2.1 dev cmtest0
                ip route add default via 203.0.113.1 dev cmtest1 table 88 metric 50
                ip route add 10.8.0.0/16 via 203.0.113.1 dev cmtest1 table 89
                show() { ip -4 route show table all dev $1; ip -6 route show table all dev $1; ip addr show dev $1 | grep inet; }
                show cmtest0 > "$dir/before0"
                show cmtest1 > "$dir/before1"
                ${saveStateScript(["cmtest0"])}
                ip addr flush dev cmtest0 scope global
                ip addr add 198.51.100.1/24 dev cmtest0
                ip route add 10.7.0.0/16 via 198.51.100.9 dev cmtest0 table 77
                ( ${reloadScript(["cmtest0"])} )
                show cmtest0 | diff "$dir/before0" -
                show cmtest1 | diff "$dir/before1" -
                ip -6 route show table 88
            `;
            const result = spawnSync("unshare", ["-Urn", "--", "sh", "-c", script], {
                encoding: "utf8",
                env: { dir, PATH: process.env.PATH },
            });
            assert.equal(result.status, 0, result.stdout + result.stderr);
            assert.match(result.stdout, /default via 2001:db8::1 dev cmtest0 src 2001:db8::2/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
