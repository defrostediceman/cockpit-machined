/* The Networking page on hosts with NetworkManager, or without
 * systemd-networkd: what it makes of the settings of a connection, what it
 * asks nmcli to change, and what it reads from the kernel.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
    ipv4FromNumber, ipv6FromBytes, mtuSetting, nmcliProperties, nmRouteProblem, routeToNm, settingsFromNm,
} from '../../src/machinedApi/networkmanager.ts';
import { customRules, linksFromIp, liveRoutes, managerOf } from '../../src/machinedApi/network.ts';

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
        assert.equal(found.settings.gateway, "192.0.2.254");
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
    });

    test("addresses next to DHCP are lost, sharing is not for the dialog", () => {
        const found = settingsFromNm(connection({ ipv4: { method: "auto", "address-data": [address("10.0.0.9", 24)] } }));
        assert.deepEqual(found.lost, ["address 10.0.0.9/24"]);
        assert.match(settingsFromNm(connection({ ipv4: { method: "shared" } })).unsupported, /shares/);
        assert.match(settingsFromNm(connection({ ipv4: { method: "link-local" } })).unsupported, /link-local/);
        assert.equal(settingsFromNm(connection({ ipv6: { method: "link-local" } })).unsupported, "");
    });
});

describe("what nmcli is asked to change", () => {
    const base = { method: "manual", dhcp: "ipv4", addresses: [], gateway: "", dns: [], mtu: "", dhcpServer: false, nat: false, ports: [], routes: [] };

    test("the methods", () => {
        const manual6 = props(nmcliProperties({ ...base, addresses: ["fd00::5/64"], gateway: "fd00::1" }, { ipv4: "auto", ipv6: "auto" }, "bridge"));
        // IPv4 stays as it was when only IPv6 addresses are given
        assert.equal(manual6["ipv4.method"], "auto");
        assert.equal(manual6["ipv6.method"], "manual");
        assert.equal(manual6["ipv6.gateway"], "fd00::1");
        assert.equal(manual6["ipv4.gateway"], "");
        // no MTU for a bridge: the dialog leaves it alone
        assert.equal(manual6["802-3-ethernet.mtu"], undefined);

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
        assert.equal(mtuSetting("vlan"), null);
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
        const connection = { path: "/c/1", uuid: "u", id: "Wired", type: "802-3-ethernet", file: "", unsaved: false };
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
