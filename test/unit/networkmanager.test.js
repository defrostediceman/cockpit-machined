/* The Networking page on hosts with NetworkManager, or without
 * systemd-networkd: what it makes of the settings of a connection, what it
 * asks nmcli to change, and what it reads from the kernel.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';

import {
    addNmLink, ipv4FromNumber, ipv6FromBytes, madeWithNm, mtuSetting, nmcliNewLink, nmcliProperties, nmPortProblem, nmRouteProblem,
    portsMadeHere, removeNmLink, routeToNm, saveNmLink, settingsFromNm, usersOf,
} from '../../src/machinedApi/networkmanager.ts';
import { customRules, defaultLinkSettings, linksFromIp, liveRoutes, managerClash, managerOf, newLinkManager } from '../../src/machinedApi/network.ts';

const stub = globalThis.cockpitStub;

const v = (t, value) => ({ t, v: value });
const b64 = bytes => Buffer.from(bytes).toString("base64");

/* a{sa{sv}} as Cockpit gives it for GetSettings */
function connection({ type = "802-3-ethernet", ipv4 = {}, ipv6 = {}, mtu } = {}) {
    const section = values => Object.fromEntries(Object.entries(values).map(([k, val]) => [k, v("?", val)]));
    return {
        connection: section({ id: "Wired", type }),
        ipv4: section(ipv4),
        ipv6: section(ipv6),
        ...mtu === undefined ? {} : { [type]: section({ mtu }) },
    };
}

const route = (dest, prefix, more = {}) =>
    Object.fromEntries(Object.entries({ dest, prefix, ...more }).map(([k, val]) => [k, v("?", val)]));
const address = (a, prefix) => ({ address: v("s", a), prefix: v("u", prefix) });

/* the property list as a map, for reading */
const props = list => Object.fromEntries(list.flatMap((x, i) => i % 2 ? [] : [[x, list[i + 1]]]));

describe("addresses of NetworkManager", () => {
    test("IPv4 numbers and IPv6 bytes", () => {
        // 1.1.1.1 and 192.168.1.53, in network byte order read as little endian
        assert.equal(ipv4FromNumber(0x01010101), "1.1.1.1");
        assert.equal(ipv4FromNumber(0x3501a8c0), "192.168.1.53");
        assert.equal(ipv6FromBytes(b64([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])), "2001:db8::1");
        assert.equal(ipv6FromBytes(b64([0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1])), "fe80::1:0:0:1");
        assert.equal(ipv6FromBytes(b64([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), "::");
        assert.equal(ipv6FromBytes(b64([0x20, 0x01, 0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0, 7])), "2001:1:2:3:4:5:6:7");
        assert.equal(ipv6FromBytes(b64([1, 2, 3])), "");
    });
});

describe("the settings of a connection", () => {
    test("manual IPv4 with routes, automatic IPv6", () => {
        const found = settingsFromNm(connection({
            ipv4: {
                method: "manual",
                "address-data": [address("192.0.2.5", 24)],
                gateway: "192.0.2.254",
                dns: [0x01010101],
                "route-data": [
                    route("198.18.5.0", 24, { "next-hop": "192.0.2.254", metric: 1 }),
                    route("0.0.0.0", 0, { metric: 10, scope: 253 }),
                    route("203.0.113.0", 24, { "next-hop": "192.0.2.1", table: 112, onlink: true, src: "192.0.2.5" }),
                ],
            },
            ipv6: { method: "auto", dns: [b64([0x26, 0x06, 0x47, 0, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11])] },
            mtu: 1400,
        }));
        assert.equal(found.unsupported, "");
        assert.deepEqual(found.lost, []);
        assert.equal(found.ipv4, "manual");
        assert.equal(found.ipv6, "auto");
        assert.equal(found.settings.method, "manual");
        assert.deepEqual(found.settings.addresses, ["192.0.2.5/24"]);
        assert.deepEqual(found.settings.gateways, ["192.0.2.254"]);
        assert.deepEqual(found.settings.dns, ["1.1.1.1", "2606:4700:4700::1111"]);
        assert.equal(found.settings.mtu, "1400");
        assert.deepEqual(found.settings.routes, [
            { destination: "198.18.5.0/24", gateway: "192.0.2.254", metric: "1" },
            { destination: "0.0.0.0/0", gateway: "", metric: "10", scope: "link" },
            { destination: "203.0.113.0/24", gateway: "192.0.2.1", table: "112", onlink: true, extra: ["src=192.0.2.5"] },
        ]);

        // written back as it was read, with the methods kept
        const written = props(nmcliProperties(found.settings, found, "802-3-ethernet"));
        assert.deepEqual(written, {
            "ipv4.addresses": "192.0.2.5/24",
            "ipv4.gateway": "192.0.2.254",
            "ipv4.method": "manual",
            "ipv4.dns": "1.1.1.1",
            "ipv4.routes": "198.18.5.0/24 192.0.2.254 1, 0.0.0.0/0 10 scope=253, " +
                "203.0.113.0/24 192.0.2.1 table=112 onlink=true src=192.0.2.5",
            "ipv6.addresses": "",
            "ipv6.gateway": "",
            "ipv6.method": "auto",
            "ipv6.dns": "2606:4700:4700::1111",
            "ipv6.routes": "",
            "802-3-ethernet.mtu": "1400",
        });
    });

    test("a gateway for IPv4 and one for IPv6", () => {
        const found = settingsFromNm(connection({
            ipv4: { method: "manual", "address-data": [address("192.0.2.5", 24)], gateway: "192.0.2.1" },
            ipv6: { method: "manual", "address-data": [address("2001:db8::5", 64)], gateway: "2001:db8::1" },
        }));
        const gateways = changes => {
            const written = props(nmcliProperties({ ...found.settings, ...changes }, found, "802-3-ethernet"));
            return [written["ipv4.gateway"], written["ipv6.gateway"]];
        };
        assert.deepEqual(gateways({}), ["192.0.2.1", "2001:db8::1"]);
        assert.deepEqual(gateways({ gateways: ["2001:db8::9", "192.0.2.9"] }), ["192.0.2.9", "2001:db8::9"]);
        assert.deepEqual(gateways({ gateways: ["2001:db8::9"] }), ["", "2001:db8::9"]);
        assert.deepEqual(gateways({ addresses: ["192.0.2.5/24"] }), ["192.0.2.1", ""]);

        // fixed addresses next to what a router announces are not for the dialog, and saving says so
        const mixed = settingsFromNm(connection({
            ipv4: { method: "manual", "address-data": [address("192.0.2.5", 24)], gateway: "192.0.2.1" },
            ipv6: { method: "auto", "address-data": [address("2001:db8::5", 64)], gateway: "2001:db8::1" },
        }));
        assert.deepEqual([mixed.settings.gateways, mixed.lost], [["192.0.2.1"], ["address 2001:db8::5/64"]]);
    });

    test("DHCP, and DNS servers as text in newer versions", () => {
        const found = settingsFromNm(connection({
            ipv4: { method: "auto", "dns-data": ["9.9.9.9"], dns: [0x01010101] },
            ipv6: { method: "ignore" },
        }));
        assert.equal(found.settings.method, "dhcp");
        assert.equal(found.settings.dhcp, "ipv4");
        assert.deepEqual(found.settings.dns, ["9.9.9.9"]);

        assert.equal(settingsFromNm(connection({ ipv4: { method: "auto" }, ipv6: { method: "auto" } })).settings.dhcp, "yes");
        assert.equal(settingsFromNm(connection({ ipv4: { method: "disabled" }, ipv6: { method: "dhcp" } })).settings.dhcp, "ipv6");
        const none = settingsFromNm(connection({ ipv4: { method: "disabled" }, ipv6: { method: "disabled" } }));
        assert.equal(none.settings.method, "none");
        // no method is automatic, as for NetworkManager
        assert.equal(settingsFromNm(connection()).settings.dhcp, "yes");
        // going from a fixed IPv4 address to DHCP asks for IPv4, not only for IPv6
        assert.equal(settingsFromNm(connection({ ipv4: { method: "manual" }, ipv6: { method: "auto" } })).settings.dhcp, "ipv4");
    });

    test("addresses next to DHCP are lost, sharing is not for the dialog", () => {
        const found = settingsFromNm(connection({ ipv4: { method: "auto", "address-data": [address("10.0.0.9", 24)] } }));
        assert.deepEqual(found.lost, ["address 10.0.0.9/24"]);
        assert.match(settingsFromNm(connection({ ipv4: { method: "shared" } })).unsupported, /shares/);
        assert.match(settingsFromNm(connection({ ipv4: { method: "link-local" } })).unsupported, /link-local/);
        assert.equal(settingsFromNm(connection({ ipv6: { method: "link-local" } })).unsupported, "");
        // a port has no addresses of its own; one of a VRF does
        const port = type => ({ connection: { "port-type": v("s", type), controller: v("s", "br0") } });
        assert.match(settingsFromNm(port("bridge")).unsupported, /one of its ports/);
        assert.equal(settingsFromNm(port("vrf")).unsupported, "");
    });
});

describe("what nmcli is asked to change", () => {
    const base = { method: "manual", dhcp: "ipv4", addresses: [], gateways: [], dns: [], mtu: "", dhcpServer: false, nat: false, ports: [], routes: [] };

    test("the methods", () => {
        const manual6 = props(nmcliProperties({ ...base, addresses: ["fd00::5/64"], gateways: ["fd00::1"] }, { ipv4: "auto", ipv6: "auto" }, "bridge"));
        // IPv4 stays as it was when only IPv6 addresses are given
        assert.equal(manual6["ipv4.method"], "auto");
        assert.equal(manual6["ipv6.method"], "manual");
        assert.equal(manual6["ipv6.gateway"], "fd00::1");
        assert.equal(manual6["ipv4.gateway"], "");
        assert.equal(manual6["802-3-ethernet.mtu"], "0");
        // the dialog leaves the MTU of others alone
        assert.ok(!Object.keys(props(nmcliProperties(base, { ipv4: "auto", ipv6: "auto" }, "infiniband"))).some(k => k.endsWith(".mtu")));

        const dropped = props(nmcliProperties({ ...base, addresses: ["10.0.0.5/24"] }, { ipv4: "manual", ipv6: "manual" }, "802-3-ethernet"));
        assert.equal(dropped["ipv6.method"], "auto");
        assert.equal(dropped["802-3-ethernet.mtu"], "0");

        const dhcp4 = props(nmcliProperties({ ...base, method: "dhcp", dhcp: "ipv4", addresses: ["10.0.0.5/24"] },
                                            { ipv4: "manual", ipv6: "disabled" }, "802-3-ethernet"));
        assert.equal(dhcp4["ipv4.method"], "auto");
        assert.equal(dhcp4["ipv4.addresses"], "");
        assert.equal(dhcp4["ipv6.method"], "disabled");
        const dhcp6 = props(nmcliProperties({ ...base, method: "dhcp", dhcp: "ipv6" }, { ipv4: "manual", ipv6: "dhcp" }, "802-3-ethernet"));
        assert.equal(dhcp6["ipv4.method"], "disabled");
        assert.equal(dhcp6["ipv6.method"], "dhcp");
        const both = props(nmcliProperties({ ...base, method: "dhcp", dhcp: "yes" }, { ipv4: "disabled", ipv6: "ignore" }, "802-3-ethernet"));
        assert.equal(both["ipv4.method"], "auto");
        assert.equal(both["ipv6.method"], "auto");

        const none = props(nmcliProperties({ ...base, method: "none", dns: ["1.1.1.1"], routes: [{ destination: "10.0.0.0/8", gateway: "" }] },
                                           { ipv4: "manual", ipv6: "auto" }, "802-11-wireless"));
        assert.equal(none["ipv4.method"], "disabled");
        assert.equal(none["ipv6.method"], "disabled");
        assert.equal(none["ipv4.dns"], "");
        assert.equal(none["ipv4.routes"], "");
        assert.equal(none["802-11-wireless.mtu"], "0");
    });

    test("routes by family, tables and scopes as numbers", () => {
        const written = props(nmcliProperties({
            ...base,
            addresses: ["10.0.0.5/24", "fd00::5/64"],
            routes: [
                { destination: "10.1.0.0/16", gateway: "10.0.0.1", table: "main", scope: "global" },
                { destination: "fd01::/48", gateway: "fd00::1", metric: "50" },
            ],
        }, { ipv4: "manual", ipv6: "manual" }, "802-3-ethernet"));
        assert.equal(written["ipv4.routes"], "10.1.0.0/16 10.0.0.1 table=254 scope=0");
        assert.equal(written["ipv6.routes"], "fd01::/48 fd00::1 50");
        assert.equal(routeToNm({ destination: "0.0.0.0/0", gateway: "", scope: "link", metric: "10" }), "0.0.0.0/0 10 scope=253");
        assert.match(nmRouteProblem({ destination: "10.0.0.0/8", gateway: "", table: "vpn" }), /number/);
        assert.equal(nmRouteProblem({ destination: "10.0.0.0/8", gateway: "", table: "112" }), "");
        assert.equal(mtuSetting("vlan"), "802-3-ethernet");
        assert.equal(mtuSetting("infiniband"), null);
    });
});

describe("without systemd-networkd", () => {
    test("links from the kernel", () => {
        const output = JSON.stringify([
            { ifindex: 1, ifname: "lo", flags: ["LOOPBACK", "UP", "LOWER_UP"], mtu: 65536, link_type: "loopback", address: "00:00:00:00:00:00" },
            {
                ifindex: 2,
                ifname: "enp1s0",
                flags: ["BROADCAST", "MULTICAST", "UP", "LOWER_UP"],
                mtu: 1500,
                link_type: "ether",
                address: "52:54:00:12:34:56",
                master: "br0",
                addr_info: [
                    { family: "inet", local: "192.168.1.5", prefixlen: 24, scope: "global", dynamic: true },
                    { family: "inet6", local: "fe80::1", prefixlen: 64, scope: "link" },
                ],
            },
            { ifindex: 3, ifname: "br0", flags: ["BROADCAST", "MULTICAST", "UP", "NO-CARRIER"], mtu: 1500, link_type: "ether", linkinfo: { info_kind: "bridge" } },
            { ifindex: 4, ifname: "wg0", flags: ["POINTOPOINT", "NOARP"], mtu: 1420, link_type: "none", linkinfo: { info_kind: "wireguard" } },
        ]);
        const links = linksFromIp(output);
        assert.deepEqual(links.map(l => [l.name, l.type, l.kind, l.operationalState, l.master]), [
            ["lo", "loopback", "", "carrier", 0],
            ["enp1s0", "ether", "", "routable", 3],
            ["br0", "ether", "bridge", "no-carrier", 0],
            ["wg0", "", "wireguard", "off", 0],
        ]);
        assert.deepEqual(links[1].addresses, [
            { address: "192.168.1.5", prefix: 24, scope: "global", source: "dynamic", permanent: false },
            { address: "fe80::1", prefix: 64, scope: "link", source: "", permanent: true },
        ]);
        assert.equal(links[1].mac, "52:54:00:12:34:56");
        assert.ok(links.every(l => !l.managed && managerOf(l) == ""));
        assert.deepEqual(linksFromIp(""), []);
    });

    test("who manages a link", () => {
        const link = linksFromIp(JSON.stringify([{ ifindex: 2, ifname: "eth0" }]))[0];
        assert.equal(managerOf({ ...link, managed: true }), "networkd");
        const connection = { path: "/c/1", uuid: "u", id: "Wired", type: "802-3-ethernet", file: "", unsaved: false, external: false };
        assert.equal(managerOf({ ...link, nm: { path: "/d/2", managed: true, state: 100, connection } }), "NetworkManager");
        assert.equal(managerOf({ ...link, nm: { path: "/d/2", managed: true, state: 30, connection: null } }), "");
        assert.equal(managerOf({ ...link, nm: { path: "/d/2", managed: false, state: 10, connection } }), "");
        // networkd first: NetworkManager leaves alone what it does not manage
        assert.equal(managerOf({ ...link, managed: true, nm: { path: "/d/2", managed: true, state: 100, connection } }), "networkd");
    });

    test("routes and rules as the kernel has them", () => {
        const routes = liveRoutes(
            JSON.stringify([
                { dst: "default", gateway: "198.51.100.254", protocol: "dhcp", metric: 1024 },
                { dst: "198.51.100.0/24", protocol: "kernel", scope: "link" },
                { type: "local", dst: "198.51.100.114", table: "local", protocol: "kernel", scope: "host" },
                { dst: "203.0.113.0/24", gateway: "192.0.2.1", table: "112", protocol: "static" },
                { type: "blackhole", dst: "10.66.0.0/16", protocol: "static" },
            ]),
            "");
        assert.deepEqual(routes.map(r => [r.destination, r.gateway, r.metric, r.table, r.scope, r.protocol, r.type]), [
            ["default", "198.51.100.254", "1024", "main", "global", "dhcp", "unicast"],
            ["198.51.100.0/24", "", "", "main", "link", "kernel", "unicast"],
            ["203.0.113.0/24", "192.0.2.1", "", "112", "global", "static", "unicast"],
            ["10.66.0.0/16", "", "", "main", "global", "static", "blackhole"],
        ]);

        const standard = [{ priority: 0, src: "all", table: "local" }, { priority: 32766, src: "all", table: "main" },
            { priority: 32767, src: "all", table: "default" }];
        assert.deepEqual(customRules(JSON.stringify(standard), JSON.stringify(standard)), []);
        const rules = customRules(JSON.stringify([
            ...standard,
            { priority: 100, src: "192.0.2.12", dst: "203.0.113.0", dstlen: 24, table: "112", protocol: "static" },
            { priority: 200, src: "all", iif: "wg0", fwmark: "0x1", fwmask: "0xff", table: "51820" },
        ]), "");
        assert.deepEqual(rules, [
            { family: "IPv4", priority: 100, from: "192.0.2.12", to: "203.0.113.0/24", iif: "", oif: "", table: "112", more: "proto static" },
            { family: "IPv4", priority: 200, from: "", to: "", iif: "wg0", oif: "", table: "51820", more: "fwmark 0x1/0xff" },
        ]);
    });
});

describe("bridges, bonds and VLANs", () => {
    const nmLink = (index, name, id, more = {}) => ({
        ...linksFromIp(JSON.stringify([{ ifindex: index, ifname: name, link_type: "ether" }]))[0],
        nm: { path: "/d/" + index, managed: true, state: 100, connection: id ? { path: "/c/" + index, uuid: "u" + index, id, type: "", file: "/etc/x", unsaved: false, external: false } : null },
        ...more,
    });
    const profile = (id, more = {}) => ({ uuid: id, id, interface: "", controller: "", parent: "", temporary: false, ...more });

    test("which manager gets a new interface", () => {
        const both = { networkd: true, networkManager: true };
        const viaNm = nmLink(2, "eth0", "Wired");
        const viaNetworkd = nmLink(3, "eth1", "", { managed: true });
        assert.equal(newLinkManager([viaNm], { networkd: false, networkManager: true }), "NetworkManager");
        assert.equal(newLinkManager([viaNetworkd], { networkd: true, networkManager: false }), "networkd");
        assert.equal(newLinkManager([viaNm], both), "NetworkManager");
        assert.equal(newLinkManager([viaNm, viaNetworkd], both), "networkd");
        assert.equal(newLinkManager([], both), "networkd");
        // a bridge says nothing about who has the network cards
        assert.equal(newLinkManager([viaNm, { ...viaNetworkd, kind: "bridge" }], both), "NetworkManager");
    });

    test("ports and parents have the same manager", () => {
        const links = [nmLink(2, "eth0", "Wired"), nmLink(3, "eth1", "", { managed: true }), nmLink(4, "eth2", "")];
        assert.match(managerClash(["eth0"], links, "networkd"), /NetworkManager manages eth0.*systemd-networkd/);
        assert.match(managerClash(["eth1"], links, "NetworkManager"), /systemd-networkd manages eth1/);
        assert.equal(managerClash(["eth0", "eth2", "none"], links, "NetworkManager"), "");
        assert.equal(managerClash(["eth2"], links, "networkd"), "");
    });

    test("what can be a port", () => {
        const links = [
            nmLink(2, "eth0", "Wired"), nmLink(3, "eth1", "", { managed: true }), nmLink(4, "eth2", "Wired 2", { master: 9 }),
            nmLink(5, "vlan5", "vlan5", { kind: "vlan" }), nmLink(6, "wlan0", "home", { type: "wlan" }),
            nmLink(7, "ve-c", "", { kind: "veth", nm: { path: "/d/7", managed: false, state: 10, connection: null } }),
        ];
        assert.equal(nmPortProblem("eth0", links), "");
        assert.match(nmPortProblem("eth1", links), /systemd-networkd/);
        assert.match(nmPortProblem("eth2", links), /another bridge or bond/);
        assert.match(nmPortProblem("vlan5", links), /Ethernet/);
        assert.match(nmPortProblem("wlan0", links), /Ethernet/);
        assert.match(nmPortProblem("ve-c", links), /ignore ve-c/);
        const foreign = nmLink(8, "eth3", "eth3");
        foreign.nm.connection.external = true;
        assert.match(nmPortProblem("eth3", [foreign]), /Other software/);
        assert.equal(managerClash(["eth3"], [foreign], "networkd"), "");
        assert.match(nmPortProblem("vt-*", links), /full name/);
        assert.match(nmPortProblem("eth9", links), /interface eth9 does not exist/);
    });

    test("connections of this page and of others", () => {
        assert.ok(madeWithNm(nmLink(2, "br0", "cockpit-br0", { kind: "bridge" })));
        assert.ok(!madeWithNm(nmLink(2, "virbr0", "virbr0", { kind: "bridge" })));
        assert.ok(!madeWithNm(nmLink(2, "eth0", "cockpit-eth0")));
        const port = profile("cockpit-br0-eth0", { interface: "eth0", controller: "br0" });
        const foreign = profile("mine", { interface: "eth1", controller: "br0" });
        const vlan = profile("cockpit-v10", { interface: "v10", parent: "br0" });
        const byUuid = profile("other", { controller: "uuid-br0" });
        const all = [profile("cockpit-br0", { uuid: "uuid-br0", interface: "br0" }), port, foreign, vlan, byUuid, profile("Wired")];
        assert.deepEqual(portsMadeHere(all, "br0"), [port]);
        assert.deepEqual(usersOf(all, "br0", "uuid-br0"), [foreign, vlan, byUuid]);
        assert.deepEqual(usersOf(all, "br1", "uuid-br1"), []);
    });

    test("what makes them", () => {
        assert.deepEqual(nmcliNewLink({ kind: "bridge" }), ["bridge.stp", "no"]);
        assert.deepEqual(nmcliNewLink({ kind: "bond", mode: "802.3ad" }), ["bond.options", "mode=802.3ad,miimon=1000"]);
        assert.deepEqual(nmcliNewLink({ kind: "vlan", id: 10, parent: nmLink(2, "eth0", "Wired") }), ["vlan.parent", "eth0", "vlan.id", "10"]);
    });

    /* A host with NetworkManager alone.  nmcli changes what the calls on D-Bus give. */
    describe("on the host", () => {
        const PATH = "/org/freedesktop/NetworkManager";
        const s = value => v("s", value);
        let connections;
        let devices;
        let failing;

        const add = (id, name, more = {}) => {
            connections["/c/" + id] = { connection: { id: s(id), uuid: s("uuid-" + id), "interface-name": s(name), ...more.connection }, ...more.sections };
        };
        const addDevice = (name, id) => { devices[name] = { id, state: id ? 100 : 30 } };

        beforeEach(() => {
            stub.reset();
            mock.method(globalThis, "setTimeout", callback => setImmediate(callback));
            connections = {};
            devices = {};
            failing = "";
            add("Wired", "eth0");
            addDevice("eth0", "Wired");
            stub.onSpawn(argv => {
                const command = argv.join(" ");
                if (failing && command.includes(failing))
                    return stub.fail({ exit_status: 4, message: "no" });
                if (command.includes("is-active"))
                    return command.includes("networkd") ? stub.fail({ exit_status: 3 }) : "";
                if (argv[0] == "ip") {
                    return JSON.stringify(Object.keys(devices).map((name, i) => ({
                        ifindex: i + 1, ifname: name, link_type: "ether", ...name == "br0" ? { linkinfo: { info_kind: "bridge" } } : {},
                    })));
                }
                const after = word => argv[argv.indexOf(word) + 1];
                if (command.includes("connection add"))
                    add(after("con-name"), after("ifname"), argv.includes("connection.controller") ? { connection: { controller: s(after("connection.controller")) } } : {});
                if (command.includes("connection up id"))
                    addDevice(connections["/c/" + after("id")].connection["interface-name"].v, after("id"));
                if (command.includes("connection delete")) {
                    for (const id of argv.slice(3).map(uuid => uuid.replace("uuid-", ""))) {
                        const name = connections["/c/" + id].connection["interface-name"].v;
                        delete connections["/c/" + id];
                        addDevice(name, null);
                        if (name == "br0")
                            delete devices.br0;
                    }
                }
                return undefined;
            });
            stub.onCall((path, _iface, method, args) => {
                if (method == "GetDevices")
                    return [Object.keys(devices).map(name => "/d/" + name)];
                if (method == "ListConnections")
                    return [Object.keys(connections)];
                if (method == "GetSettings")
                    return [connections[path]];
                if (method == "CheckpointCreate")
                    return [PATH + "/Checkpoint/1"];
                if (method != "GetAll")
                    return [];
                const name = path.split("/").pop();
                if (args[0].endsWith(".Device"))
                    return [{ Interface: s(name), Managed: v("b", true), State: v("u", devices[name].state), DeviceType: v("u", 1), ActiveConnection: s(devices[name].id ? "/a/" + devices[name].id : "/") }];
                if (args[0].endsWith(".Active"))
                    return [{ Connection: s("/c/" + name), Id: s(name), Uuid: s("uuid-" + name), Type: s(name == "cockpit-br0" ? "bridge" : "802-3-ethernet") }];
                return [{ Filename: s(`/etc/NetworkManager/system-connections/${name}.nmconnection`), Unsaved: v("b", false) }];
            });
        });
        afterEach(() => mock.restoreAll());

        const settings = { ...defaultLinkSettings(), addresses: ["192.0.2.5/24"], ports: ["eth0"] };
        const nmcli = () => stub.spawns.map(c => c.argv).filter(a => a[0] == "nmcli")
                .map(a => a.slice(1).join(" "));
        const checkpoints = () => stub.calls.filter(c => c.method?.startsWith("Checkpoint")).map(c => [c.method, ...c.args]);
        const current = name => {
            const id = devices[name].id;
            return nmLink(1, name, id, {
                kind: name == "br0" ? "bridge" : "",
                nm: { path: "/d/" + name, managed: true, state: 100, connection: { path: "/c/" + id, uuid: "uuid-" + id, id, type: "bridge", file: "/etc/x", unsaved: false, external: false } },
            });
        };

        test("a bridge takes a port with a connection of its own, and gives it back", async () => {
            await addNmLink("br0", settings, "transient", { kind: "bridge" });
            const [bridge, port, ...up] = nmcli();
            assert.match(bridge, /^connection add type bridge con-name cockpit-br0 ifname br0 save no bridge.stp no ipv4.addresses 192.0.2.5\/24 .*ipv6.method auto/);
            assert.equal(port, "connection add type ethernet con-name cockpit-br0-eth0 ifname eth0 save no " +
                "connection.autoconnect-priority 999 connection.controller br0 connection.port-type bridge");
            assert.deepEqual(up, ["--wait 0 connection up id cockpit-br0", "--wait 0 connection up id cockpit-br0-eth0"]);
            // the undo knows the port, and that what is new has to go
            assert.deepEqual(checkpoints(), [["CheckpointCreate", ["/d/eth0"], 30, 2], ["CheckpointDestroy", PATH + "/Checkpoint/1"]]);
            assert.ok(connections["/c/Wired"]);

            stub.spawns = [];
            await removeNmLink(current("br0"));
            assert.deepEqual(nmcli(), ["connection delete uuid-cockpit-br0-eth0 uuid-cockpit-br0", "--wait 0 device connect eth0"]);
            assert.deepEqual(Object.keys(connections), ["/c/Wired"]);
        });

        test("a failure is undone at once", async () => {
            failing = "connection up id cockpit-br0-eth0";
            await assert.rejects(addNmLink("br0", settings, "permanent", { kind: "bridge" }), /no/);
            assert.deepEqual(checkpoints().map(c => c[0]), ["CheckpointCreate", "CheckpointRollback"]);
        });

        test("the ports of a bridge change", async () => {
            addDevice("eth1", null);
            await addNmLink("br0", settings, "permanent", { kind: "bridge" });
            const without = { ...settings, method: "manual", addresses: ["192.0.2.5/24"], gateways: ["2001:db8::1"] };
            await assert.rejects(saveNmLink(current("br0"), without, "permanent"), /gateway 2001:db8::1 needs/);
            await assert.rejects(saveNmLink(current("br0"), { ...without, gateways: ["192.0.2.1", "192.0.2.2"] }, "permanent"), /one gateway for IPv4/);
            await assert.rejects(saveNmLink(current("br0"), { ...settings, ports: ["eth1"] }, "transient"), /only be removed permanently/);
            stub.spawns = [];
            await saveNmLink(current("br0"), { ...settings, ports: ["eth1"] }, "permanent");
            assert.deepEqual(nmcli().filter(c => !/ (modify|reapply) /.test(c))
                    .map(c => c.split(" save")[0]), [
                "connection delete uuid-cockpit-br0-eth0",
                "--wait 0 device connect eth0",
                "connection add type ethernet con-name cockpit-br0-eth1 ifname eth1",
                "--wait 0 connection up id cockpit-br0-eth1",
            ]);
        });

        test("nothing is changed for what cannot be", async () => {
            const refused = (name, change, create, message) =>
                assert.rejects(addNmLink(name, { ...settings, ...change }, "permanent", create), message);
            await refused("br 0", {}, { kind: "bridge" }, /interface name/);
            await refused("-x", {}, { kind: "bridge" }, /interface name/);
            await refused("eth0", {}, { kind: "bridge" }, /already exists/);
            await refused("br0", { ports: ["eth7"] }, { kind: "bridge" }, /interface eth7 does not exist/);
            await refused("bond0", {}, { kind: "bond", mode: "x,primary=eth0" }, /interface setting/);
            await refused("v0", { ports: [] }, { kind: "vlan", id: 5000, parent: current("eth0") }, /interface setting/);
            add("mine", "br0");
            await refused("br0", {}, { kind: "bridge" }, /already has the connection "mine"/);
            await assert.rejects(removeNmLink(current("eth0")), /not created on this page/);
            assert.deepEqual(nmcli(), []);
            assert.deepEqual(checkpoints(), []);
        });

        test("a bridge that others need stays", async () => {
            await addNmLink("br0", settings, "permanent", { kind: "bridge" });
            add("cockpit-v10", "v10", { sections: { vlan: { parent: s("br0") } } });
            stub.spawns = [];
            await assert.rejects(removeNmLink(current("br0")), /use br0: cockpit-v10/);
            delete connections["/c/cockpit-v10"];
            add("mv0", "mv0", { sections: { macvlan: { parent: s("br0") } } });
            await assert.rejects(removeNmLink(current("br0")), /use br0: mv0/);
            assert.deepEqual(nmcli(), []);
        });
    });
});
